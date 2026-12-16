import type { Sample, SampleDetail } from "@nsl/contracts";
import { isApiError } from "../api/client";
import { trustedSourceDurationMs } from "./review-bounds";
import { sampleEditWindow, selectionValidInWindow } from "./sample-window";

/**
 * A committed bounds gesture (slider release or valid blur) captured at
 * scheduling time. Execution resolves only the latest persisted version; it
 * never reads the next in-progress draft.
 */
export interface BoundsCommitSnapshot {
  sampleId: string;
  startMs: number;
  endMs: number;
  editMark: number;
}

export type CurrentCommit =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "blocked" }
  | { kind: "snapshot"; snapshot: BoundsCommitSnapshot };

export type SaveOutcome =
  | { status: "none" }
  | { status: "saved"; detail: SampleDetail }
  | { status: "conflict"; error?: unknown }
  | { status: "invalid" }
  | { status: "blocked" }
  | { status: "error"; error: unknown }
  | { status: "canceled" };

export interface SaveCoordinatorHost {
  activeSampleId(): string | null;
  latestSample(sampleId: string): (Sample | SampleDetail | null);
  authoritativeDurationMs(): number | null;
  currentEditMark(): number;
  /** Rechecks the live draft after prior lane work has drained. */
  currentCommit(): CurrentCommit;
  onPendingChange?(pending: boolean): void;
  onSaved(saved: SampleDetail): void;
  onConflict(sampleId: string, error: unknown): void;
  onError(sampleId: string, error: unknown): void;
}

export interface SaveCoordinatorApi {
  updateSample(
    sampleId: string,
    patch: { expectedVersion: number; startMs: number; endMs: number },
  ): Promise<SampleDetail>;
}

/**
 * Only an optimistic-lock mismatch is sticky. API `conflict` is also used for
 * interval overlap or protected rejected-attempt rejections, which must remain
 * correctable in place.
 */
export function isVersionConflictError(error: unknown): boolean {
  return isApiError(error) && error.code === "version_conflict";
}

export class ReviewSaveCoordinator {
  private lane: Promise<void> = Promise.resolve();
  private pending = 0;
  private conflict: { sampleId: string } | null = null;
  private failed: { sampleId: string; editMark: number; error: unknown } | null = null;

  constructor(
    private readonly api: SaveCoordinatorApi,
    private readonly host: SaveCoordinatorHost,
  ) {}

  hasConflict(sampleId?: string | null): boolean {
    if (!this.conflict) return false;
    return sampleId == null || this.conflict.sampleId === sampleId;
  }

  clearConflict(): void {
    this.conflict = null;
  }

  clearFailure(sampleId?: string | null): void {
    if (!this.failed) return;
    if (sampleId == null || this.failed.sampleId === sampleId) this.failed = null;
  }

  /**
   * True while a non-conflict bounds save failure awaits explicit correction
   * or retry. Admin work queued behind that failed write must not silently
   * replay the bounds through another endpoint.
   */
  hasFailure(sampleId?: string | null): boolean {
    if (!this.failed) return false;
    return sampleId == null || this.failed.sampleId === sampleId;
  }

  /** A new explicit user edit becomes the latest action for this sample. */
  clearFailureForEdit(sampleId: string, editMark: number): void {
    if (this.failed?.sampleId === sampleId && editMark > this.failed.editMark) this.failed = null;
  }

  waitForIdle(): Promise<void> {
    return this.lane;
  }

  /** True while any versioned bounds/admin write is queued or in flight. */
  hasPending(): boolean {
    return this.pending > 0;
  }

  /** Serialize an admin action into the same versioned write lane. */
  runExclusive<T>(task: () => Promise<T>): Promise<T> {
    return this.enqueue(task, false);
  }

  /** Commit a gesture snapshot captured at slider release / valid blur. */
  enqueueRelease(snapshot: BoundsCommitSnapshot): Promise<SaveOutcome> {
    return this.enqueue(() => this.executeSnapshot(snapshot, true), true);
  }

