import type { Sample } from "@nsl/contracts";

const REVIEWED_STATES: ReadonlySet<Sample["state"]> = new Set(["reviewed", "exported"]);

function isSelectablePositive(sample: Sample): boolean {
  return sample.labelOrdinal > 0 && sample.state !== "invalid" && sample.state !== "skipped";
}

function isReviewed(sample: Sample): boolean {
  return REVIEWED_STATES.has(sample.state);
}

/** First unapproved positive after reload; approved fallback keeps a reviewable row open. */
export function initialReviewSampleId(samples: readonly Sample[]): string | null {
  const selectable = samples.filter(isSelectablePositive);
  return selectable.find((sample) => !isReviewed(sample))?.id ?? selectable[0]?.id ?? null;
}

/**
 * Next positive row for Approve & Next. Prefer the next unapproved row in list
 * order, wrapping at the end; when everything is approved, keep approved rows
 * reachable so annotations stay correctable.
 */
export function nextReviewSampleId(samples: readonly Sample[], currentId: string | null): string | null {
  const rows = samples.filter(isSelectablePositive);
  if (rows.length === 0) return null;
  const index = currentId == null ? -1 : rows.findIndex((sample) => sample.id === currentId);
  const ordered = index >= 0 ? [...rows.slice(index + 1), ...rows.slice(0, index)] : rows;
  return ordered.find((sample) => !isReviewed(sample))?.id ?? ordered[0]?.id ?? null;
}
