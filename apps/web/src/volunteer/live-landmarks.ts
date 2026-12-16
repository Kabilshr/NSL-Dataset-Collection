import type {
  FaceLandmarkerResult,
  HandLandmarkerResult,
  NormalizedLandmark,
  PoseLandmarkerResult,
} from "@mediapipe/tasks-vision";
import { qualityWorkerAssets } from "../recording/quality-assets";
import {
  LANDMARK_DISPOSE_TIMEOUT_MS,
  LANDMARK_INFERENCE_TIMEOUT_MS,
  MAX_CONSECUTIVE_LANDMARK_ERRORS,
  type LandmarkWorkerAssets,
  type LandmarkWorkerPort,
  type LandmarkWorkerResponse,
} from "./live-landmarks-protocol";

export {
  LANDMARK_DISPOSE_TIMEOUT_MS,
  LANDMARK_INFERENCE_TIMEOUT_MS,
  MAX_CONSECUTIVE_LANDMARK_ERRORS,
} from "./live-landmarks-protocol";
export type { LandmarkWorkerPort } from "./live-landmarks-protocol";

/**
 * Optional browser-side landmark guide.
 *
 * This module is deliberately separate from the recording pipeline: it only
 * reads the preview <video> element and paints a canvas over it. It never
 * touches the MediaStream, MediaRecorder, chunk queue or upload path, and it is
 * loaded lazily only when the operator turns the guide on. Models and the wasm
 * runtime are local assets served from this origin.
 *
 * The guide is not recorded. MediaRecorder keeps recording the camera tracks,
 * not this canvas.
 */

export type LandmarkOverlayStatus = "idle" | "loading" | "running" | "unavailable";

export interface LandmarkOverlaySnapshot {
  status: LandmarkOverlayStatus;
  reason?: string;
  /** Completed overlay frames; useful for diagnostics only. */
  frames: number;
  lastFrameAtMs: number | null;
}

export interface LandmarkConnection {
  start: number;
  end: number;
}

export interface LandmarkConnections {
  hand: readonly LandmarkConnection[];
  pose: readonly LandmarkConnection[];
  faceOval: readonly LandmarkConnection[];
  faceEyes: readonly LandmarkConnection[];
  faceLips: readonly LandmarkConnection[];
}

export interface LandmarkFrame {
  face: FaceLandmarkerResult | null;
  hand: HandLandmarkerResult | null;
  pose: PoseLandmarkerResult | null;
  atMs: number;
}

export interface LandmarkDetector<Result> {
  detectForVideo(video: HTMLVideoElement, timestampMs: number): Result;
}

export interface LandmarkTasks {
  face: LandmarkDetector<FaceLandmarkerResult>;
  hand: LandmarkDetector<HandLandmarkerResult>;
  pose: LandmarkDetector<PoseLandmarkerResult>;
  connections: LandmarkConnections;
  close(): void;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface OverlayLayout {
  width: number;
  height: number;
  dpr: number;
  rect: Rect;
  /** The preview is mirrored; the guide is mirrored to match it. */
  mirrored: boolean;
}

export interface LandmarkOverlay {
  snapshot(): LandmarkOverlaySnapshot;
  subscribe(cb: (snapshot: LandmarkOverlaySnapshot) => void): () => void;
  dispose(): void;
}

export const DEFAULT_FRAME_INTERVAL_MS = 100;
export const MODEL_LOAD_TIMEOUT_MS = 10_000;
/** Keep overlay memory bounded on 3x displays. */
export const MAX_PIXEL_RATIO = 2;

/** Direct mapping for a normalized landmark into the object-fit: contain box. */
export function normalizedToCanvas(point: { x: number; y: number }, rect: Rect, mirrored = true): Point {
  return {
    x: rect.x + (mirrored ? 1 - point.x : point.x) * rect.width,
    y: rect.y + point.y * rect.height,
  };
}

/** Letterbox/pillarbox rectangle used by object-fit: contain. */
export function computeContainRect(
  targetWidth: number,
  targetHeight: number,
  sourceWidth: number,
  sourceHeight: number,
): Rect {
  if (targetWidth <= 0 || targetHeight <= 0) return { x: 0, y: 0, width: 0, height: 0 };
  if (sourceWidth <= 0 || sourceHeight <= 0) {
    return { x: 0, y: 0, width: targetWidth, height: targetHeight };
  }
  const scale = Math.min(targetWidth / sourceWidth, targetHeight / sourceHeight);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  return {
    x: (targetWidth - width) / 2,
    y: (targetHeight - height) / 2,
    width,
    height,
  };
}

/** MediaPipe video mode requires strictly increasing timestamps. */
export function nextMonotonicTimestamp(nowMs: number, lastMs: number): number {
  return nowMs <= lastMs ? lastMs + 1 : nowMs;
}

/** Bounds the overlay backing store while keeping at least 1 device pixel. */
export function clampPixelRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 1;
  return Math.min(MAX_PIXEL_RATIO, Math.max(1, ratio));
}

