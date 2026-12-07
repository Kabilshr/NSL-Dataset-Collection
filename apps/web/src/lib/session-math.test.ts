import { describe, expect, it } from "bun:test";
import {
  estimateDurationMs,
  estimateRemainingMs,
  nextPosition,
  progressPercent,
  sessionPlan,
} from "./session-math";

function detail(labels: Array<[number, string, string, number, number]>): Parameters<typeof sessionPlan>[0] {
  return {
    labels: labels.map(([ordinal, signId, labelNe, repetitions, completed]) => ({
      ordinal,
      signId,
      labelNe,
      repetitions,
      completedRepetitions: completed,
    })),
  } as never;
}

describe("sessionPlan", () => {
  it("sums targets and completions", () => {
    const plan = sessionPlan(detail([
      [1, "S1", "घर", 2, 2],
      [2, "S2", "खाना", 2, 1],
    ]));
    expect(plan.totalRepetitions).toBe(4);
    expect(plan.completedRepetitions).toBe(3);
  });

  it("handles empty sessions", () => {
    const plan = sessionPlan(null);
    expect(plan.totalRepetitions).toBe(0);
    expect(plan.labels).toHaveLength(0);
  });
});

describe("estimate", () => {
  it("plans 12 seconds per repetition by default", () => {
    expect(estimateDurationMs({ totalRepetitions: 10 })).toBe(120_000);
  });

  it("estimates remaining from measured pace once repetitions exist", () => {
    const remaining = estimateRemainingMs({ totalRepetitions: 4, completedRepetitions: 2 }, 20_000);
    expect(Math.round(remaining / 1000)).toBe(20);
  });

  it("falls back to the default pace when nothing is measured", () => {
    expect(estimateRemainingMs({ totalRepetitions: 4, completedRepetitions: 0 }, 5_000)).toBe(48_000);
  });
});

describe("progressPercent", () => {
  it("is bounded 0..100", () => {
    expect(progressPercent({ totalRepetitions: 0, completedRepetitions: 0 })).toBe(0);
    expect(progressPercent({ totalRepetitions: 3, completedRepetitions: 9 })).toBe(100);
    expect(progressPercent({ totalRepetitions: 4, completedRepetitions: 1 })).toBe(25);
  });
});

describe("nextPosition", () => {
  it("finds the first incomplete repetition", () => {
    const pos = nextPosition(detail([
      [1, "S1", "घर", 2, 2],
      [2, "S2", "खाना", 2, 1],
    ]));
    expect(pos).toEqual({ labelIndex: 1, repetitionIndex: 1, done: false });
  });

  it("reports done when every repetition is complete", () => {
    expect(nextPosition(detail([[1, "S1", "घर", 2, 2]]))).toEqual({ labelIndex: 1, repetitionIndex: 0, done: true });
  });
});
