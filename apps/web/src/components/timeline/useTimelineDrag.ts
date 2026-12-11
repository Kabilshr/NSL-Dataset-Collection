import { useCallback, useEffect, useRef, useState } from "react";
import type { Sample } from "@nsl/contracts";

export type TimelineDragKind = "start" | "end" | "move" | "playhead";

export interface TimelineDragPreview {
  id: string;
  start: number;
  end: number;
}

export interface CommitResult {
  ok: boolean;
  message?: string;
}

interface DragParams {
  laneRef: React.RefObject<HTMLDivElement | null>;
  zoom: { start: number; end: number };
  durationMs: number;
  samples: Sample[];
  onPreview(id: string, start: number, end: number): void;
  onCommit(id: string, start: number, end: number): Promise<CommitResult>;
  onPlayhead(ms: number): void;
}

interface DragState {
  kind: TimelineDragKind;
  id: string;
  start0: number;
  end0: number;
  /** Pointer position at grab time, in zoom-window milliseconds. */
  x0Ms: number;
  pointerId: number;
  /** Allowed movement for the grabbed edge or the whole interval. */
  min: number;
  max: number;
  duration: number;
}

const MIN_DURATION = 100;

/**
 * Owns the single authoritative drag state for the timeline.
 *
 * Pointer events are observed on the window, not on the track: a researcher who
 * releases outside the (short) timeline still ends the gesture, and a new drag
 * can start immediately. The previous implementation watched pointerup only on
 * the track, so releasing elsewhere left a drag "in progress" and every later
 * attempt was ignored.
 */
