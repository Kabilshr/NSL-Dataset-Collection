import type { ChunkAck, EventInput } from "@nsl/contracts";
import { describe, expect, it, jest } from "bun:test";
import { RecordingEngine } from "./engine";
import { sha256Hex } from "./hash";
import type {
  Clock,
  RecorderFactory,
  RecorderHandlers,
  RecorderLike,
  RecordingTransport,
  UploadChunkInput,
} from "./types";

class FakeRecorder implements RecorderLike {
  readonly handlers: RecorderHandlers;
  readonly mimeType: string;
  state: "inactive" | "recording" | "paused" = "inactive";
  startedTimeslice: number | null = null;
  stopped = false;
  stopCalls = 0;
  finalBytes: number[] | null = null;
  stopThrows: Error | null = null;
  manualStop = false;
  pendingManualStop = false;

  constructor(mimeType: string, handlers: RecorderHandlers) {
    this.mimeType = mimeType;
    this.handlers = handlers;
  }

  start(timesliceMs: number): void {
    this.state = "recording";
    this.startedTimeslice = timesliceMs;
  }

  stop(): void {
    this.stopCalls += 1;
    if (this.stopThrows) throw this.stopThrows;
    if (this.state === "inactive") return;
    this.state = "inactive";
    this.stopped = true;
    if (this.manualStop) {
      this.pendingManualStop = true;
      return;
    }
    if (this.finalBytes) this.emit(this.finalBytes);
    this.handlers.onStop();
  }

  completeStop(): void {
    if (!this.pendingManualStop) return;
    this.pendingManualStop = false;
    if (this.finalBytes) this.emit(this.finalBytes);
    this.handlers.onStop();
  }

  emit(bytes: number[]): void {
    this.handlers.onData(new Blob([Uint8Array.from(bytes)]));
  }
}

class PauseFakeRecorder extends FakeRecorder {
  pauseCalls = 0;
  resumeCalls = 0;
  failResume = false;

  pause(): void {
    if (this.state !== "recording") throw new Error(`cannot pause from ${this.state}`);
    this.pauseCalls += 1;
    this.state = "paused";
  }

  resume(): void {
    if (this.failResume) throw new Error("native resume failed");
    if (this.state !== "paused") throw new Error(`cannot resume from ${this.state}`);
    this.resumeCalls += 1;
    this.state = "recording";
  }
}

function recorderHarness(options: { pauseable?: boolean } = {}) {
  const pauseable = options.pauseable ?? true;
  const recorders: FakeRecorder[] = [];
  const factory: RecorderFactory = (mimeType, handlers) => {
    const recorder = pauseable ? new PauseFakeRecorder(mimeType, handlers) : new FakeRecorder(mimeType, handlers);
    recorders.push(recorder);
    return recorder;
  };
  return { recorders, factory };
}

function pauseRecorder(recorders: FakeRecorder[], index = 0): PauseFakeRecorder {
  const recorder = recorders[index];
  if (!(recorder instanceof PauseFakeRecorder)) throw new Error("expected a pause-capable fake recorder");
  return recorder;
}

function clockHarness(wallStart = 1_700_000_000_000): {
  clock: Clock;
  advance(ms: number): void;
} {
  let perf = 0;
  return {
    clock: {
      perfNow: () => perf,
      wallNow: () => wallStart + perf,
    },
    advance(ms: number) {
      perf += ms;
    },
  };
}

function ackFor(input: UploadChunkInput): ChunkAck {
  return {
    seq: input.seq,
    sha256: input.sha256,
    bytes: input.blob.size,
    durable: true,
    storedAtMs: 1_700_000_000_000,
  };
}

function transportHarness(handler?: (input: UploadChunkInput) => Promise<ChunkAck>) {
  const uploads: UploadChunkInput[] = [];
  const events: EventInput[] = [];
  const log: string[] = [];
  const transport: RecordingTransport = {
    uploadChunk: async (input) => {
      uploads.push(input);
      const ack = handler ? await handler(input) : ackFor(input);
      log.push(`chunk:${input.seq}`);
      return ack;
    },
    postEvent: async (_sessionId, event) => {
      events.push(event);
      log.push(`event:${event.type}`);
      return { ...event, serverReceivedMs: 1 };
    },
  };
  return { uploads, events, log, transport };
}

