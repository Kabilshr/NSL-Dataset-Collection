import type { Sample } from "@nsl/contracts";
import { trustedSourceDurationMs, validSelection } from "./review-bounds";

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
 *
 * A derived window is only trusted with a valid authoritative source duration.
 * The window is clamped to the source only when that duration is valid.
 */
export type EditWindowSample = Pick<Sample, "labelOrdinal" | "startMs" | "endMs"> &
  Partial<Pick<Sample, "id" | "editWindowStartMs" | "editWindowEndMs" | "editWindowSource">>;

export function sampleEditWindow(sample: EditWindowSample, durationMs: number): EditWindow {
  const duration = trustedSourceDurationMs(durationMs);
  if (duration === null) {
    return {
      kind: "unavailable",
      reason: "No verified source duration; bounds cannot be edited or approved.",
    };
  }
  const clamp = (start: number, end: number): { start: number; end: number } | null => {
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    const boundedStart = Math.max(0, start);
    const boundedEnd = Math.min(duration, end);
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
  if (window.kind === "unavailable") return window.reason;
  if (window.kind === "fixed") return `${window.reason} It stays ${window.start}–${window.end} ms.`;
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
