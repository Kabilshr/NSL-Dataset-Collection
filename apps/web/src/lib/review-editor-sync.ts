import type { Sample, SampleDetail } from "@nsl/contracts";
import { isTerminalState } from "./sample-status";

/** Replace one sidebar/overview row with a freshly loaded authoritative detail. */
export function mergeSampleDetail(
  samples: readonly Sample[],
  detail: SampleDetail,
): Sample[] {
  return samples.map((sample) => (sample.id === detail.id ? detail : sample));
}

export interface SelectionStartPlan {
  sameSelection: boolean;
  /** A same-id reload keeps the current draft until fresh detail succeeds. */
  resetDraftFromRow: boolean;
}

export function selectionStartPlan(
  currentActiveId: string | null,
  requestedId: string,
): SelectionStartPlan {
  const sameSelection = currentActiveId === requestedId;
  return { sameSelection, resetDraftFromRow: !sameSelection };
}

/** A late selection response must not overwrite edits made while it loaded. */
export function shouldApplyLoadedDraft(
  editMarkAtRequest: number,
  currentEditMark: number,
): boolean {
  return editMarkAtRequest === currentEditMark;
}

/**
 * After a bulk-trim list refresh, reselect the detail only when the same
 * selection, request generation and draft still own the editor.
 */
export function bulkRefreshSelectionId(
  selectedId: string | null,
  currentActiveId: string | null,
  selectionTokenAtStart: number,
  currentSelectionToken: number,
  editMarkAtStart: number,
  currentEditMark: number,
): string | null {
  if (!selectedId) return null;
  if (currentActiveId !== selectedId) return null;
  if (currentSelectionToken !== selectionTokenAtStart) return null;
  if (currentEditMark !== editMarkAtStart) return null;
  return selectedId;
}

export interface ReviewEditControls {
  editDisabled: boolean;
  sliderDisabled: boolean;
  approveDisabled: boolean;
}

export function reviewEditControls(
  active: Pick<Sample, "labelOrdinal" | "state"> | null,
  options: {
    saving: boolean;
    trustedWindow: boolean;
    hasLimits: boolean;
    selectionValid: boolean;
    durationMs: number;
  },
): ReviewEditControls {
  const terminal = active !== null && isTerminalState(active.state);
  const editDisabled = !active || options.saving || terminal ||
    !options.trustedWindow || !options.hasLimits;
  return {
    editDisabled,
    sliderDisabled: editDisabled || options.durationMs <= 0,
    approveDisabled: !active || active.labelOrdinal <= 0 || options.saving || terminal ||
      !options.selectionValid,
  };
}