/** Allows at most one detection/draw pass to be active at a time. */
export function createInferenceGate<T>(run: () => T): () => T | undefined {
  let busy = false;
  return () => {
    if (busy) return undefined;
    busy = true;
    try {
      return run();
    } finally {
      busy = false;
    }
  };
}

/** Wall-clock throttle for display-rate loops (the model may be slower). */
export function createFrameThrottle(minIntervalMs: number): (nowMs: number) => boolean {
  let lastMs = Number.NEGATIVE_INFINITY;
  return (nowMs: number) => {
    if (nowMs - lastMs < minIntervalMs) return false;
    lastMs = nowMs;
    return true;
  };
}

function isVideoReady(video: HTMLVideoElement): boolean {
  // HAVE_CURRENT_DATA (2) or better. Avoid depending on the HTMLMediaElement
  // global so the loop can also be exercised by synthetic tests.
  return (
    video.isConnected !== false &&
    video.paused !== true &&
    video.videoWidth > 0 &&
    video.videoHeight > 0 &&
    video.readyState >= 2
  );
}

function layoutFor(canvas: HTMLCanvasElement, video: HTMLVideoElement, dpr: number): OverlayLayout {
  const cssWidth = canvas.clientWidth || video.clientWidth || canvas.width || 1;
  const cssHeight = canvas.clientHeight || video.clientHeight || canvas.height || 1;
  const width = Math.max(1, Math.round(cssWidth * dpr));
  const height = Math.max(1, Math.round(cssHeight * dpr));
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  return {
    width,
    height,
    dpr,
    rect: computeContainRect(width, height, video.videoWidth, video.videoHeight),
    mirrored: true,
  };
}

function drawConnections(
  ctx: CanvasRenderingContext2D,
  landmarks: readonly NormalizedLandmark[],
  connections: readonly LandmarkConnection[],
  layout: OverlayLayout,
  color: string,
  lineWidth: number,
  visibilityThreshold = 0,
): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  for (const connection of connections) {
    const from = landmarks[connection.start];
    const to = landmarks[connection.end];
    if (!from || !to) continue;
    if (visibilityThreshold > 0 && (from.visibility ?? 1) < visibilityThreshold) continue;
    if (visibilityThreshold > 0 && (to.visibility ?? 1) < visibilityThreshold) continue;
    const a = normalizedToCanvas(from, layout.rect, layout.mirrored);
    const b = normalizedToCanvas(to, layout.rect, layout.mirrored);
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
  }
  ctx.stroke();
}

function drawPoints(
  ctx: CanvasRenderingContext2D,
  landmarks: readonly NormalizedLandmark[],
  layout: OverlayLayout,
  color: string,
  radius: number,
  visibilityThreshold = 0,
): void {
  ctx.fillStyle = color;
  for (const landmark of landmarks) {
    if (visibilityThreshold > 0 && (landmark.visibility ?? 1) < visibilityThreshold) continue;
    const point = normalizedToCanvas(landmark, layout.rect, layout.mirrored);
    ctx.beginPath();
    ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
    ctx.fill();
  }
}

/**
 * Paints hands, pose and a light face outline. Coordinates are mirrored inside
 * the canvas so the guide aligns with the CSS-mirrored preview without
 * transforming the canvas element itself.
 */
