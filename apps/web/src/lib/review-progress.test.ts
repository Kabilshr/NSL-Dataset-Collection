import { describe, expect, it } from "bun:test";
import type { Sample } from "@nsl/contracts";
import { reviewProgress } from "./review-progress";

type Countable = Pick<Sample, "labelOrdinal" | "state">;

function sample(labelOrdinal: number, state: Sample["state"]): Countable {
  return { labelOrdinal, state };
}

describe("reviewProgress", () => {
  it("splits positive signs from negative samples", () => {
    const progress = reviewProgress([
      sample(1, "reviewed"),
      sample(1, "proposed"),
      sample(0, "reviewed"),
      sample(0, "exported"),
      sample(0, "proposed"),
    ]);

    expect(progress.positive).toEqual({ reviewed: 1, total: 2 });
    expect(progress.negative).toEqual({ reviewed: 2, total: 3 });
  });

  it("counts automatic negatives only in the negative denominator", () => {
    const progress = reviewProgress([
      sample(2, "reviewed"),
      sample(0, "proposed"),
      sample(0, "pending"),
      sample(0, "proposed"),
    ]);

    expect(progress.positive).toEqual({ reviewed: 1, total: 1 });
    expect(progress.negative).toEqual({ reviewed: 0, total: 3 });
  });

  it("excludes rejected and skipped rows from both denominators", () => {
    const progress = reviewProgress([
      sample(1, "invalid"),
      sample(1, "skipped"),
      sample(0, "invalid"),
      sample(0, "skipped"),
      sample(1, "exported"),
    ]);

    expect(progress.positive).toEqual({ reviewed: 1, total: 1 });
    expect(progress.negative).toEqual({ reviewed: 0, total: 0 });
  });

  it("returns zeroes for an empty session", () => {
    expect(reviewProgress([])).toEqual({
      positive: { reviewed: 0, total: 0 },
      negative: { reviewed: 0, total: 0 },
    });
  });

  it("does not report reviewed negatives without reviewed positives", () => {
    const progress = reviewProgress([sample(1, "proposed"), sample(0, "reviewed")]);

    expect(progress.positive).toEqual({ reviewed: 0, total: 1 });
    expect(progress.negative).toEqual({ reviewed: 1, total: 1 });
  });
});
