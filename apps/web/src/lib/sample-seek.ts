export interface SampleSelectionChange {
  changed: boolean;
  pendingSampleId: string | null;
}

/** Only an initial selection or a different sample id schedules a sample seek. */
export function sampleSelectionChange(
  previousSampleId: string | null | undefined,
  sampleId: string | null | undefined,
): SampleSelectionChange {
  if (previousSampleId === sampleId) return { changed: false, pendingSampleId: null };
  return { changed: true, pendingSampleId: sampleId ?? null };
}

/**
 * The pending seek issues once the resolved effective start belongs to the
 * current sample and media metadata is ready. Late/superseded ids return null.
 */
export function sampleSeekTarget(
  pendingSampleId: string | null,
  sampleId: string | null | undefined,
  startMs: number | null,
  mediaReady: boolean,
  readyState: number,
  sampleReady = true,
): number | null {
  if (!pendingSampleId || pendingSampleId !== sampleId) return null;
  if (!sampleReady) return null;
  if (startMs === null || !Number.isFinite(startMs) || startMs < 0) return null;
  if (!mediaReady || readyState < 1) return null;
  return startMs;
}