export function drawLandmarkFrame(
  ctx: CanvasRenderingContext2D,
  frame: LandmarkFrame,
  layout: OverlayLayout,
  connections: LandmarkConnections,
): void {
  ctx.clearRect(0, 0, layout.width, layout.height);
  if (layout.width <= 0 || layout.height <= 0) return;
  if (!frame.face && !frame.hand && !frame.pose) return;

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const scale = layout.dpr;
  const pose = frame.pose?.landmarks[0];
  if (pose) {
    drawConnections(ctx, pose, connections.pose, layout, "rgba(120, 220, 255, 0.82)", 2 * scale, 0.35);
    drawPoints(ctx, pose, layout, "rgba(190, 240, 255, 0.9)", 1.6 * scale, 0.35);
  }

  for (const hand of frame.hand?.landmarks ?? []) {
    drawConnections(ctx, hand, connections.hand, layout, "rgba(120, 255, 180, 0.95)", 2.2 * scale);
    drawPoints(ctx, hand, layout, "rgba(190, 255, 220, 0.95)", 2.1 * scale);
  }

  const face = frame.face?.faceLandmarks[0];
  if (face) {
    drawConnections(ctx, face, connections.faceOval, layout, "rgba(255, 210, 120, 0.72)", 1.4 * scale);
    drawConnections(ctx, face, connections.faceEyes, layout, "rgba(255, 235, 170, 0.82)", 1.4 * scale);
    drawConnections(ctx, face, connections.faceLips, layout, "rgba(255, 170, 180, 0.82)", 1.4 * scale);
  }

  ctx.restore();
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

function closeTasksQuietly(tasks: LandmarkTasks | null | undefined): void {
  try {
    tasks?.close();
  } catch {
    // Ignore close failures during teardown.
  }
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

export interface LandmarkOverlayOptions {
  video: HTMLVideoElement;
  canvas: HTMLCanvasElement;
  /** Display-rate cap; inference is never allowed to overlap. */
  frameIntervalMs?: number;
  now?: () => number;
  pixelRatio?: () => number;
  requestFrame?: (callback: (time: number) => void) => number;
  cancelFrame?: (handle: number) => void;
  /** Existing unit-test seam only; production uses the worker path and never falls back here. */
  loadTasks?: () => Promise<LandmarkTasks>;
  draw?: (ctx: CanvasRenderingContext2D, frame: LandmarkFrame, layout: OverlayLayout, connections: LandmarkConnections) => void;
  /** Test seam; a real browser canvas supplies its own 2D context. */
  context?: CanvasRenderingContext2D | null;
}

export interface LandmarkOverlayRuntime {
  createWorker(): LandmarkWorkerPort;
  loadAssets(): Promise<LandmarkWorkerAssets>;
  grabFrame(video: HTMLVideoElement): Promise<ImageBitmap>;
  setTimeout(handler: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

const defaultLandmarkRuntime: LandmarkOverlayRuntime = {
  createWorker: () => {
    if (typeof Worker === "undefined") throw new Error("Web Workers are unavailable");
    return new Worker(new URL("./live-landmarks.worker.ts", import.meta.url)) as unknown as LandmarkWorkerPort;
  },
  loadAssets: async () => qualityWorkerAssets,
  grabFrame: async (video) => {
    if (typeof createImageBitmap !== "function") throw new Error("createImageBitmap is unavailable");
    return createImageBitmap(video);
  },
  setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms) as unknown as number,
  clearTimeout: (id) => globalThis.clearTimeout(id),
};

interface CaptureSource {
  stream: unknown;
  trackId: string | null;
  track: MediaStreamTrack | null;
}

function safeCloseBitmap(frame: ImageBitmap | undefined): void {
  try {
    frame?.close();
  } catch {
    // A frame may already have been transferred/closed; cleanup is best-effort.
  }
}

interface LegacyOverlayOptions extends LandmarkOverlayOptions {
  loadTasks: () => Promise<LandmarkTasks>;
}

/**
 * Synchronous legacy engine retained for existing unit-test seams. Production
 * createLandmarkOverlay never selects this path.
 */
function createLegacyLandmarkOverlay(options: LegacyOverlayOptions): LandmarkOverlay {
  const { video, canvas } = options;
  const frameIntervalMs = Math.max(0, options.frameIntervalMs ?? DEFAULT_FRAME_INTERVAL_MS);
  const now = options.now ?? (() => performance.now());
  const pixelRatio = options.pixelRatio ?? (() => (typeof window === "undefined" ? 1 : window.devicePixelRatio || 1));
  const requestFrame =
    options.requestFrame ??
    ((callback: (time: number) => void) => {
      if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
        return setTimeout(() => callback(now()), 16) as unknown as number;
      }
      return window.requestAnimationFrame(callback);
    });
  const cancelFrame =
    options.cancelFrame ??
    ((handle: number) => {
      if (typeof window === "undefined" || typeof window.cancelAnimationFrame !== "function") {
        clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
        return;
      }
      window.cancelAnimationFrame(handle);
    });
  const loadTasks = options.loadTasks;
  const draw = options.draw ?? drawLandmarkFrame;
  const context = options.context !== undefined ? options.context : canvas.getContext("2d");

  let disposed = false;
  let status: LandmarkOverlayStatus = context ? "loading" : "unavailable";
  let reason: string | undefined = context ? undefined : "2D canvas unavailable";
  let tasks: LandmarkTasks | null = null;
  let handle: number | null = null;
  let frames = 0;
  let lastFrameAtMs: number | null = null;
  let lastInferenceMs = 0;
  let passAtMs = 0;
  let outlineVisible = false;
  const allowPass = createFrameThrottle(frameIntervalMs);
  const listeners = new Set<(snapshot: LandmarkOverlaySnapshot) => void>();

  function snapshot(): LandmarkOverlaySnapshot {
    const copy: LandmarkOverlaySnapshot = { status, frames, lastFrameAtMs };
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
        // A broken subscriber must not stop rendering or other subscribers.
      }
    }
  }

  function update(next: LandmarkOverlayStatus, nextReason?: string): void {
    status = next;
    reason = nextReason;
    publish();
  }

  function clearCanvas(): void {
    try {
      context?.clearRect(0, 0, canvas.width, canvas.height);
    } catch {
      // Cleaning a detached canvas is best-effort.
    }
  }

  function schedule(): void {
    if (disposed || status !== "running" || handle !== null) return;
    handle = requestFrame(tick);
  }

  function safelyDetect<Result>(detector: LandmarkDetector<Result>, timestampMs: number): Result | null {
    try {
      return detector.detectForVideo(video, timestampMs);
    } catch {
      // A transient decode/inference failure is not a signal; keep the guide.
      return null;
    }
  }

  const runPass = createInferenceGate((): boolean => {
    const active = tasks;
    if (active === null) return false;
    try {
      const timestamp = nextMonotonicTimestamp(passAtMs, lastInferenceMs);
      lastInferenceMs = timestamp;
      const frame: LandmarkFrame = {
        face: safelyDetect(active.face, timestamp),
        hand: safelyDetect(active.hand, timestamp),
        pose: safelyDetect(active.pose, timestamp),
        atMs: passAtMs,
      };
      if (frame.face === null && frame.hand === null && frame.pose === null) {
        // Do not leave a stale outline on screen after tracking is lost.
        if (outlineVisible) {
          clearCanvas();
          outlineVisible = false;
        }
        return false;
      }

      const dpr = clampPixelRatio(pixelRatio());
      const layout = layoutFor(canvas, video, dpr);
      if (context) draw(context, frame, layout, active.connections);
      outlineVisible = true;
      frames += 1;
      lastFrameAtMs = passAtMs;
      return true;
    } catch {
      // Rendering must never interfere with recording.
      if (outlineVisible) {
        clearCanvas();
        outlineVisible = false;
      }
      return false;
    }
  });

  function tick(_frameTime: number): void {
    handle = null;
    if (disposed || status !== "running") return;

    const atMs = now();
    if (!allowPass(atMs)) {
      schedule();
      return;
    }
    if (!isVideoReady(video)) {
      if (outlineVisible) {
        clearCanvas();
        outlineVisible = false;
      }
      schedule();
      return;
    }

    passAtMs = atMs;
    runPass();
    schedule();
  }

  async function load(): Promise<void> {
    if (disposed || !context) return;
    update("loading");
    try {
      const loaded = await withDeadline(loadTasks(), MODEL_LOAD_TIMEOUT_MS, "landmark models timed out", (late) =>
        closeTasksQuietly(late),
      );
      if (disposed) {
        closeTasksQuietly(loaded);
        return;
      }
      tasks = loaded;
      update("running");
      schedule();
    } catch (error) {
      if (disposed) return;
      update("unavailable", shortReason(error));
    }
  }

  const overlay: LandmarkOverlay = {
    snapshot,
    subscribe(cb) {
      if (disposed) return () => {};
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (handle !== null) {
        cancelFrame(handle);
        handle = null;
      }
      closeTasksQuietly(tasks);
      tasks = null;
      clearCanvas();
      outlineVisible = false;
      listeners.clear();
      status = "idle";
    },
  };

  if (context) {
    void load();
  } else {
    // No subscribers exist yet; snapshot() is truthful immediately.
    status = "unavailable";
    reason = "2D canvas unavailable";
  }

  return overlay;
}


