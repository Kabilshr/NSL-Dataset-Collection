import type { Sample, SampleState } from "@nsl/contracts";
import { NEGATIVE_CLASS_LABELS } from "./labels";
import { formatTimestamp } from "./format";

export interface OverviewPlacement {
  left: number;
  width: number;
}

export interface OverviewDraftBounds {
  id: string;
  startMs: number;
  endMs: number;
}

/**
 * Live draft bounds override only the matching active sample when they form a
 * usable interval. Persisted bounds remain the fallback on cancel/rejection and
 * the source of truth after save; neighbors are untouched.
 */
export function effectiveOverviewSample(sample: Sample, draftBounds?: OverviewDraftBounds | null): Sample {
  if (!draftBounds || draftBounds.id !== sample.id) return sample;
  const { startMs, endMs } = draftBounds;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return sample;
  if (sample.startMs === startMs && sample.endMs === endMs) return sample;
  return { ...sample, startMs, endMs };
}

export const REVIEW_STATE_LABELS: Record<SampleState, string> = {
  pending: "Pending",
  provisional: "Provisional",
  proposed: "Proposed",
  reviewed: "Approved",
  exported: "Exported",
  skipped: "Excluded",
  invalid: "Rejected",
};

/** Exact percentage placement; deliberately no minimum visual width. */
export function overviewPlacement(
  startMs: number | null | undefined,
  endMs: number | null | undefined,
  durationMs: number,
): OverviewPlacement | null {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  if (startMs == null || endMs == null || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const start = Math.max(0, Math.min(durationMs, startMs));
  const end = Math.max(start, Math.min(durationMs, endMs));
  if (end <= start) return null;
  return { left: (start / durationMs) * 100, width: ((end - start) / durationMs) * 100 };
}

/**
 * Interior capture-chunk markers. The recording engine stamps each chunk with
 * its absolute cumulative source position (`mediaMs`), not a per-chunk
 * duration, so these are used as positions, never summed.
 */
export function chunkBoundaries(
  chunks: ReadonlyArray<{ mediaMs: number }>,
  durationMs: number,
): number[] {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return [];
  const boundaries: number[] = [];
  for (const chunk of chunks) {
    if (!Number.isFinite(chunk.mediaMs) || chunk.mediaMs <= 0) continue;
    const ms = Math.round(chunk.mediaMs);
    if (ms <= 0 || ms >= durationMs) continue;
    boundaries.push(ms);
  }
  return [...new Set(boundaries)].sort((a, b) => a - b);
}

/** Client x on the measured axis to a bounded source timestamp. */
export function overviewSeekMs(
  clientX: number,
  left: number,
  width: number,
  durationMs: number,
): number | null {
  if (!Number.isFinite(clientX) || !Number.isFinite(left) || !Number.isFinite(width) || width <= 0) return null;
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  const ratio = Math.max(0, Math.min(1, (clientX - left) / width));
  return Math.round(ratio * durationMs);
}

/** Alternating muted tone index per sign, in session order. */
export function signTones(samples: ReadonlyArray<Sample>): Map<string, number> {
  const tones = new Map<string, number>();
  for (const sample of samples) {
    if (sample.labelOrdinal <= 0) continue;
    const sign = sample.effectiveSignId || sample.signId;
    if (!tones.has(sign)) tones.set(sign, tones.size % 4);
  }
  return tones;
}

export interface OverviewDetail {
  labelNe: string;
  labelEn: string;
  repetitionIndex: number | null;
  startMs: number | null;
  endMs: number | null;
  durationMs: number | null;
  stateLabel: string;
  negativeClass: string | null;
}

export function overviewDetail(sample: Sample): OverviewDetail {
  const negative = sample.labelOrdinal <= 0;
  const start = sample.startMs ?? null;
  const end = sample.endMs ?? null;
  return {
    labelNe: negative ? "चिन्ह छैन" : sample.effectiveLabelNe || sample.labelNe || sample.signId,
    labelEn: negative
      ? sample.negativeClass ? NEGATIVE_CLASS_LABELS[sample.negativeClass] : "No sign"
      : sample.effectiveLabelEn || sample.labelEn || "",
    repetitionIndex: negative ? null : sample.repetitionIndex,
    startMs: start,
    endMs: end,
    durationMs: start != null && end != null && end > start ? end - start : null,
    stateLabel: REVIEW_STATE_LABELS[sample.state],
    negativeClass: negative ? sample.negativeClass ?? "unknown" : null,
  };
}

/** The accessible name/tooltip text: sign, repetition, bounds, duration, state. */
export function overviewAriaLabel(sample: Sample): string {
  const detail = overviewDetail(sample);
  const parts = [detail.labelNe];
  if (detail.labelEn && detail.labelEn !== detail.labelNe) parts.push(detail.labelEn);
  if (detail.repetitionIndex != null) parts.push(`Rep ${detail.repetitionIndex}`);
  parts.push(`${formatTimestamp(detail.startMs)} to ${formatTimestamp(detail.endMs)}`);
  if (detail.durationMs != null) parts.push(`${formatTimestamp(detail.durationMs)} long`);
  parts.push(detail.stateLabel);
  return parts.join(", ");
}

export function isReviewableSegment(sample: Sample): boolean {
  return sample.labelOrdinal > 0;
}
