import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Button } from "./ui/button";
import { Toggle } from "./ui/toggle";
import { formatTimestamp } from "../lib/format";
import {
  createSelectionObserver,
  handleSelectionEnded,
  startSelectionPlayback,
  stopSelectionPlayback,
  updateSelectionLoop,
} from "../lib/selection-playback";

export interface ReviewSourcePlayerProps {
  src: string;
  sampleId?: string | null;
  startMs: number | null;
  endMs: number | null;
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

/**
 * One streaming source element with the browser's native controls plus a
 * compact review toolbar. Native playback stays unrestricted; only "Play
 * Selection" attaches the bounded frame observer. Inspection seeks are
 * coalesced so a scrub never queues one asynchronous write per pointer sample.
 */
export const ReviewSourcePlayer = forwardRef<ReviewSourcePlayerHandle, ReviewSourcePlayerProps>(
  function ReviewSourcePlayer({
    src, sampleId, startMs, endMs, durationHintMs = 0,
    onPositionChange, onDurationChange, onPlayingChange, onNext, nextDisabled,
  }, ref) {
    const videoRef = useRef<HTMLVideoElement>(null);
    const latest = useRef({ startMs, endMs });
    latest.current = { startMs, endMs };
    const previousSample = useRef<string | null | undefined>(sampleId);
    const observer = useRef(createSelectionObserver());
    const [positionMs, setPositionMs] = useState(0);
    const [mediaDurationMs, setMediaDurationMs] = useState(0);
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

    const pumpSeek = useCallback(() => {
      const video = videoRef.current;
      const target = seekTarget.current;
      if (!video || target == null) return;
      // A newer target may replace an in-flight native seek; the reviewed
      // timestamp is always the latest one, never a queued intermediate.
      if (video.seeking && target === writtenTarget.current) return;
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
      stop();
      seekTarget.current = Math.round(ms);
      pumpSeek();
    }, [pumpSeek, stop]);

    const startSelection = useCallback(() => {
      const video = videoRef.current;
      if (!video) return;
      const start = latest.current.startMs;
      const end = latest.current.endMs;
      if (start === null || end === null || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
        setMessage("Enter a valid start before the end to play the selection.");
        return;
      }
      setMessage(null);
      seekTarget.current = null;
      writtenTarget.current = null;
      startSelectionPlayback({
        video,
        observer: observer.current,
        startMs: start,
        endMs: end,
        loop: loopRef.current,
        onBlocked: () => {
          setMessage("Playback was blocked. Use the video controls to play, then try again.");
          notifyPlaying(false);
        },
      });
    }, [notifyPlaying]);

    const pause = useCallback(() => {
      stop();
      videoRef.current?.pause();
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
      // seek/play; it never starts competing playback on the same element.
      if (previousSample.current === sampleId) return;
      previousSample.current = sampleId;
      seekTarget.current = null;
      writtenTarget.current = null;
      stop();
      videoRef.current?.pause();
    }, [sampleId, stop]);

    useEffect(() => {
      // A trim draft pauses bounded playback; the release seeks explicitly.
      if (!observer.current.active) return;
      const active = observer.current;
      if (active.startMs !== startMs || active.endMs !== endMs) stop();
    }, [startMs, endMs, stop]);

    useEffect(() => () => {
      stop();
      videoRef.current?.pause();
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
      try {
        const result = video.play();
        if (result && typeof result.then === "function") {
          void result.catch(() => setMessage("Playback was blocked. Use the video controls to start it."));
        }
      } catch {
        setMessage("Playback was blocked. Use the video controls to start it.");
      }
    };

    const toggleLoop = (next: boolean) => {
      setLoop(next);
      updateSelectionLoop(videoRef.current, observer.current, next);
    };

    const selectionMs = startMs !== null && endMs !== null && endMs > startMs ? endMs - startMs : null;
    const canPlaySelection = startMs !== null && endMs !== null && endMs > startMs;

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
            onDurationChange?.(duration);
            updatePosition(event.currentTarget);
          }}
          onTimeUpdate={(event) => updatePosition(event.currentTarget)}
          onSeeked={(event) => {
            const video = event.currentTarget;
            updatePosition(video);
            const target = seekTarget.current;
            if (target != null) {
              if (target !== writtenTarget.current) pumpSeek();
              else {
                seekTarget.current = null;
                writtenTarget.current = null;
              }
            }
          }}
          onSeeking={(event) => {
            const active = observer.current;
            if (active.active && active.targetMs == null) stop();
            updatePosition(event.currentTarget);
          }}
          onPlay={() => notifyPlaying(true)}
          onPause={(event) => {
            // An obsolete pause from a replaced preview must not stop the new one.
            if (!event.currentTarget.paused) return;
            notifyPlaying(false);
            if (observer.current.active) stop();
          }}
          onEnded={(event) => {
            if (!event.currentTarget.ended) return;
            notifyPlaying(false);
            handleSelectionEnded(event.currentTarget, observer.current);
          }}
        />
        <div className="review-source-controls" role="toolbar" aria-label="Playback">
          <Button size="sm" onClick={togglePlay} aria-label={playing ? "Pause" : "Play"}>
            {playing ? "Pause" : "Play"}
          </Button>
          <Button size="sm" onClick={startSelection} disabled={!canPlaySelection}>
            Play Selection
          </Button>
          <Toggle
            pressed={loop}
            onPressedChange={toggleLoop}
            aria-label="Loop selection"
            title="Repeat only the selected interval"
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
