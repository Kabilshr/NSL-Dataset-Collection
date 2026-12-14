import { describe, expect, it } from "bun:test";
import type { ExportJob, SampleState } from "@nsl/contracts";
import {
  ExportApprovedError,
  runApprovedClipExport,
  type ExportApprovedApi,
} from "./export-approved";

interface Calls {
  summary: Array<Record<string, number>>;
  processes: Array<{ scope: string; includeNegative?: boolean }>;
  creates: Array<Parameters<ExportApprovedApi["createExport"]>[0]>;
  exports: string[];
}

function job(state: ExportJob["state"], overrides: Partial<ExportJob> = {}): ExportJob {
  return {
    id: "exp_1",
    name: "Approved clips",
    state,
    sampleCount: 2,
    excludedCount: 0,
    createdAtMs: 1,
    ...overrides,
  };
}

function fakeApi(options: {
  summaries: Array<Record<string, number>>;
  exports?: ExportJob[];
  processError?: Error;
  createError?: Error;
}): { api: ExportApprovedApi; calls: Calls } {
  const calls: Calls = { summary: [], processes: [], creates: [], exports: [] };
  let summaryIndex = 0;
  const exports = options.exports ?? [job("queued"), job("succeeded")];
  let exportIndex = 0;
  const api: ExportApprovedApi = {
    processingSummary: async (_sessionId, query) => {
      calls.summary.push({ ...(query ?? {}) } as Record<string, number>);
      const value = options.summaries[Math.min(summaryIndex, options.summaries.length - 1)] ?? {};
      summaryIndex += 1;
      return value;
    },
    processSession: async (_sessionId, input) => {
      calls.processes.push(input as { scope: string; includeNegative?: boolean });
      if (options.processError) throw options.processError;
      return { eligible: 2, alreadyReady: 0, queued: 2, excluded: [] };
    },
    createExport: async (input) => {
      calls.creates.push(input);
      if (options.createError) throw options.createError;
      return exports[0]!;
    },
    getExport: async (exportId) => {
      calls.exports.push(exportId);
      const value = exports[Math.min(exportIndex, exports.length - 1)]!;
      exportIndex += 1;
      return value;
    },
  };
  return { api, calls };
}

