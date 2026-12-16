import type { EventInput, EventType } from "@nsl/contracts";
import { describeError, engineFailure } from "./errors";
import { EventSender } from "./events";
import { sha256Hex } from "./hash";
import { UploadPipeline } from "./pipeline";
import {
  BoundedChunkQueue,
  DEFAULT_MAX_QUEUE_BYTES,
  DEFAULT_MAX_QUEUE_CHUNKS,
} from "./queue";
import type {
  Clock,
  EngineError,
  EngineErrorCode,
  EngineState,
  QueuedChunk,
  RecorderHandlers,
  RecorderLike,
  RecordingEngineOptions,
  RecordingSnapshot,
} from "./types";

export const DEFAULT_TIMESLICE_MS = 1000;
const MAX_STOP_WAIT_MS = 8_000;
/** Overflow slots for fragments flushed by stop(), kept outside the queue. */
const MAX_PENDING_CHUNKS = 2;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function clampTimeslice(ms: number): number {
  return Math.min(2_000, Math.max(250, Math.round(ms)));
}

function randomEventId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `evt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const defaultClock: Clock = {
  perfNow: () => performance.now(),
  wallNow: () => Date.now(),
};

/**
 * Orchestrates MediaRecorder segments, the bounded chunk queue, sequential
 * uploads and timeline events. Pure TypeScript: the recorder, clock, transport,
 * hashing and sleep function are injected, so it is unit-testable in Bun.
 *
 * Backpressure: when the bounded queue cannot accept a fragment, that fragment
 * is held in a small overflow slot (two slots at most to absorb the final
 * fragment flushed by stop()), the active recorder segment is stopped and the
 * UI must show the explicit backpressure state. Nothing is dropped silently.
 * Uploads continue, overflow fragments are admitted as soon as space exists,
 * and recording resumes automatically (half-full watermark) only while the
 * operator has not paused or finished.
 */
export class RecordingEngine {
  private readonly options: RecordingEngineOptions;
  private readonly clock: Clock;
  private readonly sessionId: string;
  private readonly container: "webm" | "mp4";
  private readonly timesliceMs: number;
  private readonly maxQueueChunks: number;
  private readonly maxQueueBytes: number;
  private readonly queue: BoundedChunkQueue;
  private readonly pipeline: UploadPipeline;
  private readonly events: EventSender;
  private readonly listeners = new Set<(snapshot: RecordingSnapshot) => void>();

  private state: EngineState = "idle";
  private desired: "recording" | "paused" | "finished" | "error" = "paused";
  private recorder: RecorderLike | null = null;
  private segmentIndex = 0;
  private segmentEpoch = 0;
  private segmentActive = false;
  private recordedMs = 0;
  private seq = 0;
  private eventSeq = 0;
  private readonly pending: QueuedChunk[] = [];
  private uploadedChunks = 0;
  private uploadedBytes = 0;
  private errors: EngineError[] = [];
  private lastError: EngineError | null = null;
  private backpressureSince: number | null = null;
  private readonly errorsAt = new Map<string, number>();
  private stopPending = false;
  private readonly stopWaiters: Array<() => void> = [];
  private started = false;
  private finished = false;
  private disposed = false;
  private finishAttempted = false;
  private finishingPromise: Promise<void> | null = null;
  private finishEvent: EventInput | null = null;
  private finishEventEnqueued = false;
  private stopFailure: EngineError | null = null;
  private resumeIntent: "recording" | "paused" | null = null;

  constructor(options: RecordingEngineOptions) {
    this.options = options;
    this.sessionId = options.sessionId;
    this.container = options.container;
    this.clock = options.clock ?? defaultClock;
    this.timesliceMs = clampTimeslice(options.timesliceMs ?? DEFAULT_TIMESLICE_MS);
    // Numbering continues after a reload so a recovered session has no gaps.
    this.seq = Math.max(0, Math.floor(options.initialChunkSeq ?? 0));
    this.eventSeq = Math.max(0, Math.floor(options.initialEventSeq ?? 0));
    this.maxQueueChunks = Math.max(1, options.maxQueueChunks ?? DEFAULT_MAX_QUEUE_CHUNKS);
    this.maxQueueBytes = Math.max(1, options.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES);
    this.queue = new BoundedChunkQueue(this.maxQueueChunks, this.maxQueueBytes);

    const hash = options.hash ?? sha256Hex;
    const sleep = options.sleep ?? defaultSleep;

    this.pipeline = new UploadPipeline({
      queue: this.queue,
      hash,
      sleep,
      maxAttempts: options.maxUploadAttempts ?? 5,
      send: (chunk, digest) =>
        options.transport.uploadChunk({
          sessionId: this.sessionId,
          seq: chunk.seq,
          sha256: digest,
          mediaMs: chunk.mediaMs,
          wallMs: chunk.wallMs,
          container: this.container,
          blob: chunk.blob,
        }),
      onChange: () => this.emit(),
      onAck: (chunk) => this.handleAck(chunk),
      onFailure: (failure) => this.handlePipelineFailure(failure),
    });

    this.events = new EventSender({
      send: (event) => options.transport.postEvent(this.sessionId, event),
      sleep,
      maxAttempts: options.maxEventAttempts ?? 5,
      onChange: () => this.emit(),
      onFailure: (failure) => this.handleEventFailure(failure, true),
    });
  }

  subscribe(listener: (snapshot: RecordingSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): RecordingSnapshot {
    return {
      sessionId: this.sessionId,
      state: this.state,
      segmentIndex: this.segmentIndex,
      seq: this.seq,
      eventSeq: this.eventSeq,
      queueDepth: this.queue.depth,
      queueBytes: this.queue.byteLength,
      maxQueueChunks: this.maxQueueChunks,
      maxQueueBytes: this.maxQueueBytes,
      inFlight: this.pipeline.busy,
      pendingBytes: this.pendingBytesTotal(),
      backpressure: this.state === "backpressured",
      backpressureSince: this.backpressureSince,
      uploadedChunks: this.uploadedChunks,
      uploadedBytes: this.uploadedBytes,
      recordedMs: Math.round(this.mediaElapsedNow()),
      errors: [...this.errors],
      lastError: this.lastError,
      retry: this.pipeline.retryState,
      eventsQueued: this.events.size,
    };
  }

  start(): void {
    if (this.started) throw new Error("Recording already started");
    if (this.disposed) throw new Error("Recording engine has been disposed");
    this.started = true;
    if (this.seq > 0) {
      // One MediaRecorder container per session: a new recorder here would
      // append another WebM document with reset timestamps to existing chunks.
      this.desired = "error";
      this.state = "error";
      this.pushError(
        engineFailure(
          "recorder",
          `This session already has ${this.seq} saved recording chunk(s); starting another MediaRecorder would append a second video container and break timing. Existing chunks are preserved; finish or recover this session, then start a new session.`,
        ),
      );
      this.emit();
      return;
    }
    this.desired = "recording";
    this.state = "recording";
    this.emit();
    this.startSegment();
    if (this.snapshot().state !== "error") this.autoEvent("start", { mediaMs: 0 });
    this.emit();
  }

  /**
   * Pause keeps the SAME MediaRecorder. Restarting it would reset container
   * timestamps, and concatenated segments make ffprobe report only the last
   * segment's duration (observed: 25.8 s reported for 61.8 s of captured
   * activity). If native pause is unavailable or fails, fail visibly instead
   * of appending a second container to the session.
   */
  pause(): void {
    if (this.state !== "recording" && this.state !== "backpressured") return;
    const now = this.clock.perfNow();
    const active = this.segmentActive ? Math.max(0, now - this.segmentEpoch) : 0;
    const mediaMs = Math.max(0, Math.round(this.recordedMs + active));
    this.desired = "paused";
    if (this.state === "recording") {
      const recorder = this.recorder;
      if (!recorder || typeof recorder.pause !== "function") {
        this.failContinuity(
          "This browser cannot pause MediaRecorder without restarting it; pausing would split the recording container. Recording stopped so captured data can be saved; finish the session.",
        );
        return;
      }
      try {
        recorder.pause();
      } catch (error) {
        this.failContinuity(
          `MediaRecorder.pause() failed: ${describeError(error)}. Recording stopped so captured data can be saved; finish the session.`,
        );
        return;
      }
      this.recordedMs += active;
      this.segmentActive = false;
    }
    this.state = "paused";
    this.autoEvent("pause", { mediaMs });
    this.emit();
  }

  resume(): void {
    if (this.state !== "paused") return;
    const recorder = this.recorder;
    if (!recorder || typeof recorder.resume !== "function" || recorder.state === "inactive") {
      this.failContinuity(
        "Cannot resume: the original MediaRecorder is no longer available; recording cannot continue in the same container. Finish the session to save captured data.",
      );
      return;
    }
    this.desired = "recording";
    this.tryFlushPending();
    if (
      this.pending.length > 0 ||
      this.queue.depth >= this.maxQueueChunks ||
      this.queue.byteLength >= this.maxQueueBytes
    ) {
      this.autoEvent("resume", { mediaMs: this.recordedMs });
      this.state = "backpressured";
      this.backpressureSince ??= this.clock.wallNow();
      this.pushError({
        code: "backpressure",
        at: this.clock.wallNow(),
        message:
          "Resumed while the upload backlog is still full. Recording continues as soon as the queue drains.",
      });
      this.emit();
      return;
    }
    try {
      recorder.resume();
    } catch (error) {
      this.failContinuity(
        `MediaRecorder.resume() failed: ${describeError(error)}. Recording cannot continue in the same container; finish the session to save captured data.`,
      );
      return;
    }
    this.segmentEpoch = this.clock.perfNow();
    this.segmentActive = true;
    this.state = "recording";
    this.autoEvent("resume", { mediaMs: this.recordedMs });
    this.emit();
  }

  recordEvent(
    type: EventType,
    extra?: { labelOrdinal?: number; repetitionIndex?: number; payload?: unknown },
  ): void {
    if (this.disposed || this.finished || this.state === "error" || this.state === "finishing") return;
    this.autoEvent(type, extra);
    this.emit();
  }

  /**
   * Stops the recorder, drains the bounded queue and events, then appends the
   * finish event. Rejects if durable delivery cannot be completed.
   */
  finish(): Promise<void> {
    if (this.finished) return Promise.resolve();
    if (this.finishingPromise) return this.finishingPromise;

    this.finishAttempted = true;
    this.desired = "finished";
    this.stopSegment();
    if (!this.finishEvent) {
      // Sample once, after stopSegment has frozen the active capture time, and
      // reuse this exact event on retries so sequence numbers stay contiguous.
      this.finishEvent = this.makeEvent("finish", { mediaMs: this.recordedMs });
    }
    this.state = "finishing";
    this.emit();

    this.finishingPromise = (async () => {
      await this.waitForStop();
      await this.drainAll();
      await this.events.flush();
      if (!this.finishEventEnqueued) {
        const event = this.finishEvent;
        if (!event) throw engineFailure("internal", "finish event was not prepared");
        if (!this.events.enqueue(event)) {
          throw engineFailure("event", `Event queue overflow (${this.events.capacity} events).`);
        }
        this.finishEventEnqueued = true;
      }
      await this.events.flush();
      this.finished = true;
      this.state = "finished";
      this.emit();
    })()
      .catch((error: unknown) => {
        const failure =
          this.pipeline.currentFailure ??
          this.events.currentFailure ??
          (isEngineErrorObject(error) ? error : engineFailure("internal", error));
        this.state = "error";
        this.desired = "error";
        this.pushError(failure);
        this.emit();
        throw failure;
      })
      .finally(() => {
        this.finishingPromise = null;
      });

    return this.finishingPromise;
  }

  /** Retries uploads/events after a visible failure, without dropping the head chunk. */
  retryUploads(): Promise<void> {
    if (this.state !== "error") return Promise.resolve();
    this.pipeline.reset();
    this.events.reset();
    this.lastError = null;
    this.pipeline.kick();
    this.events.kick();
    if (this.finishAttempted) {
      // Re-run the cached finish flow; it reuses the one finish event.
      this.desired = "finished";
      this.state = "finishing";
      this.emit();
      return this.finish();
    }
    const intent = this.resumeIntent;
    this.resumeIntent = null;
    if (intent === null) {
      this.desired = "error";
      this.state = "error";
      this.pushError(
        engineFailure(
          "recorder",
          "Uploads resumed, but recording cannot continue because the previous failure could not preserve the recording stream. Finish the session to save captured data.",
        ),
      );
      this.emit();
      return Promise.resolve();
    }
    if (intent === "paused") {
      this.desired = "paused";
      this.state = "paused";
      this.emit();
      return Promise.resolve();
    }
    const recorder = this.recorder;
    if (!recorder || typeof recorder.resume !== "function" || recorder.state !== "paused") {
      this.desired = "error";
      this.state = "error";
      this.pushError(
        engineFailure(
          "recorder",
          "Uploads resumed, but recording cannot continue because the original MediaRecorder is not paused and available. Finish the session to save captured data.",
        ),
      );
      this.emit();
      return Promise.resolve();
    }
    this.desired = "recording";
    this.tryFlushPending();
    if (
      this.pending.length > 0 ||
      this.queue.depth >= this.maxQueueChunks ||
      this.queue.byteLength >= this.maxQueueBytes
    ) {
      this.state = "backpressured";
      this.backpressureSince ??= this.clock.wallNow();
      this.pushError({
        code: "backpressure",
        at: this.clock.wallNow(),
        message: "Uploads resumed, but the backlog is still full. Recording continues as soon as the queue drains.",
      });
      this.emit();
      return Promise.resolve();
    }
    try {
      recorder.resume();
    } catch (error) {
      this.desired = "error";
      this.state = "error";
      this.pushError(
        engineFailure("recorder", `MediaRecorder.resume() failed after upload retry: ${describeError(error)}`),
      );
      this.stopSegment();
      this.emit();
      return Promise.resolve();
    }
    this.segmentEpoch = this.clock.perfNow();
    this.segmentActive = true;
    this.state = "recording";
    this.emit();
    return Promise.resolve();
  }

  /** Releases the recorder and listeners; in-flight uploads are left to settle. */
  dispose(): void {
    this.disposed = true;
    this.stopSegment();
    this.listeners.clear();
  }

  private startSegment(): void {
    if (this.disposed || this.finished) return;
    this.segmentIndex += 1;
    const segmentIndex = this.segmentIndex;
    this.segmentEpoch = this.clock.perfNow();
    this.segmentActive = true;
    this.state = this.desired === "recording" ? "recording" : this.state;

    let created: RecorderLike | null = null;
    const handlers: RecorderHandlers = {
      onData: (blob) => this.handleData(blob, segmentIndex),
      onError: (error) =>
        this.fail("recorder", `MediaRecorder failed in segment ${segmentIndex}: ${describeError(error)}`),
      onStop: () => {
        if (created && this.recorder === created) this.recorder = null;
        this.resolveStopWaiters();
      },
    };

    try {
      const recorder = this.options.recorderFactory(this.options.mimeType, handlers);
      created = recorder;
      this.recorder = recorder;
      recorder.start(this.timesliceMs);
      this.emit();
    } catch (error) {
      this.recorder = null;
      this.segmentActive = false;
      this.fail("recorder", `Could not start MediaRecorder: ${describeError(error)}`);
    }
  }

  private stopSegment(): void {
    if (this.segmentActive) {
      this.recordedMs += Math.max(0, this.clock.perfNow() - this.segmentEpoch);
      this.segmentActive = false;
    }
    const recorder = this.recorder;
    if (!recorder) return;
    if (this.stopPending) return;
    if (recorder.state === "inactive") return;
    this.stopPending = true;
    this.stopFailure = null;
    try {
      recorder.stop();
    } catch (error) {
      this.stopPending = false;
      this.stopFailure = engineFailure("recorder", `MediaRecorder.stop() failed: ${describeError(error)}`);
      this.pushError(this.stopFailure);
    }
  }

  private handleData(blob: Blob, segmentIndex: number): void {
    if (this.disposed || this.finished) return;
    const bytes = blob.size;
    if (bytes <= 0) return;
    if (bytes > this.maxQueueBytes) {
      this.fail(
        "upload",
        `A ${bytes}-byte fragment exceeds the ${this.maxQueueBytes}-byte queue limit; it cannot be queued safely.`,
      );
      return;
    }

    const elapsed =
      segmentIndex === this.segmentIndex && this.segmentActive
        ? Math.max(0, this.clock.perfNow() - this.segmentEpoch)
        : 0;
    const chunk: QueuedChunk = {
      seq: ++this.seq,
      bytes,
      blob,
      mediaMs: Math.max(0, Math.round(this.recordedMs + elapsed)),
      wallMs: this.clock.wallNow(),
    };

    if (this.queue.tryPush(chunk)) {
      this.pipeline.kick();
      this.emit();
      return;
    }

    if (this.pending.length >= MAX_PENDING_CHUNKS) {
      this.fail(
        "internal",
        `The recorder produced more than ${MAX_PENDING_CHUNKS} fragments while the upload queue was full.`,
      );
      return;
    }

    // Hold the fragment outside the queue and pause the same recorder so the
    // UI shows explicit backpressure without creating a second container.
    // At most two fragments are retained while stopped/paused; nothing is
    // dropped silently and total buffered bytes stay bounded.
    this.pending.push(chunk);
    if (this.state === "recording") this.enterBackpressure();
    else this.emit();
  }

  private enterBackpressure(): void {
    if (this.state !== "recording") {
      this.emit();
      return;
    }
    const recorder = this.recorder;
    if (!recorder || typeof recorder.pause !== "function") {
      this.failContinuity(
        "Upload backlog is full and this browser cannot pause MediaRecorder without restarting it; recording cannot continue as one container. Recording stopped so captured data can be saved; finish the session.",
      );
      return;
    }
    const now = this.clock.perfNow();
    const elapsed = Math.max(0, now - this.segmentEpoch);
    this.state = "backpressured";
    this.backpressureSince = this.clock.wallNow();
    try {
      recorder.pause();
    } catch (error) {
      this.state = "recording";
      this.backpressureSince = null;
      this.failContinuity(
        `Upload backlog is full and MediaRecorder.pause() failed: ${describeError(error)}. Recording stopped so captured data can be saved; finish the session.`,
      );
      return;
    }
    this.recordedMs += elapsed;
    this.segmentActive = false;
    this.pushError({
      code: "backpressure",
      at: this.backpressureSince,
      message: `Upload backlog is full (${this.queue.depth}/${this.maxQueueChunks} chunks, ${this.queue.byteLength}/${this.maxQueueBytes} bytes). Recording is paused so no fragment is dropped; it resumes when uploads catch up.`,
    });
    this.emit();
  }

  private handleAck(chunk: QueuedChunk): void {
    this.uploadedChunks += 1;
    this.uploadedBytes += chunk.bytes;
    this.tryFlushPending();
    this.maybeAutoResume();
    this.emit();
  }

  private tryFlushPending(): boolean {
    let flushed = false;
    while (this.pending.length > 0) {
      const next = this.pending[0];
      if (!next) break;
      if (next.bytes > this.maxQueueBytes) {
        this.fail(
          "upload",
          `The pending ${next.bytes}-byte fragment exceeds the ${this.maxQueueBytes}-byte queue limit.`,
        );
        return false;
      }
      if (!this.queue.tryPush(next)) break;
      this.pending.shift();
      flushed = true;
    }
    if (flushed) this.pipeline.kick();
    return this.pending.length === 0;
  }

  private pendingBytesTotal(): number {
    let total = 0;
    for (const chunk of this.pending) total += chunk.bytes;
    return total;
  }

  private maybeAutoResume(): void {
    if (this.state !== "backpressured" || this.desired !== "recording" || this.pending.length > 0) return;
    const lowChunks = Math.max(1, Math.floor(this.maxQueueChunks / 2));
    const lowBytes = Math.floor(this.maxQueueBytes / 2);
    if (this.queue.depth > lowChunks || this.queue.byteLength > lowBytes) return;
    const recorder = this.recorder;
    if (!recorder || typeof recorder.resume !== "function" || recorder.state === "inactive") {
      this.failContinuity(
        "Cannot resume after backpressure: the original MediaRecorder is no longer available; recording cannot continue in the same container. Finish the session to save captured data.",
      );
      return;
    }
    try {
      recorder.resume();
    } catch (error) {
      this.failContinuity(
        `MediaRecorder.resume() after backpressure failed: ${describeError(error)}. Recording stopped so captured data can be saved; finish the session.`,
      );
      return;
    }
    this.segmentEpoch = this.clock.perfNow();
    this.segmentActive = true;
    this.state = "recording";
    this.backpressureSince = null;
    this.emit();
  }

  private noteFailureResumeIntent(resumable: boolean): void {
    if (!resumable) {
      this.resumeIntent = null;
      return;
    }
    // Overlapping pipeline/event failures must not replace the intent captured
    // by the first failure (for example a user pause).
    if (this.state !== "error") {
      this.resumeIntent = this.desired === "paused" ? "paused" : "recording";
    }
  }

  private handlePipelineFailure(failure: EngineError): void {
    if (this.state !== "finished") {
      this.noteFailureResumeIntent(true);
      this.state = "error";
      this.desired = "error";
      this.suspendRecorderForFailure();
    }
    this.pushError(failure);
    this.emit();
  }

  private suspendRecorderForFailure(): void {
    if (!this.segmentActive) return;
    const recorder = this.recorder;
    if (!recorder) return;
    if (typeof recorder.pause === "function") {
      const now = this.clock.perfNow();
      const elapsed = Math.max(0, now - this.segmentEpoch);
      try {
        recorder.pause();
      } catch (error) {
        this.pushError(
          engineFailure("recorder", `MediaRecorder.pause() failed after an upload error: ${describeError(error)}`),
        );
        this.stopSegment();
        return;
      }
      this.recordedMs += elapsed;
      this.segmentActive = false;
      return;
    }
    this.pushError(
      engineFailure(
        "recorder",
        "Upload failed and this browser cannot pause MediaRecorder without restarting it; recording cannot continue in the same container. Finish the session to save captured data.",
      ),
    );
    this.stopSegment();
  }

  private handleEventFailure(failure: EngineError, resumable: boolean): void {
    if (this.state !== "finished") {
      this.noteFailureResumeIntent(resumable);
      this.state = "error";
      this.desired = "error";
      this.suspendRecorderForFailure();
    }
    this.pushError(failure);
    this.emit();
  }

  private failContinuity(message: string): void {
    this.resumeIntent = null;
    this.pushError(engineFailure("recorder", message));
    this.desired = "error";
    this.state = "error";
    this.stopSegment();
    this.emit();
  }

  private fail(code: EngineErrorCode, message: string): void {
    this.resumeIntent = null;
    this.pushError(engineFailure(code, message));
    this.desired = "error";
    this.state = "error";
    this.stopSegment();
    this.emit();
  }

  private pushError(error: EngineError): void {
    const key = `${error.code}:${error.message}`;
    const lastAt = this.errorsAt.get(key);
    if (lastAt !== undefined && error.at - lastAt < 2_000) {
      this.lastError = error;
      return;
    }
    this.errorsAt.set(key, error.at);
    this.errors.push(error);
    if (this.errors.length > 20) this.errors.splice(0, this.errors.length - 20);
    this.lastError = error;
  }

  private makeEvent(
    type: EventType,
    extra?: {
      mediaMs?: number;
      wallMs?: number;
      labelOrdinal?: number;
      repetitionIndex?: number;
      payload?: unknown;
    },
  ): EventInput {
    const event: EventInput = {
      seq: ++this.eventSeq,
      clientEventId: randomEventId(),
      type,
      wallMs: extra?.wallMs ?? this.clock.wallNow(),
      mediaMs: Math.max(0, Math.round(extra?.mediaMs ?? this.mediaElapsedNow())),
    };
    if (extra?.labelOrdinal !== undefined) event.labelOrdinal = extra.labelOrdinal;
    if (extra?.repetitionIndex !== undefined) event.repetitionIndex = extra.repetitionIndex;
    const payload = extra?.payload;
    const merged: Record<string, unknown> = { segmentIndex: this.segmentIndex };
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      Object.assign(merged, payload as Record<string, unknown>);
      merged["segmentIndex"] = this.segmentIndex;
    } else if (payload !== undefined) {
      merged["value"] = payload;
    }
    event.payload = merged;
    return event;
  }

  private autoEvent(
    type: EventType,
    extra?: {
      mediaMs?: number;
      wallMs?: number;
      labelOrdinal?: number;
      repetitionIndex?: number;
      payload?: unknown;
    },
  ): void {
    if (this.events.full) {
      // Do not allocate the sequence number for the rejected event; otherwise
      // the next durable event would leave an unfillable gap on the server.
      this.handleEventFailure(
        engineFailure("event", `Event queue overflow (${this.events.capacity} events).`),
        false,
      );
      this.emit();
      return;
    }
    const event = this.makeEvent(type, extra);
    if (!this.events.enqueue(event)) {
      if (event.seq === this.eventSeq) this.eventSeq -= 1;
    }
    this.emit();
  }

  private async drainAll(): Promise<void> {
    for (let guard = 0; guard < 100_000; guard += 1) {
      const failure = this.pipeline.currentFailure;
      if (failure) throw new Error(failure.message);
      if (this.pending.length === 0 && this.queue.depth === 0 && !this.pipeline.busy) return;

      if (this.pending.length > 0 && this.queue.depth === 0) {
        if (this.tryFlushPending()) continue;
        const next = this.pending[0];
        throw new Error(`Cannot queue the pending ${next?.bytes ?? 0}-byte fragment.`);
      }

      this.pipeline.kick();
      await this.pipeline.waitForIdle();
    }
    throw new Error("Recording drain did not converge.");
  }

  private async waitForStop(): Promise<void> {
    if (this.stopFailure) throw this.stopFailure;
    if (!this.stopPending) return;
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const waiter = () => {
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        const index = this.stopWaiters.indexOf(waiter);
        if (index >= 0) this.stopWaiters.splice(index, 1);
        // Keep stopPending and the recorder reference: a late onstop can still
        // deliver the final fragment, and another attempt must not silently pass.
        const failure = engineFailure(
          "timeout",
          "MediaRecorder did not report stop within 8 seconds; the final fragment may be missing.",
        );
        this.pushError(failure);
        reject(failure);
      }, MAX_STOP_WAIT_MS);
      this.stopWaiters.push(waiter);
    });
  }

  private resolveStopWaiters(): void {
    this.stopPending = false;
    this.stopFailure = null;
    const waiters = this.stopWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private mediaElapsedNow(): number {
    if (!this.segmentActive) return this.recordedMs;
    return this.recordedMs + Math.max(0, this.clock.perfNow() - this.segmentEpoch);
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }
}

function isEngineErrorObject(value: unknown): value is EngineError {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { code?: unknown }).code === "string" &&
    typeof (value as { message?: unknown }).message === "string"
  );
}
