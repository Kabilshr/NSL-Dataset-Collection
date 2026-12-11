import { useEffect, useRef, useState } from "react";
import type { QualityWarning, StorageReadiness } from "./quality-gate";

/**
 * Interop layer for the quality monitor. The monitor itself is a pure module
 * (recording/quality) that loads MediaPipe tasks from local /models assets.
 * Everything here fails soft: if the module or models are missing we show an
 * explicit "unavailable" state and never fabricate healthy readings.
 */

export interface QualitySnapshot {
  status: "idle" | "loading" | "running" | "unavailable";
  reason?: string;
  metrics: {
    faceVisible: boolean | null;
    handsVisible: number | null;
    upperBodyVisible: boolean | null;
    trackingLostMs: number;
    lastSampleAtMs: number | null;
    samples: number;
  };
  warning: "framing" | "tracking" | "none";
}

interface Monitor {
  subscribe(cb: (snapshot: QualitySnapshot) => void): () => void;
  dispose(): void;
  snapshot(): QualitySnapshot;
}

export function useQualityMonitor(videoRef: React.RefObject<HTMLVideoElement | null>, enabled: boolean): QualitySnapshot {
  const [state, setState] = useState<QualitySnapshot>({
    status: enabled ? "loading" : "idle",
    metrics: { faceVisible: null, handsVisible: null, upperBodyVisible: null, trackingLostMs: 0, lastSampleAtMs: null, samples: 0 },
    warning: "none",
  });
  const monitorRef = useRef<Monitor | null>(null);

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    if (!enabled) {
      monitorRef.current?.dispose();
      monitorRef.current = null;
      setState((current) => ({ ...current, status: "idle" }));
      return () => undefined;
    }
    void (async () => {
      try {
        const module = (await import("../recording/quality")) as unknown as {
          createQualityMonitor?: (options: { video: HTMLVideoElement; sampleIntervalMs?: number }) => Monitor;
        };
        const video = videoRef.current;
        if (disposed || !video || !module.createQualityMonitor) {
          if (!disposed) setState((c) => ({ ...c, status: "unavailable", reason: "quality module not available" }));
          return;
        }
        const monitor = module.createQualityMonitor({ video, sampleIntervalMs: 2000 });
        monitorRef.current = monitor;
        unsubscribe = monitor.subscribe((next) => {
          if (!disposed) setState(next);
        });
        setState(monitor.snapshot());
      } catch {
        if (!disposed) {
          setState((current) => ({ ...current, status: "unavailable", reason: "landmark checks unavailable" }));
        }
      }
    })();
    return () => {
      disposed = true;
      unsubscribe?.();
      monitorRef.current?.dispose();
      monitorRef.current = null;
    };
    // The video element is stable; re-arming is driven by `enabled`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  return state;
}

/** Frame-luminance sampling for the lighting item. Deliberately tiny (24x18). */
export function useLightingCheck(videoRef: React.RefObject<HTMLVideoElement | null>, enabled: boolean): "pending" | "ok" | "low" | "unavailable" {
  const [state, setState] = useState<"pending" | "ok" | "low" | "unavailable">("pending");
  useEffect(() => {
    if (!enabled) return () => undefined;
    let disposed = false;
    let timer = 0;
    const canvas = document.createElement("canvas");
    canvas.width = 24;
    canvas.height = 18;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const sample = () => {
      const video = videoRef.current;
      if (disposed || !ctx || !video || video.videoWidth === 0) return;
      try {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
        let sum = 0;
        const count = data.length / 4;
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i] ?? 0;
          const g = data[i + 1] ?? 0;
          const b = data[i + 2] ?? 0;
          sum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
        }
        const mean = sum / count;
        // Adequate when the frame is neither too dark nor blown out.
        setState(mean >= 55 && mean <= 235 ? "ok" : "low");
      } catch {
        setState("unavailable");
      }
    };
    timer = window.setInterval(sample, 2000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);
  return state;
}

type ItemState = "pass" | "pending" | "warn" | "off";

const MARK: Record<ItemState, string> = { pass: "✓", pending: "○", warn: "⚠", off: "–" };

function Item({ state, ne, en }: { state: ItemState; ne: string; en: string }) {
  return (
    <div className={`quality-item quality-${state}`}>
      <span className="quality-mark" aria-hidden="true">
        {MARK[state]}
      </span>
      <span className="quality-text">
        <span lang="ne">{ne}</span>
        <span className="quality-en">{en}</span>
      </span>
    </div>
  );
}

