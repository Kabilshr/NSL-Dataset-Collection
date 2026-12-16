import type {
  FaceLandmarker,
  FaceLandmarkerResult,
  HandLandmarker,
  HandLandmarkerResult,
  NormalizedLandmark,
  PoseLandmarker,
  PoseLandmarkerResult,
} from "@mediapipe/tasks-vision";
import type {
  LandmarkWireConnections,
  LandmarkWireDetection,
  LandmarkWirePoint,
  LandmarkWorkerAssets,
  LandmarkWorkerRequest,
  LandmarkWorkerResponse,
} from "./live-landmarks-protocol";

type VisionModule = typeof import("@mediapipe/tasks-vision");

interface WorkerScope {
  postMessage(message: LandmarkWorkerResponse): void;
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<LandmarkWorkerRequest>) => void,
  ): void;
  importScripts(...urls: string[]): void;
  close(): void;
}

interface Tasks {
  face: FaceLandmarker;
  hand: HandLandmarker;
  pose: PoseLandmarker;
}

const scope = self as unknown as WorkerScope;

let initialized = false;
let disposed = false;
let busy = false;
let tasks: Tasks | null = null;

function closeQuietly(...items: Array<{ close(): void } | undefined>): void {
  for (const item of items) {
    try {
      item?.close();
    } catch {
      // Cleanup must not mask the original failure.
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
    // Ignore transferred/double-closed bitmap cleanup.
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

function toConnections(
  list: ReadonlyArray<{ start: number; end: number }> | undefined,
): Array<{ start: number; end: number }> {
  return (list ?? []).map((entry) => ({ start: entry.start, end: entry.end }));
}

function serializePoint(point: NormalizedLandmark): LandmarkWirePoint {
  const result: LandmarkWirePoint = { x: point.x, y: point.y };
  if (typeof point.z === "number") result.z = point.z;
  if (typeof point.visibility === "number") result.visibility = point.visibility;
  return result;
}

function serializeLandmarks(landmarks: readonly NormalizedLandmark[]): LandmarkWirePoint[] {
  return landmarks.map(serializePoint);
}

async function createTasks(vision: VisionModule, assets: LandmarkWorkerAssets): Promise<Tasks> {
  const fileset = { wasmLoaderPath: assets.wasmLoaderUrl, wasmBinaryPath: assets.wasmBinaryUrl };
  // CPU delegate keeps inference off the recording/UI main thread predictably.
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

function connectionsFor(vision: VisionModule): LandmarkWireConnections {
  return {
    hand: toConnections(vision.HandLandmarker.HAND_CONNECTIONS as ReadonlyArray<{ start: number; end: number }>),
    pose: toConnections(vision.PoseLandmarker.POSE_CONNECTIONS as ReadonlyArray<{ start: number; end: number }>),
    faceOval: toConnections(
      vision.FaceLandmarker.FACE_LANDMARKS_FACE_OVAL as ReadonlyArray<{ start: number; end: number }>,
    ),
    faceEyes: [
      ...toConnections(
        vision.FaceLandmarker.FACE_LANDMARKS_LEFT_EYE as ReadonlyArray<{ start: number; end: number }>,
      ),
      ...toConnections(
        vision.FaceLandmarker.FACE_LANDMARKS_RIGHT_EYE as ReadonlyArray<{ start: number; end: number }>,
      ),
    ],
    faceLips: toConnections(
      vision.FaceLandmarker.FACE_LANDMARKS_LIPS as ReadonlyArray<{ start: number; end: number }>,
    ),
  };
}

async function load(vision: VisionModule, assets: LandmarkWorkerAssets): Promise<void> {
  try {
    const loaded = await createTasks(vision, assets);
    if (disposed) {
      closeTasks(loaded);
      return;
    }
    tasks = loaded;
    scope.postMessage({ type: "ready", connections: connectionsFor(vision) });
  } catch (error) {
    if (disposed) return;
    scope.postMessage({ type: "unavailable", reason: shortReason(error) });
  }
}

function handleRequest(data: LandmarkWorkerRequest): void {
  if (data.type === "init") {
    if (initialized) return;
    initialized = true;
    try {
      // Static same-origin classic worker assets; no eval or remote CDN.
      scope.importScripts(data.visionBundleUrl);
      const vision = (self as unknown as { Vision?: VisionModule }).Vision;
      if (!vision) throw new Error("landmark vision runtime unavailable");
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
    scope.postMessage({ type: "detect-error", requestId, reason: "overlapping landmark frame rejected" });
    return;
  }
  busy = true;
  try {
    if (disposed || tasks === null) {
      scope.postMessage({ type: "detect-error", requestId, reason: "landmark models unavailable" });
      return;
    }
    let face: FaceLandmarkerResult | null = null;
    let hand: HandLandmarkerResult | null = null;
    let pose: PoseLandmarkerResult | null = null;
    let failed = false;
    let failureReason = "";
    try {
      face = tasks.face.detectForVideo(frame, timestampMs);
    } catch (error) {
      face = null;
      failed = true;
      failureReason ||= `face detector failed: ${shortReason(error)}`;
    }
    try {
      hand = tasks.hand.detectForVideo(frame, timestampMs);
    } catch (error) {
      hand = null;
      failed = true;
      failureReason ||= `hand detector failed: ${shortReason(error)}`;
    }
    try {
      pose = tasks.pose.detectForVideo(frame, timestampMs);
    } catch (error) {
      pose = null;
      failed = true;
      failureReason ||= `pose detector failed: ${shortReason(error)}`;
    }
    if (failed) {
      scope.postMessage({ type: "detect-error", requestId, reason: failureReason });
      return;
    }
    const faceLandmarks = face?.faceLandmarks.filter((landmarks) => landmarks.length > 0) ?? [];
    const handLandmarks = hand?.landmarks.filter((landmarks) => landmarks.length > 0) ?? [];
    const poseLandmarks = pose?.landmarks.filter((landmarks) => landmarks.length > 0) ?? [];
    // Successful inference with no visible landmarks is truthful "no frame",
    // not a drawn overlay frame.
    const detection: LandmarkWireDetection = {
      face: faceLandmarks.length > 0 ? { faceLandmarks: faceLandmarks.map(serializeLandmarks) } : null,
      hand: handLandmarks.length > 0 ? { landmarks: handLandmarks.map(serializeLandmarks) } : null,
      pose: poseLandmarks.length > 0 ? { landmarks: poseLandmarks.map(serializeLandmarks) } : null,
    };
    scope.postMessage({ type: "result", requestId, detection });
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
