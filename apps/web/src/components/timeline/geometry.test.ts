import { expect, test } from "bun:test";
import {
  annotationEditRange,
  annotationSnapTargets,
  coverageDraft,
  projectRange,
  resolveAnnotationEdit,
  thumbnailCells,
  timeAtX,
  zoomAround,
} from "./geometry";

test("pointer time follows a frozen, source-relative viewport; editing can continue outside it", () => {
  const track = { left: 200, width: 400, range: { start: 3000, end: 5000 } };
  expect(timeAtX(300, track)).toBe(3500);
  expect(timeAtX(660, track)).toBe(5000);
  expect(timeAtX(660, track, false)).toBe(5300);
});

test("zoom keeps the anchor under the pointer until a source boundary requires shifting", () => {
  expect(zoomAround({ start: 3000, end: 5000 }, 3500, 1000, 10000))
    .toEqual({ start: 3250, end: 4250 });
  expect(zoomAround({ start: 0, end: 1000 }, 100, 4000, 10000))
    .toEqual({ start: 0, end: 4000 });
  expect(zoomAround({ start: 0, end: 700 }, 350, 1500, 700))
    .toEqual({ start: 0, end: 700 });
});

test("clips geometry for display only and culls intervals touching a window from outside", () => {
  const view = { start: 500, end: 1500 };
  expect(projectRange({ start: 100, end: 800 }, view)).toEqual({ left: 0, width: 30 });
  expect(projectRange({ start: 100, end: 500 }, view)).toBeNull();
  expect(projectRange({ start: 1500, end: 1600 }, view)).toBeNull();
});

test("thumbnail cells share neighboring source-time boundaries rather than zoom-relative widths", () => {
  const cells = thumbnailCells([{ tMs: 0 }, { tMs: 1000 }, { tMs: 3000 }], 3000);
  expect(cells.map(({ start, end }) => [start, end])).toEqual([[0, 500], [500, 2000], [2000, 3000]]);
  expect(cells.map((cell) => projectRange(cell, { start: 1750, end: 2250 })))
    .toEqual([null, { left: 0, width: 50 }, { left: 50, width: 50 }]);
});

test("start, end, and whole moves share hard bounds and whole moves cannot cross a protected claim", () => {
  const origin = { start: 1600, end: 2000 };
  const attempt = { start: 1000, end: 3500 };
  const protectedRanges = [{ start: 1200, end: 1500 }, { start: 2400, end: 2800 }];
  const start = annotationEditRange("start", origin, attempt, protectedRanges);
  const end = annotationEditRange("end", origin, attempt, protectedRanges);
  const move = annotationEditRange("move", origin, attempt, protectedRanges);
  expect(start).toEqual({ start: 1500, end: 1900 });
  expect(end).toEqual({ start: 1700, end: 2400 });
  expect(move).toEqual({ start: 1500, end: 2000 });
  expect(resolveAnnotationEdit("move", origin, move!, 3000).bounds).toEqual({ start: 2000, end: 2400 });
});

test("legacy bounds are never widened; a fixed illegal edge cannot be silently repaired", () => {
  const origin = { start: 900, end: 1500 };
  const attempt = { start: 1000, end: 2000 };
  expect(annotationEditRange("end", origin, attempt)).toBeNull();
  expect(annotationEditRange("start", origin, attempt)).toEqual({ start: 1000, end: 1400 });
  expect(annotationEditRange("move", { start: 900, end: 2000 }, attempt)).toBeNull();
  expect(annotationEditRange("end", { start: 1000, end: 1060 }, attempt)).toEqual({ start: 1060, end: 2000 });
});

test("snap rejects illegal targets, favors the nearest edge, and preserves whole-move duration", () => {
  const origin = { start: 1200, end: 1800 };
  const legal = { start: 1000, end: 1500 };
  expect(resolveAnnotationEdit("move", origin, legal, 1385, [1395, 2000], 20).bounds)
    .toEqual({ start: 1395, end: 1995 });
  expect(resolveAnnotationEdit("move", origin, legal, 1485, [1510, 2090], 30).bounds)
    .toEqual({ start: 1490, end: 2090 });
  expect(resolveAnnotationEdit("move", origin, legal, 1800, [2080], 30))
    .toEqual({ bounds: { start: 1500, end: 2100 }, limited: true });
});

test("snap cannot pull a real drag back to its own original edge, even if a target shares it", () => {
  const origin = { start: 1200, end: 1800 };
  expect(resolveAnnotationEdit("start", origin, { start: 1000, end: 1700 }, 1208, [1200], 20).bounds)
    .toEqual({ start: 1208, end: 1800 });
  expect(resolveAnnotationEdit("move", origin, { start: 1000, end: 1500 }, 1208, [1200, 1800], 20).bounds)
    .toEqual({ start: 1208, end: 1808 });
});

test("the snap guide identifies the aligned trailing edge, not the dragged leading coordinate", () => {
  expect(resolveAnnotationEdit("move", { start: 1200, end: 1800 }, { start: 1000, end: 1500 }, 1485, [2090], 30))
    .toEqual({ bounds: { start: 1490, end: 2090 }, limited: false, snapMs: 2090 });
});

test("source-relative snap candidates include the playhead, proposal, recorded edges, and blockers", () => {
  expect(annotationSnapTargets({
    duration: 6000, playhead: 3111,
    proposal: { start: 1600, end: 3850 },
    attempt: { end: 4000 },
    blockers: [{ start: 4000, end: 5300 }, { start: 5500, end: 6800 }],
    ticks: [0, 1000, 2000, 3000, 4000],
  })).toEqual([0, 1000, 1600, 2000, 3000, 3111, 3850, 4000, 5300, 5500, 6000]);
});

test("seeded moves preserve duration and always stay within the legal attempt", () => {
  let seed = 74231;
  const next = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  };
  for (let i = 0; i < 256; i++) {
    const start = next(10000);
    const span = 100 + next(3000);
    const attempt = { start, end: start + span };
    const duration = 1 + next(span);
    const start0 = start + next(span - duration + 1);
    const origin = { start: start0, end: start0 + duration };
    const legal = annotationEditRange("move", origin, attempt)!;
    const result = resolveAnnotationEdit("move", origin, legal, start0 + next(10000) - 5000, [start, attempt.end], 40).bounds;
    expect(result.end - result.start).toBe(duration);
    expect(result.start).toBeGreaterThanOrEqual(attempt.start);
    expect(result.end).toBeLessThanOrEqual(attempt.end);
  }
});

test("coverage draft diffs the two eligible gap sets without claiming persisted row identity", () => {
  const fixed = [{ start: 3000, end: 3500 }, { start: 4000, end: 4500 }];
  const draft = coverageDraft(5000, fixed, { start: 1000, end: 2000 }, { start: 1600, end: 2600 });
  expect(draft).toEqual({
    released: [{ start: 1000, end: 1600 }],
    consumed: [{ start: 2000, end: 3000 }],
  });
});
