import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent as ReactPointerEvent, RefObject } from "react";
import type { Sample } from "@nsl/contracts";
import { resolveAnnotationEdit, timeAtX, type AnnotationEditKind, type TimeRange } from "./geometry";

export type TimelineDragKind = AnnotationEditKind | "playhead";

export interface TimelineDragPreview extends TimeRange {
  id: string;
  sample: Sample;
  kind: AnnotationEditKind;
  origin: TimeRange;
}

export interface CommitResult {
  ok: boolean;
  message?: string;
}

export interface EditLimits {
  legal: TimeRange | null;
  unconstrained: TimeRange | null;
  window: TimeRange;
  attempt: boolean;
  targets: readonly number[];
}

interface DragParams {
  sessionId: string;
  laneRef: RefObject<HTMLDivElement | null>;
  zoom: TimeRange;
  durationMs: number;
  playheadMs: number;
  editable: boolean;
  snap: boolean;
  getLimits(sample: Sample, kind: AnnotationEditKind, origin: TimeRange): EditLimits;
  onGestureStart?(id: string, kind: TimelineDragKind): void;
  onGestureEnd?(id: string, cancelled: boolean): void;
  onPreview(id: string, start: number, end: number, previewMs?: number): void;
  onCommit(id: string, start: number, end: number): Promise<CommitResult>;
  onPlayhead(ms: number): void;
}

type Track = Parameters<typeof timeAtX>[1];
type Gesture = {
  pointerId: number;
  track: Track;
  target: HTMLDivElement;
  x0: number;
};
type PointerGesture =
  | (Gesture & { kind: "playhead"; initialMs: number; grip: boolean; lastMs?: number; durationMs: number })
  | (Gesture & {
    kind: AnnotationEditKind;
    id: string;
    sample: Sample;
    origin: TimeRange;
    limits: EditLimits & { legal: TimeRange };
    tolerance: number;
    live: TimeRange;
    started: boolean;
    onClick?: () => void;
  });

const isSame = (a: TimeRange, b: TimeRange) => a.start === b.start && a.end === b.end;
const edge = (kind: AnnotationEditKind, range: TimeRange) => kind === "end" ? range.end : range.start;
const within = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const snapPixels = 5;

function limitMessage(kind: AnnotationEditKind, requested: number, origin: TimeRange, limits: EditLimits): string {
  const desiredStart = kind === "end" ? origin.start : requested;
  const desiredEnd = kind === "start" ? origin.end : kind === "end" ? requested : requested + origin.end - origin.start;
  if (desiredStart < limits.window.start || desiredEnd > limits.window.end) {
    const name = limits.attempt ? "the recorded attempt window" : "the source";
    return `Limited to ${name} ${limits.window.start}–${limits.window.end} ms`;
  }
  const free = limits.unconstrained;
  if (!free || (limits.legal && (
    (requested < limits.legal.start && limits.legal.start > free.start) ||
    (requested > limits.legal.end && limits.legal.end < free.end)
  ))) return "Limited by a protected annotation or rejected attempt.";
  return "Limited by the minimum annotation duration.";
}

export function sliderTarget(event: KeyboardEvent, current: number, legal: TimeRange, step: number): number | null {
  switch (event.key) {
    case "ArrowLeft":
    case "ArrowDown": return current - (event.shiftKey ? 10 * step : step);
    case "ArrowRight":
    case "ArrowUp": return current + (event.shiftKey ? 10 * step : step);
    case "PageDown": return current - 10 * step;
    case "PageUp": return current + 10 * step;
    case "Home": return legal.start;
    case "End": return legal.end;
    default: return null;
  }
}

