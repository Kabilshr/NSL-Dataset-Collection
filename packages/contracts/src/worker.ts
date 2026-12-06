/**
 * Versioned JSON-stdio contract for the on-demand Python/MediaPipe worker.
 * One process invocation handles exactly one job. stdout carries one JSON
 * response; diagnostics go to stderr. The worker never touches SQLite.
 */

export const WORKER_PROTOCOL_VERSION = "1.0" as const;
export const FEATURES_FORMAT_VERSION = "features-v1" as const;

export type WorkerKind = "health" | "extract_features";

export interface WorkerRequest {
  protocolVersion: typeof WORKER_PROTOCOL_VERSION;
  jobId: string;
  kind: WorkerKind;
  input?: {
    /** Absolute path chosen by the server, inside the session directory. */
    videoPath: string;
    startMs: number;
    endMs: number;
  };
  output?: {
    /** Absolute path the worker must write atomically (tmp then rename). */
    featuresPath: string;
  };
  options?: {
    sampleFps?: number;
    maxFrames?: number;
    includeFace?: boolean;
    includePose?: boolean;
    includeHands?: boolean;
  };
}

export interface Landmark {
  x: number;
  y: number;
  z: number;
  visibility?: number;
  presence?: number;
}

export interface FeatureFrame {
  tMs: number;
  hands?: { left?: Landmark[]; right?: Landmark[] };
  pose?: Landmark[];
  face?: Landmark[];
  coverage: { hands: number; pose: number; face: number };
}

export interface FeatureArtifactMeta {
  formatVersion: typeof FEATURES_FORMAT_VERSION;
  sourcePath: string;
  startMs: number;
  endMs: number;
  sampleFps: number;
  frameCount: number;
  model: string;
  modelVersion: string;
  createdAtMs: number;
  notes?: string;
}

export interface WorkerSuccess {
  protocolVersion: typeof WORKER_PROTOCOL_VERSION;
  jobId: string;
  ok: true;
  result: {
    kind: WorkerKind;
    featuresPath?: string;
    frameCount?: number;
    meta?: FeatureArtifactMeta;
    health?: {
      pythonVersion: string;
      mediapipeVersion?: string;
      missingModels?: string[];
    };
  };
}

export interface WorkerFailure {
  protocolVersion: typeof WORKER_PROTOCOL_VERSION;
  jobId: string;
  ok: false;
  error: { code: string; message: string; detail?: unknown };
}

export type WorkerResponse = WorkerSuccess | WorkerFailure;
