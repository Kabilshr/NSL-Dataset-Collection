import { describe, expect, it } from "bun:test";
import type { SampleDetail } from "@nsl/contracts";
import { ApiError } from "../api/client";
import {
  ReviewSaveCoordinator,
  type BoundsCommitSnapshot,
  type CurrentCommit,
  type SaveOutcome,
} from "./review-save-coordinator";

function detail(overrides: Partial<SampleDetail> = {}): SampleDetail {
  return {
    id: "sample-1",
    sessionId: "session-1",
    labelOrdinal: 1,
    signId: "S1",
    labelNe: "पानी",
    repetitionIndex: 1,
    state: "proposed",
    startMs: 100,
    endMs: 1000,
    editWindowStartMs: 100,
    editWindowEndMs: 5000,
    editWindowSource: "attempt",
    version: 1,
    createdAtMs: 0,
    updatedAtMs: 0,
    ...overrides,
  };
}

function snapshot(startMs: number, endMs: number, editMark = 1, sampleId = "sample-1"): BoundsCommitSnapshot {
  return { sampleId, startMs, endMs, editMark };
}

function harness(options: {
  initial?: SampleDetail;
  durationMs?: number;
  editMark?: number;
  commit?: CurrentCommit;
  update?: (
    id: string,
    patch: { expectedVersion: number; startMs: number; endMs: number },
    state: SampleDetail,
  ) => Promise<SampleDetail>;
} = {}) {
  let sample = options.initial ?? detail();
  let editMark = options.editMark ?? 1;
  const calls: Array<{ id: string; patch: { expectedVersion: number; startMs: number; endMs: number } }> = [];
  let currentCommit: CurrentCommit = options.commit ?? { kind: "none" };
  const events: string[] = [];
  const coordinator = new ReviewSaveCoordinator(
    {
      updateSample: async (id, patch) => {
        calls.push({ id, patch });
        if (options.update) return options.update(id, patch, sample);
        sample = detail({
          ...sample,
          startMs: patch.startMs,
          endMs: patch.endMs,
          version: sample.version + 1,
        });
        return sample;
      },
    },
    {
      activeSampleId: () => sample.id,
      latestSample: (sampleId) => sample.id === sampleId ? sample : null,
      authoritativeDurationMs: () => options.durationMs ?? 10_000,
      currentEditMark: () => editMark,
      currentCommit: () => currentCommit,
      onPendingChange: (pending) => events.push(`pending:${pending}`),
      onSaved: (saved) => {
        sample = saved;
        events.push(`saved:v${saved.version}`);
      },
      onConflict: (sampleId) => events.push(`conflict:${sampleId}`),
      onError: (sampleId) => events.push(`error:${sampleId}`),
    },
  );
  return {
    coordinator,
    calls,
    events,
    get sample() { return sample; },
    setCommit(value: CurrentCommit) { currentCommit = value; },
    setEditMark(value: number) { editMark = value; },
  };
}

