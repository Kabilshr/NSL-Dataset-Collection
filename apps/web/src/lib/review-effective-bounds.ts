import type { Sample } from "@nsl/contracts";
import { trustedSourceDurationMs, validSelection } from "./review-bounds";
import {
  selectionValidInWindow,
  type EditWindow,
} from "./sample-window";

export interface BoundsInterval {
  startMs: number;
  endMs: number;
}

export interface LastValidDraft extends BoundsInterval {
  sampleId: string;
}

export type EffectiveIntervalSource = "draft" | "last-valid-draft" | "initialized" | "persisted";

export interface EffectiveInterval extends BoundsInterval {
  source: EffectiveIntervalSource;
  /** True only when the interval lives inside a trusted window and can be edited/saved. */
  editable: boolean;
}

export type IntervalSample = Pick<Sample, "id" | "labelOrdinal" | "startMs" | "endMs">;

/** Draft bounds only override when editable inside the trusted window. */
export function validDraftInterval(
  startMs: number | null,
  endMs: number | null,
  durationMs: number,
  editWindow: EditWindow | null,
): BoundsInterval | null {
  if (startMs === null || endMs === null) return null;
  if (editWindow?.kind !== "window") return null;
  if (!selectionValidInWindow(editWindow, startMs, endMs, durationMs)) return null;
  return { startMs, endMs };
}

/**
 * Source-bounded persisted footage for authorization/effective intervals.
 * Requires a stable authoritative duration.
 */
export function validPersistedInterval(
  sample: Pick<Sample, "startMs" | "endMs"> | null,
  durationMs: number,
): BoundsInterval | null {
  if (!sample) return null;
  if (!validSelection(sample.startMs ?? null, sample.endMs ?? null, durationMs)) return null;
  return { startMs: sample.startMs as number, endMs: sample.endMs as number };
}

/**
 * Source-bounded persisted footage for safe inspection. The caller supplies an
 * already-normalized integer duration (authoritative when present, otherwise
 * known native media duration); this never authorizes mutations.
 */
export function validInspectionPersistedInterval(
  sample: Pick<Sample, "startMs" | "endMs"> | null,
  inspectionDurationMs: number | null | undefined,
): BoundsInterval | null {
  const duration = trustedSourceDurationMs(inspectionDurationMs);
  if (!sample || duration === null) return null;
  if (!validSelection(sample.startMs ?? null, sample.endMs ?? null, duration)) return null;
  return { startMs: sample.startMs as number, endMs: sample.endMs as number };
}

/** Authoritative nonempty saved/window intersection for positive samples. */
export function initialPersistedIntersection(
  saved: BoundsInterval | null,
  editWindow: EditWindow | null,
): BoundsInterval | null {
  if (!saved || editWindow?.kind !== "window") return null;
  const start = Math.max(saved.startMs, editWindow.start);
  const end = Math.min(saved.endMs, editWindow.end);
  return end > start ? { startMs: start, endMs: end } : null;
}

export interface IntervalAuthority {
  authoritativeDurationMs: number | null;
  inspectionDurationMs: number | null;
  editWindow: EditWindow | null;
  savedInterval: BoundsInterval | null;
  savedBoundsAbsent: boolean;
  initialInterval: BoundsInterval | null;
  /** Positive row with trusted duration/window and either intersection or no saved bounds at all. */
  editable: boolean;
  /** Valid saved interval wholly disjoint from the trusted window. */
  emptyIntersection: boolean;
}

export function boundsAreAbsent(sample: Pick<Sample, "startMs" | "endMs"> | null): boolean {
  return !!sample && sample.startMs == null && sample.endMs == null;
}

/**
 * Shared authority/eligibility resolver. Strict authoritative duration and
 * derived window govern editing; native media duration is inspection-only for
 * source-bounded legacy rows when the authoritative duration is absent.
 */
export function reviewIntervalAuthority(options: {
  sample: (IntervalSample & Partial<Pick<Sample,
    "editWindowStartMs" | "editWindowEndMs" | "editWindowSource">>) | null;
  durationMs: number;
  editWindow: EditWindow | null;
  inspectionDurationMs?: number | null;
}): IntervalAuthority {
  const authoritative = trustedSourceDurationMs(options.durationMs);
  const inspection = authoritative ?? trustedSourceDurationMs(options.inspectionDurationMs);
  const saved = validInspectionPersistedInterval(options.sample, inspection);
  const absent = boundsAreAbsent(options.sample);
  const positive = !!options.sample && options.sample.labelOrdinal > 0;
  const trustedWindow = authoritative !== null && options.editWindow?.kind === "window"
    ? options.editWindow
    : null;
  const initial = positive && trustedWindow
    ? initialPersistedIntersection(saved, trustedWindow)
    : null;
  const emptyIntersection = positive && trustedWindow !== null && saved !== null && initial === null;
  const editable = positive && trustedWindow !== null &&
    (initial !== null || (saved === null && absent));
  return {
    authoritativeDurationMs: authoritative,
    inspectionDurationMs: inspection,
    editWindow: options.editWindow,
    savedInterval: saved,
    savedBoundsAbsent: absent,
    initialInterval: initial,
    editable,
    emptyIntersection,
  };
}

/**
 * Shared review interval resolver. Initialization is derived locally from the
 * saved bounds and the trusted window; it never mutates persisted bounds.
 */
export function resolveEffectiveInterval(options: {
  active: (IntervalSample & Partial<Pick<Sample,
    "editWindowStartMs" | "editWindowEndMs" | "editWindowSource">>) | null;
  draftStartMs: number | null;
  draftEndMs: number | null;
  durationMs: number;
  editWindow: EditWindow | null;
  lastValidDraft: LastValidDraft | null;
  inspectionDurationMs?: number | null;
}): EffectiveInterval | null {
  const {
    active, draftStartMs, draftEndMs, durationMs, editWindow, lastValidDraft,
    inspectionDurationMs,
  } = options;
  if (!active) return null;
  const authority = reviewIntervalAuthority({ sample: active, durationMs, editWindow, inspectionDurationMs });
  const trustedDuration = authority.authoritativeDurationMs;

  if (!authority.editable) {
    // Legacy saved footage, negative rows and empty intersections remain
    // inspectable/payable when source-bounded, but not editable/approvable.
    return authority.savedInterval
      ? { ...authority.savedInterval, source: "persisted", editable: false }
      : null;
  }

  if (trustedDuration !== null && editWindow?.kind === "window") {
    const currentDraft = validDraftInterval(draftStartMs, draftEndMs, trustedDuration, editWindow);
    if (currentDraft) return { ...currentDraft, source: "draft", editable: true };

    if (lastValidDraft && lastValidDraft.sampleId === active.id) {
      const lastValid = validDraftInterval(
        lastValidDraft.startMs,
        lastValidDraft.endMs,
        trustedDuration,
        editWindow,
      );
      if (lastValid) return { ...lastValid, source: "last-valid-draft", editable: true };
    }
  }

  if (authority.initialInterval) {
    const sameAsSaved = authority.savedInterval !== null &&
      authority.initialInterval.startMs === authority.savedInterval.startMs &&
      authority.initialInterval.endMs === authority.savedInterval.endMs;
    return {
      ...authority.initialInterval,
      source: sameAsSaved ? "persisted" : "initialized",
      editable: true,
    };
  }

  // Trusted positive row with absent saved bounds can enter a first manual
  // interval, but has no effective interval until a valid draft exists.
  return null;
}