async function until(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition was not met in time");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

describe("RecordingEngine", () => {
  it("uploads 1000 ms fragments in order with seq, SHA-256 and monotonic media time", async () => {
    const { clock, advance } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const { uploads, events, log, transport } = transportHarness();

    const engine = new RecordingEngine({
      sessionId: "s-1",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport,
      clock,
    });

    engine.start();
    const recorder = recorders[0];
    expect(recorder?.startedTimeslice).toBe(1000);

    advance(1000);
    recorder?.emit([1, 2, 3]);
    advance(1000);
    recorder?.emit([4, 5]);
    await engine.finish();

    expect(uploads.map((item) => item.seq)).toEqual([1, 2]);
    expect(uploads.map((item) => item.mediaMs)).toEqual([1000, 2000]);
    expect(uploads[0]?.sha256).toBe(await sha256Hex(new Blob([Uint8Array.from([1, 2, 3])])));
    expect(uploads[1]?.sha256).toBe(await sha256Hex(new Blob([Uint8Array.from([4, 5])])));
    expect(events.map((event) => event.type)).toEqual(["start", "finish"]);
    expect(log.indexOf("event:finish")).toBeGreaterThan(log.lastIndexOf("chunk:2"));
    expect(engine.snapshot().state).toBe("finished");
    expect(engine.snapshot().uploadedChunks).toBe(2);
  });

  it("retries with exponential backoff without breaking order", async () => {
    const { clock } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const delays: number[] = [];
    let firstChunkAttempts = 0;
    const { uploads, transport } = transportHarness(async (input) => {
      if (input.seq === 1 && firstChunkAttempts < 2) {
        firstChunkAttempts += 1;
        throw new TypeError("connection reset");
      }
      return ackFor(input);
    });

    const engine = new RecordingEngine({
      sessionId: "s-retry",
      mimeType: "video/webm;codecs=vp8",
      container: "webm",
      recorderFactory: factory,
      transport,
      clock,
      maxUploadAttempts: 4,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    engine.start();
    recorders[0]?.emit([1]);
    recorders[0]?.emit([2]);
    await engine.finish();

    expect(uploads.map((item) => item.seq)).toEqual([1, 1, 1, 2]);
    expect(delays).toEqual([250, 500]);
    expect(engine.snapshot().uploadedChunks).toBe(2);
  });

  it("pauses and resumes the same recorder under backpressure without creating a new segment", async () => {
    const { clock, advance } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const { uploads, transport } = transportHarness();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const gatedTransport: RecordingTransport = {
      uploadChunk: async (input) => {
        await gate;
        return transport.uploadChunk(input);
      },
      postEvent: transport.postEvent,
    };

    const engine = new RecordingEngine({
      sessionId: "s-bp",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport: gatedTransport,
      clock,
      maxQueueChunks: 2,
      maxQueueBytes: 1024 * 1024,
    });

    engine.start();
    const first = pauseRecorder(recorders);
    advance(1000);
    first.emit([1]);
    advance(1000);
    first.emit([2]);
    advance(1000);
    first.emit([3]);

    const backpressured = engine.snapshot();
    expect(backpressured.state).toBe("backpressured");
    expect(backpressured.backpressure).toBe(true);
    expect(backpressured.queueDepth).toBe(2);
    expect(backpressured.pendingBytes).toBe(1);
    expect(backpressured.seq).toBe(3);
    expect(backpressured.recordedMs).toBe(3000);
    expect(backpressured.segmentIndex).toBe(1);
    expect(recorders).toHaveLength(1);
    expect(first.pauseCalls).toBe(1);
    expect(first.resumeCalls).toBe(0);
    expect(first.state).toBe("paused");
    expect(first.stopped).toBe(false);
    expect(backpressured.errors.some((error) => error.code === "backpressure")).toBe(true);

    advance(5000);
    expect(engine.snapshot().recordedMs).toBe(3000);

    release();
    await until(() => uploads.length === 3);
    await until(
      () => engine.snapshot().state === "recording" && engine.snapshot().segmentIndex === 1 && first.resumeCalls === 1,
    );

    advance(1000);
    first.emit([4]);
    await engine.finish();
    expect(uploads.map((item) => item.seq)).toEqual([1, 2, 3, 4]);
    expect(uploads.map((item) => item.mediaMs)).toEqual([1000, 2000, 3000, 4000]);
    expect(recorders).toHaveLength(1);
    expect(engine.snapshot().state).toBe("finished");
    expect(engine.snapshot().segmentIndex).toBe(1);
    expect(engine.snapshot().pendingBytes).toBe(0);
    expect(first.stopped).toBe(true);
  });

  it("retains bounded pending fragments while suspended by backpressure without dropping", async () => {
    const { clock } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const { uploads, transport } = transportHarness();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gatedTransport: RecordingTransport = {
      uploadChunk: async (input) => {
        await gate;
        return transport.uploadChunk(input);
      },
      postEvent: transport.postEvent,
    };

    const engine = new RecordingEngine({
      sessionId: "s-final-flush",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport: gatedTransport,
      clock,
      maxQueueChunks: 1,
      maxQueueBytes: 1024 * 1024,
    });

    engine.start();
    const first = recorders[0];
    first?.emit([1]);
    first?.emit([2]);
    // A browser may still deliver one fragment queued before pause takes effect.
    first?.emit([3]);

    const snapshot = engine.snapshot();
    expect(snapshot.state).toBe("backpressured");
    expect(snapshot.queueDepth).toBe(1);
    expect(snapshot.pendingBytes).toBe(2);
    expect(snapshot.errors.some((error) => error.code === "internal")).toBe(false);

    release();
    await until(() => uploads.length === 3);
    await engine.finish();
    expect(uploads.map((item) => item.seq)).toEqual([1, 2, 3]);
    expect(recorders).toHaveLength(1);
    expect(engine.snapshot().state).toBe("finished");
  });

  it("pauses and resumes the same recorder with a continuous active clock excluding paused time", async () => {
    const { clock, advance } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const { uploads, events, transport } = transportHarness();

    const engine = new RecordingEngine({
      sessionId: "s-pause",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport,
      clock,
    });

    engine.start();
    const recorder = pauseRecorder(recorders);
    advance(1000);
    recorder.emit([1]);
    advance(500);
    engine.pause();
    expect(engine.snapshot().state).toBe("paused");
    expect(engine.snapshot().recordedMs).toBe(1500);
    expect(engine.snapshot().segmentIndex).toBe(1);
    expect(recorders).toHaveLength(1);
    expect(recorder.pauseCalls).toBe(1);
    expect(recorder.stopped).toBe(false);
    expect(recorder.state).toBe("paused");

    advance(5000);
    expect(engine.snapshot().recordedMs).toBe(1500);

    engine.resume();
    expect(engine.snapshot().state).toBe("recording");
    expect(engine.snapshot().segmentIndex).toBe(1);
    expect(recorders).toHaveLength(1);
    expect(recorder.resumeCalls).toBe(1);
    expect(recorder.state).toBe("recording");

    advance(1000);
    recorder.emit([2]);
    await engine.finish();

    expect(uploads.map((item) => item.seq)).toEqual([1, 2]);
    expect(uploads.map((item) => item.mediaMs)).toEqual([1000, 2500]);
    expect(events.map((event) => [event.type, event.mediaMs])).toEqual([
      ["start", 0],
      ["pause", 1500],
      ["resume", 1500],
      ["finish", 2500],
    ]);
    expect(
      events.every((event) => (event.payload as { segmentIndex?: number } | undefined)?.segmentIndex === 1),
    ).toBe(true);
    expect(recorders).toHaveLength(1);
    expect(recorder.stopped).toBe(true);
  });

  it("supports finishing while paused, flushing the final fragment and excluding paused wall time", async () => {
    const { clock, advance } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const { uploads, events, transport } = transportHarness();

    const engine = new RecordingEngine({
      sessionId: "s-finish-paused",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport,
      clock,
    });

    engine.start();
    const recorder = pauseRecorder(recorders);
    recorder.finalBytes = [9];
    advance(1200);
    recorder.emit([1]);
    advance(300);
    engine.pause();
    advance(10000);
    expect(engine.snapshot().recordedMs).toBe(1500);

    await engine.finish();
    expect(recorder.stopped).toBe(true);
    expect(recorders).toHaveLength(1);
    expect(engine.snapshot().state).toBe("finished");
    expect(engine.snapshot().segmentIndex).toBe(1);
    expect(uploads.map((item) => item.seq)).toEqual([1, 2]);
    expect(uploads.map((item) => item.mediaMs)).toEqual([1200, 1500]);
    expect(events.map((event) => [event.type, event.mediaMs])).toEqual([
      ["start", 0],
      ["pause", 1500],
      ["finish", 1500],
    ]);
    expect(events[2]?.wallMs).toBe(1_700_000_000_000 + 11_500);
  });

  it("fails visibly without restarting when MediaRecorder cannot pause", async () => {
    const { clock, advance } = clockHarness();
    const { recorders, factory } = recorderHarness({ pauseable: false });
    const { uploads, events, transport } = transportHarness();

    const engine = new RecordingEngine({
      sessionId: "s-no-pause",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport,
      clock,
    });

    engine.start();
    const recorder = recorders[0]!;
    recorder.finalBytes = [2];
    advance(1000);
    recorder.emit([1]);
    advance(500);
    engine.pause();

    const failed = engine.snapshot();
    expect(failed.state).toBe("error");
    expect(failed.segmentIndex).toBe(1);
    expect(failed.errors.some((error) => error.code === "recorder")).toBe(true);
    expect(failed.lastError?.message).toMatch(/pause/i);
    expect(recorder.stopped).toBe(true);
    expect(recorder.stopCalls).toBe(1);
    expect(recorders).toHaveLength(1);

    await engine.finish();
    expect(engine.snapshot().state).toBe("finished");
    expect(recorders).toHaveLength(1);
    expect(uploads.map((item) => item.seq)).toEqual([1, 2]);
    expect(uploads.map((item) => item.mediaMs)).toEqual([1000, 1500]);
    expect(events.map((event) => event.type)).toEqual(["start", "finish"]);
  });

  it("fails visibly without restarting when resume is rejected", async () => {
    const { clock, advance } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const { uploads, events, transport } = transportHarness();

    const engine = new RecordingEngine({
      sessionId: "s-resume-fails",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport,
      clock,
    });

    engine.start();
    const recorder = pauseRecorder(recorders);
    recorder.finalBytes = [2];
    advance(1000);
    recorder.emit([1]);
    advance(500);
    engine.pause();
    advance(500);
    recorder.failResume = true;
    engine.resume();

    const failed = engine.snapshot();
    expect(failed.state).toBe("error");
    expect(failed.segmentIndex).toBe(1);
    expect(failed.errors.some((error) => error.code === "recorder")).toBe(true);
    expect(failed.lastError?.message).toMatch(/resume/i);
    expect(recorder.stopped).toBe(true);
    expect(recorders).toHaveLength(1);

    await engine.finish();
    expect(engine.snapshot().state).toBe("finished");
    expect(recorders).toHaveLength(1);
    expect(uploads.map((item) => item.mediaMs)).toEqual([1000, 1500]);
    expect(events.map((event) => event.type)).toEqual(["start", "pause", "finish"]);
  });

  it("fails visibly instead of restarting when backpressure cannot pause the recorder", async () => {
    const { clock, advance } = clockHarness();
    const { recorders, factory } = recorderHarness({ pauseable: false });
    const { uploads, events, transport } = transportHarness();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gatedTransport: RecordingTransport = {
      uploadChunk: async (input) => {
        await gate;
        return transport.uploadChunk(input);
      },
      postEvent: transport.postEvent,
    };

    const engine = new RecordingEngine({
      sessionId: "s-bp-no-pause",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport: gatedTransport,
      clock,
      maxQueueChunks: 1,
      maxQueueBytes: 1024 * 1024,
    });

    engine.start();
    const recorder = recorders[0]!;
    recorder.finalBytes = [9];
    advance(1000);
    recorder.emit([1]);
    advance(1000);
    recorder.emit([2]);

    const failed = engine.snapshot();
    expect(failed.state).toBe("error");
    expect(failed.segmentIndex).toBe(1);
    expect(failed.errors.some((error) => error.code === "recorder")).toBe(true);
    expect(failed.lastError?.message).toMatch(/backlog|pause|continu/i);
    expect(recorder.stopped).toBe(true);
    expect(recorders).toHaveLength(1);
    expect(failed.pendingBytes).toBe(2);

    release();
    await until(() => uploads.length === 3);
    await engine.finish();
    expect(engine.snapshot().state).toBe("finished");
    expect(recorders).toHaveLength(1);
    expect(uploads.map((item) => item.seq)).toEqual([1, 2, 3]);
    expect(uploads.map((item) => item.mediaMs)).toEqual([1000, 2000, 2000]);
    expect(events.map((event) => event.type)).toEqual(["start", "finish"]);
  });

  it("retries uploads and resumes the same recorder after an upload failure without restarting", async () => {
    const { clock, advance } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const { uploads, events, transport } = transportHarness();
    let failFirst = true;
    const flakyTransport: RecordingTransport = {
      uploadChunk: async (input) => {
        if (input.seq === 1 && failFirst) {
          throw Object.assign(new Error("storage conflict"), { retryable: false, status: 409 });
        }
        return transport.uploadChunk(input);
      },
      postEvent: transport.postEvent,
    };

    const engine = new RecordingEngine({
      sessionId: "s-retry",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport: flakyTransport,
      clock,
    });

    engine.start();
    const recorder = pauseRecorder(recorders);
    recorder.finalBytes = [9];
    advance(1000);
    recorder.emit([1]);
    await until(() => engine.snapshot().state === "error");
    expect(engine.snapshot().errors.some((error) => error.code === "upload")).toBe(true);
    expect(engine.snapshot().recordedMs).toBe(1000);
    expect(engine.snapshot().segmentIndex).toBe(1);
    expect(recorder.state).toBe("paused");
    expect(recorder.pauseCalls).toBe(1);
    expect(recorders).toHaveLength(1);

    advance(5000);
    expect(engine.snapshot().recordedMs).toBe(1000);

    failFirst = false;
    engine.retryUploads();
    expect(engine.snapshot().state).toBe("recording");
    expect(engine.snapshot().segmentIndex).toBe(1);
    expect(recorders).toHaveLength(1);
    expect(recorder.resumeCalls).toBe(1);
    expect(recorder.state).toBe("recording");

    advance(1000);
    recorder.emit([2]);
    await engine.finish();
    expect(engine.snapshot().state).toBe("finished");
    expect(recorders).toHaveLength(1);
    expect(uploads.map((item) => item.seq)).toEqual([1, 2, 3]);
    expect(uploads.map((item) => item.mediaMs)).toEqual([1000, 2000, 2000]);
    expect(events.map((event) => event.type)).toEqual(["start", "finish"]);
  });

  it("does not restart after upload failure when the recorder cannot pause", async () => {
    const { clock, advance } = clockHarness();
    const { recorders, factory } = recorderHarness({ pauseable: false });
    const { uploads, events, transport } = transportHarness();
    let failFirst = true;
    const flakyTransport: RecordingTransport = {
      uploadChunk: async (input) => {
        if (input.seq === 1 && failFirst) {
          throw Object.assign(new Error("storage conflict"), { retryable: false, status: 409 });
        }
        return transport.uploadChunk(input);
      },
      postEvent: transport.postEvent,
    };

    const engine = new RecordingEngine({
      sessionId: "s-retry-no-pause",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport: flakyTransport,
      clock,
    });

    engine.start();
    const recorder = recorders[0]!;
    recorder.finalBytes = [9];
    advance(1000);
    recorder.emit([1]);
    await until(() => engine.snapshot().state === "error");
    expect(recorder.stopped).toBe(true);
    expect(engine.snapshot().segmentIndex).toBe(1);
    expect(recorders).toHaveLength(1);

    advance(5000);
    failFirst = false;
    engine.retryUploads();
    expect(engine.snapshot().state).toBe("error");
    expect(engine.snapshot().errors.some((error) => error.code === "recorder")).toBe(true);
    expect(engine.snapshot().segmentIndex).toBe(1);
    expect(recorders).toHaveLength(1);
    expect(recorder.stopped).toBe(true);

    await until(() => uploads.length === 2);
    await engine.finish();
    expect(engine.snapshot().state).toBe("finished");
    expect(recorders).toHaveLength(1);
    expect(uploads.map((item) => item.seq)).toEqual([1, 2]);
    expect(events.map((event) => event.type)).toEqual(["start", "finish"]);
  });

  it("refuses to start a fresh recorder over a session that already has saved chunks", async () => {
    const { clock } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const { uploads, events, transport } = transportHarness();

    const engine = new RecordingEngine({
      sessionId: "s-reload",
      initialChunkSeq: 12,
      initialEventSeq: 7,
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport,
      clock,
    });

    engine.start();
    expect(recorders).toHaveLength(0);
    expect(engine.snapshot().state).toBe("error");
    expect(engine.snapshot().segmentIndex).toBe(0);
    expect(engine.snapshot().errors.some((error) => error.code === "recorder")).toBe(true);
    expect(engine.snapshot().lastError?.message).toMatch(/already has|existing chunks|new session/i);
    expect(uploads).toHaveLength(0);
    expect(events).toHaveLength(0);
  });

  it("reuses one finish event and keeps event sequence contiguous across finish retries", async () => {
    const { clock, advance } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const { uploads, events, transport } = transportHarness();
    let failUpload = true;
    const flakyTransport: RecordingTransport = {
      uploadChunk: async (input) => {
        if (failUpload) {
          throw Object.assign(new Error("storage unavailable"), { retryable: false, status: 503 });
        }
        return transport.uploadChunk(input);
      },
      postEvent: transport.postEvent,
    };

    const engine = new RecordingEngine({
      sessionId: "s-finish-retry",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport: flakyTransport,
      clock,
    });

    engine.start();
    const recorder = recorders[0]!;
    recorder.finalBytes = [2];
    advance(1000);
    recorder.emit([1]);
    advance(500);

    await expect(engine.finish()).rejects.toBeDefined();
    expect(engine.snapshot().state).toBe("error");
    expect(engine.snapshot().eventSeq).toBe(2);
    expect(events.filter((event) => event.type === "finish")).toHaveLength(0);

    failUpload = false;
    await engine.retryUploads();
    expect(engine.snapshot().state).toBe("finished");
    expect(engine.snapshot().eventSeq).toBe(2);
    expect(recorders).toHaveLength(1);
    expect(uploads.map((item) => item.seq)).toEqual([1, 2]);
    expect(uploads.map((item) => item.mediaMs)).toEqual([1000, 1500]);
    expect(events.map((event) => [event.seq, event.type])).toEqual([
      [1, "start"],
      [2, "finish"],
    ]);
    expect(events[1]?.mediaMs).toBe(1500);
  });

  it("samples the finish event clock after stop freezes active recording time", async () => {
    let perf = 0;
    let step = 0;
    const base = 1_700_000_000_000;
    const clock: Clock = {
      perfNow: () => {
        const value = perf;
        perf += step;
        return value;
      },
      wallNow: () => base + perf,
    };
    const { recorders, factory } = recorderHarness();
    const { uploads, events, transport } = transportHarness();
    const engine = new RecordingEngine({
      sessionId: "s-finish-clock",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport,
      clock,
    });

    engine.start();
    const recorder = recorders[0]!;
    recorder.finalBytes = [2];
    perf = 1000;
    recorder.emit([1]);
    step = 100;
    await engine.finish();

    const finish = events.find((event) => event.type === "finish");
    expect(finish?.mediaMs).toBe(1000);
    expect(uploads.map((item) => item.mediaMs)).toEqual([1000, 1000]);
    expect(engine.snapshot().recordedMs).toBe(1000);
  });

  it("preserves the recorder when stop throws and retries stop on the next finish", async () => {
    const { clock, advance } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const { uploads, events, transport } = transportHarness();
    const engine = new RecordingEngine({
      sessionId: "s-stop-throw",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport,
      clock,
    });

    engine.start();
    const recorder = recorders[0]!;
    recorder.finalBytes = [2];
    advance(1000);
    recorder.emit([1]);
    advance(500);
    recorder.stopThrows = new Error("stop rejected");

    await expect(engine.finish()).rejects.toBeDefined();
    expect(engine.snapshot().state).toBe("error");
    expect(engine.snapshot().lastError?.message).toMatch(/stop rejected/i);
    expect(recorder.stopped).toBe(false);
    expect(recorder.stopCalls).toBe(1);
    expect(recorders).toHaveLength(1);

    recorder.stopThrows = null;
    await engine.finish();
    expect(engine.snapshot().state).toBe("finished");
    expect(recorder.stopped).toBe(true);
    expect(recorder.stopCalls).toBe(2);
    expect(uploads.map((item) => item.seq)).toEqual([1, 2]);
    expect(uploads.map((item) => item.mediaMs)).toEqual([1000, 1500]);
    expect(events.map((event) => [event.seq, event.type])).toEqual([
      [1, "start"],
      [2, "finish"],
    ]);
  });

  it("keeps stop pending after a stop timeout instead of silently finishing on retry", async () => {
    jest.useFakeTimers();
    try {
      const { clock, advance } = clockHarness();
      const { recorders, factory } = recorderHarness();
      const { uploads, events, transport } = transportHarness();
      const engine = new RecordingEngine({
        sessionId: "s-stop-timeout",
        mimeType: "video/webm;codecs=vp9",
        container: "webm",
        recorderFactory: factory,
        transport,
        clock,
      });

      engine.start();
      const recorder = recorders[0]!;
      recorder.manualStop = true;
      recorder.finalBytes = [2];
      advance(1000);
      recorder.emit([1]);
      advance(500);

      const first = engine.finish();
      jest.advanceTimersByTime(8000);
      await expect(first).rejects.toBeDefined();
      expect(engine.snapshot().state).toBe("error");
      expect(engine.snapshot().lastError?.code).toBe("timeout");

      const second = engine.finish();
      jest.advanceTimersByTime(8000);
      await expect(second).rejects.toBeDefined();
      expect(engine.snapshot().state).toBe("error");

      recorder.completeStop();
      await engine.finish();
      expect(engine.snapshot().state).toBe("finished");
      expect(uploads.map((item) => item.seq)).toEqual([1, 2]);
      expect(events.map((event) => [event.seq, event.type])).toEqual([
        [1, "start"],
        [2, "finish"],
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("fails visibly on event queue overflow without allocating a sequence gap", async () => {
    const { clock } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const { events, transport } = transportHarness();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gatedTransport: RecordingTransport = {
      uploadChunk: transport.uploadChunk,
      postEvent: async (id, event) => {
        await gate;
        return transport.postEvent(id, event);
      },
    };
    const engine = new RecordingEngine({
      sessionId: "s-event-overflow",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport: gatedTransport,
      clock,
    });

    engine.start();
    const recorder = pauseRecorder(recorders);
    for (let index = 0; index < 63; index += 1) engine.recordEvent("marker");
    expect(engine.snapshot().state).toBe("recording");
    expect(engine.snapshot().eventSeq).toBe(64);

    engine.recordEvent("marker");
    const failed = engine.snapshot();
    expect(failed.state).toBe("error");
    expect(failed.errors.some((error) => error.code === "event" && /overflow/i.test(error.message))).toBe(true);
    expect(failed.eventSeq).toBe(64);
    expect(recorder.state).toBe("paused");
    expect(recorders).toHaveLength(1);

    release();
    await until(() => events.length === 64);
    expect(events.map((event) => event.seq)).toEqual(Array.from({ length: 64 }, (_, index) => index + 1));

    await engine.finish();
    expect(engine.snapshot().state).toBe("finished");
    expect(events.map((event) => event.seq)).toEqual(Array.from({ length: 65 }, (_, index) => index + 1));
    expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("finish");
  });

  it("surfaces permanent event failures, pauses the recorder, and retries the same event without gaps", async () => {
    const { clock, advance } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const { uploads, events, transport } = transportHarness();
    let failMarker = true;
    const flakyTransport: RecordingTransport = {
      uploadChunk: transport.uploadChunk,
      postEvent: async (id, event) => {
        if (event.type === "marker" && failMarker) {
          throw Object.assign(new Error("event rejected"), { retryable: false, status: 409 });
        }
        return transport.postEvent(id, event);
      },
    };
    const engine = new RecordingEngine({
      sessionId: "s-event-failure",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport: flakyTransport,
      clock,
    });

    engine.start();
    const recorder = pauseRecorder(recorders);
    advance(1000);
    recorder.emit([1]);
    engine.recordEvent("marker");
    await until(() => engine.snapshot().state === "error");
    expect(engine.snapshot().errors.some((error) => error.code === "event")).toBe(true);
    expect(engine.snapshot().lastError?.message).toMatch(/event rejected/i);
    expect(recorder.state).toBe("paused");
    expect(engine.snapshot().segmentIndex).toBe(1);
    expect(recorders).toHaveLength(1);
    expect(engine.snapshot().recordedMs).toBe(1000);

    advance(5000);
    expect(engine.snapshot().recordedMs).toBe(1000);
    failMarker = false;
    engine.retryUploads();
    expect(engine.snapshot().state).toBe("recording");
    expect(recorder.resumeCalls).toBe(1);
    expect(recorders).toHaveLength(1);
    expect(engine.snapshot().segmentIndex).toBe(1);

    advance(1000);
    recorder.emit([2]);
    await engine.finish();
    expect(engine.snapshot().state).toBe("finished");
    expect(uploads.map((item) => [item.seq, item.mediaMs])).toEqual([
      [1, 1000],
      [2, 2000],
    ]);
    expect(events.map((event) => [event.seq, event.type])).toEqual([
      [1, "start"],
      [2, "marker"],
      [3, "finish"],
    ]);
  });

  it("preserves paused resume intent when upload and event failures overlap", async () => {
    const { clock, advance } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const uploads: UploadChunkInput[] = [];
    const events: EventInput[] = [];
    let releaseUpload: () => void = () => {};
    let releaseEvent: () => void = () => {};
    const uploadGate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    const eventGate = new Promise<void>((resolve) => {
      releaseEvent = resolve;
    });
    let failUpload = true;
    let failEvent = true;
    const transport: RecordingTransport = {
      uploadChunk: async (input) => {
        await uploadGate;
        if (failUpload) throw Object.assign(new Error("upload failed"), { retryable: false, status: 409 });
        uploads.push(input);
        return ackFor(input);
      },
      postEvent: async (_id, event) => {
        await eventGate;
        if (failEvent) throw Object.assign(new Error("event failed"), { retryable: false, status: 409 });
        events.push(event);
        return event;
      },
    };
    const engine = new RecordingEngine({
      sessionId: "s-overlap",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport,
      clock,
    });

    engine.start();
    const recorder = pauseRecorder(recorders);
    advance(1000);
    recorder.emit([1]);
    advance(500);
    engine.pause();
    expect(engine.snapshot().state).toBe("paused");
    expect(engine.snapshot().recordedMs).toBe(1500);

    releaseUpload();
    releaseEvent();
    await until(
      () =>
        engine.snapshot().errors.some((error) => error.code === "upload") &&
        engine.snapshot().errors.some((error) => error.code === "event"),
    );
    expect(engine.snapshot().state).toBe("error");
    expect(recorder.state).toBe("paused");

    advance(5000);
    failUpload = false;
    failEvent = false;
    await engine.retryUploads();
    expect(engine.snapshot().state).toBe("paused");
    expect(engine.snapshot().recordedMs).toBe(1500);
    expect(recorder.state).toBe("paused");
    expect(recorder.resumeCalls).toBe(0);

    engine.resume();
    expect(engine.snapshot().state).toBe("recording");
    expect(recorder.resumeCalls).toBe(1);
    await engine.finish();
    expect(engine.snapshot().state).toBe("finished");
    expect(recorders).toHaveLength(1);
    expect(uploads.map((item) => item.seq)).toEqual([1]);
    expect(events.map((event) => [event.seq, event.type])).toEqual([
      [1, "start"],
      [2, "pause"],
      [3, "resume"],
      [4, "finish"],
    ]);
  });

  it("surfaces a permanent upload failure and does not advance to later chunks", async () => {
    const { clock } = clockHarness();
    const { recorders, factory } = recorderHarness();
    const { uploads, transport } = transportHarness(async (input) => {
      if (input.seq === 1) {
        throw Object.assign(new Error("storage is read-only"), { retryable: false, status: 500 });
      }
      return ackFor(input);
    });

    const engine = new RecordingEngine({
      sessionId: "s-fail",
      mimeType: "video/webm;codecs=vp9",
      container: "webm",
      recorderFactory: factory,
      transport,
      clock,
      maxUploadAttempts: 3,
      sleep: async () => {},
    });

    engine.start();
    recorders[0]?.emit([1]);
    recorders[0]?.emit([2]);

    await expect(engine.finish()).rejects.toBeDefined();
    expect(engine.snapshot().state).toBe("error");
    expect(engine.snapshot().lastError?.code).toBe("upload");
    expect(uploads.map((item) => item.seq)).toEqual([1]);
    expect(engine.snapshot().queueDepth + (engine.snapshot().pendingBytes > 0 ? 1 : 0)).toBe(2);
  });
});
