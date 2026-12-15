import { describe, expect, it } from "bun:test";
import type { Sample } from "@nsl/contracts";
import {
  chunkBoundaries,
  effectiveOverviewSample,
  overviewAriaLabel,
  overviewDetail,
  overviewPlacement,
  overviewSeekMs,
  signTones,
} from "./review-overview";

function sample(overrides: Partial<Sample> = {}): Sample {
  return {
    id: "s1",
    sessionId: "session-1",
    labelOrdinal: 1,
    signId: "S1",
    labelNe: "घर",
    labelEn: "House",
    repetitionIndex: 2,
    state: "proposed",
    startMs: 1000,
    endMs: 2500,
    version: 1,
    createdAtMs: 0,
    updatedAtMs: 0,
    ...overrides,
  };
}

describe("review overview geometry", () => {
  it("places intervals by exact source percentage with no minimum width", () => {
    expect(overviewPlacement(0, 500, 1000)).toEqual({ left: 0, width: 50 });
    expect(overviewPlacement(2000, 2002, 10_000)).toEqual({ left: 20, width: 0.02 });
    expect(overviewPlacement(900, 5000, 1000)).toEqual({ left: 90, width: 10 });
  });

  it("rejects unusable durations and empty ranges", () => {
    expect(overviewPlacement(0, 100, 0)).toBeNull();
    expect(overviewPlacement(null, 100, 1000)).toBeNull();
    expect(overviewPlacement(200, 200, 1000)).toBeNull();
    expect(overviewPlacement(900, 100, 1000)).toBeNull();
  });

  it("uses absolute mediaMs timestamps for capture-chunk markers", () => {
    // The recording engine stamps each chunk at its cumulative source position.
    expect(chunkBoundaries([{ mediaMs: 1000 }, { mediaMs: 2000 }, { mediaMs: 3000 }], 3500))
      .toEqual([1000, 2000, 3000]);
    expect(chunkBoundaries([{ mediaMs: 1000 }, { mediaMs: 1000 }, { mediaMs: 2000 }], 5000))
      .toEqual([1000, 2000]);
    expect(chunkBoundaries([{ mediaMs: 0 }, { mediaMs: 1000 }, { mediaMs: 5000 }], 3500))
      .toEqual([1000]);
    expect(chunkBoundaries([{ mediaMs: 1000 }], 1000)).toEqual([]);
    expect(chunkBoundaries([], 1000)).toEqual([]);
  });

  it("converts a measured axis click to a bounded source timestamp", () => {
    expect(overviewSeekMs(150, 100, 200, 10_000)).toBe(2500);
    expect(overviewSeekMs(0, 100, 200, 10_000)).toBe(0);
    expect(overviewSeekMs(500, 100, 200, 10_000)).toBe(10_000);
    expect(overviewSeekMs(150, 100, 0, 10_000)).toBeNull();
  });

  it("alternates a muted tone per sign without colouring negatives", () => {
    const tones = signTones([
      sample({ id: "a", signId: "S1" }),
      sample({ id: "b", signId: "S2" }),
      sample({ id: "c", signId: "S1" }),
      sample({ id: "n", signId: "", labelOrdinal: 0, negativeClass: "idle" }),
    ]);
    expect(tones.get("S1")).toBe(0);
    expect(tones.get("S2")).toBe(1);
    expect(tones.size).toBe(2);
  });
});

describe("review overview live draft", () => {
  it("uses the matching live draft bounds instead of persisted bounds", () => {
    const persisted = sample({ startMs: 1000, endMs: 2500 });
    const effective = effectiveOverviewSample(persisted, { id: "s1", startMs: 1200, endMs: 2200 });
    expect(effective.startMs).toBe(1200);
    expect(effective.endMs).toBe(2200);
    expect(persisted.startMs).toBe(1000);
    expect(persisted.endMs).toBe(2500);
  });

  it("keeps persisted bounds for other samples and unusable drafts", () => {
    const persisted = sample({ startMs: 1000, endMs: 2500 });
    expect(effectiveOverviewSample(persisted, { id: "other", startMs: 1200, endMs: 2200 })).toBe(persisted);
    expect(effectiveOverviewSample(persisted, { id: "s1", startMs: 2200, endMs: 1200 })).toBe(persisted);
    expect(effectiveOverviewSample(persisted, { id: "s1", startMs: 1200, endMs: 1200 })).toBe(persisted);
    expect(effectiveOverviewSample(persisted, { id: "s1", startMs: Number.NaN, endMs: 2200 })).toBe(persisted);
    expect(effectiveOverviewSample(persisted, null)).toBe(persisted);
  });

  it("feeds the live draft through the same placement geometry", () => {
    const effective = effectiveOverviewSample(
      sample({ startMs: 1000, endMs: 2500 }),
      { id: "s1", startMs: 1200, endMs: 2200 },
    );
    expect(overviewPlacement(effective.startMs, effective.endMs, 10_000)).toEqual({ left: 12, width: 10 });
  });
});

describe("review overview detail", () => {
  it("names Nepali, English, repetition, bounds, duration and state", () => {
    const detail = overviewDetail(sample());
    expect(detail).toMatchObject({
      labelNe: "घर",
      labelEn: "House",
      repetitionIndex: 2,
      startMs: 1000,
      endMs: 2500,
      durationMs: 1500,
      stateLabel: "Proposed",
    });
    const label = overviewAriaLabel(sample());
    expect(label).toContain("घर");
    expect(label).toContain("House");
    expect(label).toContain("Rep 2");
    expect(label).toContain("0:01.000");
    expect(label).toContain("0:02.500");
    expect(label).toContain("0:01.500");
    expect(label).toContain("Proposed");
  });

  it("keeps UNKNOWN neutral and readable", () => {
    const detail = overviewDetail(sample({
      labelOrdinal: 0, signId: "", labelNe: "", labelEn: "", negativeClass: "idle", state: "reviewed",
    }));
    expect(detail.labelNe).toBe("चिन्ह छैन");
    expect(detail.labelEn).toBe("Idle / no sign");
    expect(detail.repetitionIndex).toBeNull();
    expect(detail.stateLabel).toBe("Approved");
  });
});
