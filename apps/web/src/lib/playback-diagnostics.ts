import { frontendBuild } from "./build";

export const PLAYBACK_DIAGNOSTIC_SCHEMA = "nsl.playback-diagnostic.v1";
export const PLAYBACK_DIAGNOSTIC_PARAM = "diag";
export const PLAYBACK_DIAGNOSTIC_VALUE = "playback";
export const PLAYBACK_DIAGNOSTIC_LIMIT = 1000;

export type DiagnosticMode = "edited" | "proposal" | "full";
export type DiagnosticStatus =
  | "loading" | "ready" | "unavailable" | "decode-error" | "seek-timeout" | "unsupported";
export type DiagnosticKind =
  | "lifecycle" | "media" | "intent" | "seek" | "transition" | "gesture";
export type DiagnosticEventName =
  | "source" | "sample-selected" | "reset" | "export"
  | "loadedmetadata" | "loadeddata" | "play" | "pause" | "ended" | "seeked" | "error" | "ratechange"
  | "seeking" | "waiting" | "stalled" | "suspend" | "emptied" | "abort" | "durationchange"
  | "canplay" | "canplaythrough"
  | "toggle" | "play-scope" | "native-play" | "stop" | "mode" | "loop" | "speed"
  | "begin" | "end" | "resume"
  | "queued" | "issued" | "settled" | "timeout"
  | "status" | "playing" | "inspection";

export interface DiagnosticDetail {
  op?: number;
  targetMs?: number;
  reason?: "mount" | "source-change";
  playing?: boolean;
  cancelled?: boolean;
}

/** Every field is a number, boolean or fixed enum; no names, IDs, URLs or frames. */
export interface PlaybackDiagnosticSnapshot {
  mode: DiagnosticMode;
  effectiveMode: DiagnosticMode;
  bounds: [number, number | null];
  proposal: [number | null, number | null];
  loop: boolean;
  speed: number;
  nativeMs: number | null;
  durationMs: number | null;
  paused: boolean | null;
  seeking: boolean | null;
  ended: boolean | null;
  readyState: number | null;
  networkState: number | null;
  rate: number | null;
  errorCode: number | null;
  wantsPlay: boolean;
  suppressed: boolean;
  resumePending: boolean;
  inspection: boolean;
  status: DiagnosticStatus;
  gesture: "trim" | "playhead" | null;
  pendingMs: number | null;
  pendingKind: "manual" | "scope" | null;
  inFlightMs: number | null;
  seekWrites: number;
  playAction: number;
  generation: number;
  frameClock: "rvfc" | "none";
}

export interface DiagnosticRuntime {
  backend: { commit: string | null; builtAt: string | null } | null;
  servedUi: { main: string; builtAt: number | null } | null;
}

export interface PlaybackDiagnosticEvent extends Omit<PlaybackDiagnosticSnapshot, "frameClock"> {
  seq: number;
  atMs: number;
  kind: DiagnosticKind;
  event: DiagnosticEventName;
  op?: number;
  targetMs?: number;
  reason?: "mount" | "source-change";
  playing?: boolean;
  cancelled?: boolean;
  presentedMs: number | null;
  presentedAtMs: number | null;
}

export interface PlaybackDiagnostics {
  readonly enabled: boolean;
  event(kind: DiagnosticKind, event: DiagnosticEventName, detail?: DiagnosticDetail): void;
  nextOperation(): number;
  setPresented(ms: number | null): void;
  setRuntime(runtime: DiagnosticRuntime | null): void;
  reset(reason: "mount" | "source-change"): void;
  attach(video: HTMLVideoElement | null): () => void;
  exportJson(): string | null;
}

export interface PlaybackDiagnosticOptions {
  enabled: boolean;
  describe: () => PlaybackDiagnosticSnapshot;
  runtime?: DiagnosticRuntime | null;
  build?: { commit: string; builtAt: string } | null;
  now?: () => number;
  wallClock?: () => number;
  limit?: number;
}

interface HealthIdentitySource {
  commit?: string;
  builtAt?: string;
  web?: { main?: string; css?: string; builtAt?: number } | null;
}

