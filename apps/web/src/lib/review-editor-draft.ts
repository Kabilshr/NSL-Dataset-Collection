import type { Sample } from "@nsl/contracts";
import { parseMilliseconds, trustedSourceDurationMs } from "./review-bounds";
import {
  initialPersistedIntersection,
  resolveEffectiveInterval,
  validDraftInterval,
  validPersistedInterval,
  type EffectiveInterval,
  type LastValidDraft,
} from "./review-effective-bounds";
import { sampleEditWindow, type EditWindow } from "./sample-window";

export interface Draft {
  start: string;
  end: string;
}

export interface DraftEditState {
  draft: Draft;
  lastValidDraft: LastValidDraft | null;
}

export interface DraftEditContext {
  active: Pick<Sample, "id" | "labelOrdinal" | "startMs" | "endMs"> | null;
  durationMs: number;
  editWindow: EditWindow | null;
}

function applyDraft(
  state: DraftEditState,
  draft: Draft,
  context: DraftEditContext,
): DraftEditState {
  const { active, durationMs, editWindow } = context;
  if (!active) return { draft, lastValidDraft: state.lastValidDraft };
  const valid = validDraftInterval(
    parseMilliseconds(draft.start),
    parseMilliseconds(draft.end),
    durationMs,
    editWindow,
  );
  if (!valid) return { draft, lastValidDraft: state.lastValidDraft };
  return {
    draft,
    lastValidDraft: {
      sampleId: active.id,
      startMs: valid.startMs,
      endMs: valid.endMs,
    },
  };
}

export function startFieldEdit(
  state: DraftEditState,
  rawValue: string,
  context: DraftEditContext,
): DraftEditState {
  return applyDraft(state, { ...state.draft, start: rawValue }, context);
}

export function endFieldEdit(
  state: DraftEditState,
  rawValue: string,
  context: DraftEditContext,
): DraftEditState {
  return applyDraft(state, { ...state.draft, end: rawValue }, context);
}

export function sliderRangeEdit(
  state: DraftEditState,
  values: readonly [number, number],
  context: DraftEditContext,
): DraftEditState {
  return applyDraft(state, {
    start: String(Math.round(values[0])),
    end: String(Math.round(values[1])),
  }, context);
}

/** Normalize raw Radix slider values against the current displayed fallback. */
export function sliderRangeValues(
  values: readonly number[],
  fallbackStart: number,
  fallbackEnd: number,
): [number, number] {
  return [
    Math.round(values[0] ?? fallbackStart),
    Math.round(values[1] ?? fallbackEnd),
  ];
}

/**
 * Apply one slider value pair. Radix fires `onValueCommit` before
 * `onValueChange` for keyboard steps/Home/End, so the commit handler must be
 * able to apply its own values; a later duplicate change callback is a no-op.
 */
export function applySliderRange(
  state: DraftEditState,
  values: readonly [number, number],
  context: DraftEditContext,
): { state: DraftEditState; changed: boolean } {
  if (String(values[0]) === state.draft.start && String(values[1]) === state.draft.end) {
    return { state, changed: false };
  }
  return { state: sliderRangeEdit(state, values, context), changed: true };
}

export function effectiveDraftInterval(
  state: DraftEditState,
  context: DraftEditContext,
): EffectiveInterval | null {
  return resolveEffectiveInterval({
    active: context.active,
    draftStartMs: parseMilliseconds(state.draft.start),
    draftEndMs: parseMilliseconds(state.draft.end),
    durationMs: context.durationMs,
    editWindow: context.editWindow,
    lastValidDraft: state.lastValidDraft,
  });
}

/**
 * Local initialization draft for a positive sample: the nonempty intersection
 * of saved bounds and the trusted edit window. It is never written back.
 */
export function initialDraftForSample(
  sample: Pick<Sample, "labelOrdinal" | "startMs" | "endMs"> & Partial<Pick<Sample,
    "id" | "editWindowStartMs" | "editWindowEndMs" | "editWindowSource">>,
  durationMs: number | null | undefined,
): Draft | null {
  const duration = trustedSourceDurationMs(durationMs);
  if (duration === null || sample.labelOrdinal <= 0) return null;
  const window = sampleEditWindow(sample, duration);
  if (window.kind !== "window") return null;
  const saved = validPersistedInterval(sample, duration);
  const initial = initialPersistedIntersection(saved, window);
  return initial
    ? { start: String(initial.startMs), end: String(initial.endMs) }
    : null;
}
