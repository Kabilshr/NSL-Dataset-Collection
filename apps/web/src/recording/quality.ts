import type {
  FaceLandmarker,
  FaceLandmarkerResult,
  HandLandmarker,
  HandLandmarkerResult,
  PoseLandmarker,
  PoseLandmarkerResult,
} from "@mediapipe/tasks-vision";

export type QualityStatus = "idle" | "loading" | "running" | "unavailable";

export type QualityWarning = "framing" | "tracking" | "none";

export interface QualityMetrics {
  faceVisible: boolean | null;
  handsVisible: number | null;
  upperBodyVisible: boolean | null;
  trackingLostMs: number;
  lastSampleAtMs: number | null;
  samples: number;
}

export interface QualitySnapshot {
  status: QualityStatus;
  reason?: string;
  metrics: QualityMetrics;
  warning: QualityWarning;
}

export interface QualityMonitor {
  subscribe(cb: (snapshot: QualitySnapshot) => void): () => void;
  dispose(): void;
  snapshot(): QualitySnapshot;
}

/** One detector pass. Kept pure so the warning rules stay testable offline. */
export interface QualitySample {
  /** performance.now() at the pass. */
  atMs: number;
  faceVisible: boolean;
  handsVisible: number;
}

export const DEFAULT_SAMPLE_INTERVAL_MS = 2000;
export const MIN_SAMPLE_INTERVAL_MS = 250;
export const MAX_SAMPLE_INTERVAL_MS = 10_000;
export const LOAD_TIMEOUT_MS = 10_000;
export const FRAMING_MISS_SAMPLES = 3;
export const TRACKING_WINDOW_MS = 10_000;
/** Cumulative lost time inside the window that escalates to "tracking". */
export const TRACKING_LOST_MS = 8000;

const MAX_SAMPLES = 64;

export function clampSampleInterval(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return DEFAULT_SAMPLE_INTERVAL_MS;
  return Math.min(MAX_SAMPLE_INTERVAL_MS, Math.max(MIN_SAMPLE_INTERVAL_MS, Math.round(ms)));
}

export function isSampleTracked(sample: QualitySample): boolean {
  return sample.faceVisible || sample.handsVisible > 0;
}

/**
 * Cumulative time attributed to passes where neither a face nor a hand was
 * visible. Each pass owns at most one sample interval so long pauses (detached
 * video, slow inference) cannot inflate the total.
 */
export function sumTrackingLoss(samples: readonly QualitySample[], intervalMs = DEFAULT_SAMPLE_INTERVAL_MS): number {
  let lost = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index]!;
    if (isSampleTracked(sample)) continue;
    const previous = samples[index - 1];
    const gap = previous ? sample.atMs - previous.atMs : intervalMs;
    lost += Math.min(intervalMs, Math.max(0, gap));
  }
  return lost;
}

/** Tracking loss inside the trailing window ending at the latest pass. */
export function recentTrackingLoss(
  samples: readonly QualitySample[],
  intervalMs = DEFAULT_SAMPLE_INTERVAL_MS,
  windowMs = TRACKING_WINDOW_MS,
): number {
  const latest = samples.at(-1);
  if (!latest) return 0;
  const start = latest.atMs - windowMs;
  return sumTrackingLoss(
    samples.filter((sample) => sample.atMs >= start),
    intervalMs,
  );
}

/** Consecutive untracked passes at the end of the list. */
export function trailingMissStreak(samples: readonly QualitySample[]): number {
  let streak = 0;
  for (let index = samples.length - 1; index >= 0; index -= 1) {
    if (isSampleTracked(samples[index]!)) break;
    streak += 1;
  }
  return streak;
}

/**
 * "tracking" wins when the subject is repeatedly lost across the window;
 * "framing" is the earlier signal when the last passes saw nothing at all.
 */
export function computeWarning(
  samples: readonly QualitySample[],
  intervalMs = DEFAULT_SAMPLE_INTERVAL_MS,
): QualityWarning {
  if (samples.length === 0) return "none";
  if (recentTrackingLoss(samples, intervalMs) > TRACKING_LOST_MS) return "tracking";
  if (trailingMissStreak(samples) >= FRAMING_MISS_SAMPLES) return "framing";
  return "none";
}

