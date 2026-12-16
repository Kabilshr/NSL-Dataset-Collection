/** Bounded lifetimes for the off-main-thread quality worker. */
export const QUALITY_STARTUP_TIMEOUT_MS = 10_000;
export const QUALITY_INFERENCE_TIMEOUT_MS = 5_000;
export const QUALITY_STREAM_UNAVAILABLE_TIMEOUT_MS = 5_000;
export const QUALITY_DISPOSE_TIMEOUT_MS = 250;
export const MAX_CONSECUTIVE_DETECT_ERRORS = 3;

export interface QualityWorkerAssets {
  visionBundleUrl: string;
  wasmLoaderUrl: string;
  wasmBinaryUrl: string;
}

export interface QualityWorkerDetection {
  faceVisible: boolean;
  handsVisible: number;
  upperBodyVisible: boolean;
}

export function deriveQualityDetection(
  faceLandmarkCount: number,
  handLandmarkCount: number,
  leftShoulderVisibility: number | undefined,
  rightShoulderVisibility: number | undefined,
): QualityWorkerDetection {
  return {
    faceVisible: faceLandmarkCount > 0,
    handsVisible: Math.min(2, Math.max(0, Math.floor(handLandmarkCount))),
    upperBodyVisible: (leftShoulderVisibility ?? 0) > 0.5 && (rightShoulderVisibility ?? 0) > 0.5,
  };
}

export function countNonEmptyLandmarkGroups(groupSizes: readonly number[] | undefined): number {
  let count = 0;
  for (const size of groupSizes ?? []) {
    if (Number.isFinite(size) && size > 0) count += 1;
  }
  return count;
}

export function deriveQualityDetectionFromGroupSizes(
  faceGroupSizes: readonly number[] | undefined,
  handGroupSizes: readonly number[] | undefined,
  leftShoulderVisibility: number | undefined,
  rightShoulderVisibility: number | undefined,
): QualityWorkerDetection {
  return {
    faceVisible: countNonEmptyLandmarkGroups(faceGroupSizes) > 0,
    handsVisible: Math.min(2, countNonEmptyLandmarkGroups(handGroupSizes)),
    upperBodyVisible: (leftShoulderVisibility ?? 0) > 0.5 && (rightShoulderVisibility ?? 0) > 0.5,
  };
}

export type QualityWorkerRequest =
  | ({ type: "init" } & QualityWorkerAssets)
  | {
      type: "detect";
      requestId: number;
      timestampMs: number;
      frame: ImageBitmap;
    }
  | { type: "dispose" };

export type QualityWorkerResponse =
  | { type: "ready" }
  | { type: "unavailable"; reason: string }
  | { type: "disposed" }
  | ({
      type: "result";
      requestId: number;
      faceGroupSizes?: readonly number[];
      handGroupSizes?: readonly number[];
      leftShoulderVisibility?: number;
      rightShoulderVisibility?: number;
    } & QualityWorkerDetection)
  | { type: "detect-error"; requestId: number };

export interface QualityWorkerPort {
  postMessage(message: QualityWorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}
