import type { SampleDetail } from "@nsl/contracts";

export interface PendingReview {
  id: string;
  version: number;
  start: number;
  end: number;
}

export interface ApproveSampleApi {
  updateSample(
    sampleId: string,
    patch:
      | { expectedVersion: number; startMs: number; endMs: number }
      | { expectedVersion: number; state: "reviewed" },
  ): Promise<SampleDetail>;
}

export class ApproveSampleError extends Error {
  readonly step: "bounds" | "review";
  readonly pending: PendingReview | null;
  readonly cause?: unknown;

  constructor(step: "bounds" | "review", pending: PendingReview | null, cause?: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause ?? "unknown error");
    super(step === "bounds" ? `Saving the new bounds failed: ${detail}` : `Marking the sample reviewed failed: ${detail}`);
    this.name = "ApproveSampleError";
    this.step = step;
    this.pending = pending;
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * Approval is two explicit versioned writes. Bounds are saved first with the
 * currently displayed version; the returned version is then used to mark the
 * sample reviewed. If the review write fails, the returned bounds version is
 * kept so an unchanged draft can retry only the review step. This helper never
 * refetches or replays against a newer version.
 */
export async function approveSample({
  api,
  active,
  start,
  end,
  pending,
  onBoundsSaved,
}: {
  api: ApproveSampleApi;
  active: SampleDetail;
  start: number;
  end: number;
  pending: PendingReview | null;
  onBoundsSaved?(saved: SampleDetail): void;
}): Promise<{ reviewed: SampleDetail; pending: null }> {
  const resumesReview = pending !== null
    && pending.id === active.id
    && pending.version === active.version
    && pending.start === start
    && pending.end === end;

  let reviewVersion: number;
  if (resumesReview) {
    reviewVersion = pending.version;
  } else {
    let saved = active;
    if (active.startMs !== start || active.endMs !== end) {
      try {
        saved = await api.updateSample(active.id, {
          expectedVersion: active.version,
          startMs: start,
          endMs: end,
        });
      } catch (err) {
        throw new ApproveSampleError("bounds", null, err);
      }
      onBoundsSaved?.(saved);
    }
    reviewVersion = saved.version;
  }

  try {
    const reviewed = await api.updateSample(active.id, {
      expectedVersion: reviewVersion,
      state: "reviewed",
    });
    return { reviewed, pending: null };
  } catch (err) {
    throw new ApproveSampleError("review", {
      id: active.id,
      version: reviewVersion,
      start,
      end,
    }, err);
  }
}