interface Tasks {
  face: FaceLandmarker;
  hand: HandLandmarker;
  pose: PoseLandmarker;
}

interface Closable {
  close(): void;
}

function closeQuietly(...tasks: Array<Closable | undefined>): void {
  for (const task of tasks) {
    try {
      task?.close();
    } catch {
      // A failed close must not mask the original error.
    }
  }
}

function closeTasks(tasks: Tasks): void {
  closeQuietly(tasks.face, tasks.hand, tasks.pose);
}

function modelUrl(name: string): string {
  const origin = typeof location === "undefined" ? "http://localhost" : location.origin;
  return new URL(`/models/${name}`, origin).href;
}

function shortReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const firstLine = text.split("\n")[0]?.trim() || "unknown error";
  return firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine;
}

/** Resolves even when the work loses the race, so late tasks can be closed. */
function withDeadline<T>(work: Promise<T>, ms: number, message: string, onLate?: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(message));
    }, ms);
    work.then(
      (value) => {
        if (settled) {
          onLate?.(value);
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function resolveWasmFileset(): Promise<{ wasmLoaderPath: string; wasmBinaryPath: string }> {
  const [loader, binary] = await Promise.all([
    import("@mediapipe/tasks-vision/vision_wasm_internal.js?url"),
    import("@mediapipe/tasks-vision/vision_wasm_internal.wasm?url"),
  ]);
  return { wasmLoaderPath: loader.default, wasmBinaryPath: binary.default };
}

/**
 * Loads the three landmarkers, preferring the GPU delegate and falling back to
 * CPU once. The wasm runtime is bundled from the npm package, so the browser
 * never reaches a CDN; only /models/*.task is fetched.
 */
async function createTasks(): Promise<Tasks> {
  const vision = await import("@mediapipe/tasks-vision");
  const fileset = await resolveWasmFileset();

  let lastError: unknown = new Error("detectors unavailable");
  for (const delegate of ["GPU", "CPU"] as const) {
    let face: FaceLandmarker | undefined;
    let hand: HandLandmarker | undefined;
    let pose: PoseLandmarker | undefined;
    try {
      face = await vision.FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: modelUrl("face_landmarker.task"), delegate },
        runningMode: "VIDEO",
        numFaces: 1,
      });
      hand = await vision.HandLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: modelUrl("hand_landmarker.task"), delegate },
        runningMode: "VIDEO",
        numHands: 2,
      });
      pose = await vision.PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: modelUrl("pose_landmarker_lite.task"), delegate },
        runningMode: "VIDEO",
        numPoses: 1,
      });
      return { face, hand, pose };
    } catch (error) {
      lastError = error;
      closeQuietly(face, hand, pose);
    }
  }
  throw lastError;
}

/**
 * Samples face, hand and upper-body presence while a recording runs. It never
 * blocks or feeds the upload pipeline and it never reports a healthy metric it
 * did not observe: unknown stays null and the UI shows the reason instead.
 */
