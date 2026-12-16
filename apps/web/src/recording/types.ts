import type { ChunkAck, EventInput } from "@nsl/contracts";

/** One MediaRecorder fragment waiting for upload. The blob is released on ack. */
export interface QueuedChunk {
  seq: number;
  bytes: number;
  blob: Blob;
  /** Monotonic capture time at the chunk boundary, in ms. */
  mediaMs: number;
  /** Wall clock at the chunk boundary, epoch ms. */
  wallMs: number;
  /** Lazily computed and cached once, then reused across retries. */
  sha256?: string;
}

export interface RecorderHandlers {
  onData(blob: Blob): void;
  onError(error: unknown): void;
  onStop(): void;
}

export interface RecorderLike {
  start(timesliceMs: number): void;
  stop(): void;
  /** Optional: keeps one continuous container across pauses. */
  pause?(): void;
  resume?(): void;
  readonly state: "inactive" | "recording" | "paused";
}

export type RecorderFactory = (mimeType: string, handlers: RecorderHandlers) => RecorderLike;

export interface Clock {
  /** performance.now(): monotonic, never adjusted. */
  perfNow(): number;
  /** Date.now(): wall clock, may be adjusted by the OS. */
  wallNow(): number;
}

export type EngineErrorCode =
  | "camera"
  | "recorder"
  | "hash"
  | "upload"
  | "event"
  | "backpressure"
  | "timeout"
  | "internal";

export interface EngineError {
  code: EngineErrorCode;
  message: string;
  at: number;
  detail?: unknown;
}

export type EngineState =
  | "idle"
  | "recording"
  | "paused"
  | "backpressured"
  | "finishing"
  | "finished"
  | "error";

export interface UploadChunkInput {
  sessionId: string;
  seq: number;
  sha256: string;
  mediaMs: number;
  wallMs: number;
  container: "webm" | "mp4";
  blob: Blob;
}

/** The small surface of the API client the engine depends on. */
export interface RecordingTransport {
  uploadChunk(input: UploadChunkInput): Promise<ChunkAck>;
  postEvent(sessionId: string, event: EventInput): Promise<unknown>;
}

export interface RecordingEngineOptions {
  sessionId: string;
  /** Last durable chunk seq from an existing session; a non-zero value makes start() fail visibly instead of appending another container. */
  initialChunkSeq?: number;
  /** Continue numbering after a crash/reload: last durable event seq (default 0). */
  initialEventSeq?: number;
  mimeType: string;
  container: "webm" | "mp4";
  recorderFactory: RecorderFactory;
  transport: RecordingTransport;
  /** Clamped to 250-2000 ms. Defaults to 1000. */
  timesliceMs?: number;
  maxQueueChunks?: number;
  maxQueueBytes?: number;
  maxUploadAttempts?: number;
  maxEventAttempts?: number;
  hash?: (blob: Blob) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  clock?: Clock;
}

export interface RecordingSnapshot {
  sessionId: string;
  state: EngineState;
  segmentIndex: number;
  seq: number;
  eventSeq: number;
  queueDepth: number;
  queueBytes: number;
  maxQueueChunks: number;
  maxQueueBytes: number;
  inFlight: boolean;
  pendingBytes: number;
  backpressure: boolean;
  backpressureSince: number | null;
  uploadedChunks: number;
  uploadedBytes: number;
  recordedMs: number;
  errors: EngineError[];
  lastError: EngineError | null;
  retry: { attempt: number; maxAttempts: number } | null;
  eventsQueued: number;
}
