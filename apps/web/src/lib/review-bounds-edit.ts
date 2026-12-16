export interface BoundsEditSample {
  sampleId: string | null | undefined;
  startMs: number | null;
  endMs: number | null;
  editVersion: number;
}

/**
 * A user draft edit began when the edit version advances for the same active
 * sample. This includes an initial invalid raw value that leaves the effective
 * bounds unchanged. Rerenders, same-sample detail refreshes and sample
 * switches never trigger trimming.
 */
export function boundsEditStarted(
  previous: BoundsEditSample,
  current: BoundsEditSample,
): boolean {
  if (!current.sampleId || previous.sampleId !== current.sampleId) return false;
  if (current.editVersion === previous.editVersion) return false;
  return true;
}
