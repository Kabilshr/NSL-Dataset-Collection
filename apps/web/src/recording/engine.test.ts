import type { ChunkAck, EventInput } from "@nsl/contracts";
import { describe, expect, it } from "bun:test";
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

  constructor(mimeType: string, handlers: RecorderHandlers) {
    this.mimeType = mimeType;
    this.handlers = handlers;
  }

  start(timesliceMs: number): void {
    this.state = "recording";
    this.startedTimeslice = timesliceMs;
  }

  stop(): void {
    if (this.state === "inactive") return;
    this.state = "inactive";
    this.stopped = true;
    this.handlers.onStop();
  }

  emit(bytes: number[]): void {
    this.handlers.onData(new Blob([Uint8Array.from(bytes)]));
  }
}

function recorderHarness() {
  const recorders: FakeRecorder[] = [];
  const factory: RecorderFactory = (mimeType, handlers) => {
    const recorder = new FakeRecorder(mimeType, handlers);
    recorders.push(recorder);
    return recorder;
  };
  return { recorders, factory };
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

  it("holds one pending fragment and exposes explicit backpressure when the queue is full", async () => {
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
    const first = recorders[0];
    expect(first).toBeDefined();
    first?.emit([1]);
    first?.emit([2]);
    first?.emit([3]);

    const backpressured = engine.snapshot();
    expect(backpressured.state).toBe("backpressured");
    expect(backpressured.backpressure).toBe(true);
    expect(backpressured.queueDepth).toBe(2);
    expect(backpressured.pendingBytes).toBe(1);
    expect(backpressured.seq).toBe(3);
    expect(first?.stopped).toBe(true);
    expect(backpressured.errors.some((error) => error.code === "backpressure")).toBe(true);

    release();
    await until(() => uploads.length === 3);
    await until(() => engine.snapshot().state === "recording" && engine.snapshot().segmentIndex === 2);

    await engine.finish();
    expect(uploads.map((item) => item.seq)).toEqual([1, 2, 3]);
    expect(engine.snapshot().state).toBe("finished");
    expect(engine.snapshot().pendingBytes).toBe(0);
  });

  it("retains a final stop-flushed fragment without dropping or unbounded buffering", async () => {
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
    // MediaRecorder.stop() can flush one last fragment after the queue filled.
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
    expect(engine.snapshot().state).toBe("finished");
  });

  it("pause stops the segment and resume continues from a new segment", async () => {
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
    advance(1000);
    recorders[0]?.emit([1]);
    advance(500);
    engine.pause();
    expect(engine.snapshot().state).toBe("paused");
    expect(recorders[0]?.stopped).toBe(true);

    engine.resume();
    expect(engine.snapshot().segmentIndex).toBe(2);
    expect(recorders).toHaveLength(2);

    advance(1000);
    recorders[1]?.emit([2]);
    await engine.finish();

    expect(uploads.map((item) => item.mediaMs)).toEqual([1000, 2500]);
    expect(events.map((event) => event.type)).toEqual(["start", "pause", "resume", "finish"]);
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
