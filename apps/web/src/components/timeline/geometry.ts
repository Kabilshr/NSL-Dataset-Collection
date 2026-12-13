export interface TimeRange {
  start: number;
  end: number;
}

export type AnnotationEditKind = "start" | "end" | "move";

interface Track {
  left: number;
  width: number;
  range: TimeRange;
}

const MIN_ANNOTATION_MS = 100;
const MIN_COVERAGE_MS = 500;

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

/** A seek stays in view; an edit's delta can extend beyond either track edge. */
export function timeAtX(clientX: number, track: Track, clip = true): number {
  if (track.width <= 0) return track.range.start;
  const fraction = (clientX - track.left) / track.width;
  return track.range.start + (track.range.end - track.range.start) * (clip ? clamp(fraction, 0, 1) : fraction);
}

/** Preserve the anchor's screen fraction, shifting the whole span at source boundaries. */
export function zoomAround(range: TimeRange, anchor: number, span: number, duration: number): TimeRange {
  const fraction = range.end > range.start
    ? clamp((anchor - range.start) / (range.end - range.start), 0, 1)
    : 0.5;
  const nextSpan = clamp(Math.round(span), 0, duration);
  const start = clamp(Math.round(anchor - nextSpan * fraction), 0, duration - nextSpan);
  return { start, end: start + nextSpan };
}

/** Display clipping never alters the underlying annotation coordinates. */
export function projectRange(range: TimeRange, view: TimeRange): { left: number; width: number } | null {
  const start = Math.max(range.start, view.start);
  const end = Math.min(range.end, view.end);
  if (end <= start) return null;
  const percentPerMs = 100 / (view.end - view.start);
  return { left: (start - view.start) * percentPerMs, width: (end - start) * percentPerMs };
}

/** Assign each thumbnail its nearest-source-time cell, including edge cells. */
export function thumbnailCells<T extends { tMs: number }>(tiles: readonly T[], duration: number): (T & TimeRange)[] {
  const sorted = [...tiles].sort((a, b) => a.tMs - b.tMs);
  const boundary = (left: T, right: T) => clamp((left.tMs + right.tMs) / 2, 0, duration);
  return sorted.map((tile, i) => {
    const previous = sorted[i - 1];
    const next = sorted[i + 1];
    return {
      ...tile,
      start: previous ? boundary(previous, tile) : 0,
      end: next ? boundary(tile, next) : duration,
    };
  });
}

/** Complement of half-open claims, clipped to the supplied enclosing range. */
function gapsWithin(window: TimeRange, claims: readonly TimeRange[]): TimeRange[] {
  const sorted = [...claims].filter((claim) => claim.end > claim.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const gaps: TimeRange[] = [];
  let cursor = window.start;
  for (const claim of sorted) {
    if (claim.end <= cursor) continue;
    if (claim.start >= window.end) break;
    if (claim.start > cursor) gaps.push({ start: cursor, end: claim.start });
    cursor = Math.min(window.end, claim.end);
    if (cursor === window.end) break;
  }
  if (cursor < window.end) gaps.push({ start: cursor, end: window.end });
  return gaps;
}

/**
 * Inclusive legal coordinates for the manipulated edge (leading edge for a move).
 * The other edge stays fixed during trim. A valid move stays in its current free
 * segment; a legacy interval outside any segment can move to the nearest fit.
 */
export function annotationEditRange(
  kind: AnnotationEditKind,
  origin: TimeRange,
  window: TimeRange,
  claims: readonly TimeRange[] = [],
): TimeRange | null {
  const duration = origin.end - origin.start;
  if (duration <= 0) return null;
  const min = Math.min(duration, MIN_ANNOTATION_MS);
  const free = gapsWithin(window, claims);
  if (kind === "start") {
    const gap = free.find(({ start, end }) => start + min <= origin.end && origin.end <= end);
    return gap ? { start: gap.start, end: origin.end - min } : null;
  }
  if (kind === "end") {
    const gap = free.find(({ start, end }) => start <= origin.start && origin.start + min <= end);
    return gap ? { start: origin.start + min, end: gap.end } : null;
  }
  let closest: TimeRange | null = null;
  let bestDistance = Infinity;
  for (const gap of free) {
    const maxStart = gap.end - duration;
    if (maxStart < gap.start) continue;
    const distance = Math.abs(clamp(origin.start, gap.start, maxStart) - origin.start);
    if (distance < bestDistance) {
      closest = { start: gap.start, end: maxStart };
      bestDistance = distance;
    }
  }
  return closest;
}

/** Source-relative targets; legality for the specific edge is applied at resolution. */
export function annotationSnapTargets({
  duration, playhead, proposal, attempt, blockers, ticks,
}: {
  duration: number;
  playhead: number;
  proposal: Partial<TimeRange>;
  attempt: Partial<TimeRange>;
  blockers: readonly TimeRange[];
  ticks: readonly number[];
}): number[] {
  const candidates = [
    0, duration, playhead, proposal.start, proposal.end, attempt.start, attempt.end, ...ticks,
    ...blockers.flatMap(({ start, end }) => [start, end]),
  ];
  return [...new Set(candidates.flatMap((candidate) =>
    candidate !== undefined && Number.isFinite(candidate) && candidate >= 0 && candidate <= duration
      ? [Math.round(candidate)]
      : [],
  ))].sort((a, b) => a - b);
}

export function resolveAnnotationEdit(
  kind: AnnotationEditKind,
  origin: TimeRange,
  legal: TimeRange,
  requested: number,
  targets: readonly number[] = [],
  toleranceMs = 0,
): { bounds: TimeRange; limited: boolean; snapMs?: number } {
  const requestedMs = Math.round(requested);
  const originalValue = kind === "end" ? origin.end : origin.start;
  const duration = origin.end - origin.start;
  let value = clamp(requestedMs, legal.start, legal.end);
  let snapMs: number | undefined;
  const limited = requestedMs !== value;
  if (!limited && requestedMs !== originalValue && toleranceMs > 0) {
    let best = Infinity;
    const consider = (candidate: number, alignedEdge: number) => {
      if (candidate < legal.start || candidate > legal.end || candidate === originalValue) return;
      const distance = Math.abs(candidate - requestedMs);
      if (distance <= toleranceMs && (distance < best || (distance === best && candidate < value))) {
        best = distance;
        value = candidate;
        snapMs = alignedEdge;
      }
    };
    for (const target of targets) {
      const targetMs = Math.round(target);
      consider(targetMs, targetMs);
      if (kind === "move") consider(targetMs - duration, targetMs);
    }
  }
  const bounds = kind === "start"
    ? { start: value, end: origin.end }
    : kind === "end"
      ? { start: origin.start, end: value }
      : { start: value, end: value + duration };
  return snapMs === undefined ? { bounds, limited } : { bounds, limited, snapMs };
}

/**
 * Draft-only coverage deltas. The server chooses row identity, versions and undo;
 * this compares source-relative eligible coverage before/after a provisional edit.
 */
export function coverageDraft(
  duration: number,
  fixed: readonly TimeRange[],
  before: TimeRange | null,
  after: TimeRange | null,
): { released: TimeRange[]; consumed: TimeRange[] } {
  const window = { start: 0, end: duration };
  const eligible = (edited: TimeRange | null) => gapsWithin(window, edited ? [...fixed, edited] : fixed)
    .filter(({ start, end }) => end - start >= MIN_COVERAGE_MS);
  const existing = eligible(before);
  const draft = eligible(after);
  return {
    released: draft.flatMap((range) => gapsWithin(range, existing)),
    consumed: existing.flatMap((range) => gapsWithin(range, draft)),
  };
}