export function useTimelineDrag({ laneRef, zoom, durationMs, samples, onPreview, onCommit, onPlayhead }: DragParams) {
  const dragRef = useRef<DragState | null>(null);
  const [preview, setPreview] = useState<TimelineDragPreview | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const msFromClientX = useCallback((clientX: number) => {
    const lane = laneRef.current;
    if (!lane) return zoom.start;
    const rect = lane.getBoundingClientRect();
    if (rect.width <= 0) return zoom.start;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return Math.round(zoom.start + ratio * (zoom.end - zoom.start));
  }, [laneRef, zoom]);

  const clear = useCallback(() => {
    dragRef.current = null;
    setPreview(null);
    setDragging(false);
  }, []);

  const boundsFor = useCallback((clientX: number) => {
    const drag = dragRef.current;
    if (!drag) return null;
    const delta = msFromClientX(clientX) - drag.x0Ms;
    const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
    if (drag.kind === "start") {
      const start = clamp(drag.start0 + delta, drag.min, Math.min(drag.max, drag.end0 - MIN_DURATION));
      return { start, end: drag.end0, limited: start !== drag.start0 + delta };
    }
    if (drag.kind === "end") {
      const end = clamp(drag.end0 + delta, Math.max(drag.min, drag.start0 + MIN_DURATION), drag.max);
      return { start: drag.start0, end, limited: end !== drag.end0 + delta };
    }
    const start = clamp(drag.start0 + delta, drag.min, Math.max(drag.min, drag.max - drag.duration));
    return { start, end: start + drag.duration, limited: start !== drag.start0 + delta };
  }, [msFromClientX]);

  const startDrag = useCallback((kind: Exclude<TimelineDragKind, "playhead">, sample: Sample, event: React.PointerEvent) => {
    if (event.button !== 0 || sample.startMs == null || sample.endMs == null) return;
    event.preventDefault();
    event.stopPropagation();
    const attemptStart = sample.attemptStartMs ?? 0;
    const attemptEnd = sample.attemptEndMs ?? durationMs;
    const min = Math.max(0, Math.min(attemptStart, sample.startMs));
    const max = Math.min(durationMs, Math.max(attemptEnd, sample.endMs));
    dragRef.current = {
      kind,
      id: sample.id,
      start0: sample.startMs,
      end0: sample.endMs,
      x0Ms: msFromClientX(event.clientX),
      pointerId: event.pointerId,
      min,
      max,
      duration: sample.endMs - sample.startMs,
    };
    setMessage(null);
    setPreview({ id: sample.id, start: sample.startMs, end: sample.endMs });
    setDragging(true);
    try {
      laneRef.current?.setPointerCapture?.(event.pointerId);
    } catch {
      // Window listeners below remain the source of truth.
    }
  }, [durationMs, laneRef, msFromClientX]);

  const startPlayhead = useCallback((event: React.PointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragRef.current = {
      kind: "playhead", id: "", start0: 0, end0: 0, x0Ms: 0, pointerId: event.pointerId,
      min: 0, max: durationMs, duration: 0,
    };
    setDragging(true);
    onPlayhead(msFromClientX(event.clientX));
    try {
      laneRef.current?.setPointerCapture?.(event.pointerId);
    } catch {
      // Window listeners remain the source of truth.
    }
  }, [durationMs, laneRef, msFromClientX, onPlayhead]);

  useEffect(() => {
    const move = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      if (drag.kind === "playhead") {
        onPlayhead(msFromClientX(event.clientX));
        return;
      }
      const bounds = boundsFor(event.clientX);
      if (!bounds) return;
      setPreview({ id: drag.id, start: bounds.start, end: bounds.end });
      onPreview(drag.id, bounds.start, bounds.end);
      if (bounds.limited) {
        const windowStart = drag.min;
        const windowEnd = drag.max;
        setMessage(`Limited to the recorded attempt window ${windowStart}–${windowEnd} ms`);
      } else {
        setMessage(null);
      }
    };

    const finish = async (event: PointerEvent, cancelled: boolean) => {
      const drag = dragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;
      const bounds = drag.kind === "playhead" ? null : boundsFor(event.clientX);
      clear();
      if (drag.kind === "playhead" || !bounds) return;
      if (cancelled) {
        onPreview(drag.id, drag.start0, drag.end0);
        return;
      }
      onPreview(drag.id, bounds.start, bounds.end);
      if (bounds.start === drag.start0 && bounds.end === drag.end0) return;
      const result = await onCommit(drag.id, bounds.start, bounds.end);
      if (!result.ok) {
        onPreview(drag.id, drag.start0, drag.end0);
        setMessage(result.message ?? "This interval could not be saved.");
      }
    };

    const onPointerUp = (event: PointerEvent) => void finish(event, false);
    const onPointerCancel = (event: PointerEvent) => void finish(event, true);
    const onEscape = (event: KeyboardEvent) => {
      const drag = dragRef.current;
      if (event.key !== "Escape" || !drag) return;
      event.preventDefault();
      clear();
      if (drag.kind !== "playhead") onPreview(drag.id, drag.start0, drag.end0);
    };
    const onWindowBlur = () => {
      const drag = dragRef.current;
      if (!drag) return;
      clear();
      if (drag.kind !== "playhead") onPreview(drag.id, drag.start0, drag.end0);
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("keydown", onEscape);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("keydown", onEscape);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [boundsFor, clear, msFromClientX, onCommit, onPlayhead, onPreview]);

  // Keyboard nudge keeps handles operable without a pointer.
  const nudge = useCallback(async (sample: Sample, kind: "start" | "end", deltaMs: number) => {
    if (sample.startMs == null || sample.endMs == null) return;
    const attemptStart = sample.attemptStartMs ?? 0;
    const attemptEnd = sample.attemptEndMs ?? durationMs;
    const start = kind === "start"
      ? Math.max(attemptStart, Math.min(sample.endMs - MIN_DURATION, sample.startMs + deltaMs))
      : sample.startMs;
    const end = kind === "end"
      ? Math.min(attemptEnd, Math.max(sample.startMs + MIN_DURATION, sample.endMs + deltaMs))
      : sample.endMs;
    if (start === sample.startMs && end === sample.endMs) return;
    onPreview(sample.id, start, end);
    const result = await onCommit(sample.id, start, end);
    if (!result.ok) {
      onPreview(sample.id, sample.startMs, sample.endMs);
      setMessage(result.message ?? "This interval could not be saved.");
    }
  }, [durationMs, onCommit, onPreview]);

  return {
    preview,
    dragging,
    message,
    startDrag,
    startPlayhead,
    nudge,
    sampleById: (id: string) => samples.find((sample) => sample.id === id),
    dismissMessage: () => setMessage(null),
  };
}