/** Window owns pointer delivery outside the track; lost capture cancels the gesture. */
export function useTimelineDrag(params: DragParams) {
  const latest = useRef(params);
  const pointer = useRef<PointerGesture | null>(null);
  const pending = useRef<symbol | null>(null);
  const [preview, setPreview] = useState<TimelineDragPreview | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [guideMs, setGuideMs] = useState<number>();
  const [dragging, setDragging] = useState(false);

  useLayoutEffect(() => { latest.current = params; });

  const detach = () => {
    const gesture = pointer.current;
    pointer.current = null; // release may synchronously deliver lostpointercapture
    if (gesture?.target.hasPointerCapture?.(gesture.pointerId)) {
      try { gesture.target.releasePointerCapture(gesture.pointerId); } catch { /* already released */ }
    }
    return gesture;
  };

  const cancel = () => {
    const gesture = detach();
    if (!gesture) return;
    setPreview(null);
    setDragging(false);
    setMessage(null);
    setGuideMs(undefined);
    if (gesture.kind === "playhead") {
      latest.current.onPlayhead(gesture.initialMs);
      latest.current.onGestureEnd?.("", true);
    } else if (gesture.started) {
      latest.current.onGestureEnd?.(gesture.id, true);
    }
  };

  useLayoutEffect(() => {
    if (!params.editable && pointer.current?.kind !== "playhead") cancel();
  }, [params.editable]);

  const trackAtStart = () => {
    const target = latest.current.laneRef.current;
    const rect = target?.getBoundingClientRect();
    const range = latest.current.zoom;
    // Use the rendered content width: a narrow timeline can show a vertical
    // scrollbar whose gutter is in the body's bounding rect, not in the ruler.
    return target && rect && target.clientWidth > 0 && range.end > range.start
      ? { target, track: { left: rect.left, width: target.clientWidth, range } }
      : null;
  };

  const capture = (event: ReactPointerEvent, target: HTMLDivElement) => {
    event.preventDefault();
    event.stopPropagation();
    try { target.setPointerCapture?.(event.pointerId); } catch { /* window fallback */ }
  };

  const startDrag = (kind: AnnotationEditKind, sample: Sample, event: ReactPointerEvent, onClick?: () => void) => {
    const p = latest.current;
    if (!p.editable || event.button !== 0 || pointer.current || pending.current ||
      sample.startMs == null || sample.endMs == null) return false;
    const track = trackAtStart();
    if (!track) return false;
    const origin = { start: sample.startMs, end: sample.endMs };
    const limits = p.getLimits(sample, kind, origin);
    if (!limits.legal) {
      setMessage("This legacy interval cannot be edited from this control within the allowed bounds.");
      return false;
    }
    pointer.current = {
      ...track, kind, id: sample.id, sample, origin, pointerId: event.pointerId, x0: event.clientX,
      live: origin, started: kind !== "move", limits: { ...limits, legal: limits.legal }, onClick,
      tolerance: p.snap ? snapPixels * (track.track.range.end - track.track.range.start) / track.track.width : 0,
    };
    setMessage(null);
    setDragging(true);
    capture(event, track.target);
    if (kind !== "move") p.onGestureStart?.(sample.id, kind);
    return true;
  };

  const seekPointer = (gesture: Extract<PointerGesture, { kind: "playhead" }>, clientX: number) => {
    const ms = gesture.grip
      ? gesture.initialMs + timeAtX(clientX, gesture.track, false) - timeAtX(gesture.x0, gesture.track, false)
      : timeAtX(clientX, gesture.track);
    const next = within(Math.round(ms), 0, gesture.durationMs);
    if (next === gesture.lastMs) return;
    gesture.lastMs = next;
    latest.current.onPlayhead(next);
  };

  const startPlayhead = (event: ReactPointerEvent, grip = false) => {
    if (event.button !== 0 || pointer.current || pending.current) return;
    const track = trackAtStart();
    if (!track) return;
    // Pointer capture suppresses the normal focus change. Release an earlier
    // button so the next Space press belongs to playback, not that button.
    if (document.activeElement instanceof HTMLButtonElement) document.activeElement.blur();
    const gesture: Extract<PointerGesture, { kind: "playhead" }> = {
      ...track, kind: "playhead", pointerId: event.pointerId, x0: event.clientX,
      initialMs: latest.current.playheadMs, durationMs: latest.current.durationMs, grip,
    };
    pointer.current = gesture;
    setDragging(true);
    setMessage(null);
    capture(event, track.target);
    latest.current.onGestureStart?.("", "playhead");
    seekPointer(gesture, event.clientX);
  };

  const publish = (sample: Sample, kind: AnnotationEditKind, origin: TimeRange, bounds: TimeRange) => {
    setPreview({ id: sample.id, sample, kind, origin, ...bounds });
    latest.current.onPreview(sample.id, bounds.start, bounds.end, edge(kind, bounds));
  };

  const previewPointer = (gesture: Extract<PointerGesture, { id: string }>, clientX: number) => {
    if (clientX === gesture.x0 && !gesture.started) return;
    if (!gesture.started) {
      gesture.started = true;
      latest.current.onGestureStart?.(gesture.id, gesture.kind);
    }
    const delta = timeAtX(clientX, gesture.track, false) - timeAtX(gesture.x0, gesture.track, false);
    const requested = Math.round(edge(gesture.kind, gesture.origin) + delta);
    const { bounds, limited, snapMs } = clientX === gesture.x0
      ? { bounds: gesture.origin, limited: false }
      : resolveAnnotationEdit(gesture.kind, gesture.origin, gesture.limits.legal, requested, gesture.limits.targets, gesture.tolerance);
    if (!isSame(bounds, gesture.live)) {
      gesture.live = bounds;
      publish(gesture.sample, gesture.kind, gesture.origin, bounds);
    }
    setGuideMs(snapMs);
    setMessage(limited ? limitMessage(gesture.kind, requested, gesture.origin, gesture.limits) : null);
  };

  const commit = async (id: string, bounds: TimeRange) => {
    const ticket = Symbol();
    pending.current = ticket;
    const p = latest.current;
    let result: CommitResult;
    try {
      result = await p.onCommit(id, bounds.start, bounds.end);
    } catch {
      result = { ok: false };
    }
    if (pending.current !== ticket) return;
    pending.current = null;
    setPreview(null);
    setDragging(false);
    if (!result.ok) setMessage(result.message ?? "This interval could not be saved.");
    latest.current.onGestureEnd?.(id, !result.ok);
  };

  useEffect(() => {
    const move = (event: PointerEvent) => {
      const gesture = pointer.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      if (gesture.kind === "playhead") seekPointer(gesture, event.clientX);
      else previewPointer(gesture, event.clientX);
    };
    const finish = (event: PointerEvent) => {
      const gesture = pointer.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      // Sample the actual release coordinate, then detach before invoking callbacks.
      if (gesture.kind === "playhead") seekPointer(gesture, event.clientX);
      else previewPointer(gesture, event.clientX);
      detach();
      setGuideMs(undefined);
      if (gesture.kind === "playhead") {
        setDragging(false);
        latest.current.onGestureEnd?.("", false);
      } else if (!gesture.started) {
        setDragging(false);
        gesture.onClick?.();
      } else if (isSame(gesture.live, gesture.origin)) {
        setPreview(null);
        setDragging(false);
        latest.current.onGestureEnd?.(gesture.id, true);
      } else {
        void commit(gesture.id, gesture.live);
      }
    };
    const cancelPointer = (event: PointerEvent) => {
      if (event.pointerId === pointer.current?.pointerId) cancel();
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || !pointer.current) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", cancelPointer);
    window.addEventListener("lostpointercapture", cancelPointer);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", cancelPointer);
      window.removeEventListener("lostpointercapture", cancelPointer);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", cancel);
      cancel();
      pending.current = null;
    };
  }, [params.sessionId]);

  const nudge = (sample: Sample, kind: AnnotationEditKind, event: KeyboardEvent) => {
    const p = latest.current;
    if (!p.editable || pointer.current || pending.current || sample.startMs == null || sample.endMs == null) return;
    const origin = { start: sample.startMs, end: sample.endMs };
    const limits = p.getLimits(sample, kind, origin);
    if (!limits.legal) return;
    const target = sliderTarget(event, edge(kind, origin), limits.legal, 50);
    if (target == null) return;
    event.preventDefault();
    // Keyboard commands intentionally use the exact step or extreme instead of magnetic snapping.
    const { bounds, limited } = resolveAnnotationEdit(kind, origin, limits.legal, target);
    setMessage(limited ? limitMessage(kind, target, origin, limits) : null);
    if (isSame(origin, bounds)) return;
    setDragging(true);
    p.onGestureStart?.(sample.id, kind);
    publish(sample, kind, origin, bounds);
    void commit(sample.id, bounds);
  };

  const seekKeyboard = (event: KeyboardEvent) => {
    const p = latest.current;
    const legal = { start: 0, end: p.durationMs };
    const next = sliderTarget(event, Math.round(p.playheadMs), legal, 100);
    if (next == null) return;
    event.preventDefault();
    if (pointer.current || pending.current) return;
    p.onGestureStart?.("", "playhead");
    p.onPlayhead(within(next, legal.start, legal.end));
    p.onGestureEnd?.("", false);
  };

  return { preview, message, guideMs, dragging, startDrag, startPlayhead, nudge, seekKeyboard };
}
