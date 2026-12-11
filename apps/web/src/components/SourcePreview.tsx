import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Button } from "./ui/button";

export type PreviewMode = "edited" | "proposal" | "full";

export interface SourcePreviewProps {
  src: string;
  /** Current (edited) interval, source-relative ms. */
  startMs: number | null;
  endMs: number | null;
  /** Automatic proposal interval, source-relative ms. */
  autoStartMs?: number | null;
  autoEndMs?: number | null;
  /** Label shown above the player. */
  title?: string;
  onPlayheadChange?: (sourceMs: number) => void;
  /** External seek request (source-relative ms) — used by the timeline playhead. */
  seekRequestMs?: number | null;
  /** Controlled loop toggle (still defaults to true internally). */
  loop?: boolean;
  onLoopChange?: (loop: boolean) => void;
  /** 'full' mode hides interval clamping; exposed for the workspace. */
  initialMode?: PreviewMode;
}

export interface SourcePreviewHandle {
  togglePlay(): void;
  seekTo(ms: number): void;
  positionMs(): number;
  toggleLoop(): void;
  getLoop(): boolean;
}

type Status = "loading" | "ready" | "seeking" | "unavailable" | "decode-error" | "unsupported";

const SPEEDS = [0.25, 0.5, 1, 1.5, 2];

