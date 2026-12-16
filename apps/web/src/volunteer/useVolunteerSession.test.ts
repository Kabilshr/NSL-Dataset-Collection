import { describe, expect, it } from "bun:test";
import type { SessionDetail } from "@nsl/contracts";
import {
  PauseQueue,
  controllerErrorMessage,
  finalizeRecordingSession,
  finalizeSessionGuarded,
  priorRecordingBlockReason,
  requestedPauseTarget,
  retryAndFinalizeGuarded,
  sessionStartBlockReason,
  summarizeRecordingTimeline,
  togglePauseTransition,
} from "./useVolunteerSession";

function sessionWithState(state: SessionDetail["state"]): SessionDetail {
  return { id: "s", state } as SessionDetail;
}

describe("reload recording continuity guard", () => {
  it("allows a fresh start when the session has no saved chunks or events yet", () => {
    expect(priorRecordingBlockReason(0)).toBeNull();
    expect(priorRecordingBlockReason(0, 0)).toBeNull();
    expect(
      summarizeRecordingTimeline({
        chunks: [],
        events: [],
      }),
    ).toEqual({ maxChunkSeq: 0, maxEventSeq: 0, priorChunks: 0, priorEvents: 0 });
  });

  it("blocks starting a fresh recorder over prior durable chunks with actionable preserved-data copy", () => {
    const one = priorRecordingBlockReason(1);
    expect(one).toContain("1 saved recording chunk.");
    expect(one).toContain("second video container");
    expect(one).toContain("Existing data is preserved");
    expect(one).toContain("finish or recover this session");
    expect(one).toContain("start a new session");

    const many = priorRecordingBlockReason(12);
    expect(many).toContain("12 saved recording chunks.");
    expect(many).toBe(priorRecordingBlockReason(12));
  });

  it("blocks zero-chunk sessions with prior recorder events because the timebase cannot continue safely", () => {
    const blocked = priorRecordingBlockReason(0, 3);
    expect(blocked).toContain("3 saved recording events");
    expect(blocked).toContain("no saved media");
    expect(blocked).toContain("timebases");
    expect(blocked).toContain("Existing data is preserved");

    const summary = summarizeRecordingTimeline({
      chunks: [],
      events: [{ seq: 1 }, { seq: 4 }],
    });
    expect(summary).toEqual({ maxChunkSeq: 0, maxEventSeq: 4, priorChunks: 0, priorEvents: 2 });
  });

  it("summarizes replacement session timelines from zero without carrying stale offsets", () => {
    const summary = summarizeRecordingTimeline({
      chunks: [{ seq: 2 }, { seq: 5 }],
      events: [{ seq: 1 }, { seq: 3 }],
    });
    expect(summary).toEqual({ maxChunkSeq: 5, maxEventSeq: 3, priorChunks: 2, priorEvents: 2 });
    const empty = summarizeRecordingTimeline({ chunks: [], events: [] });
    expect(empty.maxChunkSeq).toBe(0);
    expect(empty.maxEventSeq).toBe(0);
  });

  it("blocks empty paused/finalizing sessions from starting the camera but allows a clean draft", () => {
    expect(sessionStartBlockReason("paused", 0, 0)).toMatch(/paused/i);
    expect(sessionStartBlockReason("finalizing", 0, 0)).toMatch(/finalizing/i);
    expect(sessionStartBlockReason("draft", 0, 0)).toBeNull();
    expect(sessionStartBlockReason("interrupted", 0, 0)).toBeNull();
    expect(sessionStartBlockReason("paused", 2, 0)).toContain("2 saved recording chunks");
  });
});

