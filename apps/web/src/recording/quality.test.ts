import { describe, expect, it } from "bun:test";
import {
  computeWarning,
  DEFAULT_SAMPLE_INTERVAL_MS,
  FRAMING_MISS_SAMPLES,
  isSampleTracked,
  recentTrackingLoss,
  sumTrackingLoss,
  TRACKING_LOST_MS,
  trailingMissStreak,
  type QualitySample,
} from "./quality";

function miss(atMs: number): QualitySample {
  return { atMs, faceVisible: false, handsVisible: 0 };
}

function seen(atMs: number, handsVisible = 1): QualitySample {
  return { atMs, faceVisible: true, handsVisible };
}

function misses(count: number, startMs = 0, stepMs = DEFAULT_SAMPLE_INTERVAL_MS): QualitySample[] {
  return Array.from({ length: count }, (_, index) => miss(startMs + index * stepMs));
}

describe("sumTrackingLoss", () => {
  it("counts only passes where neither face nor hands were visible", () => {
    const samples = [seen(0), miss(1000), miss(2000), seen(3000)];
    expect(sumTrackingLoss(samples, 1000)).toBe(2000);
  });

  it("charges the first pass one interval and caps gaps at the interval", () => {
    expect(sumTrackingLoss([miss(0)], 2000)).toBe(2000);
    // A 30 s pause between passes must not inflate the lost total.
    expect(sumTrackingLoss([miss(0), miss(30_000)], 2000)).toBe(4000);
    expect(sumTrackingLoss([], 2000)).toBe(0);
  });
});

describe("recentTrackingLoss", () => {
  it("ignores loss older than the trailing window", () => {
    const samples = [...misses(5), seen(20_000)];
    expect(sumTrackingLoss(samples)).toBe(10_000);
    expect(recentTrackingLoss(samples)).toBe(0);
  });
});

describe("trailingMissStreak", () => {
  it("counts consecutive misses and stops at the last tracked pass", () => {
    expect(trailingMissStreak([seen(0), miss(2000), miss(4000)])).toBe(2);
    expect(trailingMissStreak([miss(0), seen(2000), miss(4000), miss(6000)])).toBe(2);
    expect(trailingMissStreak([seen(0)])).toBe(0);
  });
});

describe("computeWarning", () => {
  it("reports framing after three consecutive no-face-no-hand passes", () => {
    expect(FRAMING_MISS_SAMPLES).toBe(3);
    expect(computeWarning(misses(2))).toBe("none");
    expect(computeWarning(misses(3))).toBe("framing");
  });

  it("escalates to tracking once the window lost time passes the threshold", () => {
    expect(TRACKING_LOST_MS).toBe(8000);
    // 4 x 2000 ms = 8000 ms: still framing, not tracking.
    expect(computeWarning(misses(4))).toBe("framing");
    // 5 x 2000 ms = 10 000 ms inside the 10 s window.
    expect(computeWarning(misses(5))).toBe("tracking");
  });

  it("resets once the subject is tracked again", () => {
    const samples = [miss(0), miss(2000), seen(4000)];
    expect(trailingMissStreak(samples)).toBe(0);
    expect(computeWarning(samples)).toBe("none");
  });

  it("stays none while every pass is healthy and with no samples", () => {
    expect(computeWarning([])).toBe("none");
    expect(computeWarning([seen(0), seen(2000), seen(4000)])).toBe("none");
  });

  it("treats either a face or a hand as tracked", () => {
    expect(isSampleTracked({ atMs: 0, faceVisible: true, handsVisible: 0 })).toBe(true);
    expect(isSampleTracked({ atMs: 0, faceVisible: false, handsVisible: 2 })).toBe(true);
    expect(isSampleTracked({ atMs: 0, faceVisible: false, handsVisible: 0 })).toBe(false);
    expect(computeWarning([miss(0), miss(2000), { atMs: 4000, faceVisible: false, handsVisible: 2 }])).toBe("none");
  });
});