export function createQualityMonitor(options: {
  video: HTMLVideoElement;
  sampleIntervalMs?: number;
}): QualityMonitor {
  const { video } = options;
  const intervalMs = clampSampleInterval(options.sampleIntervalMs);

  let disposed = false;
  let status: QualityStatus = "idle";
  let reason: string | undefined;
  let warning: QualityWarning = "none";
  let tasks: Tasks | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastInferenceMs = 0;
  let lastAcceptedAtMs: number | null = null;

  let sampleCount = 0;
  let trackingLostMs = 0;
  const history: QualitySample[] = [];
  const metrics: QualityMetrics = {
    faceVisible: null,
    handsVisible: null,
    upperBodyVisible: null,
    trackingLostMs: 0,
    lastSampleAtMs: null,
    samples: 0,
  };
  const listeners = new Set<(snapshot: QualitySnapshot) => void>();

  function snapshot(): QualitySnapshot {
    const copy: QualitySnapshot = {
      status,
      metrics: { ...metrics },
      warning,
    };
    if (reason !== undefined) copy.reason = reason;
    return copy;
  }

  function publish(): void {
    if (listeners.size === 0) return;
    const current = snapshot();
    for (const listener of [...listeners]) {
      try {
        listener(current);
      } catch {
        // A broken subscriber must not stop sampling or other subscribers.
      }
    }
  }

  function record(sample: QualitySample, detection: { upperBodyVisible: boolean; gapMs: number }): void {
    history.push(sample);
    if (history.length > MAX_SAMPLES) history.splice(0, history.length - MAX_SAMPLES);

    sampleCount += 1;
    metrics.faceVisible = sample.faceVisible;
    metrics.handsVisible = sample.handsVisible;
    metrics.upperBodyVisible = detection.upperBodyVisible;
    metrics.lastSampleAtMs = sample.atMs;
    metrics.samples = sampleCount;

    if (!sample.faceVisible && sample.handsVisible === 0) trackingLostMs += detection.gapMs;
    metrics.trackingLostMs = trackingLostMs;
    warning = computeWarning(history, intervalMs);
    lastAcceptedAtMs = sample.atMs;
  }

  function lastInferenceTimestamp(nowMs: number): number {
    const next = nowMs <= lastInferenceMs ? lastInferenceMs + 1 : nowMs;
    lastInferenceMs = next;
    return next;
  }

  function tick(): void {
    const active = tasks;
    if (disposed || active === null) return;
    if (!video.isConnected || video.videoWidth <= 0) return;

    const atMs = performance.now();
    const timestamp = lastInferenceTimestamp(atMs);

    // Video mode needs decoded frames; a transient failure is not a signal and
    // leaves the last honest metric in place.
    let face: FaceLandmarkerResult | null = null;
    let hand: HandLandmarkerResult | null = null;
    let pose: PoseLandmarkerResult | null = null;
    try {
      face = active.face.detectForVideo(video, timestamp);
    } catch {
      face = null;
    }
    try {
      hand = active.hand.detectForVideo(video, timestamp);
    } catch {
      hand = null;
    }
    try {
      pose = active.pose.detectForVideo(video, timestamp);
    } catch {
      pose = null;
    }
    if (face === null || hand === null || pose === null) return;

    const faceVisible = face.faceLandmarks.length > 0;
    const handsVisible = Math.min(hand.landmarks.length, 2);
    const shoulders = pose.landmarks[0];
    const upperBodyVisible =
      (shoulders?.[11]?.visibility ?? 0) > 0.5 && (shoulders?.[12]?.visibility ?? 0) > 0.5;
    const gapMs =
      lastAcceptedAtMs === null ? intervalMs : Math.min(intervalMs, Math.max(0, atMs - lastAcceptedAtMs));

    record(
      { atMs, faceVisible, handsVisible },
      { upperBodyVisible, gapMs },
    );
    publish();
  }

  function guardedTick(): void {
    try {
      tick();
    } catch {
      // Single timer, never rejects: sampling is best-effort by design.
    }
  }

  async function load(): Promise<void> {
    status = "loading";
    publish();
    try {
      const loaded = await withDeadline(createTasks(), LOAD_TIMEOUT_MS, "model load timed out", closeTasks);
      if (disposed) {
        closeTasks(loaded);
        return;
      }
      tasks = loaded;
      status = "running";
      reason = undefined;
      publish();
      timer = setInterval(guardedTick, intervalMs);
    } catch (error) {
      if (disposed) return;
      status = "unavailable";
      reason = shortReason(error);
      warning = "none";
      publish();
    }
  }

  const monitor: QualityMonitor = {
    subscribe(cb) {
      if (disposed) return () => {};
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    snapshot,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      if (tasks !== null) {
        closeTasks(tasks);
        tasks = null;
      }
      listeners.clear();
    },
  };

  void load();

  return monitor;
}
