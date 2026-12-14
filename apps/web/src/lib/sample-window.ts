import type { Sample } from "@nsl/contracts";
import { validSelection } from "./review-bounds";

export type EditWindow =
  | { kind: "window"; start: number; end: number; provenance: "derived"; source?: string }
  | { kind: "fixed"; start: number; end: number; reason: string }
  | { kind: "unavailable"; reason: string };

const finiteInterval = (start: number | null | undefined, end: number | null | undefined) =>
  start != null && end != null && Number.isFinite(start) && Number.isFinite(end) && end > start;

/**
 * The editable interval comes only from the backend's shared derived window
 * (`editWindowStartMs`/`editWindowEndMs`). Raw `attemptStartMs`/`attemptEndMs`
 * are deliberately NOT trusted: the backend omits the derived fields when the
 * attempt is malformed or disjoint from the verified capture timeline. Without
 * the derived fields an existing saved range is inspectable but not editable or
 * approvable (`fixed`); no saved range is `unavailable`.
 */
export function sampleEditWindow(sample: Sample, durationMs: number): EditWindow {
  const clamp = (start: number, end: number): { start: number; end: number } | null => {
    const boundedStart = Math.max(0, start);
    const boundedEnd = durationMs > 0 ? Math.min(durationMs, end) : end;
    return boundedEnd > boundedStart ? { start: boundedStart, end: boundedEnd } : null;
  };

  if (finiteInterval(sample.editWindowStartMs, sample.editWindowEndMs)) {
    const bounded = clamp(sample.editWindowStartMs!, sample.editWindowEndMs!);
    if (bounded) {
      return {
        kind: "window",
        ...bounded,
        provenance: "derived",
        source: sample.editWindowSource,
      };
    }
  }
  if (finiteInterval(sample.startMs, sample.endMs)) {
    return {
      kind: "fixed",
      start: sample.startMs!,
      end: sample.endMs!,
      reason: "No verified edit window; this legacy range cannot expand.",
    };
  }
  return {
    kind: "unavailable",
    reason: "No verified edit window or saved interval; bounds cannot be changed.",
  };
}

export function windowLimits(window: EditWindow): { start: number; end: number } | null {
  return window.kind === "unavailable" ? null : { start: window.start, end: window.end };
}

export function windowContains(window: EditWindow, start: number | null, end: number | null): boolean {
  if (window.kind === "unavailable") return false;
  if (start == null || end == null) return false;
  return start >= window.start && end <= window.end;
}

export function selectionValidInWindow(
  window: EditWindow,
  start: number | null,
  end: number | null,
  durationMs: number,
): boolean {
  return validSelection(start, end, durationMs) && windowContains(window, start, end);
}

export function windowFeedback(window: EditWindow): string {
  if (window.kind === "window") {
    const source = window.source ?? window.provenance;
    const label = source === "capture"
      ? "verified capture provenance"
      : source === "attempt"
        ? "the recorded attempt"
        : source === "proposal"
          ? "the automatic proposal"
          : "verified provenance";
    return `Editable window from ${label} (${window.start}–${window.end} ms).`;
  }
  if (window.kind === "fixed") return `${window.reason} It stays ${window.start}–${window.end} ms.`;
  return window.reason;
}
