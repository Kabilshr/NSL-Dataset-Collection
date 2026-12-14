import { describe, expect, it } from "bun:test";
import type { Sample } from "@nsl/contracts";
import { sampleEditWindow, windowLimits } from "./sample-window";
import { hasValidSavedBounds, statusActions, statusPatch } from "./sample-status";

function sample(overrides: Partial<Sample> = {}): Sample {
  return {
    id: "s1", sessionId: "session", labelOrdinal: 1, signId: "S1", labelNe: "घर", labelEn: "House",
    repetitionIndex: 1, state: "proposed", startMs: 1000, endMs: 2000, version: 7,
    createdAtMs: 0, updatedAtMs: 0, ...overrides,
  };
}

const actions = (input: Sample, options = {}) => statusActions(input, { durationMs: 10_000, ...options });
const labels = (input: Sample, options = {}) => actions(input, options).map((action) => action.label);

describe("sample status policy", () => {
  it("offers review and terminal exclusion for a proposed sample", () => {
    const next = actions(sample());
    expect(next.map((action) => action.key)).toEqual(["review", "exclude"]);
    expect(next[0]?.state).toBe("reviewed");
    expect(next[1]?.state).toBe("skipped");
    expect(next.every((action) => !action.disabledReason)).toBe(true);
  });

  it("never carries draft bounds in the status patch", () => {
    expect(statusPatch({ id: "s1", version: 7 }, "reviewed"))
      .toEqual({ id: "s1", expectedVersion: 7, state: "reviewed" });
  });

  it("uses the saved bounds, not an in-flight draft", () => {
    expect(labels(sample())).toContain("Mark reviewed");
    expect(actions(sample())[0]?.disabledReason).toBeUndefined();
    expect(hasValidSavedBounds(sample({ startMs: undefined }), 10_000)).toBe(false);
    expect(hasValidSavedBounds(sample({ startMs: 2000, endMs: 1000 }), 10_000)).toBe(false);
    expect(hasValidSavedBounds(sample({ endMs: 12_000 }), 10_000)).toBe(false);
    expect(hasValidSavedBounds(sample(), 10_000, { start: 0, end: 1500 })).toBe(false);
  });

  it("derives the trusted-window gate from sample-window", () => {
    const fixedWindow = sampleEditWindow(sample(), 10_000);
    expect(fixedWindow.kind).toBe("fixed");
    const fixedActions = statusActions(sample(), {
      durationMs: 10_000,
      window: windowLimits(fixedWindow),
      windowTrusted: fixedWindow.kind === "window",
    });
    expect(fixedActions[0]?.state).toBe("reviewed");
    expect(fixedActions[0]?.disabledReason).toBe("No verified edit window; review cannot be confirmed.");

    const unavailableWindow = sampleEditWindow(sample({ startMs: undefined, endMs: undefined }), 10_000);
    expect(unavailableWindow.kind).toBe("unavailable");
    expect(statusActions(sample({ startMs: undefined, endMs: undefined }), {
      durationMs: 10_000,
      window: windowLimits(unavailableWindow),
      windowTrusted: unavailableWindow.kind === "window",
    })[0]?.disabledReason).toBe("No verified edit window; review cannot be confirmed.");

    const derivedAttempt = sample({
      editWindowStartMs: 0, editWindowEndMs: 4000, editWindowSource: "attempt",
    });
    const attemptWindow = sampleEditWindow(derivedAttempt, 10_000);
    expect(attemptWindow.kind).toBe("window");
    expect(statusActions(derivedAttempt, {
      durationMs: 10_000,
      window: windowLimits(attemptWindow),
      windowTrusted: attemptWindow.kind === "window",
    })[0]?.disabledReason).toBeUndefined();

    // Raw attempt fields alone are not a derived window and cannot approve.
    const rawAttempt = sample({ attemptStartMs: 0, attemptEndMs: 4000 });
    const rawAttemptWindow = sampleEditWindow(rawAttempt, 10_000);
    expect(rawAttemptWindow.kind).toBe("fixed");
    expect(statusActions(rawAttempt, {
      durationMs: 10_000,
      window: windowLimits(rawAttemptWindow),
      windowTrusted: rawAttemptWindow.kind === "window",
    })[0]?.disabledReason).toBe("No verified edit window; review cannot be confirmed.");
  });

  it("never confirms review without a trusted edit window", () => {
    const fixed = actions(sample(), { window: { start: 1000, end: 2000 }, windowTrusted: false });
    expect(fixed[0]?.disabledReason).toBe("No verified edit window; review cannot be confirmed.");
    // Reopening or excluding an already-approved record remains available.
    const approved = actions(sample({ state: "reviewed" }), { windowTrusted: false });
    expect(approved[0]?.key).toBe("reopen");
    expect(approved[0]?.disabledReason).toBeUndefined();
    expect(approved[1]?.key).toBe("exclude");
  });

  it("disables every mutation while the active draft is dirty", () => {
    const next = actions(sample(), { dirty: true });
    expect(next.map((action) => action.disabledReason))
      .toEqual(["Save or discard the edited bounds first.", "Save or discard the edited bounds first."]);
  });

  it("disables every mutation while a save is running", () => {
    expect(actions(sample(), { saving: true }).map((action) => action.disabledReason))
      .toEqual(["Wait for the current save.", "Wait for the current save."]);
  });

  it("offers only removal of approval for reviewed/exported samples", () => {
    for (const state of ["reviewed", "exported"] as const) {
      const next = actions(sample({ state }));
      expect(next.map((action) => action.key)).toEqual(["reopen", "exclude"]);
      expect(next[0]?.state).toBe("proposed");
    }
  });

  it("shows no reactivation for rejected or excluded records", () => {
    for (const state of ["invalid", "skipped"] as const) {
      const next = actions(sample({ state }));
      expect(next).toHaveLength(1);
      expect(next[0]?.key).toBe("terminal");
      expect(next[0]?.state).toBeUndefined();
      expect(next[0]?.disabledReason).toContain("No reactivation");
    }
  });
});
