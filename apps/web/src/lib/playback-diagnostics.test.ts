import { describe, expect, test } from "bun:test";
import {
  createPlaybackDiagnostics,
  playbackDiagnosticRuntime,
  type DiagnosticRuntime,
  type PlaybackDiagnosticSnapshot,
} from "./playback-diagnostics";

function snapshot(overrides: Partial<PlaybackDiagnosticSnapshot> = {}): PlaybackDiagnosticSnapshot {
  return {
    mode: "edited",
    effectiveMode: "edited",
    bounds: [1000, 3000],
    proposal: [null, null],
    loop: true,
    speed: 1,
    nativeMs: 1500,
    durationMs: 10_000,
    paused: true,
    seeking: false,
    ended: false,
    readyState: 1,
    networkState: 1,
    rate: 1,
    errorCode: null,
    wantsPlay: false,
    suppressed: false,
    resumePending: false,
    inspection: false,
    status: "ready",
    gesture: null,
    pendingMs: null,
    pendingKind: null,
    inFlightMs: null,
    seekWrites: 0,
    playAction: 0,
    generation: 1,
    frameClock: "rvfc",
    ...overrides,
  };
}

const EVENT_KEYS = new Set([
  "seq", "atMs", "kind", "event", "op", "targetMs", "reason", "playing", "cancelled",
  "mode", "effectiveMode", "bounds", "proposal", "loop", "speed",
  "nativeMs", "durationMs", "paused", "seeking", "ended", "readyState", "networkState",
  "rate", "errorCode", "wantsPlay", "suppressed", "resumePending", "inspection",
  "status", "gesture", "pendingMs", "pendingKind", "inFlightMs", "seekWrites",
  "playAction", "generation", "presentedMs", "presentedAtMs",
]);