  /**
   * Navigation waits for every earlier write, then rechecks the live draft and
   * latest persisted version. A failed save blocks navigation rather than
   * being retried automatically.
   */
  flushPending(editMarkAtRequest: number): Promise<SaveOutcome> {
    const sampleIdNow = this.host.activeSampleId();
    if (!sampleIdNow) return Promise.resolve({ status: "none" });
    if (this.conflict?.sampleId === sampleIdNow) return Promise.resolve({ status: "conflict" });
    if (this.failed?.sampleId === sampleIdNow) {
      return Promise.resolve({ status: "error", error: this.failed.error });
    }
    if (this.pending === 0) {
      // No queued writes to drain; common clean navigation needs no async lane
      // work or "Saving…" flash.
      if (this.host.currentEditMark() !== editMarkAtRequest) return Promise.resolve({ status: "canceled" });
      const immediate = this.host.currentCommit();
      if (immediate.kind === "none") return Promise.resolve({ status: "none" });
      if (immediate.kind === "invalid") return Promise.resolve({ status: "invalid" });
      if (immediate.kind === "blocked") return Promise.resolve({ status: "blocked" });
      if (immediate.snapshot.sampleId !== sampleIdNow) return Promise.resolve({ status: "none" });
    }
    return this.enqueue(async () => {
      const sampleId = this.host.activeSampleId();
      if (!sampleId) return { status: "none" };
      if (this.conflict?.sampleId === sampleId) return { status: "conflict" };
      if (this.failed?.sampleId === sampleId) {
        return { status: "error", error: this.failed.error };
      }
      if (this.host.currentEditMark() !== editMarkAtRequest) return { status: "canceled" };
      const commit = this.host.currentCommit();
      if (commit.kind === "none") return { status: "none" };
      if (commit.kind === "invalid") return { status: "invalid" };
      if (commit.kind === "blocked") return { status: "blocked" };
      if (commit.snapshot.sampleId !== sampleId) return { status: "none" };
      return this.executeSnapshot(commit.snapshot, false);
    }, true);
  }

  private enqueue<T>(task: () => Promise<T>, trackPending: boolean): Promise<T> {
    if (trackPending) {
      this.pending += 1;
      if (this.pending === 1) this.host.onPendingChange?.(true);
    }
    const run = this.lane.then(task, task);
    this.lane = run.then(() => undefined, () => undefined);
    return run.finally(() => {
      if (!trackPending) return;
      this.pending = Math.max(0, this.pending - 1);
      if (this.pending === 0) this.host.onPendingChange?.(false);
    });
  }

  private async executeSnapshot(
    snapshot: BoundsCommitSnapshot,
    allowNewerExplicitEdit: boolean,
  ): Promise<SaveOutcome> {
    const { sampleId } = snapshot;
    if (this.conflict?.sampleId === sampleId) return { status: "conflict" };
    if (this.failed?.sampleId === sampleId) {
      if (allowNewerExplicitEdit && snapshot.editMark > this.failed.editMark) {
        this.failed = null;
      } else {
        return { status: "error", error: this.failed.error };
      }
    }
    if (this.host.activeSampleId() !== sampleId) return { status: "canceled" };
    const sample = this.host.latestSample(sampleId);
    const duration = trustedSourceDurationMs(this.host.authoritativeDurationMs());
    if (!sample || sample.labelOrdinal <= 0 || sample.state === "invalid" || sample.state === "skipped" ||
      duration === null) {
      return { status: "blocked" };
    }
    const editWindow = sampleEditWindow(sample, duration);
    if (editWindow.kind !== "window" ||
      !selectionValidInWindow(editWindow, snapshot.startMs, snapshot.endMs, duration)) {
      return { status: "invalid" };
    }
    if (sample.startMs === snapshot.startMs && sample.endMs === snapshot.endMs) {
      return { status: "none" };
    }
    try {
      const saved = await this.api.updateSample(sampleId, {
        expectedVersion: sample.version,
        startMs: snapshot.startMs,
        endMs: snapshot.endMs,
      });
      this.failed = null;
      this.host.onSaved(saved);
      return { status: "saved", detail: saved };
    } catch (error) {
      if (isVersionConflictError(error)) {
        this.conflict = { sampleId };
        this.host.onConflict(sampleId, error);
        return { status: "conflict", error };
      }
      this.failed = { sampleId, editMark: snapshot.editMark, error };
      this.host.onError(sampleId, error);
      return { status: "error", error };
    }
  }
}
