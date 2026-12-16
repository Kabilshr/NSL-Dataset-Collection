import {
  MAX_CONSECUTIVE_DETECT_ERRORS,
  QUALITY_DISPOSE_TIMEOUT_MS,
  QUALITY_INFERENCE_TIMEOUT_MS,
  QUALITY_STARTUP_TIMEOUT_MS,
  QUALITY_STREAM_UNAVAILABLE_TIMEOUT_MS,
  deriveQualityDetectionFromGroupSizes,
  type QualityWorkerAssets,
  type QualityWorkerPort,
  type QualityWorkerResponse,
} from "./quality-protocol";

export {
  MAX_CONSECUTIVE_DETECT_ERRORS,
  QUALITY_DISPOSE_TIMEOUT_MS,
  QUALITY_INFERENCE_TIMEOUT_MS,
  QUALITY_STARTUP_TIMEOUT_MS,
  QUALITY_STREAM_UNAVAILABLE_TIMEOUT_MS,
} from "./quality-protocol";
export type { QualityWorkerPort } from "./quality-protocol";

/** Stable read-only status/sample seam for synthetic browser acceptance. */
export const QUALITY_STATUS_EVENT = "nsl:quality";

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
export const LOAD_TIMEOUT_MS = QUALITY_STARTUP_TIMEOUT_MS;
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

export interface QualityMonitorRuntime {
  now(): number;
  createWorker(): QualityWorkerPort;
  loadAssets(): Promise<QualityWorkerAssets>;
  grabFrame(video: HTMLVideoElement): Promise<ImageBitmap>;
  setInterval(handler: () => void, ms: number): number;
  clearInterval(id: number): void;
  setTimeout(handler: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

const defaultRuntime: QualityMonitorRuntime = {
  now: () => performance.now(),
  createWorker: () => {
    if (typeof Worker === "undefined") throw new Error("Web Workers are unavailable");
    // Classic worker so MediaPipe's local importScripts loader stays CSP-safe.
    return new Worker(new URL("./quality.worker.ts", import.meta.url)) as unknown as QualityWorkerPort;
  },
  loadAssets: async () => {
    const module = await import("./quality-assets");
    return module.qualityWorkerAssets;
  },
  grabFrame: async (video) => {
    if (typeof createImageBitmap !== "function") throw new Error("createImageBitmap is unavailable");
    return createImageBitmap(video);
  },
  setInterval: (handler, ms) => globalThis.setInterval(handler, ms) as unknown as number,
  clearInterval: (id) => globalThis.clearInterval(id),
  setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms) as unknown as number,
  clearTimeout: (id) => globalThis.clearTimeout(id),
};

function shortReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const firstLine = text.split("\n")[0]?.trim() || "unknown error";
  return firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine;
}

function safeCloseFrame(frame: ImageBitmap | undefined): void {
  try {
    frame?.close();
  } catch {
    // A frame may already have been transferred/closed; cleanup is best-effort.
  }
}

interface CaptureSource {
  stream: unknown;
  trackId: string | null;
  track: MediaStreamTrack | null;
}

/**
 * Samples face, hand and upper-body presence while a recording runs. Frames
 * are captured one at a time on the main thread and transferred to a bounded
 * worker; no detector runs on the main thread and no healthy metric is
 * reported without an actual result. Unknown stays null and unavailable stays
 * explicitly unavailable.
 */
