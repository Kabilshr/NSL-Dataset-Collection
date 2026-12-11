/**
 * Start-button readiness for the camera check.
 *
 * Only hard prerequisites may block recording: a live camera stream, no
 * in-flight device reopen, and storage the server reports as writable. Framing
 * and tracking are advisory — the volunteer may be signing one-handed, briefly
 * reaching for a control or out of frame for a moment — so they must never make
 * an otherwise usable Start button flicker between enabled and disabled.
 *
 * Advisory warnings are still surfaced, but only after they persist across
 * several detector passes (the monitor samples every 2 s). The stabilisation is
 * a pure fold so it is unit-tested without a camera or a DOM.
 */

export type QualityWarning = "framing" | "tracking" | "none";

export type QualityStatus = "idle" | "loading" | "running" | "unavailable";

/** Normalised view of `Health.storage` for gating. */
export type StorageReadiness = "ready" | "blocked" | "unknown";

/** A non-`none` advisory is shown only after it has persisted this long. */
export const ADVISORY_HOLD_MS = 3000;

export interface StartGateInput {
  hasStream: boolean;
  opening: boolean;
  storage: StorageReadiness;
  qualityStatus: QualityStatus;
  warning: QualityWarning;
  /** `performance.now()` of the detector pass that produced `warning`. */
  lastSampleAtMs: number | null;
}

export interface StartGateMemory {
  /** Current non-`none` advisory episode, or `none`. */
  advisory: QualityWarning;
  /** Timestamp the episode began; `null` when there is no episode. */
  advisorySinceMs: number | null;
}

export const INITIAL_START_GATE_MEMORY: StartGateMemory = { advisory: "none", advisorySinceMs: null };

export type StartBlockReason = "stream" | "opening" | "storage";

export interface StartGateResult {
  /** Hard prerequisites only; advisory warnings never change this. */
  startEnabled: boolean;
  blockedBy: StartBlockReason | null;
  /** Stabilised advisory to show; `none` while the warning is still brief. */
  advisory: QualityWarning;
  /** Fold state for the next call. */
  memory: StartGateMemory;
}

/**
 * Map the backend health payload to a storage gate. Unknown data is never
 * reported as healthy, but it does not block either: the server performs the
 * authoritative low-space/unwritable check when the session starts.
 */
export function storageReadiness(
  health: { storage?: { writable?: boolean | null; lowSpace?: boolean | null } | null } | null | undefined,
): StorageReadiness {
  const storage = health?.storage;
  if (!storage) return "unknown";
  if (storage.writable === false || storage.lowSpace === true) return "blocked";
  if (storage.writable === true) return "ready";
  return "unknown";
}

/**
 * Fold one detector snapshot into readiness. Non-monotonic or missing clocks
 * only suppress the advisory, never the hard gate.
 */
export function evaluateStartGate(memory: StartGateMemory, input: StartGateInput): StartGateResult {
  const blockedBy: StartBlockReason | null = !input.hasStream
    ? "stream"
    : input.opening
      ? "opening"
      : input.storage === "blocked"
        ? "storage"
        : null;

  const warning: QualityWarning =
    input.qualityStatus === "running" && input.warning !== "none" ? input.warning : "none";
  const atMs = input.lastSampleAtMs;

  let nextMemory: StartGateMemory;
  if (warning === "none") {
    // Recovery is immediate: a measurable pass clears the episode.
    nextMemory = INITIAL_START_GATE_MEMORY;
  } else if (memory.advisorySinceMs === null) {
    nextMemory = { advisory: warning, advisorySinceMs: atMs ?? 0 };
  } else {
    // Framing/tracking may alternate inside one sustained episode; keep the
    // original start so the hold timer is not reset by the label change.
    nextMemory = { advisory: warning, advisorySinceMs: memory.advisorySinceMs };
  }

  let advisory: QualityWarning = "none";
  if (warning !== "none" && nextMemory.advisorySinceMs !== null && atMs !== null) {
    const elapsed = atMs - nextMemory.advisorySinceMs;
    if (elapsed >= ADVISORY_HOLD_MS) advisory = nextMemory.advisory;
  }

  return { startEnabled: blockedBy === null, blockedBy, advisory, memory: nextMemory };
}