describe("controller error rendering and finalization", () => {
  it("uses plain EngineError messages instead of generic Unexpected error", () => {
    expect(controllerErrorMessage({ code: "timeout", message: "MediaRecorder did not report stop", at: 1 })).toBe(
      "MediaRecorder did not report stop",
    );
    expect(controllerErrorMessage(new Error("network down"))).toBe("network down");
  });

  it("completes server finalization exactly once across finish and status retries", async () => {
    let finishCalls = 0;
    let finishSessionCalls = 0;
    let getCalls = 0;
    let failFinish = true;
    let failPostFinishGet = true;
    const client = {
      finishSession: async () => {
        finishSessionCalls += 1;
        return {};
      },
      getSession: async () => {
        getCalls += 1;
        if (failPostFinishGet && finishSessionCalls > 0 && getCalls > 1) {
          failPostFinishGet = false;
          throw new Error("status read failed");
        }
        return sessionWithState(finishSessionCalls > 0 ? "finalizing" : "recording");
      },
    };
    const state = { serverFinished: false };
    const finishEngine = async () => {
      finishCalls += 1;
      if (failFinish) {
        failFinish = false;
        throw { code: "upload", message: "upload failed", at: 1 };
      }
    };

    await expect(finalizeRecordingSession("s", finishEngine, client, state)).rejects.toBeDefined();
    expect(finishCalls).toBe(1);
    expect(finishSessionCalls).toBe(0);
    expect(state.serverFinished).toBe(false);

    await expect(finalizeRecordingSession("s", finishEngine, client, state)).rejects.toThrow("status read failed");
    expect(finishCalls).toBe(2);
    expect(finishSessionCalls).toBe(1);
    expect(state.serverFinished).toBe(true);

    const final = await finalizeRecordingSession("s", finishEngine, client, state);
    expect(final.state).toBe("finalizing");
    expect(finishSessionCalls).toBe(1);
    expect(state.serverFinished).toBe(true);

    await finalizeRecordingSession("s", finishEngine, client, state);
    expect(finishSessionCalls).toBe(1);
  });

  it("skips finishSession when a prior ambiguous attempt already left the server finalizing", async () => {
    let finishSessionCalls = 0;
    const state = { serverFinished: false };
    const detail = await finalizeRecordingSession(
      "s",
      async () => undefined,
      {
        finishSession: async () => {
          finishSessionCalls += 1;
          return {};
        },
        getSession: async () => sessionWithState("finalizing"),
      },
      state,
    );
    expect(detail.state).toBe("finalizing");
    expect(finishSessionCalls).toBe(0);
    expect(state.serverFinished).toBe(true);
  });

  it("transitions the recorder immediately before delayed server pause/resume and preserves wall timing", async () => {
    let now = 1000;
    const log: Array<{ type: string; wall: number }> = [];
    let resolvePause: () => void = () => {};
    const engine = {
      state: "recording",
      snapshot() {
        return { state: this.state };
      },
      pause() {
        log.push({ type: "pause", wall: now });
        this.state = "paused";
      },
      resume() {
        log.push({ type: "resume", wall: now });
        this.state = "recording";
      },
    };
    const deferredPause = new Promise<void>((resolve) => {
      resolvePause = resolve;
    });
    const client = {
      pauseSession: async () => {
        log.push({ type: "api.pause", wall: now });
        await deferredPause;
        return {};
      },
      resumeSession: async () => {
        log.push({ type: "api.resume", wall: now });
        return {};
      },
      getSession: async () => sessionWithState("recording"),
    };

    const pausePending = togglePauseTransition("s", engine, client);
    expect(engine.state).toBe("paused");
    expect(log.map((entry) => entry.type)).toEqual(["pause", "api.pause"]);

    // The server pause request takes 700ms to settle; the user waits 1300ms
    // from the actual pause transition before pressing resume.
    now = 1700;
    resolvePause();
    expect(await pausePending).toEqual({ nextState: "paused", detail: null, error: null });
    now = 2300;
    const resumed = await togglePauseTransition("s", engine, client);
    expect(resumed).toEqual({ nextState: "recording", detail: null, error: null });
    expect(log.map((entry) => [entry.type, entry.wall])).toEqual([
      ["pause", 1000],
      ["api.pause", 1000],
      ["resume", 2300],
      ["api.resume", 2300],
    ]);
    expect(log[2]!.wall - log[0]!.wall).toBe(1300);
  });

  it("reconciles failed pause and resume without leaving the engine out of sync", async () => {
    const pauseEngine = {
      state: "recording",
      snapshot() {
        return { state: this.state };
      },
      pause() {
        this.state = "paused";
      },
      resume() {
        this.state = "recording";
      },
    };
    const failed = new Error("pause request failed");
    const pauseOutcome = await togglePauseTransition("s", pauseEngine, {
      pauseSession: async () => {
        throw failed;
      },
      resumeSession: async () => ({}),
      getSession: async () => sessionWithState("recording"),
    });
    expect(pauseEngine.state).toBe("recording");
    expect(pauseOutcome.nextState).toBe("recording");
    expect(pauseOutcome.error).toBe(failed);

    const resumeEngine = {
      state: "paused",
      snapshot() {
        return { state: this.state };
      },
      pause() {
        this.state = "paused";
      },
      resume() {
        this.state = "recording";
      },
    };
    const resumeOutcome = await togglePauseTransition("s", resumeEngine, {
      pauseSession: async () => ({}),
      resumeSession: async () => {
        throw failed;
      },
      getSession: async () => sessionWithState("paused"),
    });
    expect(resumeEngine.state).toBe("paused");
    expect(resumeOutcome.nextState).toBe("paused");
    expect(resumeOutcome.error).toBe(failed);
  });

  it("keeps the final pause target across Pause→Resume→Pause when an earlier slow outcome completes", async () => {
    let engineState: "recording" | "paused" = "recording";
    const engineCalls: string[] = [];
    const apiCalls: string[] = [];
    const gates: Array<() => void> = [];
    const waitGate = () => new Promise<void>((resolve) => gates.push(resolve));
    const engine = {
      snapshot: () => ({ state: engineState }),
      pause() {
        engineCalls.push("pause");
        engineState = "paused";
      },
      resume() {
        engineCalls.push("resume");
        engineState = "recording";
      },
    };
    const client = {
      pauseSession: async () => {
        apiCalls.push("pause");
        await waitGate();
        return {};
      },
      resumeSession: async () => {
        apiCalls.push("resume");
        await waitGate();
        return {};
      },
      getSession: async () => sessionWithState(engineState),
    };
    const outcomes: Array<string | null> = [];
    const queue = new PauseQueue({
      sessionId: "s",
      getEngine: () => engine,
      client,
      currentGeneration: () => 1,
      onOutcome: (outcome) => outcomes.push(outcome.nextState),
    });

    const first = queue.enqueueClick(); // user: pause
    await Promise.resolve();
    expect(engineCalls).toEqual(["pause"]);
    const second = queue.enqueueClick(); // user: resume, pending while pause API is slow
    gates.shift()!(); // finish slow pause request
    await first;
    expect(engineCalls).toEqual(["pause", "resume"]);
    expect(apiCalls).toEqual(["pause", "resume"]);
    const third = queue.enqueueClick(); // user: pause again while resume API is slow
    expect(gates).toHaveLength(1);
    gates.shift()!(); // finish slow resume request
    await second;
    expect(engineCalls).toEqual(["pause", "resume", "pause"]);
    expect(gates).toHaveLength(1);
    gates.shift()!(); // finish final pause request
    await third;

    expect(engine.snapshot().state).toBe("paused");
    expect(apiCalls).toEqual(["pause", "resume", "pause"]);
    expect(outcomes).toEqual(["paused", "recording", "paused"]);
  });

  it("persists server resume when the engine temporarily enters backpressure on resume", async () => {
    let engineState: "paused" | "backpressured" = "paused";
    let resumeCalls = 0;
    let apiResumeCalls = 0;
    const engine = {
      snapshot: (): { state: string } => ({ state: engineState }),
      pause() {
        engineState = "paused";
      },
      resume() {
        resumeCalls += 1;
        engineState = "backpressured";
      },
    };
    const outcome = await togglePauseTransition(
      "s",
      engine,
      {
        pauseSession: async () => ({}),
        resumeSession: async () => {
          apiResumeCalls += 1;
          return {};
        },
        getSession: async () => sessionWithState("recording"),
      },
      "recording",
    );
    expect(resumeCalls).toBe(1);
    expect(apiResumeCalls).toBe(1);
    expect(engine.snapshot().state).toBe("backpressured");
    expect(outcome).toEqual({ nextState: "recording", detail: null, error: null });
  });

  it("does not send server transitions or report success when the local engine transition fails", async () => {
    let pauseCalls = 0;
    let resumeCalls = 0;
    const engine = {
      state: "recording" as string,
      snapshot() {
        return {
          state: this.state,
          lastError: this.state === "error" ? { message: "local pause failed" } : null,
        };
      },
      pause() {
        this.state = "error";
      },
      resume() {
        this.state = "error";
      },
    };
    const outcome = await togglePauseTransition(
      "s",
      engine,
      {
        pauseSession: async () => {
          pauseCalls += 1;
          return {};
        },
        resumeSession: async () => {
          resumeCalls += 1;
          return {};
        },
        getSession: async () => sessionWithState("recording"),
      },
      "paused",
    );
    expect(engine.state).toBe("error");
    expect(pauseCalls).toBe(0);
    expect(resumeCalls).toBe(0);
    expect(outcome.nextState).toBeNull();
    expect(outcome.error).not.toBeNull();
    expect(controllerErrorMessage(outcome.error)).toContain("local pause failed");

    // An errored engine is not eligible for further queued toggles.
    let queueOutcomes = 0;
    const queue = new PauseQueue({
      sessionId: "s",
      getEngine: () => engine,
      client: {
        pauseSession: async () => ({}),
        resumeSession: async () => ({}),
        getSession: async () => sessionWithState("recording"),
      },
      currentGeneration: () => 1,
      onOutcome: () => {
        queueOutcomes += 1;
      },
    });
    await queue.enqueueClick();
    expect(queueOutcomes).toBe(0);
    expect(pauseCalls).toBe(0);
  });

  it("captures explicit queued click targets and does not reverse the last command after pause failure", async () => {
    expect(requestedPauseTarget("recording", null)).toBe("paused");
    expect(requestedPauseTarget("paused", null)).toBe("recording");
    expect(requestedPauseTarget("recording", "paused")).toBe("recording");
    expect(requestedPauseTarget("paused", "recording")).toBe("paused");

    let engineState: "recording" | "paused" = "recording";
    let serverState: "recording" | "paused" = "recording";
    let generation = 1;
    const engineCalls: string[] = [];
    let apiPauseCalls = 0;
    let apiResumeCalls = 0;
    let rejectPause: (error: Error) => void = () => {};
    const pauseGate = new Promise<void>((_resolve, reject) => {
      rejectPause = reject;
    });
    const engine = {
      snapshot: () => ({ state: engineState }),
      pause() {
        engineCalls.push("pause");
        engineState = "paused";
      },
      resume() {
        engineCalls.push("resume");
        engineState = "recording";
      },
    };
    const client = {
      pauseSession: async () => {
        apiPauseCalls += 1;
        await pauseGate;
        return {};
      },
      resumeSession: async () => {
        apiResumeCalls += 1;
        serverState = "recording";
        return {};
      },
      getSession: async () => sessionWithState(serverState),
    };
    const outcomes: Array<{ nextState: string | null; error: unknown }> = [];
    const queue = new PauseQueue({
      sessionId: "s",
      getEngine: () => engine,
      client,
      currentGeneration: () => generation,
      onOutcome: (outcome) => outcomes.push({ nextState: outcome.nextState, error: outcome.error }),
    });

    const first = queue.enqueueClick(); // user: pause
    await Promise.resolve();
    expect(engineCalls).toEqual(["pause"]);
    expect(engine.snapshot().state).toBe("paused");
    const second = queue.enqueueClick(); // user: resume, captured while pause is pending
    expect(requestedPauseTarget(engine.snapshot().state, "paused")).toBe("recording");

    rejectPause(new Error("pause request failed"));
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();

    expect(engineCalls).toEqual(["pause", "resume"]);
    expect(engine.snapshot().state).toBe("recording");
    expect(apiPauseCalls).toBe(1);
    expect(apiResumeCalls).toBe(0);
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]?.nextState).toBe("recording");
    expect(outcomes[0]?.error).toBeInstanceOf(Error);
    expect(outcomes[1]?.nextState).toBe("recording");
    expect(outcomes[1]?.error).toBeNull();
  });

  it("drops a queued pause completion after session generation changes", async () => {
    let generation = 1;
    let engineState: "recording" | "paused" = "recording";
    let resolvePause: () => void = () => {};
    const pauseGate = new Promise<void>((resolve) => {
      resolvePause = resolve;
    });
    let outcomes = 0;
    const engine = {
      snapshot: () => ({ state: engineState }),
      pause() {
        engineState = "paused";
      },
      resume() {
        engineState = "recording";
      },
    };
    const queue = new PauseQueue({
      sessionId: "s",
      getEngine: () => engine,
      client: {
        pauseSession: async () => {
          await pauseGate;
          return {};
        },
        resumeSession: async () => ({}),
        getSession: async () => sessionWithState("paused"),
      },
      currentGeneration: () => generation,
      onOutcome: () => {
        outcomes += 1;
      },
    });
    const pending = queue.enqueueClick();
    await Promise.resolve();
    generation = 2;
    resolvePause();
    await pending;
    expect(outcomes).toBe(0);
  });

  it("skips finalize hooks and stream cleanup when a continuation is stale", async () => {
    let generation = 1;
    let resolveFinish: () => void = () => {};
    const callbacks: string[] = [];
    let newStreamStopped = false;
    const pending = finalizeSessionGuarded(
      "old",
      () =>
        new Promise<void>((resolve) => {
          resolveFinish = resolve;
        }),
      {
        finishSession: async () => ({}),
        getSession: async () => sessionWithState("finalizing"),
      },
      { serverFinished: false },
      () => generation === 1,
      {
        onFinished: () => {
          callbacks.push("finished");
          newStreamStopped = true;
        },
        onError: () => callbacks.push("error"),
        onFinally: () => callbacks.push("finally"),
      },
    );
    generation = 2;
    resolveFinish();
    const result = await pending;
    expect(result.stale).toBe(true);
    expect(callbacks).toEqual([]);
    expect(newStreamStopped).toBe(false);
  });

  it("does not finalize a stale retry continuation and only finalizes once for the current session", async () => {
    let generation = 1;
    let resolveRetry: () => void = () => {};
    const staleEngine = {
      retryUploads: () =>
        new Promise<void>((resolve) => {
          resolveRetry = resolve;
        }),
      snapshot: () => ({ state: "finished" }),
    };
    let finalized = 0;
    const stalePending = retryAndFinalizeGuarded(generation, () => generation, staleEngine, async () => {
      finalized += 1;
    });
    generation = 2;
    resolveRetry();
    await stalePending;
    expect(finalized).toBe(0);

    const currentEngine = {
      retryUploads: async () => undefined,
      snapshot: () => ({ state: "finished" }),
    };
    const result = await retryAndFinalizeGuarded(2, () => generation, currentEngine, async () => {
      finalized += 1;
    });
    expect(result).toEqual({ stale: false, finalized: true });
    expect(finalized).toBe(1);
  });
});
