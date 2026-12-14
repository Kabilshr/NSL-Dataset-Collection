import { describe, expect, it } from "bun:test";
import type { SampleDetail } from "@nsl/contracts";
import { approveSample, ApproveSampleError } from "./approve-sample";

function sample(overrides: Partial<SampleDetail> = {}): SampleDetail {
  return {
    id: "sample-1",
    sessionId: "session-1",
    labelOrdinal: 1,
    signId: "S1",
    labelNe: "घर",
    repetitionIndex: 1,
    state: "proposed",
    startMs: 600,
    endMs: 3000,
    version: 3,
    createdAtMs: 0,
    updatedAtMs: 0,
    ...overrides,
  };
}

function fakeApi(startVersion = 3) {
  const calls: Array<{ id: string; patch: Record<string, unknown> }> = [];
  let version = startVersion;
  const api = {
    updateSample: async (id: string, patch: Record<string, unknown>) => {
      calls.push({ id, patch });
      version += 1;
      return sample({
        id,
        startMs: (patch.startMs as number | undefined) ?? 600,
        endMs: (patch.endMs as number | undefined) ?? 3000,
        state: (patch.state as SampleDetail["state"] | undefined) ?? "proposed",
        version,
      });
    },
  };
  return { api, calls };
}

describe("two-step sample approval", () => {
  it("saves changed bounds first, then reviews with the returned version", async () => {
    const { api, calls } = fakeApi();
    const merged: number[] = [];

    const result = await approveSample({
      api,
      active: sample(),
      start: 750,
      end: 3200,
      pending: null,
      onBoundsSaved: (saved) => merged.push(saved.version),
    });

    expect(calls).toEqual([
      { id: "sample-1", patch: { expectedVersion: 3, startMs: 750, endMs: 3200 } },
      { id: "sample-1", patch: { expectedVersion: 4, state: "reviewed" } },
    ]);
    expect(merged).toEqual([4]);
    expect(result.reviewed.state).toBe("reviewed");
  });

  it("does not send a second bounds patch when the draft is unchanged", async () => {
    const { api, calls } = fakeApi();
    const result = await approveSample({ api, active: sample(), start: 600, end: 3000, pending: null });

    expect(calls).toEqual([{ id: "sample-1", patch: { expectedVersion: 3, state: "reviewed" } }]);
    expect(result.reviewed.version).toBe(4);
  });

  it("resumes a failed review with the saved version and no second trim", async () => {
    const { api, calls } = fakeApi();
    const result = await approveSample({
      api,
      active: sample({ state: "proposed", version: 4, startMs: 750, endMs: 3200 }),
      start: 750,
      end: 3200,
      pending: { id: "sample-1", version: 4, start: 750, end: 3200 },
    });

    expect(calls).toEqual([{ id: "sample-1", patch: { expectedVersion: 4, state: "reviewed" } }]);
    expect(result.reviewed.state).toBe("reviewed");
  });

  it("re-trims when the draft changed after a failed review", async () => {
    const { api, calls } = fakeApi(4);
    await approveSample({
      api,
      active: sample({ state: "proposed", version: 4, startMs: 750, endMs: 3200 }),
      start: 800,
      end: 3300,
      pending: { id: "sample-1", version: 4, start: 750, end: 3200 },
    });

    expect(calls).toEqual([
      { id: "sample-1", patch: { expectedVersion: 4, startMs: 800, endMs: 3300 } },
      { id: "sample-1", patch: { expectedVersion: 5, state: "reviewed" } },
    ]);
  });

  it("reports a bounds failure without a review attempt", async () => {
    const error = new Error("network down");
    const calls: Array<Record<string, unknown>> = [];
    const api = {
      updateSample: async (_id: string, patch: Record<string, unknown>) => {
        calls.push(patch);
        throw error;
      },
    };

    const caught = await approveSample({
      api,
      active: sample(),
      start: 750,
      end: 3200,
      pending: null,
    }).catch((err: unknown) => err);

    expect(caught).toBeInstanceOf(ApproveSampleError);
    expect((caught as ApproveSampleError).step).toBe("bounds");
    expect((caught as ApproveSampleError).pending).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("reports a review failure with the saved version for a safe retry", async () => {
    const error = new Error("transport closed");
    let calls = 0;
    const api = {
      updateSample: async (_id: string, patch: Record<string, unknown>) => {
        calls += 1;
        if (calls === 2) throw error;
        return sample({
          startMs: patch.startMs as number,
          endMs: patch.endMs as number,
          version: 4,
        });
      },
    };

    const caught = await approveSample({
      api,
      active: sample(),
      start: 750,
      end: 3200,
      pending: null,
    }).catch((err: unknown) => err);

    expect(caught).toBeInstanceOf(ApproveSampleError);
    expect((caught as ApproveSampleError).step).toBe("review");
    expect((caught as ApproveSampleError).pending).toEqual({
      id: "sample-1",
      version: 4,
      start: 750,
      end: 3200,
    });
    expect((caught as Error).message).toContain("transport closed");
  });
});
