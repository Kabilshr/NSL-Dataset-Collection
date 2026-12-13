import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Button } from "./ui/button";

export type PreviewMode = "edited" | "proposal" | "full";
export interface SourcePreviewProps {
  src: string;
  sampleId?: string | null;
  startMs: number | null;
  endMs: number | null;
  autoStartMs?: number | null;
  autoEndMs?: number | null;
  onPlayheadChange?: (sourceMs: number) => void;
  onPlayingChange?: (playing: boolean) => void;
  /** Compatibility request for sample selection; timeline gestures use seekTo. */
  seekRequestMs?: number | null;
}
export interface SourcePreviewHandle {
  togglePlay(): void;
  seekTo(ms: number): void;
  positionMs(): number;
  toggleLoop(): void;
  getLoop(): boolean;
  beginScrub(kind: "trim" | "playhead"): void;
  endScrub(): void;
  playEdited(): void;
}
type Status = "loading" | "ready" | "unavailable" | "decode-error" | "unsupported";
const SPEEDS = [0.25, 0.5, 1, 1.5, 2];
function fmt(ms: number) {
  const tenths = Math.round(Math.max(0, Number.isFinite(ms) ? ms : 0) / 100);
  const hours = Math.floor(tenths / 36_000);
  const minutes = Math.floor(tenths / 600) % 60;
  const seconds = Math.floor(tenths / 10) % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${tenths % 10}`;
}

/** One range-streamed immutable source. No clip assets or whole-file buffering. */
export const SourcePreview = forwardRef<SourcePreviewHandle, SourcePreviewProps>(function SourcePreview(props, ref) {
  const { src, sampleId, startMs, endMs, autoStartMs, autoEndMs, seekRequestMs } = props;
  const videoRef = useRef<HTMLVideoElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const [mode, setMode] = useState<PreviewMode>("edited");
  const [loop, setLoop] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [status, setStatus] = useState<Status>("loading");
  const [playing, setPlaying] = useState(false);
  const [, setDurationMs] = useState(0);
  const [positionMs, setPositionMs] = useState(0);
  const [inspection, setInspection] = useState(false);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const loopRef = useRef(loop);
  loopRef.current = loop;
  const inspectionRef = useRef(false);
  const generation = useRef(0);
  const playAction = useRef(0);
  const wantsPlayback = useRef(false);
  const loopRestart = useRef(false);
  const pending = useRef<number | null>(null);
  const seekFrame = useRef<number | null>(null);
  const resumePending = useRef(false);
  const gesture = useRef<{ kind: "trim" | "playhead"; resume: boolean; action: number } | null>(null);

  const proposalAvailable = autoStartMs != null && autoEndMs != null && autoEndMs > autoStartMs;
  const effectiveMode = mode === "proposal" && !proposalAvailable ? "edited" : mode;
  function scope(selected = modeRef.current) {
    const p = latest.current;
    const video = videoRef.current;
    const duration = video && Number.isFinite(video.duration) ? video.duration * 1000 : 0;
    if (selected === "full") return { start: 0, end: duration };
    if (selected === "proposal" && p.autoStartMs != null && p.autoEndMs != null && p.autoEndMs > p.autoStartMs) {
      return { start: p.autoStartMs, end: p.autoEndMs };
    }
    return p.startMs != null && p.endMs != null && p.endMs > p.startMs
      ? { start: p.startMs, end: p.endMs } : { start: 0, end: duration };
  }
  const interval = scope(effectiveMode);
  function inspect(value: boolean) {
    inspectionRef.current = value;
    setInspection(value);
  }
  function publishPosition() {
    // The editor already displays the latest requested scrub position. An
    // earlier native seek completing must not pull that playhead backward.
    if (pending.current != null) return;
    const ms = (videoRef.current?.currentTime ?? 0) * 1000;
    setPositionMs(Math.round(ms / 100) * 100);
    latest.current.onPlayheadChange?.(ms);
  }
  function nativePlay() {
    const video = videoRef.current;
    if (!video) return;
    const gen = generation.current;
    const action = playAction.current;
    wantsPlayback.current = true;
    void video.play().catch(() => {
      if (gen !== generation.current || action !== playAction.current) return;
      wantsPlayback.current = false;
      loopRestart.current = false;
      playingChanged(false);
      setStatus("unsupported");
    });
  }
  function resumeIfSettled() {
    const video = videoRef.current;
    if (!video || !resumePending.current || gesture.current || pending.current != null || video.seeking) return;
    resumePending.current = false;
    if (!inspectionRef.current) nativePlay();
  }
  function flushSeek() {
    const video = videoRef.current;
    if (!video || video.readyState < 1 || video.seeking || pending.current == null) return;
    const duration = Number.isFinite(video.duration) ? video.duration * 1000 : Infinity;
    const target = Math.max(0, Math.min(duration, pending.current));
    pending.current = null;
    try {
      if (Math.abs(video.currentTime * 1000 - target) > 0.01) video.currentTime = target / 1000;
      publishPosition();
      resumeIfSettled();
    } catch {
      resumePending.current = false;
      setStatus("decode-error");
    }
  }
  function scheduleSeek() {
    if (seekFrame.current != null) return;
    const gen = generation.current;
    seekFrame.current = window.requestAnimationFrame(() => {
      if (gen !== generation.current) return;
      seekFrame.current = null;
      flushSeek();
    });
  }
  function stopPlayback() {
    playAction.current++;
    wantsPlayback.current = false;
    resumePending.current = false;
    if (loopRestart.current) {
      loopRestart.current = false;
      pending.current = null;
      playingChanged(false);
    }
    videoRef.current?.pause();
  }
  function setLoopEnabled(enabled: boolean) {
    loopRef.current = enabled;
    setLoop(enabled);
    if (!enabled && loopRestart.current) stopPlayback();
  }
  function seekTo(ms: number) {
    if (!Number.isFinite(ms)) return;
    const { start, end } = scope();
    const outside = modeRef.current !== "full" && (ms < start || (end > 0 && ms >= end));
    inspect(outside);
    if (outside && !gesture.current) stopPlayback();
    pending.current = ms;
    scheduleSeek();
  }
  function syncMetadata() {
    const video = videoRef.current;
    if (!video || video.readyState < 1) return;
    setDurationMs(Number.isFinite(video.duration) ? video.duration * 1000 : 0);
    setStatus("ready");
    scheduleSeek();
  }
  function playScope(selected = modeRef.current) {
    playAction.current++;
    wantsPlayback.current = true;
    resumePending.current = false;
    modeRef.current = selected;
    setMode(selected);
    const video = videoRef.current;
    if (!video) return;
    const { start, end } = scope(selected);
    const now = pending.current ?? video.currentTime * 1000;
    const restart = inspectionRef.current || now < start || (end > 0 && now >= end - 20);
    inspect(false);
    if (restart || pending.current != null || video.seeking) {
      if (restart) pending.current = start;
      resumePending.current = true;
      scheduleSeek();
    } else {
      nativePlay();
    }
  }
  function togglePlay() {
    const video = videoRef.current;
    if (!video) return;
    if (!video.paused || wantsPlayback.current) stopPlayback();
    else playScope();
  }
  function beginScrub(kind: "trim" | "playhead") {
    if (gesture.current) return;
    const resume = wantsPlayback.current || videoRef.current?.paused === false;
    stopPlayback();
    gesture.current = { kind, resume, action: playAction.current };
  }
  function endScrub() {
    const current = gesture.current;
    gesture.current = null;
    if (current?.kind === "playhead" && current.resume && current.action === playAction.current && !inspectionRef.current) {
      resumePending.current = true;
    }
    resumeIfSettled();
  }
  const operations = useRef({ seekTo, togglePlay, beginScrub, endScrub, playScope, setLoopEnabled });
  operations.current = { seekTo, togglePlay, beginScrub, endScrub, playScope, setLoopEnabled };
  useImperativeHandle(ref, () => ({
    togglePlay: () => operations.current.togglePlay(),
    seekTo: (ms) => operations.current.seekTo(ms),
    positionMs: () => (videoRef.current?.currentTime ?? 0) * 1000,
    toggleLoop: () => operations.current.setLoopEnabled(!loopRef.current),
    getLoop: () => loopRef.current,
    beginScrub: (kind) => operations.current.beginScrub(kind),
    endScrub: () => operations.current.endScrub(),
    playEdited: () => operations.current.playScope("edited"),
  }), []);

  // A source replacement owns a fresh generation. Draft changes never seek.
  useEffect(() => {
    generation.current++;
    playAction.current++;
    wantsPlayback.current = false;
    loopRestart.current = false;
    if (seekFrame.current != null) window.cancelAnimationFrame(seekFrame.current);
    seekFrame.current = null;
    pending.current = latest.current.seekRequestMs ?? scope().start;
    gesture.current = null;
    resumePending.current = false;
    inspect(false);
    videoRef.current?.pause();
    setPlaying(false);
    setStatus("loading");
    syncMetadata();
    return () => {
      generation.current++;
      if (seekFrame.current != null) window.cancelAnimationFrame(seekFrame.current);
      seekFrame.current = null;
    };
  }, [src]);

  useEffect(() => {
    // Selecting an inactive clip during press-drag is part of that trim,
    // not a separate navigation request. Its imperative boundary seek owns
    // the target; do not replace it with the newly selected interval start.
    if (gesture.current?.kind === "trim" || latest.current.seekRequestMs === null) return;
    operations.current.seekTo(latest.current.seekRequestMs ?? scope().start);
  }, [sampleId]);
  useEffect(() => {
    if (seekRequestMs != null) operations.current.seekTo(seekRequestMs);
  }, [seekRequestMs]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || status !== "ready" || !playing) return;
    const gen = generation.current;
    let frame = 0;
    let stopped = false;
    const hasVideoFrames = typeof video.requestVideoFrameCallback === "function";
    const tick = () => {
      if (stopped || gen !== generation.current) return;
      if (!video.paused && !video.seeking && pending.current == null && !gesture.current && !inspectionRef.current) {
        const { start, end } = scope();
        if (modeRef.current !== "full" && end > 0 && video.currentTime * 1000 >= end - 20) {
          if (loopRef.current) {
            pending.current = start;
            flushSeek();
          } else {
            stopPlayback();
            pending.current = end;
            flushSeek();
          }
        } else publishPosition();
      }
      frame = hasVideoFrames ? video.requestVideoFrameCallback(tick) : window.requestAnimationFrame(tick);
    };
    frame = hasVideoFrames ? video.requestVideoFrameCallback(tick) : window.requestAnimationFrame(tick);
    return () => {
      stopped = true;
      if (hasVideoFrames) video.cancelVideoFrameCallback(frame);
      else window.cancelAnimationFrame(frame);
    };
  }, [src, status, playing]);

  useEffect(() => { if (videoRef.current) videoRef.current.playbackRate = speed; }, [speed]);
  useEffect(() => {
    const video = videoRef.current;
    return () => {
      video?.pause();
      video?.removeAttribute("src");
      video?.load();
    };
  }, []);
  function playingChanged(value: boolean) {
    setPlaying(value);
    latest.current.onPlayingChange?.(value);
  }
  function selectMode(value: PreviewMode) {
    modeRef.current = value;
    setMode(value);
    inspect(false);
    if (value !== "full") seekTo(scope(value).start);
  }
  function canRestartAtEnd(video: HTMLVideoElement) {
    return video.ended && wantsPlayback.current && loopRef.current && !inspectionRef.current && !gesture.current;
  }
  const usable = status === "ready" || status === "unsupported";
  return (
    <div className="stack source-preview">
      <video ref={videoRef} className="video" preload="metadata" playsInline src={src}
        aria-label="Source recording preview"
        onLoadedMetadata={syncMetadata} onLoadedData={syncMetadata}
        onError={() => {
          playAction.current++;
          resumePending.current = false;
          wantsPlayback.current = false;
          loopRestart.current = false;
          playingChanged(false);
          setStatus("unavailable");
        }}
        onSeeked={(event) => {
          if (event.currentTarget.seeking) return;
          publishPosition();
          setStatus("ready");
          if (pending.current != null) scheduleSeek();
          else resumeIfSettled();
        }}
        onPlay={(event) => {
          if (event.currentTarget.paused) return;
          wantsPlayback.current = true;
          loopRestart.current = false;
          setStatus("ready");
          playingChanged(true);
        }}
        onPause={(event) => {
          if (!event.currentTarget.paused || canRestartAtEnd(event.currentTarget)) return;
          if (!resumePending.current) wantsPlayback.current = false;
          playingChanged(false);
        }}
        onEnded={(event) => {
          if (!event.currentTarget.ended || loopRestart.current) return;
          if (canRestartAtEnd(event.currentTarget)) {
            loopRestart.current = true;
            pending.current = scope().start;
            resumePending.current = true;
            scheduleSeek();
          } else {
            wantsPlayback.current = false;
            playingChanged(false);
            if (pending.current != null || gesture.current || inspectionRef.current) return;
            const { end } = scope();
            if (modeRef.current !== "full" && end > 0 && end < event.currentTarget.currentTime * 1000) {
              pending.current = end;
              scheduleSeek();
            } else {
              publishPosition();
            }
          }
        }}
        onRateChange={(event) => setSpeed(event.currentTarget.playbackRate)}
      />
      <div className="row wrap source-preview-modes" role="group" aria-label="Preview mode">
        {(["edited", "proposal", "full"] as PreviewMode[]).map((value) => (
           <Button key={value} size="sm" variant={effectiveMode === value ? "primary" : "ghost"} aria-pressed={effectiveMode === value}
            disabled={value === "proposal" && !proposalAvailable}
            title={value === "proposal" && !proposalAvailable ? "No automatic proposal stored for this sample" : undefined}
            onClick={() => selectMode(value)}>
            {value === "edited" ? "Edited interval" : value === "proposal" ? "Original proposal" : "Full source"}
          </Button>
        ))}
      </div>
      <div className="row wrap playback-toolbar source-preview-controls" role="toolbar" aria-label="Playback">
        <Button size="sm" className="source-preview-play" onClick={togglePlay} disabled={!usable}>{playing ? "Pause" : "Play"}</Button>
        <Button size="sm" variant="ghost" onClick={() => seekTo(interval.start)} disabled={!usable}>⟵ Start</Button>
        <Button size="sm" variant="ghost" onClick={() => seekTo(Math.max(interval.start, interval.end - 40))} disabled={!usable}>End ⟶</Button>
        <label className="source-preview-loop"><input type="checkbox" checked={loop} onChange={(event) => setLoopEnabled(event.target.checked)} /> Loop</label>
        <select value={speed} onChange={(event) => setSpeed(Number(event.target.value))} aria-label="Playback speed">
          {SPEEDS.map((value) => <option key={value} value={value}>{value}x</option>)}
        </select>
        <span className="hint mono source-preview-time" aria-label="Playback position">
          {fmt(positionMs)} / {fmt(interval.end)} · interval {fmt(interval.end - interval.start)}
        </span>
      </div>
      <p className="source-preview-inspection" role="status">
        {inspection ? `Inspecting source · Play resumes ${effectiveMode === "proposal" ? "original proposal" : "edited interval"}` : ""}
      </p>
      {status === "loading" ? <p className="hint" role="status">Loading source recording…</p> : null}
      {status === "unavailable" ? <p className="banner banner-error" role="alert">Source recording is unavailable. Check the recording’s storage location.</p> : null}
      {status === "decode-error" ? <p className="banner banner-error" role="alert">The browser could not decode this recording format.</p> : null}
      {status === "unsupported" ? <p className="banner banner-error" role="alert">Playback was blocked by the browser. Press Play to retry.</p> : null}
    </div>
  );
});