function fmt(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0:00.0";
  const total = ms / 1000;
  const m = Math.floor(total / 60);
  const s = total - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

/** Browser-native, range-streamed preview of the immutable source recording.
 *  There is exactly one <video> element; switching samples only moves the
 *  permitted interval. No clip assets, no FFmpeg, no full-file JS buffering. */
export const SourcePreview = forwardRef<SourcePreviewHandle, SourcePreviewProps>(function SourcePreview(
  { src, startMs, endMs, autoStartMs, autoEndMs, title, onPlayheadChange, seekRequestMs, loop: loopProp, onLoopChange, initialMode }: SourcePreviewProps,
  ref,
) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const generationRef = useRef(0);
  const [mode, setMode] = useState<PreviewMode>(initialMode ?? "edited");
  const [loopState, setLoopState] = useState(true);
  const loop = loopProp ?? loopState;
  const setLoop = (next: boolean) => { setLoopState(next); onLoopChange?.(next); };
  const [speed, setSpeed] = useState(1);
  const [status, setStatus] = useState<Status>("loading");
  const [playing, setPlaying] = useState(false);
  const [durationMs, setDurationMs] = useState(0);
  const [positionMs, setPositionMs] = useState(0);

  const proposalAvailable = autoStartMs != null && autoEndMs != null && autoEndMs > autoStartMs;
  const effectiveMode: PreviewMode = mode === "proposal" && !proposalAvailable ? "edited" : mode;

  const interval = (() => {
    if (effectiveMode === "full") return { start: 0, end: durationMs };
    if (effectiveMode === "proposal" && proposalAvailable) {
      return { start: autoStartMs!, end: autoEndMs! };
    }
    if (startMs != null && endMs != null && endMs > startMs) return { start: startMs, end: endMs };
    return { start: 0, end: durationMs };
  })();
  const intervalRef = useRef(interval);
  intervalRef.current = interval;

  const cancelFrame = useCallback(() => {
    const video = videoRef.current as (HTMLVideoElement & {
      cancelVideoFrameCallback?: (handle: number) => void;
    }) | null;
    if (rafRef.current != null) {
      if (video && typeof video.cancelVideoFrameCallback === "function") {
        video.cancelVideoFrameCallback(rafRef.current);
      } else {
        window.cancelAnimationFrame(rafRef.current);
      }
      rafRef.current = null;
    }
  }, []);

  const seekTo = useCallback((ms: number) => {
    const video = videoRef.current;
    if (!video) return;
    const target = Math.max(0, ms / 1000);
    try {
      if (video.currentTime !== target) video.currentTime = target;
    } catch {
      setStatus("decode-error");
      return;
    }
    // Seeking never disables the controls: a missed `seeked` event would
    // otherwise strand the toolbar in a "seeking" state.
    setStatus("ready");
    setPositionMs(video.currentTime * 1000);
  }, []);

  // Interval enforcement via rVFC (fallback: timeupdate), cancelled on change/unmount.
  useEffect(() => {
    const video = videoRef.current as (HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    }) | null;
    if (!video || status !== "ready") return () => undefined;
    const gen = ++generationRef.current;
    cancelFrame();

    const enforce = () => {
      if (generationRef.current !== gen) return;
      const { end } = intervalRef.current;
      const nowMs = video.currentTime * 1000;
      setPositionMs(nowMs);
      onPlayheadChange?.(nowMs);
      if (end > 0 && nowMs >= end - 20) {
        if (loop) {
          video.currentTime = intervalRef.current.start / 1000;
        } else {
          video.pause();
          video.currentTime = end / 1000;
          setPlaying(false);
        }
      }
      schedule();
    };
    const schedule = () => {
      if (generationRef.current !== gen) return;
      if (typeof video.requestVideoFrameCallback === "function") {
        rafRef.current = video.requestVideoFrameCallback(() => enforce());
      } else {
        rafRef.current = window.requestAnimationFrame(() => enforce());
      }
    };
    schedule();
    return () => {
      generationRef.current++;
      cancelFrame();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, loop, effectiveMode, startMs, endMs, autoStartMs, autoEndMs, durationMs]);

  // Sample / interval switch: seek to the new start on the SAME element.
  useEffect(() => {
    if (seekRequestMs == null) return;
    if (status === "loading" || status === "unavailable") return;
    seekTo(seekRequestMs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seekRequestMs]);

  useImperativeHandle(ref, () => ({
    togglePlay: () => void togglePlay(),
    seekTo: (ms: number) => seekTo(ms),
    positionMs: () => (videoRef.current ? videoRef.current.currentTime * 1000 : 0),
    toggleLoop: () => setLoop(!loop),
    getLoop: () => loop,
  }), [seekTo, loop]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || status === "loading" || status === "unavailable") return;
    const target = effectiveMode === "full" ? video.currentTime * 1000 : interval.start;
    if (effectiveMode !== "full") seekTo(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startMs, endMs, autoStartMs, autoEndMs, effectiveMode]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.playbackRate = speed;
  }, [speed]);

  useEffect(() => {
    return () => {
      generationRef.current++;
      cancelFrame();
      const video = videoRef.current;
      if (video) {
        video.pause();
        video.removeAttribute("src");
        video.load();
      }
    };
  }, [cancelFrame]);

  async function togglePlay() {
    const video = videoRef.current;
    if (!video) return;
    if (!video.paused) {
      video.pause();
      setPlaying(false);
      return;
    }
    const { start, end } = interval;
    const nowMs = video.currentTime * 1000;
    if (nowMs < start || (end > 0 && nowMs >= end - 20)) {
      video.currentTime = start / 1000;
    }
    try {
      await video.play();
      setPlaying(true);
    } catch {
      setStatus("unsupported");
    }
  }

  return (
    <div className="stack" style={{ gap: 8 }}>
      {title ? <strong>{title}</strong> : null}
      <video
        ref={videoRef}
        className="video"
        preload="metadata"
        playsInline
        aria-label="Source recording preview"
        src={src}
        onLoadedMetadata={() => {
          const video = videoRef.current;
          const d = video ? video.duration * 1000 : 0;
          setDurationMs(Number.isFinite(d) ? d : 0);
          setStatus("ready");
          if (interval.start > 0) seekTo(interval.start);
        }}
        onError={() => setStatus("unavailable")}
        onSeeked={(event) => {
          if (!event.currentTarget.seeking) {
            setPositionMs(event.currentTarget.currentTime * 1000);
            setStatus("ready");
          }
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          // The media reached its physical end (possible in Full source mode).
          // Reflect the real element state instead of leaving an optimistic
          // "Pause" label on a stopped video.
          const { start, end } = intervalRef.current;
          if (loop && end > start) {
            seekTo(start);
            void videoRef.current?.play().catch(() => setPlaying(false));
            return;
          }
          setPlaying(false);
          if (end > 0) seekTo(end);
        }}
        onRateChange={(event) => setSpeed(event.currentTarget.playbackRate)}
      />

      <div className="row wrap" role="group" aria-label="Preview mode">
        <span className="hint">Mode</span>
        {(["edited", "proposal", "full"] as PreviewMode[]).map((m) => (
          <Button
            key={m}
            type="button"
            size="sm" variant={effectiveMode === m ? "primary" : "secondary"}
            onClick={() => setMode(m)}
            disabled={m === "proposal" && !proposalAvailable}
            title={m === "proposal" && !proposalAvailable ? "No automatic proposal stored for this sample" : undefined}
          >
            {m === "edited" ? "Edited interval" : m === "proposal" ? "Original proposal" : "Full source"}
          </Button>
        ))}
      </div>

      <div className="row wrap playback-toolbar" role="toolbar" aria-label="Playback">
        <Button type="button"  onClick={() => void togglePlay()} disabled={status !== "ready"}>
          {playing ? "Pause" : "Play"}
        </Button>
        <Button type="button" size="sm" onClick={() => seekTo(interval.start)} disabled={status !== "ready"}>
          ⟵ Start
        </Button>
        <Button type="button" size="sm" onClick={() => seekTo(Math.max(interval.start, interval.end - 40))} disabled={status !== "ready"}>
          End ⟶
        </Button>
        <label className="row" style={{ gap: 6 }}>
          <input type="checkbox" checked={loop} onChange={(e) => setLoop(e.target.checked)} /> Loop
        </label>
        <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="Playback speed">
          {SPEEDS.map((s) => (
            <option key={s} value={s}>
              {s}x
            </option>
          ))}
        </select>
        <span className="hint mono" aria-label="Playback position">
          {fmt(positionMs)} / {fmt(interval.end)} · interval {fmt(interval.end - interval.start)}
          {effectiveMode !== "full" ? ` · from ${fmt(interval.start)}` : ""}
        </span>
      </div>

      {status === "loading" ? <p className="hint">Loading source recording…</p> : null}
      {status === "unavailable" ? (
        <div className="banner banner-error" role="alert">
          <span>Source recording is unavailable for this session. Nothing was generated as a fallback.</span>
        </div>
      ) : null}
      {status === "decode-error" ? (
        <div className="banner banner-error" role="alert">
          <span>The browser could not decode this recording format.</span>
        </div>
      ) : null}
      {status === "unsupported" ? (
        <div className="banner banner-error" role="alert">
          <span>Playback was blocked by the browser. Press Play to retry.</span>
        </div>
      ) : null}
      <p className="hint">
        Playback boundaries are enforced by the browser (±1 frame); exported clips are cut separately with FFmpeg.
      </p>
    </div>
  );
});