describe("review save coordinator", () => {
  it("executes release snapshots captured at scheduling, never a newer mutable draft", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let call = 0;
    const h = harness({
      update: async (_id, patch, state) => {
        call += 1;
        if (call === 1) await firstGate;
        return detail({
          ...state,
          startMs: patch.startMs,
          endMs: patch.endMs,
          version: state.version + 1,
        });
      },
    });
    const first = h.coordinator.enqueueRelease(snapshot(200, 800, 1));
    const second = h.coordinator.enqueueRelease(snapshot(300, 700, 2));
    // The live draft may move on while these committed gestures queue.
    h.setCommit({ kind: "snapshot", snapshot: snapshot(400, 600, 3) });
    releaseFirst();
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe("saved");
    expect(b.status).toBe("saved");
    expect(h.calls.map((call) => call.patch)).toEqual([
      { expectedVersion: 1, startMs: 200, endMs: 800 },
      { expectedVersion: 2, startMs: 300, endMs: 700 },
    ]);
    expect(h.sample).toMatchObject({ startMs: 300, endMs: 700, version: 3 });
  });

  it("navigation waits for an in-flight B save, then rechecks and saves returned A using the latest version", async () => {
    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
    let call = 0;
    const h = harness({
      update: async (_id, patch, state) => {
        call += 1;
        if (call === 1) await gateB;
        return detail({
          ...state,
          startMs: patch.startMs,
          endMs: patch.endMs,
          version: state.version + 1,
        });
      },
    });
    const pendingB = h.coordinator.enqueueRelease(snapshot(400, 900, 2));
    // Draft returned to the previous persisted A while B is still in flight.
    h.setEditMark(3);
    h.setCommit({ kind: "snapshot", snapshot: snapshot(100, 1000, 3) });
    const flush = h.coordinator.flushPending(3);
    releaseB();
    const [b, flushed] = await Promise.all([pendingB, flush]);
    expect(b.status).toBe("saved");
    expect(flushed.status).toBe("saved");
    expect(h.calls.map((call) => call.patch)).toEqual([
      { expectedVersion: 1, startMs: 400, endMs: 900 },
      { expectedVersion: 2, startMs: 100, endMs: 1000 },
    ]);
  });

  it("blocks navigation on a prior failed save instead of retrying it", async () => {
    const h = harness({
      update: async () => {
        throw new ApiError("network", "offline", 0);
      },
    });
    const failed: SaveOutcome = await h.coordinator.enqueueRelease(snapshot(200, 800, 1));
    expect(failed.status).toBe("error");
    h.setCommit({ kind: "snapshot", snapshot: snapshot(300, 700, 2) });
    const flushed = await h.coordinator.flushPending(2);
    expect(flushed.status).toBe("error");
    expect(h.calls).toHaveLength(1);
    expect(h.events.filter((event) => event === "error:sample-1")).toHaveLength(1);
  });

  it("keeps overlap/protected rejection conflict codes correctable instead of sticky version conflicts", async () => {
    let attempt = 0;
    const h = harness({
      update: async (_id, patch, state) => {
        attempt += 1;
        if (attempt === 1) {
          throw new ApiError(
            "conflict",
            "annotation overlaps another active claim or a protected rejected attempt",
            409,
          );
        }
        return detail({
          ...state,
          startMs: patch.startMs,
          endMs: patch.endMs,
          version: state.version + 1,
        });
      },
    });
    const rejected = await h.coordinator.enqueueRelease(snapshot(200, 800, 1));
    expect(rejected.status).toBe("error");
    expect(h.coordinator.hasConflict("sample-1")).toBe(false);
    expect(h.coordinator.hasFailure("sample-1")).toBe(true);
    expect(h.events).toContain("error:sample-1");
    expect(h.events.some((event) => event.startsWith("conflict:"))).toBe(false);
    // An explicit corrected edit clears the failure and saves against the same
    // authoritative version; no reload is required for an overlap rejection.
    h.coordinator.clearFailureForEdit("sample-1", 2);
    expect(h.coordinator.hasFailure("sample-1")).toBe(false);
    h.setEditMark(2);
    const corrected = await h.coordinator.enqueueRelease(snapshot(300, 700, 2));
    expect(corrected.status).toBe("saved");
    expect(h.calls.map((call) => call.patch)).toEqual([
      { expectedVersion: 1, startMs: 200, endMs: 800 },
      { expectedVersion: 1, startMs: 300, endMs: 700 },
    ]);
  });

  it("preserves a conflict without replay and lets an explicit newer release retry", async () => {
    let attempt = 0;
    const h = harness({
      update: async (_id, patch, state) => {
        attempt += 1;
        if (attempt === 1) throw new ApiError("version_conflict", "changed", 409);
        return detail({
          ...state,
          startMs: patch.startMs,
          endMs: patch.endMs,
          version: state.version + 1,
        });
      },
    });
    const conflicted = await h.coordinator.enqueueRelease(snapshot(200, 800, 1));
    expect(conflicted.status).toBe("conflict");
    h.setCommit({ kind: "snapshot", snapshot: snapshot(200, 800, 1) });
    expect((await h.coordinator.flushPending(1)).status).toBe("conflict");
    expect(h.calls).toHaveLength(1);
    // No automatic retry; an explicit reconcile clears conflict first.
    h.coordinator.clearConflict();
    h.setEditMark(2);
    const retried = await h.coordinator.enqueueRelease(snapshot(200, 800, 2));
    expect(retried.status).toBe("saved");
    expect(h.calls).toHaveLength(2);
  });

  it("reports invalid current drafts as invalid without writing", async () => {
    const h = harness();
    h.setCommit({ kind: "invalid" });
    expect((await h.coordinator.flushPending(1)).status).toBe("invalid");
    expect(h.calls).toEqual([]);
  });

  it("keeps a non-conflict save failure visible so queued approval work cannot replay bounds", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const h = harness({
      update: async (_id, patch, state) => {
        calls += 1;
        if (calls === 1) {
          await gate;
          throw new ApiError("network", "temporarily unavailable", 0);
        }
        return detail({
          ...state,
          startMs: patch.startMs,
          endMs: patch.endMs,
          version: state.version + 1,
        });
      },
    });
    const pendingSave = h.coordinator.enqueueRelease(snapshot(200, 800, 1));
    let approvalReplayedBounds = false;
    const queuedApproval = h.coordinator.runExclusive(async () => {
      if (h.coordinator.hasFailure("sample-1")) return "blocked";
      approvalReplayedBounds = true;
      return "approved";
    });
    expect(h.coordinator.hasFailure("sample-1")).toBe(false);
    release();
    expect((await pendingSave).status).toBe("error");
    expect(await queuedApproval).toBe("blocked");
    expect(approvalReplayedBounds).toBe(false);
    expect(h.coordinator.hasFailure("sample-1")).toBe(true);
    expect(h.coordinator.hasFailure("other-sample")).toBe(false);
    expect(h.calls).toHaveLength(1);

    // Only a newer explicit edit or an explicit retry clears the failure.
    h.coordinator.clearFailureForEdit("sample-1", 1);
    expect(h.coordinator.hasFailure("sample-1")).toBe(true);
    h.setEditMark(2);
    expect((await h.coordinator.enqueueRelease(snapshot(200, 800, 2))).status).toBe("saved");
    expect(h.calls).toHaveLength(2);
    expect(h.coordinator.hasFailure("sample-1")).toBe(false);
  });

  it("does nothing when navigation has no user edit and no prior failure", async () => {
    const h = harness();
    const result = await h.coordinator.flushPending(1);
    expect(result.status).toBe("none");
    expect(h.calls).toEqual([]);
  });
});
