/** Bounded lifetimes for the optional landmark overlay worker. */
export const LANDMARK_INFERENCE_TIMEOUT_MS = 5_000;
export const LANDMARK_DISPOSE_TIMEOUT_MS = 250;
export const MAX_CONSECUTIVE_LANDMARK_ERRORS = 3;

export interface LandmarkWorkerAssets {
  visionBundleUrl: string;
  wasmLoaderUrl: string;
  wasmBinaryUrl: string;
}

export interface LandmarkWireConnection {
  start: number;
  end: number;
}

export interface LandmarkWireConnections {
  hand: readonly LandmarkWireConnection[];
  pose: readonly LandmarkWireConnection[];
  faceOval: readonly LandmarkWireConnection[];
  faceEyes: readonly LandmarkWireConnection[];
  faceLips: readonly LandmarkWireConnection[];
}

export interface LandmarkWirePoint {
  x: number;
  y: number;
  z?: number;
  visibility?: number;
}

export interface LandmarkWireDetection {
  face: { faceLandmarks: LandmarkWirePoint[][] } | null;
  hand: { landmarks: LandmarkWirePoint[][] } | null;
  pose: { landmarks: LandmarkWirePoint[][] } | null;
}

export type LandmarkWorkerRequest =
  | ({ type: "init" } & LandmarkWorkerAssets)
  | ({ type: "detect"; requestId: number; timestampMs: number; frame: ImageBitmap })
  | { type: "dispose" };

export type LandmarkWorkerResponse =
  | { type: "ready"; connections: LandmarkWireConnections }
  | { type: "unavailable"; reason: string }
  | { type: "disposed" }
  | { type: "result"; requestId: number; detection: LandmarkWireDetection }
  | { type: "detect-error"; requestId: number; reason?: string };

export interface LandmarkWorkerPort {
  postMessage(message: LandmarkWorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}
