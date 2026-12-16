import type { Sample, SampleDetail } from "@nsl/contracts";
import { trustedSourceDurationMs } from "./review-bounds";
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

export interface EditorCommitCapture {
  dirty: boolean;
  pending: boolean;
  failed: boolean;
}

/** Bulk trim mutates server versions, so launch/refresh must wait for a clean editor. */
export function bulkTrimAllowed(capture: EditorCommitCapture): boolean {
  return !capture.dirty && !capture.pending && !capture.failed;
}

/**
 * After a bulk-trim list refresh, reselect the detail only when the same
 * selection, request generation and draft still own the editor and no local
 * draft, pending write or failed marker would be discarded.
 */
export function bulkRefreshSelectionId(
  selectedId: string | null,
  currentActiveId: string | null,
  selectionTokenAtStart: number,
  currentSelectionToken: number,
  editMarkAtStart: number,
  currentEditMark: number,
  commit?: EditorCommitCapture,
): string | null {
  if (!selectedId) return null;
  if (currentActiveId !== selectedId) return null;
  if (currentSelectionToken !== selectionTokenAtStart) return null;
  if (currentEditMark !== editMarkAtStart) return null;
  if (commit && !bulkTrimAllowed(commit)) return null;
  return selectedId;
}

export interface ReviewEditControls {
  editDisabled: boolean;
  sliderDisabled: boolean;
  approveDisabled: boolean;
  hasTrustedDuration: boolean;
}

export function reviewEditControls(
  active: Pick<Sample, "labelOrdinal" | "state"> | null,
  options: {
    saving: boolean;
    trustedWindow: boolean;
    hasLimits: boolean;
    selectionValid: boolean;
    durationMs: number;
    /** Resolved editable interval; empty intersections and legacy rows are false. */
    editable?: boolean;
  },
): ReviewEditControls {
  const terminal = active !== null && isTerminalState(active.state);
  const hasTrustedDuration = trustedSourceDurationMs(options.durationMs) !== null;
  const editable = hasTrustedDuration && options.trustedWindow && options.hasLimits &&
    options.editable !== false;
  const editDisabled = !active || options.saving || terminal || !editable;
  return {
    editDisabled,
    sliderDisabled: editDisabled,
    approveDisabled: !active || active.labelOrdinal <= 0 || options.saving || terminal ||
      !editable || !options.selectionValid,
    hasTrustedDuration,
  };
}
