import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Button } from "./ui/button";
import { formatTimestamp } from "../lib/format";
import {
  createSelectionObserver,
  startSelectionPlayback,
  stopSelectionPlayback,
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
}

export interface ReviewSourcePlayerHandle {
  seekTo(ms: number): void;
  playSelection(): void;
  positionMs(): number;
}

/**
 * One streaming source element with native controls. Free playback uses the
 * browser controls untouched; "Play Selection" is the only path that attaches a
 * single bounded frame observer, and it stops once at the edited end.
 */
export const ReviewSourcePlayer = forwardRef<ReviewSourcePlayerHandle, ReviewSourcePlayerProps>(
  function ReviewSourcePlayer({ src, sampleId, startMs, endMs, durationHintMs = 0, onPositionChange, onDurationChange }, ref) {
    const videoRef = useRef<HTMLVideoElement>(null);
    const latest = useRef({ startMs, endMs });
    latest.current = { startMs, endMs };
    const previousSample = useRef<string | null | undefined>(sampleId);
    const observer = useRef(createSelectionObserver());
    const [positionMs, setPositionMs] = useState(0);
    const [mediaDurationMs, setMediaDurationMs] = useState(0);
    const [message, setMessage] = useState<string | null>(null);

    const stop = useCallback((clampToEnd: boolean) => {
      stopSelectionPlayback(videoRef.current, observer.current, {
        clampToMs: clampToEnd ? latest.current.endMs : null,
      });
    }, []);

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
      startSelectionPlayback({
        video,
        observer: observer.current,
        startMs: start,
        endMs: end,
        onBlocked: () => setMessage("Playback was blocked. Use the video controls to play, then try again."),
      });
    }, []);

    const seekTo = useCallback((ms: number) => {
      const video = videoRef.current;
      if (!video || !Number.isFinite(ms)) return;
      stopSelectionPlayback(video, observer.current);
      const duration = Number.isFinite(video.duration) ? video.duration * 1000 : Infinity;
      video.currentTime = Math.max(0, Math.min(duration, ms)) / 1000;
      setPositionMs(video.currentTime * 1000);
    }, []);

    useImperativeHandle(ref, () => ({
      seekTo,
      playSelection: startSelection,
      positionMs: () => (videoRef.current?.currentTime ?? 0) * 1000,
    }), [seekTo, startSelection]);

    useEffect(() => {
      // Selecting another sample cancels the previous preview; it never starts
      // a competing playback loop or seeks the new sample by itself.
      if (previousSample.current === sampleId) return;
      previousSample.current = sampleId;
      stopSelectionPlayback(videoRef.current, observer.current);
    }, [sampleId]);

    useEffect(() => () => {
      stopSelectionPlayback(videoRef.current, observer.current);
      videoRef.current?.pause();
    }, []);

    const updatePosition = (video: HTMLVideoElement) => {
      const next = Number.isFinite(video.currentTime) ? video.currentTime * 1000 : 0;
      setPositionMs(next);
      onPositionChange?.(next);
    };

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
          onPause={(event) => {
            // An obsolete pause from a replaced preview must not stop the new one.
            if (!event.currentTarget.paused) return;
            if (observer.current.active) stop(false);
          }}
          onEnded={(event) => {
            if (!event.currentTarget.ended) return;
            if (observer.current.active) stop(false);
          }}
        />
        <div className="review-source-controls">
          <Button
            size="sm"
            onClick={startSelection}
            disabled={startMs === null || endMs === null || endMs <= startMs}
          >
            Play Selection
          </Button>
          <span className="mono review-source-clock" role="timer" aria-label="Source position">
            {formatTimestamp(positionMs)} / {formatTimestamp(mediaDurationMs || durationHintMs)}
          </span>
          <span className="hint review-source-bounds">
            Start {formatTimestamp(startMs)} · End {formatTimestamp(endMs)}
          </span>
        </div>
        {message ? <p className="form-error" role="alert">{message}</p> : null}
      </div>
    );
  },
);
