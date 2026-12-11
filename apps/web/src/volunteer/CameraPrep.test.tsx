import { describe, expect, it } from "bun:test";
import type { Health, Settings } from "@nsl/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { CameraPrep } from "./CameraPrep";
import {
  ADVISORY_HOLD_MS,
  INITIAL_START_GATE_MEMORY,
  evaluateStartGate,
  storageReadiness,
  type StartGateInput,
  type StartGateMemory,
} from "./quality-gate";

const settings = {
  targetRepetitions: 2,
  autoProvisional: true,
  recordingProfile: { width: 1280, height: 720, fps: 30, videoBitsPerSecond: 2_500_000 },
  contactEmail: "",
} as Settings;

function health(writable: boolean, lowSpace = false): Health {
  return {
    ok: true,
    version: "test",
    dataDir: "/tmp/nsl",
    storage: { volumeId: "vol", freeBytes: 10_000_000_000, writable, lowSpace },
  };
}

const base: StartGateInput = {
  hasStream: true,
  opening: false,
  storage: "ready",
  qualityStatus: "running",
  warning: "none",
  lastSampleAtMs: 1_000,
};

/** Synthetic detector snapshots folded exactly as CameraPrep folds them. */
function fold(steps: Array<Partial<StartGateInput> & { atMs: number }>) {
  let memory: StartGateMemory = INITIAL_START_GATE_MEMORY;
  return steps.map(({ atMs, ...patch }) => {
    const result = evaluateStartGate(memory, { ...base, ...patch, lastSampleAtMs: atMs });
    memory = result.memory;
    return result;
  });
}

describe("camera preparation", () => {
  it("keeps the optional landmark guide off by default", () => {
    const html = renderToStaticMarkup(
      <CameraPrep settings={settings} onCancel={() => undefined} onReady={() => undefined} />,
    );
    expect(html).toContain("Camera check");
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain("Outline");
    expect(html).not.toContain("aria-busy");
    expect(html).toContain('data-landmark-overlay="true"');
    expect(html).toContain("display:none");
  });

  it("reports storage truthfully from health", () => {
    const blocked = renderToStaticMarkup(
      <CameraPrep
        settings={settings}
        health={health(false)}
        onCancel={() => undefined}
        onReady={() => undefined}
      />,
    );
    expect(blocked).toContain("Storage not writable");
    expect(blocked).toContain("quality-warn");
    expect(blocked).not.toContain("Storage writable");

    const unknown = renderToStaticMarkup(
      <CameraPrep settings={settings} onCancel={() => undefined} onReady={() => undefined} />,
    );
    expect(unknown).toContain("Checking storage");
  });
});

describe("camera start gate sequences", () => {
  it("maps health storage to ready, blocked and unknown", () => {
    expect(storageReadiness(health(true))).toBe("ready");
    expect(storageReadiness(health(false))).toBe("blocked");
    expect(storageReadiness(health(true, true))).toBe("blocked");
    expect(storageReadiness(null)).toBe("unknown");
  });

  it("blocks Start without a stream, with an in-flight reopen, or blocked storage", () => {
    expect(fold([{ atMs: 1_000, hasStream: false }])[0]).toMatchObject({
      startEnabled: false,
      blockedBy: "stream",
    });
    expect(fold([{ atMs: 1_000, opening: true }])[0]).toMatchObject({
      startEnabled: false,
      blockedBy: "opening",
    });
    expect(fold([{ atMs: 1_000, storage: "blocked" }])[0]).toMatchObject({
      startEnabled: false,
      blockedBy: "storage",
    });
    // Unknown storage is not a failure; the server gates the session start.
    expect(fold([{ atMs: 1_000, storage: "unknown" }])[0]!.startEnabled).toBe(true);
  });

  it("keeps Start enabled through transient framing loss after readiness", () => {
    const results = fold([
      { atMs: 1_000, warning: "none" },
      { atMs: 3_000, warning: "framing" },
      { atMs: 5_000, warning: "none" },
      { atMs: 7_000, warning: "framing" },
    ]);
    expect(results.every((result) => result.startEnabled)).toBe(true);
    // Brief loss is not escalated into the persistent advisory hint.
    expect(results.map((result) => result.advisory)).toEqual(["none", "none", "none", "none"]);
  });

  it("warns about sustained loss without ever disabling Start", () => {
    const results = fold([
      { atMs: 1_000, warning: "framing" },
      { atMs: 3_000, warning: "tracking" },
      { atMs: 1_000 + ADVISORY_HOLD_MS, warning: "tracking" },
    ]);
    expect(results.every((result) => result.startEnabled)).toBe(true);
    expect(results.at(-1)!.advisory).toBe("tracking");
  });
});