describe("playback diagnostics helper", () => {
  test("does no work, no description, no export and no network while disabled", () => {
    let described = 0;
    let fetched = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() => {
      fetched++;
      throw new Error("fetch must not run from playback diagnostics");
    }) as unknown as typeof fetch;
    try {
      const diagnostics = createPlaybackDiagnostics({
        enabled: false,
        describe: () => {
          described++;
          return snapshot();
        },
      });
      diagnostics.event("media", "play");
      diagnostics.setPresented(1500);
      diagnostics.setRuntime({
        backend: { commit: "backend", builtAt: "2026-01-01T00:00:00.000Z" },
        servedUi: { main: "index-test.js", builtAt: 1 },
      });
      diagnostics.reset("source-change");
      const cleanup = diagnostics.attach(new EventTarget() as unknown as HTMLVideoElement);
      cleanup();
      expect(diagnostics.exportJson()).toBeNull();
      expect(diagnostics.enabled).toBe(false);
      expect(diagnostics.nextOperation()).toBe(0);
      expect(described).toBe(0);
      expect(fetched).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("keeps a deterministic bounded ring of the newest events", () => {
    let now = 0;
    const diagnostics = createPlaybackDiagnostics({
      enabled: true,
      limit: 3,
      now: () => now,
      wallClock: () => Date.UTC(2026, 0, 1),
      build: { commit: "front", builtAt: "2026-01-01T00:00:00.000Z" },
      describe: () => snapshot(),
    });
    for (let i = 1; i <= 5; i++) {
      now += 10;
      diagnostics.event("seek", "queued", { op: i, targetMs: i * 100 });
    }
    const data = JSON.parse(diagnostics.exportJson()!);
    expect(data.schema).toBe("nsl.playback-diagnostic.v1");
    expect(data.limit).toBe(3);
    expect(data.droppedEvents).toBe(2);
    expect(data.eventCount).toBe(3);
    expect(data.events.map((event: { targetMs: number }) => event.targetMs)).toEqual([300, 400, 500]);
    expect(data.events.map((event: { seq: number }) => event.seq)).toEqual([3, 4, 5]);
    expect(data.events.map((event: { atMs: number }) => event.atMs)).toEqual([30, 40, 50]);
  });

  test("strictly allowlists build identity and event fields", () => {
    const diagnostics = createPlaybackDiagnostics({
      enabled: true,
      now: () => 0,
      wallClock: () => Date.UTC(2026, 0, 1),
      build: { commit: "front123", builtAt: "2026-01-01T00:00:00.000Z" },
      runtime: {
        backend: {
          commit: "back456",
          builtAt: "2026-01-02T00:00:00.000Z",
          dataDir: "/private/secret",
          branch: "secret-branch",
          storage: { freeBytes: 1 },
        },
        servedUi: { main: "index-abc.js", builtAt: 123, css: "secret.css" },
        version: "9.9.9",
      } as unknown as DiagnosticRuntime,
      describe: () => snapshot(),
    });
    diagnostics.event("lifecycle", "source");
    const data = JSON.parse(diagnostics.exportJson()!);
    expect(data.build).toEqual({
      frontend: { commit: "front123", builtAt: "2026-01-01T00:00:00.000Z" },
      backend: { commit: "back456", builtAt: "2026-01-02T00:00:00.000Z" },
      servedUi: { main: "index-abc.js", builtAt: 123 },
    });
    const text = JSON.stringify(data);
    for (const forbidden of [
      "/private/secret", "secret-branch", "secret.css", "dataDir", "storage",
      "freeBytes", "branch", "css", "version", "http", "/api/", "participant",
      "session", "sample", "recording", "name", "url", '"frame"', '"frames"', "pixels",
    ]) {
      expect(text).not.toContain(forbidden);
    }
    for (const event of data.events as Array<Record<string, unknown>>) {
      for (const key of Object.keys(event)) expect(EVENT_KEYS.has(key)).toBe(true);
    }
  });

  test("normalizes a later runtime update through the same allowlist", () => {
    const diagnostics = createPlaybackDiagnostics({
      enabled: true,
      now: () => 0,
      wallClock: () => Date.UTC(2026, 0, 1),
      build: { commit: "front", builtAt: "" },
      describe: () => snapshot(),
    });
    diagnostics.setRuntime({
      backend: { commit: "late", builtAt: "late-time", dataDir: "/secret" },
      servedUi: { main: "index-late.js", builtAt: 7, css: "secret.css" },
      storage: { writable: true },
    } as unknown as DiagnosticRuntime);
    const data = JSON.parse(diagnostics.exportJson()!);
    expect(data.build.backend).toEqual({ commit: "late", builtAt: "late-time" });
    expect(data.build.servedUi).toEqual({ main: "index-late.js", builtAt: 7 });
    expect(JSON.stringify(data)).not.toContain("/secret");
    expect(JSON.stringify(data)).not.toContain("secret.css");
  });

  test("reduces health to backend and served asset fields only", () => {
    const health = {
      ok: true,
      version: "0.1.0",
      dataDir: "/private/secret",
      commit: "back123",
      branch: "secret-branch",
      builtAt: "2026-01-02T00:00:00.000Z",
      storage: { volumeId: "vol_secret", freeBytes: 1, writable: true, lowSpace: false },
      ffmpeg: { available: true, version: "secret-ffmpeg" },
      worker: { available: true, pythonVersion: "secret-python" },
      web: { main: "index-served.js", css: "secret.css", builtAt: 123 },
    } as unknown as Parameters<typeof playbackDiagnosticRuntime>[0];
    const runtime = playbackDiagnosticRuntime(health);
    expect(runtime).toEqual({
      backend: { commit: "back123", builtAt: "2026-01-02T00:00:00.000Z" },
      servedUi: { main: "index-served.js", builtAt: 123 },
    });
    expect(playbackDiagnosticRuntime(null)).toBeNull();
    expect(playbackDiagnosticRuntime({})).toBeNull();
  });

  test("clears the buffer, presented timestamp and sequences on a source switch", () => {
    const diagnostics = createPlaybackDiagnostics({
      enabled: true,
      now: () => 0,
      wallClock: () => Date.UTC(2026, 0, 1),
      build: { commit: "front", builtAt: "" },
      describe: () => snapshot({ wantsPlay: true, nativeMs: 2500 }),
    });
    diagnostics.event("media", "play");
    diagnostics.setPresented(2400);
    diagnostics.reset("source-change");
    const data = JSON.parse(diagnostics.exportJson()!);
    expect(data.events).toHaveLength(1);
    expect(data.events[0]).toMatchObject({
      kind: "lifecycle", event: "reset", reason: "source-change", presentedMs: null, presentedAtMs: null,
    });
    expect(data.events[0].seq).toBe(1);
    expect(data.presentedMs).toBeNull();
    expect(data.droppedEvents).toBe(0);
  });

  test("records presented media time without logging a frame event", () => {
    let now = 0;
    const diagnostics = createPlaybackDiagnostics({
      enabled: true,
      now: () => now,
      wallClock: () => Date.UTC(2026, 0, 1),
      build: { commit: "front", builtAt: "" },
      describe: () => snapshot(),
    });
    now = 10;
    diagnostics.setPresented(1234.56789);
    now = 12;
    diagnostics.setPresented(Number.NaN);
    diagnostics.event("media", "play");
    let data = JSON.parse(diagnostics.exportJson()!);
    expect(data.presentedMs).toBe(1234.568);
    expect(data.events).toHaveLength(1);
    expect(data.events[0].presentedMs).toBe(1234.568);
    expect(data.events[0]).toMatchObject({ atMs: 12, presentedAtMs: 10 });
    expect(data.frameClock).toBe("rvfc");
    diagnostics.setPresented(null);
    diagnostics.event("media", "pause");
    data = JSON.parse(diagnostics.exportJson()!);
    expect(data.presentedMs).toBeNull();
  });

  test("releases native media listeners on cleanup", () => {
    let described = 0;
    const diagnostics = createPlaybackDiagnostics({
      enabled: true,
      now: () => 0,
      wallClock: () => Date.UTC(2026, 0, 1),
      build: { commit: "front", builtAt: "" },
      describe: () => {
        described++;
        return snapshot();
      },
    });
    const target = new EventTarget();
    const cleanup = diagnostics.attach(target as unknown as HTMLVideoElement);
    target.dispatchEvent(new Event("seeking"));
    expect(described).toBe(1);
    cleanup();
    target.dispatchEvent(new Event("waiting"));
    expect(described).toBe(1);
    const data = JSON.parse(diagnostics.exportJson()!);
    expect(data.events).toHaveLength(1);
    expect(data.events[0]).toMatchObject({ kind: "media", event: "seeking" });
  });
});
