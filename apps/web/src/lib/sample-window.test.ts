import { describe, expect, it } from "bun:test";
import type { Sample } from "@nsl/contracts";
import {
  sampleEditWindow,
  selectionValidInWindow,
  windowFeedback,
  windowLimits,
} from "./sample-window";

function sample(overrides: Partial<Sample> = {}): Sample {
  return {
    id: "s1", sessionId: "session", labelOrdinal: 1, signId: "S1", labelNe: "घर", labelEn: "House",
    repetitionIndex: 1, state: "proposed", startMs: 1000, endMs: 2000, version: 1,
    createdAtMs: 0, updatedAtMs: 0, ...overrides,
  };
}

describe("derived edit window", () => {
  it("prefers verified derived fields over attempt and saved bounds", () => {
    const window = sampleEditWindow(sample({
      startMs: 1000, endMs: 2000, attemptStartMs: 500, attemptEndMs: 2500,
      editWindowStartMs: 800, editWindowEndMs: 2200, editWindowSource: "capture",
    }), 10_000);
    expect(window).toEqual({ kind: "window", start: 800, end: 2200, provenance: "derived", source: "capture" });
    expect(windowFeedback(window)).toContain("verified capture provenance");
  });

  it("accepts derived attempt-source fields", () => {
    const window = sampleEditWindow(sample({
      startMs: 1000, endMs: 2000,
      attemptStartMs: 600, attemptEndMs: 2400,
      editWindowStartMs: 650, editWindowEndMs: 2300, editWindowSource: "attempt",
    }), 10_000);
    expect(window).toEqual({
      kind: "window", start: 650, end: 2300, provenance: "derived", source: "attempt",
    });
    expect(windowFeedback(window)).toContain("recorded attempt");
  });

  it("does not trust raw attempt fields without the derived window", () => {
    const window = sampleEditWindow(sample({ attemptStartMs: 600, attemptEndMs: 2400 }), 10_000);
    expect(window).toEqual({
      kind: "fixed", start: 1000, end: 2000,
      reason: "No verified edit window; this legacy range cannot expand.",
    });
    expect(windowLimits(window)).toEqual({ start: 1000, end: 2000 });
    expect(windowFeedback(window)).toContain("cannot expand");
  });

  it("does not invent a window from raw attempt fields for an unbounded sample", () => {
    const window = sampleEditWindow(sample({
      startMs: undefined, endMs: undefined, attemptStartMs: 600, attemptEndMs: 2400,
    }), 10_000);
    expect(window.kind).toBe("unavailable");
    expect(windowLimits(window)).toBeNull();
  });

  it("does not fall back to raw attempts when the derived window is malformed", () => {
    const window = sampleEditWindow(sample({
      attemptStartMs: 500, attemptEndMs: 2500,
      editWindowStartMs: 2200, editWindowEndMs: 2200, editWindowSource: "attempt",
    }), 10_000);
    expect(window).toEqual({
      kind: "fixed", start: 1000, end: 2000,
      reason: "No verified edit window; this legacy range cannot expand.",
    });
  });

  it("cannot expand a legacy range without verified provenance", () => {
    const window = sampleEditWindow(sample(), 10_000);
    expect(window).toEqual({
      kind: "fixed", start: 1000, end: 2000,
      reason: "No verified edit window; this legacy range cannot expand.",
    });
    expect(windowLimits(window)).toEqual({ start: 1000, end: 2000 });
    expect(windowFeedback(window)).toContain("cannot expand");
  });

  it("reports unavailable instead of inventing a window", () => {
    const window = sampleEditWindow(sample({ startMs: undefined, endMs: undefined }), 10_000);
    expect(window.kind).toBe("unavailable");
    expect(windowLimits(window)).toBeNull();
    expect(windowFeedback(window)).toContain("cannot be changed");
    expect(sampleEditWindow(sample({ startMs: undefined, endMs: undefined }), 10_000)).toEqual({
      kind: "unavailable",
      reason: "No verified edit window or saved interval; bounds cannot be changed.",
    });
  });

  it("clamps the derived window to the verified source duration", () => {
    const window = sampleEditWindow(sample({
      editWindowStartMs: 0, editWindowEndMs: 12_000, editWindowSource: "attempt",
    }), 10_000);
    expect(window).toEqual({ kind: "window", start: 0, end: 10_000, provenance: "derived", source: "attempt" });
    expect(sampleEditWindow(sample({ editWindowStartMs: 12_000, editWindowEndMs: 13_000 }), 10_000).kind)
      .toBe("fixed");
  });

  it("fails closed on 0/null/NaN source duration even with derived fields", () => {
    for (const duration of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
      const window = sampleEditWindow(sample({
        editWindowStartMs: 0, editWindowEndMs: 4000, editWindowSource: "attempt",
      }), duration);
      expect(window.kind).toBe("unavailable");
      expect(windowLimits(window)).toBeNull();
      expect(windowFeedback(window)).toContain("No verified source duration");
    }
  });

  it("keeps selection validation and window membership in one decision", () => {
    const window = sampleEditWindow(sample({
      editWindowStartMs: 500, editWindowEndMs: 2500, editWindowSource: "attempt",
    }), 10_000);
    expect(selectionValidInWindow(window, 600, 2400, 10_000)).toBe(true);
    expect(selectionValidInWindow(window, 400, 2400, 10_000)).toBe(false);
    expect(selectionValidInWindow(window, 600, 2600, 10_000)).toBe(false);
    expect(selectionValidInWindow(window, 600, 2400, 2000)).toBe(false);
    expect(selectionValidInWindow(window, 600, 2400, 0)).toBe(false);
    expect(selectionValidInWindow(window, 600, 2400, Number.NaN)).toBe(false);
    expect(selectionValidInWindow(sampleEditWindow(sample({ startMs: undefined, endMs: undefined }), 10_000), 0, 1, 10_000))
      .toBe(false);
  });
});
