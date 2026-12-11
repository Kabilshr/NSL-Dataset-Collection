import type { Sample } from "@nsl/contracts";

/** Reviewed denominator for one sample family (positive signs or negatives). */
export interface ReviewProgressCount {
  reviewed: number;
  total: number;
}

export interface ReviewProgressSummary {
  positive: ReviewProgressCount;
  negative: ReviewProgressCount;
}

type CountableSample = Pick<Sample, "labelOrdinal" | "state">;

const REVIEWED_STATES = new Set<Sample["state"]>(["reviewed", "exported"]);

/**
 * Split review progress by sample family. Positive signs have a label ordinal
 * greater than zero; negatives are label ordinal 0, including automatic
 * (unreviewed) negatives — those only grow the negative denominator.
 * Rejected and skipped rows leave both denominators.
 */
export function reviewProgress(samples: readonly CountableSample[]): ReviewProgressSummary {
  const summary: ReviewProgressSummary = {
    positive: { reviewed: 0, total: 0 },
    negative: { reviewed: 0, total: 0 },
  };

  for (const sample of samples) {
    if (sample.state === "invalid" || sample.state === "skipped") continue;
    const count =
      sample.labelOrdinal === 0
        ? summary.negative
        : sample.labelOrdinal > 0
          ? summary.positive
          : null;
    if (!count) continue;
    count.total += 1;
    if (REVIEWED_STATES.has(sample.state)) count.reviewed += 1;
  }

  return summary;
}
