import type { Sample } from "@nsl/contracts";
import { trustedSourceDurationMs, validSelection } from "./review-bounds";

export type ManualStatus = "reviewed" | "proposed" | "skipped";

export interface StatusAction {
  key: "review" | "reopen" | "exclude" | "terminal";
  label: string;
  state?: ManualStatus;
  disabledReason?: string;
  hint?: string;
}

export function isTerminalState(state: Sample["state"]): boolean {
  return state === "invalid" || state === "skipped";
}

export function isApprovedState(state: Sample["state"]): boolean {
  return state === "reviewed" || state === "exported";
}

/** A state-only review write still needs a persisted, half-open interval. */
export function hasValidSavedBounds(
  sample: Pick<Sample, "startMs" | "endMs">,
  durationMs: number,
  window?: { start: number; end: number } | null,
): boolean {
  const start = sample.startMs ?? null;
  const end = sample.endMs ?? null;
  if (!validSelection(start, end, durationMs)) return false;
  if (trustedSourceDurationMs(durationMs) === null) return false;
  if (window && ((start as number) < window.start || (end as number) > window.end)) return false;
  return true;
}

/**
 * Menu policy: existing states only, terminal rows expose no reactivation,
 * and a dirty draft can never be reviewed through the menu.
 */
export function statusActions(
  sample: Sample,
  options: {
    dirty?: boolean;
    saving?: boolean;
    durationMs?: number;
    window?: { start: number; end: number } | null;
    /** False when the sample has no verified edit window (fixed/unavailable). */
    windowTrusted?: boolean;
  } = {},
): StatusAction[] {
  if (isTerminalState(sample.state)) {
    return [{
      key: "terminal",
      label: "Rejected / excluded records are terminal",
      disabledReason: "No reactivation is available from review.",
      hint: "Selection and playback remain available.",
    }];
  }

  const actions: StatusAction[] = [];
  const blocked = options.saving
    ? "Wait for the current save."
    : options.dirty
      ? "Save or discard the edited bounds first."
      : undefined;

  if (isApprovedState(sample.state)) {
    actions.push({
      key: "reopen",
      label: "Remove approval",
      state: "proposed",
      disabledReason: blocked,
      hint: "Returns this sample to proposed; no bounds change.",
    });
  } else {
    const trusted = options.windowTrusted !== false;
    const saved = trusted && hasValidSavedBounds(sample, options.durationMs ?? 0, options.window);
    actions.push({
      key: "review",
      label: "Mark reviewed",
      state: "reviewed",
      disabledReason: blocked
        ?? (!trusted
          ? "No verified edit window; review cannot be confirmed."
          : saved ? undefined : "Saved bounds are not a valid interval inside the verified window."),
      hint: "Uses the saved bounds and version only.",
    });
  }

  actions.push({
    key: "exclude",
    label: "Exclude",
    state: "skipped",
    disabledReason: blocked,
    hint: "Excluding is terminal for this record.",
  });
  return actions;
}

/** The exact state-only PATCH body: never carries draft bounds. */
export function statusPatch(sample: Pick<Sample, "id" | "version">, state: ManualStatus) {
  return { id: sample.id, expectedVersion: sample.version, state } as const;
}
