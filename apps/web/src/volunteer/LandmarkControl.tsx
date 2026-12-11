import { useEffect, useId, useRef, useState, type CSSProperties, type RefObject } from "react";
import type { LandmarkOverlaySnapshot, LandmarkOverlayStatus } from "./live-landmarks";
import { buttonClass } from "../components/ui/button";

/**
 * React glue for the optional landmark guide. The heavy module is imported
 * only while the guide is enabled, and the engine is disposed on disable or
 * unmount (models, frame loop and canvas contents).
 */

const IDLE: LandmarkOverlaySnapshot = { status: "idle", frames: 0, lastFrameAtMs: null };

interface OverlayHandle {
  snapshot(): LandmarkOverlaySnapshot;
  subscribe(cb: (snapshot: LandmarkOverlaySnapshot) => void): () => void;
  dispose(): void;
}

export interface LandmarkGuide {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  status: LandmarkOverlayStatus;
  reason?: string;
  frames: number;
}

export function useLandmarkGuide(
  videoRef: RefObject<HTMLVideoElement | null>,
  enabled: boolean,
): LandmarkGuide {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [snapshot, setSnapshot] = useState<LandmarkOverlaySnapshot>(IDLE);

  useEffect(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!enabled || !video || !canvas) {
      setSnapshot(IDLE);
      return () => undefined;
    }

    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    let overlay: OverlayHandle | null = null;
    setSnapshot({ status: "loading", frames: 0, lastFrameAtMs: null });

    void (async () => {
      try {
        const module = await import("./live-landmarks");
        if (disposed) return;
        overlay = module.createLandmarkOverlay({ video, canvas });
        unsubscribe = overlay.subscribe((next) => {
          if (!disposed) setSnapshot(next);
        });
        setSnapshot(overlay.snapshot());
      } catch {
        if (!disposed) {
          setSnapshot({
            status: "unavailable",
            reason: "landmark module unavailable",
            frames: 0,
            lastFrameAtMs: null,
          });
        }
      }
    })();

    return () => {
      disposed = true;
      unsubscribe?.();
      overlay?.dispose();
      overlay = null;
    };
    // The video element is stable; re-arming is driven by `enabled`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  return {
    canvasRef,
    status: snapshot.status,
    ...(snapshot.reason !== undefined ? { reason: snapshot.reason } : {}),
    frames: snapshot.frames,
  };
}

const canvasStyle: CSSProperties = {
  position: "absolute",
  inset: 0,
  width: "100%",
  height: "100%",
  pointerEvents: "none",
};

export function LandmarkCanvas({
  canvasRef,
  enabled,
}: {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  enabled: boolean;
}) {
  return (
    <canvas
      ref={canvasRef}
      className="landmark-overlay"
      data-landmark-overlay="true"
      aria-hidden="true"
      style={{ ...canvasStyle, display: enabled ? "block" : "none" }}
    />
  );
}

const visuallyHidden: CSSProperties = {
  position: "absolute",
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
  border: 0,
};

export function LandmarkToggle({
  enabled,
  onChange,
  status,
  className = buttonClass({ size: "sm" }),
}: {
  enabled: boolean;
  onChange: (enabled: boolean) => void;
  status: LandmarkOverlayStatus;
  className?: string;
}) {
  const noteId = useId();
  const busy = enabled && status === "loading";
  return (
    <>
      <button
        type="button"
        className={className}
        aria-pressed={enabled}
        aria-busy={busy || undefined}
        aria-describedby={noteId}
        title="The outline guide is drawn on this screen only and is never recorded."
        onClick={() => onChange(!enabled)}
      >
        <span lang="ne">रूपरेखा</span> <span className="quality-en">Outline</span>
      </button>
      <span id={noteId} style={visuallyHidden}>
        The outline guide is drawn locally in this browser and is never part of the recording.
      </span>
    </>
  );
}

export function LandmarkStatus({
  status,
  reason,
  enabled,
}: {
  status: LandmarkOverlayStatus;
  reason?: string;
  enabled: boolean;
}) {
  if (!enabled) return null;
  if (status === "loading") {
    return (
      <div className="quality-card" role="status" aria-live="polite">
        <span lang="ne">रूपरेखा लोड हुँदै…</span>
        <span className="quality-en">Loading outline…</span>
      </div>
    );
  }
  if (status === "unavailable") {
    return (
      <div className="quality-card quality-warn" role="status" aria-live="polite" title={reason}>
        <span lang="ne">रूपरेखा उपलब्ध छैन — बिना जारी राख्न सकिन्छ।</span>
        <span className="quality-en">Outline unavailable — you may continue without it.</span>
      </div>
    );
  }
  return null;
}