export function createQualityMonitorWithRuntime(
  options: {
    video: HTMLVideoElement;
    sampleIntervalMs?: number;
  },
  runtime: QualityMonitorRuntime = defaultRuntime,
): QualityMonitor {
  const { video } = options;
  const intervalMs = clampSampleInterval(options.sampleIntervalMs);

  let disposed = false;
  let status: QualityStatus = "idle";
  let reason: string | undefined;
  let warning: QualityWarning = "none";
  let worker: QualityWorkerPort | null = null;
  let shuttingDown = false;
  let intervalId: number | null = null;
  let startupTimer: number | null = null;
  let inferenceTimer: number | null = null;
  let disposeTimer: number | null = null;
  let inFlight = false;
  let nextRequestId = 0;
  let pendingRequestId: number | null = null;
  let pendingAtMs: number | null = null;
  let pendingSource: CaptureSource | null = null;
  let observedSource: CaptureSource | null = null;
  let consecutiveDetectErrors = 0;
  let streamUnavailableSince: number | null = null;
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
    const current = snapshot();
    for (const listener of [...listeners]) {
      try {
        listener(current);
      } catch {
        // A broken subscriber must not stop sampling or other subscribers.
      }
    }
    if (
      typeof window !== "undefined" &&
      typeof window.dispatchEvent === "function" &&
      typeof CustomEvent !== "undefined"
    ) {
      try {
        window.dispatchEvent(new CustomEvent(QUALITY_STATUS_EVENT, { detail: current }));
      } catch {
        // Read-only diagnostics must never affect monitoring.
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

  function currentSource(): CaptureSource {
    const stream = (video as unknown as { srcObject?: unknown }).srcObject ?? null;
    let track: MediaStreamTrack | null = null;
    if (stream && typeof (stream as MediaStream).getVideoTracks === "function") {
      track = (stream as MediaStream).getVideoTracks()[0] ?? null;
    }
    return { stream, trackId: track?.id ?? null, track };
  }

  function sourceIsCurrent(source: CaptureSource): boolean {
    if (!video.isConnected) return false;
    if (source.track && source.track.readyState === "ended") return false;
    const current = currentSource();
    return current.stream === source.stream && current.trackId === source.trackId;
  }

  function clearLiveObservations(): boolean {
    const changed =
      metrics.faceVisible !== null ||
      metrics.handsVisible !== null ||
      metrics.upperBodyVisible !== null ||
      warning !== "none";
    metrics.faceVisible = null;
    metrics.handsVisible = null;
    metrics.upperBodyVisible = null;
    warning = "none";
    return changed;
  }

  function dropStaleSourceObservations(): void {
    observedSource = null;
    history.length = 0;
    if (clearLiveObservations()) publish();
  }

  function streamUnavailableReason(): string | null {
    if (!video.isConnected) return "video element is disconnected";
    if (video.videoWidth <= 0 || video.videoHeight <= 0) return "video has no decoded frame dimensions";
    const source = currentSource();
    if (source.track && source.track.readyState === "ended") return "camera video track ended";
    if (
      source.stream &&
      typeof (source.stream as MediaStream).getVideoTracks === "function" &&
      source.track === null
    ) {
      return "camera stream has no video track";
    }
    return null;
  }

  function clearActiveTimers(): void {
    if (intervalId !== null) {
      runtime.clearInterval(intervalId);
      intervalId = null;
    }
    if (startupTimer !== null) {
      runtime.clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (inferenceTimer !== null) {
      runtime.clearTimeout(inferenceTimer);
      inferenceTimer = null;
    }
  }

  function terminateWorkerNow(): void {
    if (disposeTimer !== null) {
      runtime.clearTimeout(disposeTimer);
      disposeTimer = null;
    }
    const current = worker;
    worker = null;
    shuttingDown = false;
    if (current === null) return;
    try {
      current.terminate();
    } catch {
      // Termination is best-effort cleanup.
    }
  }

  function shutdownWorker(): void {
    const current = worker;
    if (current === null) return;
    shuttingDown = true;
    if (disposeTimer !== null) {
      runtime.clearTimeout(disposeTimer);
      disposeTimer = null;
    }
    try {
      current.postMessage({ type: "dispose" });
    } catch {
      terminateWorkerNow();
      return;
    }
    // Bounded graceful cleanup: worker closes its graphs and acknowledges, or
    // forced termination lands within the dispose budget.
    disposeTimer = runtime.setTimeout(() => {
      disposeTimer = null;
      terminateWorkerNow();
    }, QUALITY_DISPOSE_TIMEOUT_MS);
  }

  function failUnavailable(error: unknown): void {
    if (disposed) return;
    clearActiveTimers();
    inFlight = false;
    pendingRequestId = null;
    pendingAtMs = null;
    pendingSource = null;
    observedSource = null;
    streamUnavailableSince = null;
    status = "unavailable";
    reason = shortReason(error);
    warning = "none";
    // Never expose a previously healthy live measurement as if it were still
    // observed; keep only truthful historical sample count/time.
    metrics.faceVisible = null;
    metrics.handsVisible = null;
    metrics.upperBodyVisible = null;
    shutdownWorker();
    publish();
  }

  function finishRequest(requestId: number): void {
    if (pendingRequestId !== requestId) return;
    pendingRequestId = null;
    pendingAtMs = null;
    pendingSource = null;
    inFlight = false;
    if (inferenceTimer !== null) {
      runtime.clearTimeout(inferenceTimer);
      inferenceTimer = null;
    }
  }

  function registerDetectFailure(): void {
    consecutiveDetectErrors += 1;
    if (consecutiveDetectErrors >= MAX_CONSECUTIVE_DETECT_ERRORS) {
      failUnavailable(new Error(`quality detection failed ${consecutiveDetectErrors} consecutive times`));
    }
  }

  function handleResponse(response: QualityWorkerResponse): void {
    if (response.type === "disposed") {
      if (shuttingDown) terminateWorkerNow();
      return;
    }
    if (disposed || shuttingDown || worker === null || !response || typeof response !== "object") return;
    if (response.type === "ready") {
      if (status !== "loading") return;
      if (startupTimer !== null) {
        runtime.clearTimeout(startupTimer);
        startupTimer = null;
      }
      status = "running";
      reason = undefined;
      publish();
      intervalId = runtime.setInterval(() => {
        try {
          tick();
        } catch (error) {
          failUnavailable(error);
        }
      }, intervalMs);
      tick();
      return;
    }
    if (response.type === "unavailable") {
      const message =
        typeof response.reason === "string" && response.reason.trim()
          ? response.reason
          : "quality worker unavailable";
      failUnavailable(new Error(message));
      return;
    }
    if (response.type === "result") {
      if (response.requestId !== pendingRequestId) return;
      const atMs = pendingAtMs ?? runtime.now();
      const source = pendingSource;
      const sourceCurrent = source !== null && sourceIsCurrent(source);
      finishRequest(response.requestId);
      if (!sourceCurrent) {
        dropStaleSourceObservations();
        return;
      }
      const hasGroupSizes =
        Array.isArray(response.faceGroupSizes) && Array.isArray(response.handGroupSizes);
      if (
        !hasGroupSizes &&
        (typeof response.faceVisible !== "boolean" ||
          typeof response.upperBodyVisible !== "boolean" ||
          typeof response.handsVisible !== "number" ||
          !Number.isFinite(response.handsVisible))
      ) {
        registerDetectFailure();
        return;
      }
      consecutiveDetectErrors = 0;
      const detection = hasGroupSizes
        ? deriveQualityDetectionFromGroupSizes(
            response.faceGroupSizes,
            response.handGroupSizes,
            response.leftShoulderVisibility,
            response.rightShoulderVisibility,
          )
        : {
            faceVisible: response.faceVisible,
            handsVisible: Math.min(2, Math.max(0, Math.floor(response.handsVisible))),
            upperBodyVisible: response.upperBodyVisible,
          };
      const gapMs =
        lastAcceptedAtMs === null ? intervalMs : Math.min(intervalMs, Math.max(0, atMs - lastAcceptedAtMs));
      record(
        { atMs, faceVisible: detection.faceVisible, handsVisible: detection.handsVisible },
        { upperBodyVisible: detection.upperBodyVisible, gapMs },
      );
      observedSource = source;
      publish();
      return;
    }
    if (response.type === "detect-error") {
      if (response.requestId !== pendingRequestId) return;
      finishRequest(response.requestId);
      registerDetectFailure();
    }
  }

  function tick(): void {
    if (disposed || status !== "running" || worker === null || shuttingDown) return;
    if (observedSource !== null && !sourceIsCurrent(observedSource)) {
      dropStaleSourceObservations();
    }
    if (inFlight) return;
    const unavailableReason = streamUnavailableReason();
    if (unavailableReason !== null) {
      const now = runtime.now();
      streamUnavailableSince ??= now;
      if (now - streamUnavailableSince >= QUALITY_STREAM_UNAVAILABLE_TIMEOUT_MS) {
        failUnavailable(new Error(`quality video stream unavailable: ${unavailableReason}`));
      }
      return;
    }
    streamUnavailableSince = null;
    const source = currentSource();

    const requestId = ++nextRequestId;
    const atMs = runtime.now();
    const timestampMs = lastInferenceTimestamp(atMs);
    inFlight = true;
    pendingRequestId = requestId;
    pendingAtMs = atMs;
    pendingSource = source;
    // Watchdog covers both frame capture and worker inference so a hung
    // createImageBitmap cannot leave a stale running monitor forever.
    inferenceTimer = runtime.setTimeout(() => {
      if (disposed || pendingRequestId !== requestId) return;
      failUnavailable(new Error("quality inference timed out"));
    }, QUALITY_INFERENCE_TIMEOUT_MS);

    let grab: Promise<ImageBitmap>;
    try {
      grab = runtime.grabFrame(video);
    } catch (error) {
      failUnavailable(error);
      return;
    }
    void Promise.resolve(grab)
      .then((frame) => {
        if (
          disposed ||
          status !== "running" ||
          worker === null ||
          shuttingDown ||
          pendingRequestId !== requestId
        ) {
          safeCloseFrame(frame);
          return;
        }
        if (!sourceIsCurrent(source)) {
          safeCloseFrame(frame);
          dropStaleSourceObservations();
          finishRequest(requestId);
          return;
        }
        if (!frame || frame.width <= 0 || frame.height <= 0) {
          safeCloseFrame(frame);
          finishRequest(requestId);
          registerDetectFailure();
          return;
        }
        try {
          worker.postMessage(
            { type: "detect", requestId, timestampMs, frame },
            [frame as unknown as Transferable],
          );
        } catch (error) {
          safeCloseFrame(frame);
          failUnavailable(error);
        }
      })
      .catch((error: unknown) => {
        if (disposed || pendingRequestId !== requestId) return;
        failUnavailable(error instanceof Error ? error : new Error(String(error)));
      });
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
      clearActiveTimers();
      inFlight = false;
      pendingRequestId = null;
      pendingAtMs = null;
      pendingSource = null;
      observedSource = null;
      streamUnavailableSince = null;
      status = "idle";
      reason = undefined;
      warning = "none";
      metrics.faceVisible = null;
      metrics.handsVisible = null;
      metrics.upperBodyVisible = null;
      shutdownWorker();
      listeners.clear();
    },
  };

  status = "loading";
  publish();
  try {
    const created = runtime.createWorker();
    worker = created;
    created.addEventListener("message", (event) => {
      if (worker !== created) return;
      const data = (event as { data?: QualityWorkerResponse } | undefined)?.data;
      if (data) handleResponse(data);
    });
    created.addEventListener("error", (event) => {
      if (worker !== created || disposed || shuttingDown) return;
      const record = event as { error?: unknown; message?: unknown } | undefined;
      const error =
        record?.error instanceof Error
          ? record.error
          : new Error(typeof record?.message === "string" ? record.message : "quality worker error");
      failUnavailable(error);
    });
    created.addEventListener("messageerror", () => {
      if (worker !== created || disposed || shuttingDown) return;
      failUnavailable(new Error("quality worker message error"));
    });
    startupTimer = runtime.setTimeout(() => {
      if (disposed || status !== "loading") return;
      failUnavailable(new Error("quality worker startup timed out"));
    }, QUALITY_STARTUP_TIMEOUT_MS);
    void runtime
      .loadAssets()
      .then((assets) => {
        if (disposed || worker !== created || shuttingDown) return;
        try {
          created.postMessage({ type: "init", ...assets });
        } catch (error) {
          failUnavailable(error);
        }
      })
      .catch((error: unknown) => {
        if (disposed || worker !== created || shuttingDown) return;
        failUnavailable(error instanceof Error ? error : new Error(String(error)));
      });
  } catch (error) {
    failUnavailable(error);
  }

  return monitor;
}

export function createQualityMonitor(options: {
  video: HTMLVideoElement;
  sampleIntervalMs?: number;
}): QualityMonitor {
  return createQualityMonitorWithRuntime(options, defaultRuntime);
}
