import { describe, expect, it } from "bun:test";
import type { Sample, SampleDetail } from "@nsl/contracts";
import {
  bulkRefreshSelectionId,
  bulkTrimAllowed,
  mergeSampleDetail,
  reviewEditControls,
  selectionStartPlan,
  shouldApplyLoadedDraft,
} from "./review-editor-sync";

function sample(id: string, overrides: Partial<Sample> = {}): Sample {
  return {
    id,
    sessionId: "session-1",
    labelOrdinal: 1,
    signId: "S1",
    labelNe: "घर",
    labelEn: "House",
    repetitionIndex: 1,
    state: "proposed",
    startMs: 1000,
    endMs: 2000,
    version: 1,
    createdAtMs: 0,
    updatedAtMs: 0,
    ...overrides,
  };
}

function detail(overrides: Partial<SampleDetail> = {}): SampleDetail {
  return { ...sample("a"), ...overrides };
}

describe("review editor detail synchronization", () => {
  it("replaces the matching sidebar/overview row with the reloaded SampleDetail", () => {
    const rows = [sample("a"), sample("b", { startMs: 3000, endMs: 4000 })];
    const reloaded = detail({
      startMs: 750,
      endMs: 3550,
      version: 3,
      state: "proposed",
      editWindowStartMs: 0,
      editWindowEndMs: 5000,
    });
    const next = mergeSampleDetail(rows, reloaded);
    expect(next[0]).toMatchObject({
      id: "a",
      startMs: 750,
      endMs: 3550,
      version: 3,
      state: "proposed",
      editWindowStartMs: 0,
      editWindowEndMs: 5000,
    });
    expect(next[1]).toBe(rows[1]);
    expect(rows[0]).toMatchObject({ startMs: 1000, endMs: 2000, version: 1 });
  });

  it("keeps the current draft while a same-id reload is pending and resets only on a new id", () => {
    expect(selectionStartPlan("a", "a")).toEqual({
      sameSelection: true,
      resetDraftFromRow: false,
    });
    expect(selectionStartPlan("a", "b")).toEqual({
      sameSelection: false,
      resetDraftFromRow: true,
    });
    expect(selectionStartPlan(null, "a")).toEqual({
      sameSelection: false,
      resetDraftFromRow: true,
    });
  });

  it("refuses to overwrite draft edits made after a selection request started", () => {
    expect(shouldApplyLoadedDraft(4, 4)).toBe(true);
    expect(shouldApplyLoadedDraft(4, 5)).toBe(false);
  });
});

describe("bulk refresh selection guard", () => {
  it("reselects only the still-current selection when nothing newer intervened", () => {
    expect(bulkRefreshSelectionId("a", "a", 7, 7, 2, 2)).toBe("a");
    expect(bulkRefreshSelectionId(null, "a", 7, 7, 2, 2)).toBeNull();
  });

  it("never overrides a newer A-to-B selection or newer draft edits", () => {
    expect(bulkRefreshSelectionId("a", "b", 7, 8, 2, 2)).toBeNull();
    expect(bulkRefreshSelectionId("a", "a", 7, 8, 2, 2)).toBeNull();
    expect(bulkRefreshSelectionId("a", "a", 7, 7, 2, 3)).toBeNull();
  });

  it("guards bulk launch and same-id refresh against dirty, pending or failed editor state", () => {
    expect(bulkTrimAllowed({ dirty: false, pending: false, failed: false })).toBe(true);
    expect(bulkTrimAllowed({ dirty: true, pending: false, failed: false })).toBe(false);
    expect(bulkTrimAllowed({ dirty: false, pending: true, failed: false })).toBe(false);
    expect(bulkTrimAllowed({ dirty: false, pending: false, failed: true })).toBe(false);

    const clean = { dirty: false, pending: false, failed: false };
    expect(bulkRefreshSelectionId("a", "a", 7, 7, 2, 2, clean)).toBe("a");
    expect(bulkRefreshSelectionId("a", "a", 7, 7, 2, 2, { ...clean, dirty: true })).toBeNull();
    expect(bulkRefreshSelectionId("a", "a", 7, 7, 2, 2, { ...clean, pending: true })).toBeNull();
    expect(bulkRefreshSelectionId("a", "a", 7, 7, 2, 2, { ...clean, failed: true })).toBeNull();
  });
});

describe("terminal sample editing controls", () => {
  for (const state of ["invalid", "skipped"] as const) {
    it(`disables bounds editing and approval for ${state} rows while leaving selection playback independent`, () => {
      const controls = reviewEditControls(sample("t", { state }), {
        saving: false,
        trustedWindow: true,
        hasLimits: true,
        selectionValid: true,
        durationMs: 10_000,
      });
      expect(controls).toEqual({
        editDisabled: true,
        sliderDisabled: true,
        approveDisabled: true,
        hasTrustedDuration: true,
      });
    });
  }

  it("keeps editable positive samples enabled when the window and selection are valid", () => {
    expect(reviewEditControls(sample("a"), {
      saving: false,
      trustedWindow: true,
      hasLimits: true,
      selectionValid: true,
      durationMs: 10_000,
    })).toEqual({
      editDisabled: false,
      sliderDisabled: false,
      approveDisabled: false,
      hasTrustedDuration: true,
    });
  });

  it("keeps a missing active sample disabled", () => {
    expect(reviewEditControls(null, {
      saving: false,
      trustedWindow: false,
      hasLimits: false,
      selectionValid: false,
      durationMs: 0,
    })).toEqual({
      editDisabled: true,
      sliderDisabled: true,
      approveDisabled: true,
      hasTrustedDuration: false,
    });
  });

  it("disables interval editing and approval without trusted duration or an editable intersection", () => {
    for (const durationMs of [0, Number.NaN]) {
      const controls = reviewEditControls(sample("a"), {
        saving: false,
        trustedWindow: true,
        hasLimits: true,
        selectionValid: true,
        durationMs,
        editable: true,
      });
      expect(controls).toEqual({
        editDisabled: true,
        sliderDisabled: true,
        approveDisabled: true,
        hasTrustedDuration: false,
      });
    }
    expect(reviewEditControls(sample("a"), {
      saving: false,
      trustedWindow: true,
      hasLimits: true,
      selectionValid: false,
      durationMs: 10_000,
      editable: false,
    })).toEqual({
      editDisabled: true,
      sliderDisabled: true,
      approveDisabled: true,
      hasTrustedDuration: true,
    });
  });
});