describe("approved clip export", () => {
  it("waits for clip processing before creating the exact approved-video export", async () => {
    const { api, calls } = fakeApi({
      summaries: [
        { approved: 2, clipsReady: 0, requiringProcessing: 2, ready: 0 },
        { approved: 2, clipsReady: 2, requiringProcessing: 0, ready: 2 },
      ],
    });

    const result = await runApprovedClipExport({
      api,
      sessionId: "session-1",
      name: "Approved clips NSL01",
      wait: async () => undefined,
    });

    expect(result.exportId).toBe("exp_1");
    expect(result.clips).toBe(2);
    expect(calls.processes).toEqual([{ scope: "approved", includeNegative: false }]);
    expect(calls.creates).toEqual([
      {
        name: "Approved clips NSL01",
        filters: {
          format: "videos",
          sessionIds: ["session-1"],
          includeStates: ["reviewed"] satisfies SampleState[],
          includeNegatives: false,
        },
      },
    ]);
  });

  it("does not block on failed or queued landmark work when every approved clip is ready", async () => {
    const { api, calls } = fakeApi({
      summaries: [{
        approved: 2,
        clipsReady: 2,
        failed: 1,
        queued: 2,
        processing: 1,
        requiringProcessing: 0,
      }],
    });

    const result = await runApprovedClipExport({
      api,
      sessionId: "session-1",
      name: "Approved clips",
      wait: async () => undefined,
    });

    expect(result.clips).toBe(2);
    expect(calls.processes).toEqual([]);
    expect(calls.creates).toHaveLength(1);
  });

  it("waits for clipsReady to cover the approved scope even with landmark work queued", async () => {
    const { api, calls } = fakeApi({
      summaries: [
        { approved: 2, clipsReady: 0, requiringProcessing: 2 },
        { approved: 2, clipsReady: 2, queued: 2, processing: 2, failed: 0 },
      ],
    });

    const result = await runApprovedClipExport({
      api,
      sessionId: "session-1",
      name: "Approved clips",
      wait: async () => undefined,
    });

    expect(result.clips).toBe(2);
    expect(calls.processes).toHaveLength(1);
    expect(calls.creates).toHaveLength(1);
  });

  it("retries missing clips after a prior failure, then errors when no work remains", async () => {
    const { api, calls } = fakeApi({
      summaries: [
        { approved: 2, clipsReady: 1, failed: 1, requiringProcessing: 0 },
        { approved: 2, clipsReady: 1, failed: 1, queued: 0, processing: 0, requiringProcessing: 0 },
      ],
    });

    const error = await runApprovedClipExport({
      api,
      sessionId: "session-1",
      name: "Approved clips",
      wait: async () => undefined,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ExportApprovedError);
    expect((error as Error).message).toContain("still missing");
    expect(calls.processes).toHaveLength(1);
    expect(calls.creates).toEqual([]);
  });

  it("retries missing clips even when processing previously failed", async () => {
    const { api, calls } = fakeApi({
      summaries: [
        { approved: 2, clipsReady: 0, failed: 1, requiringProcessing: 1 },
        { approved: 2, clipsReady: 2 },
      ],
    });

    const result = await runApprovedClipExport({
      api,
      sessionId: "session-1",
      name: "Approved clips",
      wait: async () => undefined,
    });

    expect(result.clips).toBe(2);
    expect(calls.processes).toHaveLength(1);
    expect(calls.creates).toHaveLength(1);
  });

  it("does not fail fast while another clip is still processing", async () => {
    const { api, calls } = fakeApi({
      summaries: [
        { approved: 2, clipsReady: 0, failed: 1, requiringProcessing: 1 },
        { approved: 2, clipsReady: 1, failed: 1, processing: 1 },
        { approved: 2, clipsReady: 2 },
      ],
    });

    const result = await runApprovedClipExport({
      api,
      sessionId: "session-1",
      name: "Approved clips",
      wait: async () => undefined,
    });

    expect(result.clips).toBe(2);
    expect(calls.processes).toHaveLength(1);
    expect(calls.creates).toHaveLength(1);
  });

  it("does not create a partial export when processing fails after queuing", async () => {
    const { api, calls } = fakeApi({
      summaries: [
        { approved: 2, clipsReady: 0, clipsInFlight: 0, requiringProcessing: 2 },
        { approved: 2, clipsReady: 1, clipsInFlight: 1, failed: 1, queued: 1, requiringProcessing: 1 },
        // A failed clip still requires processing, while a different sample's
        // optional landmarks are queued. Neither represents a live clip job.
        { approved: 2, clipsReady: 1, clipsInFlight: 0, failed: 1, queued: 1, requiringProcessing: 1 },
      ],
    });

    let now = 0;
    const error = await runApprovedClipExport({
      api,
      sessionId: "session-1",
      name: "Approved clips",
      now: () => now,
      timeoutMs: 10,
      wait: async () => { now += 5; },
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ExportApprovedError);
    expect((error as Error).message).toContain("still missing");
    expect(calls.processes).toHaveLength(1);
    expect(calls.creates).toEqual([]);
  });

  it("reports an export job failure instead of a partial success", async () => {
    const { api } = fakeApi({
      summaries: [{ approved: 2, clipsReady: 2, requiringProcessing: 0, ready: 2 }],
      exports: [job("queued"), job("failed", { lastError: "conversion failed" })],
    });

    const error = await runApprovedClipExport({
      api,
      sessionId: "session-1",
      name: "Approved clips",
      wait: async () => undefined,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ExportApprovedError);
    expect((error as Error).message).toContain("conversion failed");
  });

  it("rejects a zero-clip export instead of reporting success", async () => {
    const { api } = fakeApi({
      summaries: [{ approved: 1, clipsReady: 1 }],
      exports: [job("succeeded", { sampleCount: 0 })],
    });

    const error = await runApprovedClipExport({
      api,
      sessionId: "session-1",
      name: "Approved clips",
      wait: async () => undefined,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ExportApprovedError);
    expect((error as Error).message).toContain("no clips");
  });

  it("refuses an export when nothing is approved", async () => {
    const { api, calls } = fakeApi({ summaries: [{ approved: 0 }] });

    const error = await runApprovedClipExport({
      api,
      sessionId: "session-1",
      name: "Approved clips",
      wait: async () => undefined,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ExportApprovedError);
    expect(calls.creates).toEqual([]);
  });

  it("stops polling and does not create an export after cancellation", async () => {
    const controller = new AbortController();
    const { api, calls } = fakeApi({
      summaries: [
        { approved: 1, clipsReady: 0, requiringProcessing: 1 },
        { approved: 1, clipsReady: 0, requiringProcessing: 1, queued: 1 },
      ],
    });

    const error = await runApprovedClipExport({
      api,
      sessionId: "session-1",
      name: "Approved clips",
      signal: controller.signal,
      wait: async () => { controller.abort(); },
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ExportApprovedError);
    expect((error as Error).message).toContain("cancelled");
    expect(calls.creates).toEqual([]);
  });

  it("times out rather than exporting clips that never become ready", async () => {
    const { api, calls } = fakeApi({
      summaries: [
        { approved: 1, clipsReady: 0, requiringProcessing: 1 },
        { approved: 1, clipsReady: 0, requiringProcessing: 1, queued: 1 },
      ],
    });
    let now = 0;

    const error = await runApprovedClipExport({
      api,
      sessionId: "session-1",
      name: "Approved clips",
      wait: async () => { now += 1_000; },
      now: () => now,
      timeoutMs: 3_000,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ExportApprovedError);
    expect((error as Error).message).toContain("timed out");
    expect(calls.creates).toEqual([]);
  });
});