export function createLandmarkOverlay(options: LandmarkOverlayOptions): LandmarkOverlay {
  if (options.loadTasks) {
    return createLegacyLandmarkOverlay({ ...options, loadTasks: options.loadTasks });
  }
  return createLandmarkOverlayWithRuntime(options, defaultLandmarkRuntime);
}

/**
 * Creates the off-main-thread landmark overlay. Frame capture is bounded to
 * one in-flight ImageBitmap; worker/model failures become a visible
 * unavailable guide and never fall back to main-thread inference.
 */
export function createLandmarkOverlayWithRuntime(
  options: LandmarkOverlayOptions,
  runtime: LandmarkOverlayRuntime = defaultLandmarkRuntime,
): LandmarkOverlay {
  const { video, canvas } = options;
  const frameIntervalMs = Math.max(0, options.frameIntervalMs ?? DEFAULT_FRAME_INTERVAL_MS);
  const now = options.now ?? (() => performance.now());
  const pixelRatio = options.pixelRatio ?? (() => (typeof window === "undefined" ? 1 : window.devicePixelRatio || 1));
  const requestFrame =
    options.requestFrame ??
    ((callback: (time: number) => void) => {
      if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
        return setTimeout(() => callback(now()), 16) as unknown as number;
      }
      return window.requestAnimationFrame(callback);
    });
  const cancelFrame =
    options.cancelFrame ??
    ((handle: number) => {
      if (typeof window === "undefined" || typeof window.cancelAnimationFrame !== "function") {
        clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
        return;
      }
      window.cancelAnimationFrame(handle);
    });
  const draw = options.draw ?? drawLandmarkFrame;
  const context = options.context !== undefined ? options.context : canvas.getContext("2d");

  let disposed = false;
  let status: LandmarkOverlayStatus = context ? "loading" : "unavailable";
  let reason: string | undefined = context ? undefined : "2D canvas unavailable";
  let worker: LandmarkWorkerPort | null = null;
  let shuttingDown = false;
  let connections: LandmarkConnections | null = null;
  let handle: number | null = null;
  let frames = 0;
  let lastFrameAtMs: number | null = null;
  let lastInferenceMs = 0;
  let passAtMs = 0;
  let outlineVisible = false;
  let outlineSource: CaptureSource | null = null;
  let consecutiveDetectErrors = 0;
  let startupTimer: number | null = null;
  let inferenceTimer: number | null = null;
  let disposeTimer: number | null = null;
  let inFlight = false;
  let nextRequestId = 0;
  let pendingRequestId: number | null = null;
  let pendingAtMs: number | null = null;
  let pendingSource: CaptureSource | null = null;
  const allowPass = createFrameThrottle(frameIntervalMs);
  const listeners = new Set<(snapshot: LandmarkOverlaySnapshot) => void>();

  function snapshot(): LandmarkOverlaySnapshot {
    const copy: LandmarkOverlaySnapshot = { status, frames, lastFrameAtMs };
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
        // A broken subscriber must not stop rendering or other subscribers.
      }
    }
  }

  function update(next: LandmarkOverlayStatus, nextReason?: string): void {
    status = next;
    reason = nextReason;
    publish();
  }

  function clearCanvas(): void {
    try {
      context?.clearRect(0, 0, canvas.width, canvas.height);
    } catch {
      // Cleaning a detached canvas is best-effort.
    }
  }

  function schedule(): void {
    if (disposed || status !== "running" || handle !== null) return;
    handle = requestFrame(tick);
  }

  function hideOutline(): void {
    if (!outlineVisible && outlineSource === null) return;
    outlineVisible = false;
    outlineSource = null;
    clearCanvas();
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
    if (video.isConnected === false) return false;
    if (source.track && source.track.readyState === "ended") return false;
    const current = currentSource();
    return current.stream === source.stream && current.trackId === source.trackId;
  }

  function clearActiveTimers(): void {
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
    disposeTimer = runtime.setTimeout(() => {
      disposeTimer = null;
      terminateWorkerNow();
    }, LANDMARK_DISPOSE_TIMEOUT_MS);
  }

  function failUnavailable(error: unknown): void {
    if (disposed) return;
    clearActiveTimers();
    if (handle !== null) {
      cancelFrame(handle);
      handle = null;
    }
    inFlight = false;
    pendingRequestId = null;
    pendingAtMs = null;
    pendingSource = null;
    hideOutline();
    status = "unavailable";
    reason = shortReason(error);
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

  function detectionHasLandmarks(detection: {
    face: { faceLandmarks: unknown[] } | null;
    hand: { landmarks: unknown[] } | null;
    pose: { landmarks: unknown[] } | null;
  }): boolean {
    const has = (groups: unknown[] | undefined) =>
      Array.isArray(groups) && groups.some((group) => Array.isArray(group) && group.length > 0);
    return (
      has(detection.face?.faceLandmarks) ||
      has(detection.hand?.landmarks) ||
      has(detection.pose?.landmarks)
    );
  }

  function frameFromDetection(
    detection: { face: { faceLandmarks: unknown[] } | null; hand: { landmarks: unknown[] } | null; pose: { landmarks: unknown[] } | null },
    atMs: number,
  ): LandmarkFrame {
    return {
      face: detection.face ? ({ faceLandmarks: detection.face.faceLandmarks } as unknown as FaceLandmarkerResult) : null,
      hand: detection.hand ? ({ landmarks: detection.hand.landmarks } as unknown as HandLandmarkerResult) : null,
      pose: detection.pose ? ({ landmarks: detection.pose.landmarks } as unknown as PoseLandmarkerResult) : null,
      atMs,
    };
  }

  function handleResponse(response: LandmarkWorkerResponse): void {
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
      connections = response.connections as LandmarkConnections;
      status = "running";
      reason = undefined;
      publish();
      schedule();
      return;
    }
    if (response.type === "unavailable") {
      const message =
        typeof response.reason === "string" && response.reason.trim()
          ? response.reason
          : "landmark worker unavailable";
      failUnavailable(new Error(message));
      return;
    }
    if (response.type === "result") {
      if (response.requestId !== pendingRequestId) return;
      const atMs = pendingAtMs ?? now();
      const source = pendingSource;
      const sourceCurrent = source !== null && sourceIsCurrent(source);
      finishRequest(response.requestId);
      if (!sourceCurrent) {
        hideOutline();
        return;
      }
      const detection = response.detection;
      consecutiveDetectErrors = 0;
      if (!detection || !detectionHasLandmarks(detection)) {
        hideOutline();
        return;
      }
      const frame = frameFromDetection(detection, atMs);
      try {
        const dpr = clampPixelRatio(pixelRatio());
        const layout = layoutFor(canvas, video, dpr);
        if (context && connections) draw(context, frame, layout, connections);
        outlineVisible = true;
        outlineSource = source;
        frames += 1;
        lastFrameAtMs = atMs;
        publish();
      } catch {
        hideOutline();
      }
      return;
    }
    if (response.type === "detect-error") {
      if (response.requestId !== pendingRequestId) return;
      finishRequest(response.requestId);
      hideOutline();
      consecutiveDetectErrors += 1;
      if (consecutiveDetectErrors >= MAX_CONSECUTIVE_LANDMARK_ERRORS) {
        failUnavailable(
          new Error(`landmark detection failed ${consecutiveDetectErrors} consecutive times`),
        );
      }
    }
  }

  function tick(_frameTime: number): void {
    handle = null;
    if (disposed || status !== "running") return;
    if (outlineVisible && outlineSource !== null && !sourceIsCurrent(outlineSource)) {
      hideOutline();
    }
    const atMs = now();
    if (!allowPass(atMs)) {
      schedule();
      return;
    }
    if (!isVideoReady(video)) {
      hideOutline();
      schedule();
      return;
    }
    if (inFlight) {
      schedule();
      return;
    }

    passAtMs = atMs;
    const timestamp = nextMonotonicTimestamp(passAtMs, lastInferenceMs);
    lastInferenceMs = timestamp;
    const requestId = ++nextRequestId;
    const source = currentSource();
    inFlight = true;
    pendingRequestId = requestId;
    pendingAtMs = passAtMs;
    pendingSource = source;
    inferenceTimer = runtime.setTimeout(() => {
      if (disposed || pendingRequestId !== requestId) return;
      failUnavailable(new Error("landmark inference timed out"));
    }, LANDMARK_INFERENCE_TIMEOUT_MS);
    schedule();

    let grab: Promise<ImageBitmap>;
    try {
      grab = runtime.grabFrame(video);
    } catch (error) {
      failUnavailable(error instanceof Error ? error : new Error(String(error)));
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
          safeCloseBitmap(frame);
          return;
        }
        if (!sourceIsCurrent(source)) {
          safeCloseBitmap(frame);
          hideOutline();
          finishRequest(requestId);
          return;
        }
        if (!frame || frame.width <= 0 || frame.height <= 0) {
          safeCloseBitmap(frame);
          finishRequest(requestId);
          return;
        }
        try {
          worker.postMessage(
            { type: "detect", requestId, timestampMs: timestamp, frame },
            [frame as unknown as Transferable],
          );
        } catch (error) {
          safeCloseBitmap(frame);
          failUnavailable(error instanceof Error ? error : new Error(String(error)));
        }
      })
      .catch((error: unknown) => {
        if (disposed || pendingRequestId !== requestId) return;
        failUnavailable(error instanceof Error ? error : new Error(String(error)));
      });
  }

  const overlay: LandmarkOverlay = {
    snapshot,
    subscribe(cb) {
      if (disposed) return () => {};
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearActiveTimers();
      if (handle !== null) {
        cancelFrame(handle);
        handle = null;
      }
      inFlight = false;
      pendingRequestId = null;
      pendingAtMs = null;
      pendingSource = null;
      consecutiveDetectErrors = 0;
      clearCanvas();
      outlineVisible = false;
      outlineSource = null;
      status = "idle";
      reason = undefined;
      shutdownWorker();
      listeners.clear();
    },
  };

  if (!context) {
    status = "unavailable";
    reason = "2D canvas unavailable";
    return overlay;
  }

  status = "loading";
  publish();
  try {
    const created = runtime.createWorker();
    worker = created;
    created.addEventListener("message", (event) => {
      if (worker !== created) return;
      const data = (event as { data?: LandmarkWorkerResponse } | undefined)?.data;
      if (data) handleResponse(data);
    });
    created.addEventListener("error", (event) => {
      if (worker !== created || disposed || shuttingDown) return;
      const record = event as { error?: unknown; message?: unknown } | undefined;
      const error =
        record?.error instanceof Error
          ? record.error
          : new Error(typeof record?.message === "string" ? record.message : "landmark worker error");
      failUnavailable(error);
    });
    created.addEventListener("messageerror", () => {
      if (worker !== created || disposed || shuttingDown) return;
      failUnavailable(new Error("landmark worker message error"));
    });
    startupTimer = runtime.setTimeout(() => {
      if (disposed || status !== "loading") return;
      failUnavailable(new Error("landmark models timed out"));
    }, MODEL_LOAD_TIMEOUT_MS);
    void runtime
      .loadAssets()
      .then((assets) => {
        if (disposed || worker !== created || shuttingDown) return;
        try {
          created.postMessage({ type: "init", ...assets });
        } catch (error) {
          failUnavailable(error instanceof Error ? error : new Error(String(error)));
        }
      })
      .catch((error: unknown) => {
        if (disposed || worker !== created || shuttingDown) return;
        failUnavailable(error instanceof Error ? error : new Error(String(error)));
      });
  } catch (error) {
    failUnavailable(error instanceof Error ? error : new Error(String(error)));
  }

  return overlay;
}
