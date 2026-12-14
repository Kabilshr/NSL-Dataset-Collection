import { describe, expect, it } from "bun:test";
import type { Sample } from "@nsl/contracts";
import { initialReviewSampleId, nextReviewSampleId } from "./review-selection";

function sample(id: string, overrides: Partial<Sample> = {}): Sample {
  return {
    id,
    sessionId: "session-1",
    labelOrdinal: 1,
    signId: "S1",
    labelNe: "घर",
    repetitionIndex: 1,
    state: "proposed",
    startMs: 0,
    endMs: 1000,
    version: 1,
    createdAtMs: 0,
    updatedAtMs: 0,
    ...overrides,
  };
}

const approved = { state: "reviewed" as const };
const rejected = { state: "invalid" as const };

describe("review sample selection", () => {
  it("opens the first unapproved positive sample after reload", () => {
    const samples = [
      sample("approved", approved),
      sample("proposed"),
      sample("rejected", rejected),
      sample("exported", { state: "exported" }),
    ];
    expect(initialReviewSampleId(samples)).toBe("proposed");
  });

  it("falls back to the first selectable positive when every sample is approved", () => {
    const samples = [sample("exported", { state: "exported" }), sample("reviewed", approved)];
    expect(initialReviewSampleId(samples)).toBe("exported");
  });

  it("ignores negatives, rejected and skipped rows", () => {
    const samples = [
      sample("negative", { labelOrdinal: 0 }),
      sample("rejected", rejected),
      sample("skipped", { state: "skipped" }),
      sample("proposed"),
    ];
    expect(initialReviewSampleId(samples)).toBe("proposed");
    expect(initialReviewSampleId([sample("negative", { labelOrdinal: 0 })])).toBeNull();
  });

  it("advances to the next unapproved sample and keeps approved rows reviewable", () => {
    const samples = [
      sample("a", approved),
      sample("b"),
      sample("c", approved),
      sample("d"),
    ];
    expect(nextReviewSampleId(samples, "b")).toBe("d");
    expect(nextReviewSampleId(samples, "d")).toBe("b");
    expect(nextReviewSampleId([sample("a", approved), sample("b", approved)], "a")).toBe("b");
  });
});
