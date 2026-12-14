import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Button } from "./ui/button";
import {
  createPlaybackDiagnostics,
  playbackDiagnosticsRequested,
  type DiagnosticRuntime,
  type DiagnosticStatus,
  type PlaybackDiagnosticSnapshot,
  type PlaybackDiagnostics,
} from "../lib/playback-diagnostics";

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
  /** Allowlisted backend/served-UI identity; only used with the URL opt-in. */
  diagnosticRuntime?: DiagnosticRuntime | null;
}
export interface SourcePreviewHandle {
  togglePlay(): void;
  seekTo(ms: number): void;
  positionMs(): number;
  toggleLoop(): void;
  getLoop(): boolean;
  beginScrub(kind: "trim" | "playhead", owner?: string | null): void;
  endScrub(cancelled?: boolean, owner?: string | null): void;
  playEdited(): void;
}
type Status = DiagnosticStatus;
const SPEEDS = [0.25, 0.5, 1, 1.5, 2];
// Native currentTime can be quantized (Firefox) and advances before seeked is
// dispatched while playing. This is NOT a decoded-frame/PTS accuracy allowance.
const NATIVE_SEEK_CLOCK_TOLERANCE_MS = 100;
function fmt(ms: number) {
  const tenths = Math.round(Math.max(0, Number.isFinite(ms) ? ms : 0) / 100);
  const hours = Math.floor(tenths / 36_000);
  const minutes = Math.floor(tenths / 600) % 60;
  const seconds = Math.floor(tenths / 10) % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${tenths % 10}`;
}

/** One range-streamed immutable source. No clip assets or whole-file buffering. */
export const SourcePreview = forwardRef<SourcePreviewHandle, SourcePreviewProps>(function SourcePreview(props, ref) {
  const { src, sampleId, startMs, endMs, autoStartMs, autoEndMs, seekRequestMs, diagnosticRuntime } = props;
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
  const playingRef = useRef(false);
  const statusRef = useRef<Status>(status);
  const speedRef = useRef(speed);
  const generation = useRef(0);
  const playAction = useRef(0);
  const wantsPlayback = useRef(false);
  const playSuppressed = useRef(false);
  const sourceIdentity = useRef(src);
  const loopRestart = useRef(false);
  const pending = useRef<number | null>(null);
  const pendingKind = useRef<"manual" | "scope">("scope");
  const inFlight = useRef<number | null>(null);
  const seekOp = useRef(0);
  const inFlightOp = useRef(0);
  const seekMonitor = useRef<number | null>(null);
  const seekStarted = useRef<number | null>(null);
  const seekWrites = useRef(0);
  const seekFrame = useRef<number | null>(null);
  const failedSeek = useRef<number | null>(null);
  const resumePending = useRef(false);
  const gesture = useRef<{
    kind: "trim" | "playhead"; owner: string | null; resume: boolean; action: number;
    origin: number; inspection: boolean; superseded: boolean;
  } | null>(null);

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
  function diagnosticSnapshot(): PlaybackDiagnosticSnapshot {
    const video = videoRef.current;
    const p = latest.current;
    const selectedMode = modeRef.current;
    const proposalReady = p.autoStartMs != null && p.autoEndMs != null && p.autoEndMs > p.autoStartMs;
    const { start, end } = scope(selectedMode);
    const durationMs = video && Number.isFinite(video.duration) ? video.duration * 1000 : null;
    return {
      mode: selectedMode,
      effectiveMode: selectedMode === "proposal" && !proposalReady ? "edited" : selectedMode,
      bounds: [start, end === 0 && durationMs === null ? null : end],
      proposal: [p.autoStartMs ?? null, p.autoEndMs ?? null],
      loop: loopRef.current,
      speed: speedRef.current,
      nativeMs: video && Number.isFinite(video.currentTime) ? video.currentTime * 1000 : null,
      durationMs,
      paused: video ? video.paused : null,
      seeking: video ? video.seeking : null,
      ended: video ? video.ended : null,
      readyState: video ? video.readyState : null,
      networkState: video ? video.networkState : null,
      rate: video && Number.isFinite(video.playbackRate) ? video.playbackRate : null,
      errorCode: typeof video?.error?.code === "number" ? video.error.code : null,
      wantsPlay: wantsPlayback.current,
      suppressed: playSuppressed.current,
      resumePending: resumePending.current,
      inspection: inspectionRef.current,
      status: statusRef.current,
      gesture: gesture.current?.kind ?? null,
      pendingMs: pending.current,
      pendingKind: pending.current == null ? null : pendingKind.current,
      inFlightMs: inFlight.current,
      seekWrites: seekWrites.current,
      playAction: playAction.current,
      generation: generation.current,
      frameClock: typeof video?.requestVideoFrameCallback === "function" ? "rvfc" : "none",
    };
  }
  const diagnosticsRef = useRef<PlaybackDiagnostics | null>(null);
  if (diagnosticsRef.current === null) {
    diagnosticsRef.current = createPlaybackDiagnostics({
      enabled: playbackDiagnosticsRequested(),
      runtime: diagnosticRuntime ?? null,
      describe: diagnosticSnapshot,
    });
  }
  const diag = diagnosticsRef.current;
  function updateStatus(next: Status) {
    if (statusRef.current !== next) {
      statusRef.current = next;
      diag.event("transition", "status");
    }
    setStatus(next);
  }
  function inspect(value: boolean) {
    const changed = inspectionRef.current !== value;
    inspectionRef.current = value;
    if (changed) diag.event("transition", "inspection");
    setInspection(value);
  }
  function outsideScope(ms: number) {
    const { start, end } = scope();
    return modeRef.current !== "full" && (ms < start || (end > 0 && ms >= end));
  }
  function publishPosition() {
    // The editor already displays the latest requested scrub position. An
    // earlier native seek completing must not pull that playhead backward.
    if (pending.current != null || videoRef.current?.seeking) return;
    const ms = (videoRef.current?.currentTime ?? 0) * 1000;
    // Keep native precision; formatting happens once at display so elapsed
    // within an interval is not distorted by source-time rounding.
    setPositionMs(ms);
    latest.current.onPlayheadChange?.(ms);
  }
  function nativePlay() {
    const video = videoRef.current;
    if (!video) return;
    diag.event("intent", "native-play", { op: diag.nextOperation() });
    const gen = generation.current;
    const action = playAction.current;
    wantsPlayback.current = true;
    playSuppressed.current = false;
    void video.play().catch(() => {
      if (gen !== generation.current || action !== playAction.current) return;
      wantsPlayback.current = false;
      loopRestart.current = false;
      playingChanged(false);
      updateStatus("unsupported");
    });
  }
  function resumeIfSettled() {
    const video = videoRef.current;
    if (!video || !resumePending.current || gesture.current || pending.current != null || video.seeking) return;
    resumePending.current = false;
    if (inspectionRef.current) {
      // The pending scope no longer covers the request. Play must start from
      // the current effective interval on the next click, not consume a stale
      // playback intent and require a second click.
      wantsPlayback.current = false;
      return;
    }
    diag.event("transition", "resume");
    nativePlay();
  }
  function clearSeekMonitor() {
    if (seekMonitor.current != null) window.clearTimeout(seekMonitor.current);
    seekMonitor.current = null;
    seekStarted.current = null;
    seekWrites.current = 0;
  }
  function queueSeek(ms: number, kind: "manual" | "scope" = "scope") {
    const op = diag.nextOperation();
    pending.current = ms;
    pendingKind.current = kind;
    seekOp.current = op;
    clearSeekMonitor();
    diag.event("seek", "queued", { op, targetMs: ms });
    scheduleSeek();
  }
  function monitorSeek() {
    if (seekMonitor.current != null || pending.current == null) return;
    const gen = generation.current;
    seekStarted.current ??= performance.now();
    seekMonitor.current = window.setTimeout(() => {
      seekMonitor.current = null;
      if (gen !== generation.current || pending.current == null) return;
      if (performance.now() - seekStarted.current! >= 5000) {
        const target = pending.current;
        failedSeek.current = target;
        pending.current = null;
        inFlight.current = null;
        clearSeekMonitor();
        stopPlayback();
        updateStatus("seek-timeout");
        diag.event("seek", "timeout", { op: seekOp.current, targetMs: target });
        return;
      }
      operations.current.flushSeek();
      monitorSeek();
    }, 100);
  }
  function settleSeek() {
    const video = videoRef.current;
    if (!video || video.seeking || pending.current == null) return false;
    const duration = Number.isFinite(video.duration) ? video.duration * 1000 : Infinity;
    const target = Math.max(0, Math.min(duration, pending.current));
    // Native seeking=false alone does not identify which request completed.
    if (inFlight.current != null && inFlight.current !== target) return false;
    const tolerance = inFlight.current === target
      ? NATIVE_SEEK_CLOCK_TOLERANCE_MS * Math.max(1, video.playbackRate) : 1;
    if (Math.abs(video.currentTime * 1000 - target) > tolerance) return false;
    const settledOp = inFlight.current === target ? inFlightOp.current : seekOp.current;
    pending.current = null;
    inFlight.current = null;
    diag.event("seek", "settled", { op: settledOp, targetMs: target });
    clearSeekMonitor();
    failedSeek.current = null;
    publishPosition();
    resumeIfSettled();
    return true;
  }
  function flushSeek() {
    const video = videoRef.current;
    if (!video || video.readyState < 1 || pending.current == null) return;
    if (video.seeking) { monitorSeek(); return; }
    if (settleSeek()) return;
    const duration = Number.isFinite(video.duration) ? video.duration * 1000 : Infinity;
    const target = Math.max(0, Math.min(duration, pending.current));
    if (inFlight.current === target || seekWrites.current >= 3) { monitorSeek(); return; }
    try {
      inFlight.current = target;
      inFlightOp.current = seekOp.current;
      seekWrites.current++;
      video.currentTime = target / 1000;
      // Assignment is a request, not evidence of a decoded/settled target.
      diag.event("seek", "issued", { op: inFlightOp.current, targetMs: target });
      monitorSeek();
    } catch {
      pending.current = null;
      inFlight.current = null;
      clearSeekMonitor();
      stopPlayback();
      updateStatus("decode-error");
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
    diag.event("intent", "stop", { op: diag.nextOperation() });
    playAction.current++;
    wantsPlayback.current = false;
    playSuppressed.current = true;
    resumePending.current = false;
    if (loopRestart.current) {
      loopRestart.current = false;
      pending.current = null;
      inFlight.current = null;
      clearSeekMonitor();
      playingChanged(false);
    }
    videoRef.current?.pause();
  }
  function setLoopEnabled(enabled: boolean) {
    loopRef.current = enabled;
    setLoop(enabled);
    diag.event("intent", "loop");
    if (!enabled && loopRestart.current) stopPlayback();
  }
  function seekTo(ms: number, kind: "manual" | "scope" = "manual") {
    if (!Number.isFinite(ms)) return;
    failedSeek.current = null;
    const outside = outsideScope(ms);
    inspect(outside);
    if (outside && !gesture.current) stopPlayback();
    queueSeek(ms, kind);
  }
  function syncMetadata() {
    const video = videoRef.current;
    if (!video || video.readyState < 1) return;
    setDurationMs(Number.isFinite(video.duration) ? video.duration * 1000 : 0);
    updateStatus("ready");
    scheduleSeek();
  }
  function playScope(selected = modeRef.current) {
    playAction.current++;
    wantsPlayback.current = true;
    resumePending.current = false;
    modeRef.current = selected;
    setMode(selected);
    diag.event("intent", "play-scope", { op: diag.nextOperation() });
    const video = videoRef.current;
    if (!video) return;
    // A seek watchdog exposes a truthful retry, not a generic reset to zero.
    // Retry the exact target that did not settle before starting playback.
    if (failedSeek.current != null) {
      const target = failedSeek.current;
      failedSeek.current = null;
      const { start } = scope(selected);
      // A failed outside-scope inspection target cannot also start playback in
      // the edited scope. Play must derive the effective start in one click.
      const retry = outsideScope(target) ? start : target;
      inspect(outsideScope(retry));
      queueSeek(retry, "manual");
      resumePending.current = true;
      scheduleSeek();
      return;
    }
    const { start, end } = scope(selected);
    const now = pending.current ?? video.currentTime * 1000;
    const restart = inspectionRef.current || now < start || (end > 0 && now >= end - 20);
    inspect(false);
    if (restart || pending.current != null || video.seeking) {
      if (restart) queueSeek(start);
      else if (pending.current == null) queueSeek(now);
      resumePending.current = true;
      scheduleSeek();
    } else {
      nativePlay();
    }
  }
  function togglePlay() {
    const video = videoRef.current;
    if (!video) return;
    if (!video.paused || wantsPlayback.current) {
      diag.event("intent", "toggle", { op: diag.nextOperation(), playing: false });
      stopPlayback();
    } else {
      diag.event("intent", "toggle", { op: diag.nextOperation(), playing: true });
      playScope();
    }
  }
  function beginScrub(kind: "trim" | "playhead", owner: string | null = null) {
    const resume = wantsPlayback.current || videoRef.current?.paused === false;
    stopPlayback();
    gesture.current = { kind, owner, resume, action: playAction.current,
      origin: pending.current ?? (videoRef.current?.currentTime ?? 0) * 1000,
      inspection: inspectionRef.current, superseded: false };
    diag.event("gesture", "begin", { op: diag.nextOperation() });
  }
  function endScrub(cancelled = false, owner?: string | null) {
    const current = gesture.current;
    if (!current) return;
    // An older save/gesture completion must not end or rewind a newer owner.
    if (owner != null && current.owner != null && current.owner !== owner) return;
    diag.event("gesture", "end", { op: diag.nextOperation(), cancelled });
    gesture.current = null;
    const ownerChanged = current.kind === "trim" && current.owner != null &&
      latest.current.sampleId != null && current.owner !== latest.current.sampleId;
    if (cancelled && (current.superseded || ownerChanged)) {
      // Explicit navigation already owns the source position.
      inspect(outsideScope(pending.current ?? (videoRef.current?.currentTime ?? 0) * 1000));
    } else if (cancelled) {
      inspect(current.inspection);
      queueSeek(current.origin, "manual");
    } else {
      inspect(outsideScope(pending.current ?? (videoRef.current?.currentTime ?? 0) * 1000));
    }
    if (current?.kind === "playhead" && current.resume && current.action === playAction.current && !inspectionRef.current) {
      resumePending.current = true;
    }
    resumeIfSettled();
  }
  const operations = useRef({ seekTo, togglePlay, beginScrub, endScrub, playScope, setLoopEnabled, flushSeek });
  operations.current = { seekTo, togglePlay, beginScrub, endScrub, playScope, setLoopEnabled, flushSeek };
  useImperativeHandle(ref, () => ({
    togglePlay: () => operations.current.togglePlay(),
    seekTo: (ms) => operations.current.seekTo(ms),
    positionMs: () => (videoRef.current?.currentTime ?? 0) * 1000,
    toggleLoop: () => operations.current.setLoopEnabled(!loopRef.current),
    getLoop: () => loopRef.current,
    beginScrub: (kind, owner) => operations.current.beginScrub(kind, owner),
    endScrub: (cancelled, owner) => operations.current.endScrub(cancelled, owner),
    playEdited: () => operations.current.playScope("edited"),
  }), []);

  // A source replacement owns a fresh generation. Draft changes never seek.
  useEffect(() => {
    const changed = sourceIdentity.current !== src;
    generation.current++;
    playAction.current++;
    wantsPlayback.current = false;
    playSuppressed.current = changed;
    sourceIdentity.current = src;
    loopRestart.current = false;
    if (seekFrame.current != null) window.cancelAnimationFrame(seekFrame.current);
    seekFrame.current = null;
    pending.current = latest.current.seekRequestMs ?? scope().start;
    pendingKind.current = "scope";
    inFlight.current = null;
    failedSeek.current = null;
    clearSeekMonitor();
    gesture.current = null;
    resumePending.current = false;
    diag.reset(changed ? "source-change" : "mount");
    seekOp.current = diag.nextOperation();
    diag.event("seek", "queued", { op: seekOp.current, targetMs: pending.current });
    inspect(false);
    recordPlaying(false);
    videoRef.current?.pause();
    setPlaying(false);
    updateStatus("loading");
    diag.event("lifecycle", "source");
    syncMetadata();
    return () => {
      generation.current++;
      playAction.current++;
      wantsPlayback.current = false;
      resumePending.current = false;
      clearSeekMonitor();
      if (seekFrame.current != null) window.cancelAnimationFrame(seekFrame.current);
      seekFrame.current = null;
    };
  }, [src]);

  useEffect(() => {
    diag.event("lifecycle", "sample-selected");
    // Selecting an inactive clip during press-drag is part of that trim,
    // not a separate navigation request. Its imperative boundary seek owns
    // the target; do not replace it with the newly selected interval start.
    playAction.current++;
    const current = gesture.current;
    failedSeek.current = null;
    if (current?.kind === "trim") {
      const sameOwner = current.owner == null || latest.current.sampleId == null ||
        current.owner === latest.current.sampleId;
      if (sameOwner) return;
      // A different sample is now selected; the old trim may not restore over it.
      current.superseded = true;
    }
    if (latest.current.seekRequestMs === null) return;
    resumePending.current = wantsPlayback.current;
    operations.current.seekTo(latest.current.seekRequestMs ?? scope().start, "scope");
  }, [sampleId]);
  useEffect(() => {
    if (seekRequestMs == null) return;
    if (gesture.current?.kind === "trim") gesture.current.superseded = true;
    operations.current.seekTo(seekRequestMs, "scope");
  }, [seekRequestMs]);
  useEffect(() => {
    // Scope changes never reposition a paused inspection by themselves, but an
    // active playback must not continue outside the effective interval. The
    // clock may not freeze while video keeps advancing past a shortened end.
    const video = videoRef.current;
    if (!video || gesture.current) {
      if (!gesture.current) inspect(outsideScope(pending.current ?? (video?.currentTime ?? 0) * 1000));
      return;
    }
    const now = video.currentTime * 1000;
    const target = pending.current ?? now;
    if (!video.paused && modeRef.current !== "full" && outsideScope(target)) {
      const { start, end } = scope();
      // A native seek does not pause the element. If playback was active when
      // the scope changed, enforce it even while a seek is outstanding.
      if (loopRef.current && wantsPlayback.current) {
        inspect(false);
        resumePending.current = true;
        queueSeek(start);
      } else {
        stopPlayback();
        queueSeek(end > 0 && target >= end ? end : start);
        inspect(false);
      }
      return;
    }
    if (pending.current != null || video.seeking) {
      if (pending.current != null && outsideScope(pending.current)) {
        // The user changed scope while a paused seek/Play was outstanding.
        // Keep the manual inspection target, but do not resume playback in a
        // scope that no longer contains it; the next Play derives the boundary.
        wantsPlayback.current = false;
        resumePending.current = false;
      }
      inspect(outsideScope(target));
      return;
    }
    if (!video.paused && modeRef.current !== "full") {
      const { start, end } = scope();
      if (end > 0 && now >= end - 20) {
        inspect(false);
        if (loopRef.current) {
          resumePending.current = wantsPlayback.current;
          queueSeek(start);
        } else {
          stopPlayback();
          queueSeek(end);
        }
        return;
      }
      if (now < start) {
        inspect(false);
        resumePending.current = wantsPlayback.current;
        queueSeek(start);
        return;
      }
    }
    inspect(outsideScope(now));
  }, [startMs, endMs, autoStartMs, autoEndMs, mode]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || status !== "ready" || !playing) return;
    const gen = generation.current;
    let frame = 0;
    let stopped = false;
    const hasVideoFrames = typeof video.requestVideoFrameCallback === "function";
    const tick = (_now?: number, metadata?: VideoFrameCallbackMetadata) => {
      if (stopped || gen !== generation.current) return;
      if (diag.enabled && metadata) {
        diag.setPresented(metadata.mediaTime * 1000);
      }
      if (!video.paused && !video.seeking && pending.current == null && !gesture.current && !inspectionRef.current) {
        const { start, end } = scope();
        if (modeRef.current !== "full" && end > 0 && video.currentTime * 1000 >= end - 20) {
          if (loopRef.current) {
            queueSeek(start);
            flushSeek();
          } else {
            stopPlayback();
            queueSeek(end);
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
  }, [src, status, playing, diag]);

  // The existing playback callback only runs while playing. A paused or seeking
  // element presents at most one frame, so an enabled-only observer captures
  // that frame's media time without a steady-state timer.
  useEffect(() => {
    const video = videoRef.current;
    if (!diag.enabled || !video || playing || typeof video.requestVideoFrameCallback !== "function") return;
    let stopped = false;
    let frame = 0;
    const tick = (_now: number, metadata: VideoFrameCallbackMetadata) => {
      if (stopped) return;
      if (metadata && Number.isFinite(metadata.mediaTime) && metadata.mediaTime >= 0) {
        diag.setPresented(metadata.mediaTime * 1000);
      }
      frame = video.requestVideoFrameCallback(tick);
    };
    frame = video.requestVideoFrameCallback(tick);
    return () => {
      stopped = true;
      video.cancelVideoFrameCallback(frame);
    };
  }, [diag, playing, src]);

  // Native listeners exist only for the opt-in path and are released on unmount.
  useEffect(() => diag.attach(videoRef.current), [diag]);
  useEffect(() => {
    diag.setRuntime(diagnosticRuntime ?? null);
  }, [diag, diagnosticRuntime]);

  useEffect(() => { if (videoRef.current) videoRef.current.playbackRate = speed; }, [speed]);
  useEffect(() => {
    const video = videoRef.current;
    return () => {
      video?.pause();
      // React owns src. StrictMode rehearses cleanup on the same DOM node;
      // removing its attribute here leaves the replayed setup without media.
    };
  }, []);
  function recordPlaying(value: boolean) {
    if (playingRef.current === value) return;
    playingRef.current = value;
    diag.event("transition", "playing", { playing: value });
  }
  function playingChanged(value: boolean) {
    recordPlaying(value);
    setPlaying(value);
    latest.current.onPlayingChange?.(value);
  }
  function selectMode(value: PreviewMode) {
    const cancelPendingPlay = videoRef.current?.paused && wantsPlayback.current;
    failedSeek.current = null;
    playAction.current++;
    resumePending.current = false;
    if (cancelPendingPlay) stopPlayback();
    if (value === "full" && pendingKind.current === "scope") {
      pending.current = null;
      inFlight.current = null;
      clearSeekMonitor();
    }
    modeRef.current = value;
    setMode(value);
    diag.event("intent", "mode");
    inspect(false);
    if (value !== "full") seekTo(scope(value).start, "scope");
  }
  function canRestartAtEnd(video: HTMLVideoElement) {
    return video.ended && wantsPlayback.current && loopRef.current && !inspectionRef.current && !gesture.current;
  }
  function changeSpeed(value: number) {
    speedRef.current = value;
    setSpeed(value);
    diag.event("intent", "speed");
  }
  function exportDiagnostics() {
    diag.event("lifecycle", "export");
    const json = diag.exportJson();
    if (!json) return;
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    try {
      const link = document.createElement("a");
      link.href = url;
      link.download = "nsl-playback-diagnostics.json";
      link.rel = "noopener";
      document.body.append(link);
      link.click();
      link.remove();
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
    }
  }
  const usable = status === "ready" || status === "unsupported" || status === "seek-timeout";
  return (
    <div className="stack source-preview">
      <video ref={videoRef} className="video" preload="metadata" playsInline src={src}
        aria-label="Source recording preview"
        onLoadedMetadata={() => { diag.event("media", "loadedmetadata"); syncMetadata(); }}
        onLoadedData={() => { diag.event("media", "loadeddata"); syncMetadata(); }}
        onError={() => {
          diag.event("media", "error");
          playAction.current++;
          resumePending.current = false;
          wantsPlayback.current = false;
          loopRestart.current = false;
          pending.current = null;
          inFlight.current = null;
          clearSeekMonitor();
          failedSeek.current = null;
          playingChanged(false);
          updateStatus("unavailable");
        }}
        onSeeked={(event) => {
          diag.event("media", "seeked");
          if (event.currentTarget.seeking) return;
          updateStatus("ready");
          if (pending.current != null) {
            if (!settleSeek()) {
              inFlight.current = null;
              scheduleSeek();
            }
          } else publishPosition();
        }}
        onPlay={(event) => {
          diag.event("media", "play");
          if (event.currentTarget.paused) return;
          if (playSuppressed.current) {
            event.currentTarget.pause();
            return;
          }
          wantsPlayback.current = true;
          loopRestart.current = false;
          updateStatus("ready");
          playingChanged(true);
        }}
        onPause={(event) => {
          diag.event("media", "pause");
          if (!event.currentTarget.paused || canRestartAtEnd(event.currentTarget)) return;
          if (!resumePending.current) wantsPlayback.current = false;
          playingChanged(false);
        }}
        onEnded={(event) => {
          diag.event("media", "ended");
          if (!event.currentTarget.ended || loopRestart.current) return;
          if (canRestartAtEnd(event.currentTarget)) {
            loopRestart.current = true;
            queueSeek(scope().start);
            resumePending.current = true;
            scheduleSeek();
          } else {
            wantsPlayback.current = false;
            playingChanged(false);
            if (pending.current != null || gesture.current || inspectionRef.current) return;
            const { end } = scope();
            if (modeRef.current !== "full" && end > 0 && end < event.currentTarget.currentTime * 1000) {
              queueSeek(end);
            } else {
              publishPosition();
            }
          }
        }}
        onRateChange={(event) => {
          const value = event.currentTarget.playbackRate;
          speedRef.current = value;
          setSpeed(value);
          diag.event("media", "ratechange");
        }}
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
        <select value={speed} onChange={(event) => changeSpeed(Number(event.target.value))} aria-label="Playback speed">
          {SPEEDS.map((value) => <option key={value} value={value}>{value}x</option>)}
        </select>
        <span className="hint mono source-preview-time" role="timer" aria-label="Playback position">
          {fmt(positionMs)} / {fmt(interval.end)} · interval {fmt(interval.end - interval.start)}
        </span>
        <span className="hint mono" role="timer" aria-label="Interval elapsed">
          elapsed {fmt(Math.min(Math.max(0, positionMs - interval.start), Math.max(0, interval.end - interval.start)))}
        </span>
      </div>
      {diag.enabled ? (
        <div className="row" role="group" aria-label="Playback diagnostics">
          <Button size="sm" variant="ghost" onClick={exportDiagnostics}>Export diagnostics</Button>
        </div>
      ) : null}
      <p className="source-preview-inspection" role="status">
        {inspection ? `Inspecting source · Play resumes ${effectiveMode === "proposal" ? "original proposal" : "edited interval"}` : ""}
      </p>
      {status === "loading" ? <p className="hint" role="status">Loading source recording…</p> : null}
      {status === "unavailable" ? <p className="banner banner-error" role="alert">Source recording is unavailable. Check the recording’s storage location.</p> : null}
      {status === "decode-error" ? <p className="banner banner-error" role="alert">The browser could not decode this recording format.</p> : null}
      {status === "seek-timeout" ? <p className="banner banner-error" role="alert">Seeking did not finish. Press Play to retry or check the recording’s storage location.</p> : null}
      {status === "unsupported" ? <p className="banner banner-error" role="alert">Playback was blocked by the browser. Press Play to retry.</p> : null}
    </div>
  );
});
