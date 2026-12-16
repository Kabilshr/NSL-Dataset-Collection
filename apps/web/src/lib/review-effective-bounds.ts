import type { Sample } from "@nsl/contracts";
import { validSelection } from "./review-bounds";
import {
  selectionValidInWindow,
  windowContains,
  type EditWindow,
} from "./sample-window";

export interface BoundsInterval {
  startMs: number;
  endMs: number;
}

export interface LastValidDraft extends BoundsInterval {
  sampleId: string;
}

export type EffectiveIntervalSource = "draft" | "last-valid-draft" | "persisted";

export interface EffectiveInterval extends BoundsInterval {
  source: EffectiveIntervalSource;
}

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
 * Persisted intervals stay visible/playable for legacy rows without an edit
 * window, but must respect a trusted window when one exists.
 */
export function validPersistedInterval(
  sample: Pick<Sample, "startMs" | "endMs"> | null,
  durationMs: number,
  editWindow: EditWindow | null,
): BoundsInterval | null {
  if (!sample || sample.startMs == null || sample.endMs == null) return null;
  if (!validSelection(sample.startMs, sample.endMs, durationMs)) return null;
  if (editWindow?.kind === "window" && !windowContains(editWindow, sample.startMs, sample.endMs)) {
    return null;
  }
  return { startMs: sample.startMs, endMs: sample.endMs };
}

export function resolveEffectiveInterval(options: {
  active: (Pick<Sample, "id" | "startMs" | "endMs"> | null);
  draftStartMs: number | null;
  draftEndMs: number | null;
  durationMs: number;
  editWindow: EditWindow | null;
  lastValidDraft: LastValidDraft | null;
}): EffectiveInterval | null {
  const { active, draftStartMs, draftEndMs, durationMs, editWindow, lastValidDraft } = options;
  if (!active) return null;

  const currentDraft = validDraftInterval(draftStartMs, draftEndMs, durationMs, editWindow);
  if (currentDraft) return { ...currentDraft, source: "draft" };

  if (lastValidDraft && lastValidDraft.sampleId === active.id) {
    const valid = validSelection(lastValidDraft.startMs, lastValidDraft.endMs, durationMs) &&
      (editWindow?.kind !== "window" || windowContains(editWindow, lastValidDraft.startMs, lastValidDraft.endMs));
    if (valid) {
      return {
        startMs: lastValidDraft.startMs,
        endMs: lastValidDraft.endMs,
        source: "last-valid-draft",
      };
    }
  }

  const persisted = validPersistedInterval(active, durationMs, editWindow);
  return persisted ? { ...persisted, source: "persisted" } : null;
}
