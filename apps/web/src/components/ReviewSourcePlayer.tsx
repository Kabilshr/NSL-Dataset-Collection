import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Button } from "./ui/button";
import { Toggle } from "./ui/toggle";
import { formatTimestamp } from "../lib/format";
import { boundsEditStarted } from "../lib/review-bounds-edit";
import { sampleSeekTarget, sampleSelectionChange } from "../lib/sample-seek";
import {
  claimNativePlayback,
  consumeInternalPause,
  createSelectionObserver,
  handleSelectionEnded,
  isNativePlaybackCurrent,
  pausePlaybackForBoundsEdit,
  pauseWithIntent,
  releaseNativePlayback,
  startNormalPlayback,
  startSelectionPlayback,
  stopSelectionPlayback,
  updateSelectionBounds,
  updateSelectionLoop,
} from "../lib/selection-playback";

export interface ReviewSourcePlayerProps {
  src: string;
  sampleId?: string | null;
  startMs: number | null;
  endMs: number | null;
  /** True once authoritative sample detail backs the bounds. */
  sampleReady?: boolean;
  /** Incremented only by user draft edits; detail refresh leaves it unchanged. */
  boundsEditVersion?: number;
  /** Session duration shown until the element reports its own metadata. */
  durationHintMs?: number;
  onPositionChange?(ms: number): void;
  onDurationChange?(ms: number): void;
  onPlayingChange?(playing: boolean): void;
  onNext?(): void;
  nextDisabled?: boolean;
}

export interface ReviewSourcePlayerHandle {
  seekTo(ms: number): void;
  playSelection(): void;
  pause(): void;
  cancel(): void;
  positionMs(): number;
  isSelectionActive(): boolean;
}

const SAME_SEEK_MS = 1;
// Settlement verification allows native frame/clock quantization. Ownership
// classification uses SAME_SEEK_MS so a user scrub near the last target is
// not mistaken for an internal seek. Playback-end checks use presented media
// time with no clock tolerance.
const NATIVE_SEEK_CLOCK_TOLERANCE_MS = 100;
const SEEK_OWNERSHIP_TOLERANCE_MS = SAME_SEEK_MS;

function validBounds(startMs: number | null, endMs: number | null): boolean {
  return startMs !== null && endMs !== null &&
    Number.isFinite(startMs) && Number.isFinite(endMs) &&
    startMs >= 0 && endMs > startMs;
}

/**
 * One streaming source element with the browser's native controls plus a
 * compact review toolbar. Play Selection is bounded one-shot or looping; with
 * Loop enabled, normal Play is also constrained to the selected interval, while
 * Loop off leaves ordinary playback unrestricted. Switching samples seeks the
 * same element to the new effective start once detail and media are ready.
 */
