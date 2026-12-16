import type {
  FaceLandmarker,
  FaceLandmarkerResult,
  HandLandmarker,
  HandLandmarkerResult,
  PoseLandmarker,
  PoseLandmarkerResult,
} from "@mediapipe/tasks-vision";
import type {
  QualityWorkerAssets,
  QualityWorkerRequest,
  QualityWorkerResponse,
  QualityWorkerDetection,
} from "./quality-protocol";

type VisionModule = typeof import("@mediapipe/tasks-vision");

interface WorkerScope {
  postMessage(message: QualityWorkerResponse): void;
  addEventListener(type: "message", listener: (event: MessageEvent<QualityWorkerRequest>) => void): void;
  importScripts(...urls: string[]): void;
  close(): void;
}

interface Tasks {
  face: FaceLandmarker;
  hand: HandLandmarker;
  pose: PoseLandmarker;
}

interface Closable {
  close(): void;
}

const scope = self as unknown as WorkerScope;

let initialized = false;
let disposed = false;
let busy = false;
let tasks: Tasks | null = null;

function closeQuietly(...items: Array<Closable | undefined>): void {
  for (const item of items) {
    try {
      item?.close();
    } catch {
      // Keep cleanup best-effort.
    }
  }
}

function closeTasks(loaded: Tasks): void {
  closeQuietly(loaded.face, loaded.hand, loaded.pose);
}

function safeCloseFrame(frame: ImageBitmap | undefined): void {
  try {
    frame?.close();
  } catch {
    // Ignore double-close/transferred-bitmap cleanup.
  }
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

function countNonEmptyGroups(groupSizes: readonly number[] | undefined): number {
  let count = 0;
  for (const size of groupSizes ?? []) {
    if (Number.isFinite(size) && size > 0) count += 1;
  }
  return count;
}

function deriveDetection(
  faceGroupSizes: readonly number[] | undefined,
  handGroupSizes: readonly number[] | undefined,
  leftShoulderVisibility: number | undefined,
  rightShoulderVisibility: number | undefined,
): QualityWorkerDetection {
  return {
    faceVisible: countNonEmptyGroups(faceGroupSizes) > 0,
    handsVisible: Math.min(2, countNonEmptyGroups(handGroupSizes)),
    upperBodyVisible: (leftShoulderVisibility ?? 0) > 0.5 && (rightShoulderVisibility ?? 0) > 0.5,
  };
}

async function createTasks(vision: VisionModule, assets: QualityWorkerAssets): Promise<Tasks> {
  const fileset = { wasmLoaderPath: assets.wasmLoaderUrl, wasmBinaryPath: assets.wasmBinaryUrl };
  // CPU delegate keeps quality inference predictable and off the UI thread;
  // it must never fall back to main-thread inference.
  const delegate = "CPU" as const;
  const face = await vision.FaceLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: modelUrl("face_landmarker.task"), delegate },
    runningMode: "VIDEO",
    numFaces: 1,
  });
  try {
    const hand = await vision.HandLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: modelUrl("hand_landmarker.task"), delegate },
      runningMode: "VIDEO",
      numHands: 2,
    });
    try {
      const pose = await vision.PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: modelUrl("pose_landmarker_lite.task"), delegate },
        runningMode: "VIDEO",
        numPoses: 1,
      });
      return { face, hand, pose };
    } catch (error) {
      closeQuietly(hand);
      throw error;
    }
  } catch (error) {
    closeQuietly(face);
    throw error;
  }
}

async function load(vision: VisionModule, assets: QualityWorkerAssets): Promise<void> {
  try {
    const loaded = await createTasks(vision, assets);
    if (disposed) {
      closeTasks(loaded);
      return;
    }
    tasks = loaded;
    scope.postMessage({ type: "ready" });
  } catch (error) {
    if (disposed) return;
    scope.postMessage({ type: "unavailable", reason: shortReason(error) });
  }
}

function handleRequest(data: QualityWorkerRequest): void {
  if (data.type === "init") {
    if (initialized) return;
    initialized = true;
    try {
      // Classic worker importScripts of own static Vite assets: CSP-compatible
      // and avoids dynamic evaluation.
      scope.importScripts(data.visionBundleUrl);
      const globals = self as unknown as { Vision?: VisionModule };
      const vision = globals.Vision;
      if (!vision) throw new Error("quality vision runtime unavailable");
      void load(vision, data);
    } catch (error) {
      scope.postMessage({ type: "unavailable", reason: shortReason(error) });
    }
    return;
  }
  if (data.type === "dispose") {
    disposed = true;
    if (tasks !== null) {
      closeTasks(tasks);
      tasks = null;
    }
    try {
      scope.postMessage({ type: "disposed" });
    } finally {
      scope.close();
    }
    return;
  }
  if (data.type !== "detect") return;
  const { requestId, timestampMs, frame } = data;
  if (busy) {
    safeCloseFrame(frame);
    scope.postMessage({ type: "detect-error", requestId });
    return;
  }
  busy = true;
  try {
    if (disposed || tasks === null) {
      scope.postMessage({ type: "detect-error", requestId });
      return;
    }
    let face: FaceLandmarkerResult | null = null;
    let hand: HandLandmarkerResult | null = null;
    let pose: PoseLandmarkerResult | null = null;
    try {
      face = tasks.face.detectForVideo(frame, timestampMs);
    } catch {
      face = null;
    }
    try {
      hand = tasks.hand.detectForVideo(frame, timestampMs);
    } catch {
      hand = null;
    }
    try {
      pose = tasks.pose.detectForVideo(frame, timestampMs);
    } catch {
      pose = null;
    }
    if (face === null || hand === null || pose === null) {
      scope.postMessage({ type: "detect-error", requestId });
      return;
    }
    const shoulders = pose.landmarks[0];
    const faceGroupSizes = face.faceLandmarks.map((group) => group.length);
    const handGroupSizes = hand.landmarks.map((group) => group.length);
    const leftShoulderVisibility = shoulders?.[11]?.visibility ?? 0;
    const rightShoulderVisibility = shoulders?.[12]?.visibility ?? 0;
    const detection = deriveDetection(
      faceGroupSizes,
      handGroupSizes,
      leftShoulderVisibility,
      rightShoulderVisibility,
    );
    scope.postMessage({
      type: "result",
      requestId,
      ...detection,
      faceGroupSizes,
      handGroupSizes,
      leftShoulderVisibility,
      rightShoulderVisibility,
    });
  } finally {
    busy = false;
    safeCloseFrame(frame);
  }
}

scope.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  handleRequest(data);
});
