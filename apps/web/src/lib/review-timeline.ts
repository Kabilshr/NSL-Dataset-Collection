import type { Sample, TimelineEvent } from "@nsl/contracts";

const ATTEMPT_BOUNDARIES = new Set<TimelineEvent["type"]>([
  "next", "repeat", "skip", "repetition_done", "error", "label_dismissed",
]);

export function rejectedAttemptRanges(events: readonly Pick<TimelineEvent, "type" | "mediaMs">[]) {
  const boundaries = events
    .filter((event) => event.mediaMs != null && ATTEMPT_BOUNDARIES.has(event.type))
    .sort((a, b) => a.mediaMs! - b.mediaMs!);
  const ranges: Array<{ start: number; end: number }> = [];
  let previous = 0;
  let current = 0;
  for (const event of boundaries) {
    const end = event.mediaMs!;
    if (end > current) {
      previous = current;
      current = end;
    }
    if (event.type === "error" && end > previous && ranges.at(-1)?.end !== end) {
      ranges.push({ start: previous, end });
    }
  }
  return ranges;
}

export function timelineSelectionRange(
  samples: readonly Pick<Sample, "id" | "state" | "startMs" | "endMs">[],
  anchorId: string | null,
  targetId: string,
) {
  const ordered = samples
    .filter((sample) => sample.state !== "invalid" && sample.state !== "skipped"
      && sample.startMs != null && sample.endMs != null)
    .sort((a, b) => a.startMs! - b.startMs! || a.endMs! - b.endMs! || a.id.localeCompare(b.id));
  const target = ordered.findIndex((sample) => sample.id === targetId);
  if (target < 0) return [];
  const anchor = ordered.findIndex((sample) => sample.id === anchorId);
  return anchor < 0
    ? [targetId]
    : ordered.slice(Math.min(anchor, target), Math.max(anchor, target) + 1).map((sample) => sample.id);
}