export const ReviewSourcePlayer = forwardRef<ReviewSourcePlayerHandle, ReviewSourcePlayerProps>(
  function ReviewSourcePlayer({
    src, sampleId, startMs, endMs, sampleReady = true, boundsEditVersion = 0, durationHintMs = 0,
    onPositionChange, onDurationChange, onPlayingChange, onNext, nextDisabled,
  }, ref) {
    const videoRef = useRef<HTMLVideoElement>(null);
    const latest = useRef({ startMs, endMs });
    latest.current = { startMs, endMs };
    const sampleReadyRef = useRef(sampleReady);
    sampleReadyRef.current = sampleReady;
    const previousSample = useRef<string | null | undefined>(undefined);
    const previousBounds = useRef({
      sampleId,
      startMs,
      endMs,
      editVersion: boundsEditVersion,
    });
    const pendingSampleSeek = useRef<string | null>(null);
    const observer = useRef(createSelectionObserver());
    const [positionMs, setPositionMs] = useState(0);
    const [mediaDurationMs, setMediaDurationMs] = useState(0);
    const [mediaReady, setMediaReady] = useState(false);
    const [playing, setPlaying] = useState(false);
    const [loop, setLoop] = useState(false);
    const loopRef = useRef(false);
    loopRef.current = loop;
    const [message, setMessage] = useState<string | null>(null);
    const seekTarget = useRef<number | null>(null);
    const writtenTarget = useRef<number | null>(null);

    const notifyPosition = useCallback((ms: number) => {
      setPositionMs(ms);
      onPositionChange?.(ms);
    }, [onPositionChange]);

    const notifyPlaying = useCallback((value: boolean) => {
      setPlaying(value);
      onPlayingChange?.(value);
    }, [onPlayingChange]);

    const stop = useCallback((clampToMs: number | null = null) => {
      stopSelectionPlayback(videoRef.current, observer.current, { clampToMs });
    }, []);

    const failClosedLoop = useCallback((video: HTMLVideoElement, reason: string) => {
      releaseNativePlayback(observer.current);
      stopSelectionPlayback(video, observer.current);
      pauseWithIntent(video, observer.current);
      seekTarget.current = null;
      writtenTarget.current = null;
      setMessage(reason);
      notifyPlaying(false);
    }, [notifyPlaying]);

    const pumpSeek = useCallback(() => {
      const video = videoRef.current;
      const target = seekTarget.current;
      if (!video || target == null || video.readyState < 1) return;
      // One in-flight native seek at most. A newer target is queued and written
      // only after the current seek settles, never stacked on the decoder.
      if (video.seeking) return;
      const duration = Number.isFinite(video.duration) ? video.duration * 1000 : Infinity;
      const bounded = Math.max(0, Math.min(duration, target));
      if (Math.abs(video.currentTime * 1000 - bounded) <= SAME_SEEK_MS) {
        seekTarget.current = null;
        writtenTarget.current = null;
        notifyPosition(video.currentTime * 1000);
        return;
      }
      writtenTarget.current = bounded;
      try {
        video.currentTime = bounded / 1000;
      } catch {
        seekTarget.current = null;
        writtenTarget.current = null;
        return;
      }
      if (!video.seeking) {
        seekTarget.current = null;
        writtenTarget.current = null;
        notifyPosition(video.currentTime * 1000);
      }
    }, [notifyPosition]);

    const seekTo = useCallback((ms: number) => {
      if (!Number.isFinite(ms)) return;
      pendingSampleSeek.current = null;
      stop();
      seekTarget.current = Math.round(ms);
      writtenTarget.current = null;
      pumpSeek();
    }, [pumpSeek, stop]);

    const startSelection = useCallback(() => {
      const video = videoRef.current;
      if (!video) return;
      pendingSampleSeek.current = null;
      const start = latest.current.startMs;
      const end = latest.current.endMs;
      if (!sampleReadyRef.current || !validBounds(start, end)) {
        setMessage("Enter a valid start before the end to play the selection.");
        return;
      }
      setMessage(null);
      seekTarget.current = null;
      writtenTarget.current = null;
      startSelectionPlayback({
        video,
        observer: observer.current,
        startMs: start as number,
        endMs: end as number,
        loop: loopRef.current,
        onBlocked: () => {
          setMessage("Playback was blocked. Use the video controls to play, then try again.");
          notifyPlaying(false);
        },
      });
    }, [notifyPlaying]);

    const startNormal = useCallback(() => {
      const video = videoRef.current;
      if (!video) return false;
      const start = latest.current.startMs;
      const end = latest.current.endMs;
      if (!sampleReadyRef.current || !validBounds(start, end)) return false;
      setMessage(null);
      return startNormalPlayback({
        video,
        observer: observer.current,
        startMs: start as number,
        endMs: end as number,
        onBlocked: () => {
          setMessage("Playback was blocked. Use the video controls to play, then try again.");
          notifyPlaying(false);
        },
      });
    }, [notifyPlaying]);

    const pause = useCallback(() => {
      releaseNativePlayback(observer.current);
      stop();
      const video = videoRef.current;
      if (video) pauseWithIntent(video, observer.current);
    }, [stop]);

    useImperativeHandle(ref, () => ({
      seekTo,
      playSelection: startSelection,
      pause,
      cancel: () => stop(),
      positionMs: () => (videoRef.current?.currentTime ?? 0) * 1000,
      isSelectionActive: () => observer.current.active,
    }), [pause, seekTo, startSelection, stop]);

    useEffect(() => {
      // Selecting another sample cancels the previous preview and its pending
      // seek/play, remains paused and schedules one seek to the new effective
      // start once fresh detail and media metadata are ready.
      const change = sampleSelectionChange(previousSample.current, sampleId);
      if (!change.changed) return;
      previousSample.current = sampleId;
      seekTarget.current = null;
      writtenTarget.current = null;
      stop();
      const video = videoRef.current;
      if (video) pauseWithIntent(video, observer.current);
      setMessage(null);
      pendingSampleSeek.current = change.pendingSampleId;
    }, [sampleId, stop]);

    useEffect(() => {
      const video = videoRef.current;
      if (!video) return;
      const target = sampleSeekTarget(
        pendingSampleSeek.current,
        sampleId,
        startMs,
        mediaReady,
        video.readyState,
        sampleReady,
      );
      if (target === null) return;
      pendingSampleSeek.current = null;
      seekTo(target);
    }, [sampleId, sampleReady, startMs, mediaReady, seekTo]);

    useEffect(() => {
      // A real draft edit pauses bounded or ordinary native playback and stays
      // paused; rerenders and same-sample detail refresh must not pause source
      // inspection.
      const previous = previousBounds.current;
      const current = { sampleId, startMs, endMs, editVersion: boundsEditVersion };
      const edited = boundsEditStarted(previous, current);
      previousBounds.current = current;
      if (!edited) return;
      pausePlaybackForBoundsEdit(videoRef.current, observer.current);
    }, [boundsEditVersion, endMs, sampleId, startMs]);

    useEffect(() => {
      // Loop-on playback requires a valid resolved interval at every entry
      // point, including after detail/duration refreshes remove it.
      const video = videoRef.current;
      if (!video || !loopRef.current || validBounds(startMs, endMs)) return;
      if (!video.paused || observer.current.active) {
        failClosedLoop(video, "Loop needs a valid selection interval.");
      }
    }, [endMs, failClosedLoop, startMs]);

    useEffect(() => {
      // Same-sample refreshes may replace bounds without a trim edit. Update an
      // active bounded observer so it cannot retain the old interval; unchanged
      // bounds and unbounded (Loop-off) playback are unaffected.
      const video = videoRef.current;
      if (!video || !observer.current.active) return;
      if (!validBounds(startMs, endMs)) {
        if (loopRef.current) failClosedLoop(video, "Loop needs a valid selection interval.");
        else stopSelectionPlayback(video, observer.current);
        return;
      }
      updateSelectionBounds(video, observer.current, startMs as number, endMs as number);
    }, [endMs, failClosedLoop, startMs]);

    useEffect(() => () => {
      stop();
      const video = videoRef.current;
      if (video) pauseWithIntent(video, observer.current);
    }, [stop]);

    const updatePosition = (video: HTMLVideoElement) => {
      notifyPosition(Number.isFinite(video.currentTime) ? video.currentTime * 1000 : 0);
    };

    const togglePlay = () => {
      const video = videoRef.current;
      if (!video) return;
      setMessage(null);
      if (!video.paused) {
        pause();
        return;
      }
      // A toolbar Play while a bounded request is still waiting for seek/play
      // settlement cancels that pending work before starting the new intent.
      if (observer.current.active) stop();
      pendingSampleSeek.current = null;
      if (loopRef.current) {
        if (!startNormal()) failClosedLoop(video, "Loop needs a valid selection interval.");
        return;
      }
      const nativeToken = claimNativePlayback(observer.current);
      try {
        const result = video.play();
        if (result && typeof result.then === "function") {
          void result.catch(() => {
            if (!isNativePlaybackCurrent(observer.current, nativeToken)) return;
            releaseNativePlayback(observer.current);
            notifyPlaying(false);
            setMessage("Playback was blocked. Use the video controls to start it.");
          });
        }
      } catch {
        if (isNativePlaybackCurrent(observer.current, nativeToken)) {
          releaseNativePlayback(observer.current);
        }
        notifyPlaying(false);
        setMessage("Playback was blocked. Use the video controls to start it.");
      }
    };

    const toggleLoop = (next: boolean) => {
      loopRef.current = next;
      setLoop(next);
      const video = videoRef.current;
      const active = observer.current;
      if (!video) return;
      if (next) {
        if (!sampleReadyRef.current || !validBounds(latest.current.startMs, latest.current.endMs)) {
          updateSelectionLoop(video, active, next);
          if (!video.paused || active.active) failClosedLoop(video, "Loop needs a valid selection interval.");
          return;
        }
        if (!video.paused && !active.active) {
          if (!startNormal()) failClosedLoop(video, "Loop needs a valid selection interval.");
          return;
        }
      }
      updateSelectionLoop(video, active, next);
    };

    const hasBounds = validBounds(startMs, endMs);
    const hasSelection = hasBounds && sampleReady;
    const selectionMs = hasBounds ? (endMs as number) - (startMs as number) : null;
    const canPlaySelection = hasSelection;
    const canToggleLoop = hasSelection || loop;
    const loopHelp = hasSelection
      ? "Loop normal Play and Play Selection to the selected interval"
      : loop
        ? "Loop is on but needs a valid selection interval; turn it off to inspect the full source"
        : "Loop needs a valid selection interval";

    return (
      <div className="review-source-player">
        <video
          ref={videoRef}
          className="review-source-video"
          src={src}
          controls
          playsInline
          preload="metadata"
          aria-label="Source recording"
          onLoadedMetadata={(event) => {
            const duration = Number.isFinite(event.currentTarget.duration)
              ? event.currentTarget.duration * 1000
              : 0;
            setMediaDurationMs(duration);
            setMediaReady(true);
            onDurationChange?.(duration);
            updatePosition(event.currentTarget);
            pumpSeek();
          }}
          onLoadedData={() => setMediaReady(true)}
          onTimeUpdate={(event) => updatePosition(event.currentTarget)}
          onSeeked={(event) => {
            const video = event.currentTarget;
            updatePosition(video);
            const target = seekTarget.current;
            if (target != null) {
              const written = writtenTarget.current;
              if (written == null || target !== written) {
                // A new target arrived while a prior native seek was busy (or
                // before this target was written): issue it only after the
                // current seek has settled.
                pumpSeek();
                return;
              }
              const rate = Number.isFinite(video.playbackRate) && video.playbackRate > 0
                ? Math.max(1, video.playbackRate)
                : 1;
              const tolerance = Math.max(SAME_SEEK_MS, NATIVE_SEEK_CLOCK_TOLERANCE_MS * rate);
              const actualMs = Number.isFinite(video.currentTime) ? video.currentTime * 1000 : Number.NaN;
              // A matching target settles; anything else means an external seek superseded it.
              if (Number.isFinite(actualMs) && Math.abs(actualMs - written) <= tolerance) {
                notifyPosition(actualMs);
              }
              seekTarget.current = null;
              writtenTarget.current = null;
            }
          }}
          onSeeking={(event) => {
            const video = event.currentTarget;
            const active = observer.current;
            const currentMs = Number.isFinite(video.currentTime) ? video.currentTime * 1000 : Number.NaN;
            const pendingTarget = seekTarget.current;
            // Only an explicit pending controller target counts; settled
            // written targets are cleared so later near-target user scrubs
            // cancel bounded playback instead of matching stale intent.
            const controllerTarget = active.active && active.targetMs != null
              ? active.writtenMs ?? active.targetMs
              : null;
            const expectedTarget = pendingTarget ?? controllerTarget;
            const internal = expectedTarget != null && Number.isFinite(currentMs) &&
              Math.abs(currentMs - expectedTarget) <= SEEK_OWNERSHIP_TOLERANCE_MS;
            if (!internal) {
              // Native/user scrub supersedes pending internal seeks and any
              // bounded playback; Loop-off native inspection remains native.
              pendingSampleSeek.current = null;
              if (pendingTarget != null) {
                seekTarget.current = null;
                writtenTarget.current = null;
              }
              if (active.active) stopSelectionPlayback(video, active);
            }
            updatePosition(video);
          }}
          onPlay={(event) => {
            const video = event.currentTarget;
            if (video.paused) return;
            pendingSampleSeek.current = null;
            const active = observer.current;
            notifyPlaying(true);
            if (active.active && active.targetMs != null) {
              // A native/user play while a bounded start seek is still pending
              // supersedes that pending work; fail closed rather than let
              // unrestricted frames advance before the seek settles.
              failClosedLoop(video, "Wait for the selection seek to settle, then press Play.");
              return;
            }
            // Browser-native Play while Loop is enabled enters the bounded interval.
            if (loopRef.current && !active.active) {
              if (!startNormal()) failClosedLoop(video, "Loop needs a valid selection interval.");
              return;
            }
            if (!active.active && !active.nativePlayback) claimNativePlayback(active);
          }}
          onPause={(event) => {
            const video = event.currentTarget;
            const active = observer.current;
            // Consume controller-owned pause events even if a newer playback
            // has already resumed; otherwise the stale count would swallow the
            // next real native pause.
            const internalPause = consumeInternalPause(active);
            if (!video.paused) return;
            if (internalPause) {
              notifyPlaying(false);
              return;
            }
            // Natural end at the source boundary loops instead of clearing intent.
            if (active.active && active.loop && video.ended) return;
            releaseNativePlayback(active);
            notifyPlaying(false);
            if (active.active) stopSelectionPlayback(video, active);
          }}
          onEnded={(event) => {
            const video = event.currentTarget;
            if (!video.ended) return;
            releaseNativePlayback(observer.current);
            const active = observer.current;
            if (!(active.active && active.loop)) notifyPlaying(false);
            handleSelectionEnded(video, observer.current);
          }}
        />
        <div className="review-source-controls" role="toolbar" aria-label="Playback">
          <Button size="sm" className="review-source-toggle" onClick={togglePlay} aria-label={playing ? "Pause" : "Play"}>
            <span className="review-source-toggle-sizer" aria-hidden="true">Pause</span>
            <span>{playing ? "Pause" : "Play"}</span>
          </Button>
          <Button size="sm" onClick={startSelection} disabled={!canPlaySelection}>
            Play Selection
          </Button>
          <Toggle
            pressed={loop}
            onPressedChange={toggleLoop}
            disabled={!canToggleLoop}
            aria-label="Loop selection"
            aria-description={loopHelp}
            title={loopHelp}
          >
            Loop
          </Toggle>
          <Button size="sm" onClick={onNext} disabled={!onNext || nextDisabled}>
            Next sample
          </Button>
          <span className="mono review-source-clock" role="timer" aria-label="Source position">
            {formatTimestamp(positionMs)} / {formatTimestamp(mediaDurationMs || durationHintMs)}
          </span>
          <span className="hint review-source-selection">
            Selection {selectionMs === null ? "—" : formatTimestamp(selectionMs)}
          </span>
        </div>
        {message ? <p className="form-error" role="alert">{message}</p> : null}
      </div>
    );
  },
);
