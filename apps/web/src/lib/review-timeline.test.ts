import { expect, test } from "bun:test";
import type { TimelineEvent } from "@nsl/contracts";
import { rejectedAttemptRanges, timelineSelectionRange } from "./review-timeline";

function event(type: TimelineEvent["type"], mediaMs?: number): Pick<TimelineEvent, "type" | "mediaMs"> {
  return { type, mediaMs };
}

test("rejected attempts use the preceding strictly earlier recording boundary", () => {
  expect(rejectedAttemptRanges([
    event("error", 1600), event("repeat", 900), event("next", 1600),
    event("pause", 1450), event("error", 300), event("error"),
    event("error", 1800),
  ])).toEqual([
    { start: 0, end: 300 },
    { start: 900, end: 1600 },
    { start: 1600, end: 1800 },
  ]);
});

test("timeline range selection follows source time, skipping historical or unbounded rows", () => {
  expect(timelineSelectionRange([
    { id: "last", state: "reviewed", startMs: 600, endMs: 700 },
    { id: "middle", state: "proposed", startMs: 300, endMs: 600 },
    { id: "old", state: "invalid", startMs: 120, endMs: 150 },
    { id: "pending", state: "pending" },
    { id: "first", state: "proposed", startMs: 100, endMs: 115 },
  ], "last", "first")).toEqual(["first", "middle", "last"]);
});