const MEDIA_EVENTS: DiagnosticEventName[] = [
  "playing", "seeking", "waiting", "stalled", "suspend", "emptied", "abort",
  "durationchange", "canplay", "canplaythrough",
];

/** Explicit URL opt-in. The review route is hash-based, so the query survives. */
export function playbackDiagnosticsRequested(search?: string): boolean {
  const query = search ?? (typeof window === "undefined" ? "" : window.location.search);
  return new URLSearchParams(query).get(PLAYBACK_DIAGNOSTIC_PARAM) === PLAYBACK_DIAGNOSTIC_VALUE;
}

/**
 * Reduce runtime health to the fields a playback report needs. Everything else
 * (data directory, storage, tools, participant/session data) is dropped here.
 */
export function playbackDiagnosticRuntime(
  health: HealthIdentitySource | null | undefined,
): DiagnosticRuntime | null {
  if (!health) return null;
  const commit = typeof health.commit === "string" && health.commit ? health.commit : null;
  const builtAt = typeof health.builtAt === "string" && health.builtAt ? health.builtAt : null;
  const backend = commit || builtAt ? { commit, builtAt } : null;
  const main = typeof health.web?.main === "string" && health.web.main ? health.web.main : null;
  const servedUi = main
    ? {
      main,
      builtAt: typeof health.web?.builtAt === "number" && Number.isFinite(health.web.builtAt)
        ? health.web.builtAt : null,
    }
    : null;
  return backend || servedUi ? { backend, servedUi } : null;
}

function round(value: number | null | undefined, digits = 3): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function normalizeBuild(build: { commit: string; builtAt: string } | null | undefined) {
  const source = build ?? frontendBuild();
  return {
    commit: typeof source.commit === "string" && source.commit ? source.commit : "dev",
    builtAt: typeof source.builtAt === "string" ? source.builtAt : "",
  };
}

function normalizeRuntime(runtime: DiagnosticRuntime | null | undefined): DiagnosticRuntime | null {
  if (!runtime) return null;
  const backend = runtime.backend;
  const commit = typeof backend?.commit === "string" && backend.commit ? backend.commit : null;
  const builtAt = typeof backend?.builtAt === "string" && backend.builtAt ? backend.builtAt : null;
  const normalizedBackend = commit || builtAt ? { commit, builtAt } : null;
  const served = runtime.servedUi;
  const main = typeof served?.main === "string" && served.main ? served.main : null;
  const normalizedServed = main
    ? {
      main,
      builtAt: typeof served?.builtAt === "number" && Number.isFinite(served.builtAt)
        ? served.builtAt : null,
    }
    : null;
  return normalizedBackend || normalizedServed
    ? { backend: normalizedBackend, servedUi: normalizedServed }
    : null;
}