export function QualityChecklist({
  snapshot,
  videoRef,
  lighting,
  advisory,
  storage,
}: {
  snapshot: QualitySnapshot;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  lighting: "pending" | "ok" | "low" | "unavailable";
  /** Stabilised advisory from the start gate; defaults to the live warning. */
  advisory?: QualityWarning;
  /** Omitted when the backend health is not known to this screen. */
  storage?: StorageReadiness;
}) {
  const face: ItemState =
    snapshot.status === "running" ? (snapshot.metrics.faceVisible === true ? "pass" : snapshot.metrics.faceVisible === false ? "warn" : "pending") : "off";
  // One visible hand is a pass: one-handed signs are valid. Zero is a warning,
  // never a Start blocker.
  const hands: ItemState =
    snapshot.status === "running"
      ? snapshot.metrics.handsVisible !== null && snapshot.metrics.handsVisible >= 1
        ? "pass"
        : snapshot.metrics.handsVisible === 0
          ? "warn"
          : "pending"
      : "off";
  const upper: ItemState =
    snapshot.status === "running"
      ? snapshot.metrics.upperBodyVisible === true
        ? "pass"
        : snapshot.metrics.upperBodyVisible === false
          ? "warn"
          : "pending"
      : "off";
  const camera: ItemState = snapshot.status === "running" && (videoRef.current?.videoWidth ?? 0) > 0 ? "pass" : snapshot.status === "unavailable" ? "off" : "pending";
  const storageState: ItemState =
    storage === undefined ? "off" : storage === "ready" ? "pass" : storage === "blocked" ? "warn" : "pending";
  const liveAdvisory = advisory ?? snapshot.warning;

  const handsHint: Record<number, string> = {
    0: "दुवै हात फ्रेमभित्र देखाउनुहोस् / Show both hands in the frame",
    1: "एक हात भएको संकेत पनि ठीक छ / One-handed signs are fine",
  };

  return (
    <div className="quality-checklist" role="status" aria-live="polite">
      <h3 lang="ne">क्यामेरा जाँच</h3>
      {snapshot.status === "unavailable" || snapshot.status === "idle" ? (
        <p className="quality-unavailable">
          <span lang="ne">स्वचालित गुणस्तर जाँच उपलब्ध छैन — जारी राख्न सकिन्छ।</span>
          <span className="quality-en">Automatic quality checks are unavailable; you may continue.</span>
        </p>
      ) : null}
      <Item state={camera} ne="क्यामेरा तयार छ" en="Camera ready" />
      <Item
        state={face}
        ne={face === "warn" ? "अनुहार देखिएको छैन" : "अनुहार देखिएको छ"}
        en={face === "warn" ? "Face not visible" : "Face visible"}
      />
      <Item state={hands} ne="हात देखिएका छन्" en="Hands visible" />
      <Item
        state={upper}
        ne={upper === "warn" ? "माथिल्लो शरीर देखिएको छैन" : "माथिल्लो शरीर देखिएको छ"}
        en={upper === "warn" ? "Upper body not visible" : "Upper body visible"}
      />
      <Item
        state={lighting === "ok" ? "pass" : lighting === "low" ? "warn" : lighting === "pending" ? "pending" : "off"}
        ne="प्रकाश पर्याप्त छ"
        en="Lighting adequate"
      />
      {storage !== undefined ? (
        <Item
          state={storageState}
          ne={
            storage === "blocked"
              ? "भण्डारणमा लेख्न सकिँदैन"
              : storage === "ready"
                ? "भण्डारण तयार छ"
                : "भण्डारण जाँच हुँदैछ"
          }
          en={storage === "blocked" ? "Storage not writable" : storage === "ready" ? "Storage writable" : "Checking storage"}
        />
      ) : null}
      {hands !== "off" && snapshot.metrics.handsVisible !== null && snapshot.metrics.handsVisible < 2 ? (
        <p className="quality-hint" lang="en">
          {handsHint[snapshot.metrics.handsVisible]}
        </p>
      ) : null}
      {storage === "blocked" ? (
        <p className="quality-hint" lang="ne">
          भण्डारणमा लेख्न सकिँदैन — व्यवस्थापकलाई भन्नुहोस् / Storage is not writable — ask the administrator
        </p>
      ) : null}
      {liveAdvisory === "tracking" ? (
        <p className="quality-hint" lang="ne">
          क्यामेराले तपाईंलाई भेट्न छाड्यो — ढाँचामा फर्कनुहोस् / Camera lost track of you — return to the frame
        </p>
      ) : null}
    </div>
  );
}

/** Compact warning-only line used while recording (not the full checklist). */
export function QualityWarningLine({ snapshot }: { snapshot: QualitySnapshot }) {
  // During recording, brief hand loss, one-handed signs and reaching for Next
  // are expected. Only sustained tracking loss is actionable here; framing is
  // verified once during camera preparation.
  if (snapshot.status === "running" && snapshot.warning === "framing") {
    return null;
  }
  if (snapshot.status === "running" && snapshot.warning === "tracking") {
    return (
      <div className="quality-card quality-warn" role="status">
        <span lang="ne">ट्र्याकिङ गुम्यो — ढाँचामा फर्कनुहोस्</span>
        <span className="quality-en">Tracking lost — return to the frame</span>
      </div>
    );
  }
  return null;
}

export type { QualitySnapshot as default };
