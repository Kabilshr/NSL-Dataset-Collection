import { describe, expect, it } from "bun:test";
import {
  ADVISORY_HOLD_MS,
  INITIAL_START_GATE_MEMORY,
  evaluateStartGate,
  storageReadiness,
  type StartGateInput,
  type StartGateMemory,
} from "./quality-gate";

const base: StartGateInput = {
  hasStream: true,
  opening: false,
  storage: "ready",
  qualityStatus: "running",
  warning: "none",
  lastSampleAtMs: 1_000,
};

type Step = Partial<StartGateInput> & { atMs: number };

/** Fold a synthetic snapshot sequence exactly as the component does. */
function fold(steps: Step[]) {
  let memory: StartGateMemory = INITIAL_START_GATE_MEMORY;
  return steps.map(({ atMs, ...patch }) => {
    const result = evaluateStartGate(memory, {
      ...base,
      ...patch,
      lastSampleAtMs: patch.lastSampleAtMs === null ? null : atMs,
    });
    memory = result.memory;
    return result;
  });
}

describe("storage readiness", () => {
  it("never reports missing health as healthy", () => {
    expect(storageReadiness(null)).toBe("unknown");
    expect(storageReadiness(undefined)).toBe("unknown");
    expect(storageReadiness({})).toBe("unknown");
    expect(storageReadiness({ storage: null })).toBe("unknown");
  });

  it("blocks unwritable and low-space storage", () => {
    expect(storageReadiness({ storage: { writable: false, lowSpace: false } })).toBe("blocked");
    expect(storageReadiness({ storage: { writable: true, lowSpace: true } })).toBe("blocked");
    expect(storageReadiness({ storage: { writable: false, lowSpace: true } })).toBe("blocked");
  });

  it("passes writable storage with room", () => {
    expect(storageReadiness({ storage: { writable: true, lowSpace: false } })).toBe("ready");
  });
});

describe("start gate hard prerequisites", () => {
  it("blocks without a camera stream", () => {
    const [result] = fold([{ atMs: 1_000, hasStream: false }]);
    expect(result!.startEnabled).toBe(false);
    expect(result!.blockedBy).toBe("stream");
  });

  it("blocks while a device is reopening", () => {
    const [result] = fold([{ atMs: 1_000, opening: true }]);
    expect(result!.startEnabled).toBe(false);
    expect(result!.blockedBy).toBe("opening");
  });

  it("blocks when storage is known unwritable", () => {
    const [result] = fold([{ atMs: 1_000, storage: "blocked" }]);
    expect(result!.startEnabled).toBe(false);
    expect(result!.blockedBy).toBe("storage");
  });

  it("does not block on unknown storage, which the server checks authoritatively", () => {
    const [result] = fold([{ atMs: 1_000, storage: "unknown" }]);
    expect(result!.startEnabled).toBe(true);
    expect(result!.blockedBy).toBeNull();
  });

  it("never treats framing or tracking as a hard blocker", () => {
    const results = fold([
      { atMs: 1_000, warning: "framing" },
      { atMs: 3_000, warning: "tracking" },
      { atMs: 5_000, warning: "framing" },
    ]);
    expect(results.every((r) => r.startEnabled)).toBe(true);
  });
});

describe("stabilised advisory", () => {
  it("hides a brief framing loss and never disables Start", () => {
    const results = fold([
      { atMs: 1_000, warning: "none" },
      { atMs: 3_000, warning: "framing" },
      { atMs: 5_000, warning: "none" },
    ]);
    expect(results.map((r) => r.advisory)).toEqual(["none", "none", "none"]);
    expect(results.every((r) => r.startEnabled)).toBe(true);
  });

  it("shows a warning once it persists across the monitor interval", () => {
    const results = fold([
      { atMs: 1_000, warning: "framing" },
      { atMs: 3_000, warning: "framing" },
      { atMs: 1_000 + ADVISORY_HOLD_MS, warning: "framing" },
    ]);
    expect(results.map((r) => r.advisory)).toEqual(["none", "none", "framing"]);
    expect(results.every((r) => r.startEnabled)).toBe(true);
  });

  it("treats framing/tracking flips as one sustained episode", () => {
    const results = fold([
      { atMs: 1_000, warning: "framing" },
      { atMs: 3_000, warning: "tracking" },
      { atMs: 1_000 + ADVISORY_HOLD_MS, warning: "tracking" },
    ]);
    expect(results[1]!.advisory).toBe("none");
    expect(results[2]!.advisory).toBe("tracking");
    expect(results[2]!.memory.advisorySinceMs).toBe(1_000);
  });

  it("clears the advisory as soon as a tracked pass arrives", () => {
    const results = fold([
      { atMs: 1_000, warning: "framing" },
      { atMs: 1_000 + ADVISORY_HOLD_MS, warning: "framing" },
      { atMs: 1_000 + ADVISORY_HOLD_MS + 2_000, warning: "none" },
    ]);
    expect(results[1]!.advisory).toBe("framing");
    expect(results[2]!.advisory).toBe("none");
    expect(results[2]!.memory).toEqual(INITIAL_START_GATE_MEMORY);
  });

  it("ignores warnings from an unavailable monitor", () => {
    const [result] = fold([{ atMs: 1_000, qualityStatus: "unavailable", warning: "tracking" }]);
    expect(result!.advisory).toBe("none");
    expect(result!.startEnabled).toBe(true);
  });

  it("does not invent an elapsed time without a sample clock", () => {
    const [result] = fold([{ atMs: 1_000, warning: "framing", lastSampleAtMs: null }]);
    expect(result!.advisory).toBe("none");
    expect(result!.startEnabled).toBe(true);
  });
});