export function createPlaybackDiagnostics(options: PlaybackDiagnosticOptions): PlaybackDiagnostics {
  const enabled = options.enabled;
  const limit = Math.max(1, Math.min(10_000, Math.trunc(options.limit ?? PLAYBACK_DIAGNOSTIC_LIMIT)));
  const now = options.now ?? (() => (typeof performance === "undefined" ? Date.now() : performance.now()));
  const wallClock = options.wallClock ?? (() => Date.now());
  const build = enabled ? normalizeBuild(options.build) : { commit: "dev", builtAt: "" };
  let runtime = enabled ? normalizeRuntime(options.runtime) : null;
  const events: Array<PlaybackDiagnosticEvent | undefined> = enabled ? new Array(limit) : [];
  let count = 0;
  let write = 0;
  let dropped = 0;
  let sequence = 0;
  let operation = 0;
  let presented: number | null = null;
  let presentedAt: number | null = null;
  let startedAt = enabled ? now() : 0;

  function push(entry: PlaybackDiagnosticEvent) {
    events[write] = entry;
    write = (write + 1) % limit;
    if (count < limit) count++;
    else dropped++;
  }

  function record(kind: DiagnosticKind, name: DiagnosticEventName, detail?: DiagnosticDetail) {
    if (!enabled) return;
    const state = options.describe();
    const entry: PlaybackDiagnosticEvent = {
      seq: ++sequence,
      atMs: round(now() - startedAt, 1) ?? 0,
      kind,
      event: name,
      mode: state.mode,
      effectiveMode: state.effectiveMode,
      bounds: [round(state.bounds[0]) ?? 0, round(state.bounds[1])],
      proposal: [round(state.proposal[0]), round(state.proposal[1])],
      loop: state.loop,
      speed: round(state.speed, 4) ?? 0,
      nativeMs: round(state.nativeMs),
      durationMs: round(state.durationMs),
      paused: state.paused,
      seeking: state.seeking,
      ended: state.ended,
      readyState: Number.isInteger(state.readyState) ? state.readyState : null,
      networkState: Number.isInteger(state.networkState) ? state.networkState : null,
      rate: round(state.rate, 4),
      errorCode: Number.isInteger(state.errorCode) ? state.errorCode : null,
      wantsPlay: state.wantsPlay,
      suppressed: state.suppressed,
      resumePending: state.resumePending,
      inspection: state.inspection,
      status: state.status,
      gesture: state.gesture,
      pendingMs: round(state.pendingMs),
      pendingKind: state.pendingKind,
      inFlightMs: round(state.inFlightMs),
      seekWrites: state.seekWrites,
      playAction: state.playAction,
      generation: state.generation,
      presentedMs: presented,
      presentedAtMs: presentedAt,
    };
    const op = round(detail?.op, 0);
    if (op != null && op >= 0) entry.op = op;
    const target = round(detail?.targetMs);
    if (target != null) entry.targetMs = target;
    if (detail?.reason) entry.reason = detail.reason;
    if (detail?.playing !== undefined) entry.playing = detail.playing;
    if (detail?.cancelled !== undefined) entry.cancelled = detail.cancelled;
    push(entry);
  }

  function nextOperation(): number {
    if (!enabled) return 0;
    operation += 1;
    return operation;
  }

  function setPresented(ms: number | null) {
    if (!enabled) return;
    if (ms == null) {
      presented = null;
      presentedAt = null;
      return;
    }
    if (!Number.isFinite(ms)) return;
    presented = Math.max(0, round(ms) ?? 0);
    presentedAt = round(now() - startedAt, 1);
  }

  function setRuntime(next: DiagnosticRuntime | null) {
    if (!enabled) return;
    runtime = normalizeRuntime(next);
  }

  function reset(reason: "mount" | "source-change") {
    if (!enabled) return;
    events.fill(undefined);
    count = 0;
    write = 0;
    dropped = 0;
    sequence = 0;
    operation = 0;
    presented = null;
    presentedAt = null;
    startedAt = now();
    record("lifecycle", "reset", { reason });
  }

  function attach(video: HTMLVideoElement | null): () => void {
    if (!enabled || !video) return () => {};
    const listener = (event: Event) => {
      const type = event.type as DiagnosticEventName;
      if (MEDIA_EVENTS.includes(type)) record("media", type);
    };
    for (const type of MEDIA_EVENTS) video.addEventListener(type, listener);
    return () => {
      for (const type of MEDIA_EVENTS) video.removeEventListener(type, listener);
    };
  }

  function exportJson(): string | null {
    if (!enabled) return null;
    const ordered = new Array<PlaybackDiagnosticEvent>(count);
    for (let index = 0; index < count; index++) {
      ordered[index] = events[(write - count + index + limit) % limit]!;
    }
    return JSON.stringify({
      schema: PLAYBACK_DIAGNOSTIC_SCHEMA,
      capturedAt: new Date(wallClock()).toISOString(),
      build: {
        frontend: { commit: build.commit, builtAt: build.builtAt },
        backend: runtime?.backend ?? null,
        servedUi: runtime?.servedUi ?? null,
      },
      limit,
      eventCount: count,
      droppedEvents: dropped,
      frameClock: options.describe().frameClock,
      presentedMs: presented,
      presentedAtMs: presentedAt,
      events: ordered,
    }, null, 2);
  }

  return {
    enabled,
    event: record,
    nextOperation,
    setPresented,
    setRuntime,
    reset,
    attach,
    exportJson,
  };
}
