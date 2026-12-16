import type { Sample } from "@nsl/contracts";
import { parseMilliseconds } from "./review-bounds";
import {
  resolveEffectiveInterval,
  validDraftInterval,
  type EffectiveInterval,
  type LastValidDraft,
} from "./review-effective-bounds";
import type { EditWindow } from "./sample-window";

export interface Draft {
  start: string;
  end: string;
}

export interface DraftEditState {
  draft: Draft;
  lastValidDraft: LastValidDraft | null;
}

export interface DraftEditContext {
  active: Pick<Sample, "id" | "startMs" | "endMs"> | null;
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
