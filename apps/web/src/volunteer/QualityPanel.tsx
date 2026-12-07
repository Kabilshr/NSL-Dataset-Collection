import { useEffect, useRef, useState } from "react";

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

const NE_LABEL: Record<NonNullable<QualitySnapshot["warning"]> | "unavailable", string> = {
  framing: "फ्रेमभित्र अनुहार र हात देखिनुहोस्",
  tracking: "क्यामेराले तपाईंलाई भेट्न छाड्यो — ढाँचामा फर्कनुहोस्",
  none: "",
  unavailable: "गुणस्तर जाँच उपलब्ध छैन",
};

const EN_LABEL: Record<NonNullable<QualitySnapshot["warning"]> | "unavailable", string> = {
  framing: "Keep your face and hands inside the frame",
  tracking: "Camera lost track of you — return to the frame",
  none: "",
  unavailable: "Quality checks are unavailable",
};

export function QualityPanel({ snapshot }: { snapshot: QualitySnapshot }) {
  if (snapshot.status === "unavailable" || snapshot.status === "idle") {
    return (
      <div className="quality-card">
        <span>{NE_LABEL.unavailable}</span>
        <span className="hint">{EN_LABEL.unavailable}</span>
      </div>
    );
  }
  const tone = snapshot.warning === "none" ? "" : snapshot.warning === "framing" ? "quality-bad" : "quality-warn";
  return (
    <div className="quality-card" aria-live="polite">
      {snapshot.warning === "none" ? (
        <span>गुणस्तर: ठीक / Quality: OK</span>
      ) : (
        <>
          <span className={tone}>{NE_LABEL[snapshot.warning]}</span>
          <span className={tone}>{EN_LABEL[snapshot.warning]}</span>
        </>
      )}
      <span className="hint">
        {snapshot.metrics.faceVisible === null
          ? "Landmark readings pending"
          : `Face ${snapshot.metrics.faceVisible ? "✓" : "✗"} · Hands ${snapshot.metrics.handsVisible ?? "?"}/2`}
      </span>
    </div>
  );
}
