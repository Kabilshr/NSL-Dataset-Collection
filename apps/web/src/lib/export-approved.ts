import type { ExportCreate, ExportJob } from "@nsl/contracts";

/** The subset of the existing API client used by the approved-clip export chain. */
export interface ExportApprovedApi {
  processingSummary(
    sessionId: string,
    options?: { sampleIds?: string[]; includeNegative?: boolean },
  ): Promise<Record<string, number>>;
  processSession(
    sessionId: string,
    input: { scope: "approved" | "selected"; includeNegative?: boolean },
  ): Promise<{
    eligible: number;
    alreadyReady: number;
    queued: number;
    excluded: Array<{ id: string; reason: string }>;
  }>;
  createExport(input: ExportCreate): Promise<ExportJob>;
  getExport(exportId: string): Promise<ExportJob>;
}

export interface ApprovedClipExportResult {
  exportId: string;
  exportJob: ExportJob;
  clips: number;
  excluded: number;
}

export interface RunApprovedClipExportOptions {
  api: ExportApprovedApi;
  sessionId: string;
  name: string;
  onProgress?(message: string): void;
  /** Test seam; production waits between polls. */
  wait?(ms: number): Promise<void>;
  pollIntervalMs?: number;
  timeoutMs?: number;
  now?(): number;
  signal?: AbortSignal;
}

export class ExportApprovedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExportApprovedError";
  }
}

function pluralClips(count: number): string {
  return `${count} approved clip${count === 1 ? "" : "s"}`;
}

/**
 * One export chain with no partial success: wait for every approved clip to be
 * ready, refuse to create an export after a clip failure, then wait for the
 * export job itself to succeed before returning it.
 */
export async function runApprovedClipExport({
  api,
  sessionId,
  name,
  onProgress,
  wait,
  pollIntervalMs = 1_500,
  timeoutMs = 5 * 60_000,
  now = () => Date.now(),
  signal,
}: RunApprovedClipExportOptions): Promise<ApprovedClipExportResult> {
  const startedAt = now();
  const sleep = wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const progress = onProgress ?? (() => undefined);
  const checkCancelled = () => {
    if (signal?.aborted) throw new ExportApprovedError("Export cancelled.");
  };

  const remaining = (summary: Record<string, number>) =>
    (summary.processing ?? 0) + (summary.queued ?? 0) + (summary.requiringProcessing ?? 0);

  /**
   * The video export gate is clipsReady, not generic processing state: a sample
   * with its current clip already registered stays exportable even if its
   * landmark jobs are queued or failed. `null` means an older server did not
   * report clipsReady, so retain the previous processing-summary behaviour.
   */
  const clipsCoverApproved = (summary: Record<string, number>): boolean | null => {
    if (summary.clipsReady === undefined) return null;
    return (summary.clipsReady ?? 0) >= (summary.approved ?? 0);
  };

  const missingClips = (summary: Record<string, number>) =>
    Math.max(0, (summary.approved ?? 0) - (summary.clipsReady ?? 0));

  const failOnClipErrors = (summary: Record<string, number>) => {
    if ((summary.failed ?? 0) > 0) {
      throw new ExportApprovedError(
        `${summary.failed ?? 0} approved sample${(summary.failed ?? 0) === 1 ? "" : "s"} failed processing. Retry processing before exporting.`,
      );
    }
  };

  const timedOut = () => {
    if (now() - startedAt >= timeoutMs) {
      throw new ExportApprovedError(
        "Clip preparation timed out. Retry the export after processing finishes.",
      );
    }
  };

  checkCancelled();
  let summary = await api.processingSummary(sessionId);
  checkCancelled();
  if ((summary.approved ?? 0) === 0) {
    throw new ExportApprovedError("No approved samples to export.");
  }

  const initialClipsReady = clipsCoverApproved(summary);
  if (initialClipsReady === null) {
    // Older server without clipsReady: keep the conservative failure check.
    failOnClipErrors(summary);
  }
  const needsProcessing = initialClipsReady === false
    || (initialClipsReady === null && remaining(summary) > 0);

  if (needsProcessing) {
    progress(`Processing ${pluralClips(missingClips(summary) || (summary.requiringProcessing ?? 0))}…`);
    checkCancelled();
    // Missing clips are queued even if a generic processing failure was
    // reported, so an explicit retry is possible.
    await api.processSession(sessionId, { scope: "approved", includeNegative: false });
    for (;;) {
      checkCancelled();
      summary = await api.processingSummary(sessionId);
      const clipsReady = clipsCoverApproved(summary);
      if (clipsReady === true) break;
      if (clipsReady === null) failOnClipErrors(summary);
      const pending = remaining(summary);
      if (clipsReady === false && (summary.clipsInFlight ?? pending) === 0 && missingClips(summary) > 0) {
        throw new ExportApprovedError(
          "Approved clips are still missing after processing. Use Export Approved Clips to retry.",
        );
      }
      if (clipsReady === null && pending === 0) break;
      timedOut();
      const waiting = clipsReady === false ? missingClips(summary) : pending;
      progress(`Waiting for ${waiting} approved clip(s) to finish processing…`);
      await sleep(pollIntervalMs);
    }
  }

  checkCancelled();
  progress("Creating export and waiting for it to finish…");
  let exportJob = await api.createExport({
    name,
    filters: {
      format: "videos",
      sessionIds: [sessionId],
      includeStates: ["reviewed"],
      includeNegatives: false,
    },
  });

  for (;;) {
    checkCancelled();
    if (exportJob.state === "succeeded") {
      const clips = exportJob.sampleCount ?? 0;
      if (clips === 0) {
        throw new ExportApprovedError(
          "Export finished with no clips. Check the approved selection and consent before retrying.",
        );
      }
      return {
        exportId: exportJob.id,
        exportJob,
        clips,
        excluded: exportJob.excludedCount ?? 0,
      };
    }
    if (exportJob.state === "failed") {
      throw new ExportApprovedError(
        exportJob.lastError ? `Export failed: ${exportJob.lastError}` : "Export failed.",
      );
    }
    timedOut();
    await sleep(pollIntervalMs);
    checkCancelled();
    exportJob = await api.getExport(exportJob.id);
  }
}
