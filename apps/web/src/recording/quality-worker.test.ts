import { describe, expect, it } from "bun:test";
import {
  createQualityMonitorWithRuntime,
  MAX_CONSECUTIVE_DETECT_ERRORS,
  QUALITY_DISPOSE_TIMEOUT_MS,
  QUALITY_INFERENCE_TIMEOUT_MS,
  QUALITY_STARTUP_TIMEOUT_MS,
  QUALITY_STATUS_EVENT,
  QUALITY_STREAM_UNAVAILABLE_TIMEOUT_MS,
  type QualityMonitorRuntime,
  type QualitySnapshot,
  type QualityWorkerPort,
} from "./quality";
import {
  countNonEmptyLandmarkGroups,
  deriveQualityDetection,
  deriveQualityDetectionFromGroupSizes,
  type QualityWorkerRequest,
  type QualityWorkerResponse,
} from "./quality-protocol";

const ASSETS = {
  visionBundleUrl: "/assets/vision_bundle.js",
  wasmLoaderUrl: "/assets/vision_wasm_internal.js",
  wasmBinaryUrl: "/assets/vision_wasm_internal.wasm",
};

class FakeWorker implements QualityWorkerPort {
  readonly posted: Array<{ message: QualityWorkerRequest; transfer?: Transferable[] }> = [];
  readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  terminated = 0;
  throwOnPost = false;

  postMessage(message: QualityWorkerRequest, transfer?: Transferable[]): void {
    if (this.throwOnPost) throw new Error("frame transfer failed");
    this.posted.push({ message, transfer });
  }

  terminate(): void {
    this.terminated += 1;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  respond(data: QualityWorkerResponse): void {
    this.emit("message", { data });
  }

  detects(): Array<Extract<QualityWorkerRequest, { type: "detect" }>> {
    return this.posted
      .map((entry) => entry.message)
      .filter((message): message is Extract<QualityWorkerRequest, { type: "detect" }> => message.type === "detect");
  }

  detectEntries(): Array<{ message: Extract<QualityWorkerRequest, { type: "detect" }>; transfer?: Transferable[] }> {
    return this.posted.filter(
      (entry): entry is { message: Extract<QualityWorkerRequest, { type: "detect" }>; transfer?: Transferable[] } =>
        entry.message.type === "detect",
    );
  }

  disposeMessages(): number {
    return this.posted.filter((entry) => entry.message.type === "dispose").length;
  }
}

interface FakeFrame {
  width: number;
  height: number;
  closed: number;
  close(): void;
}

function frame(width = 640, height = 480): FakeFrame {
  return {
    width,
    height,
    closed: 0,
    close() {
      this.closed += 1;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

function harness() {
  let now = 1000;
  let nextId = 1;
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  const timeouts = new Map<number, { fn: () => void; dueAt: number; ms: number }>();
  const worker = new FakeWorker();
  const frameQueue: Array<FakeFrame | Error | Promise<FakeFrame>> = [];
  let grabCalls = 0;
  let assetError: Error | null = null;
  const video = {
    isConnected: true,
    videoWidth: 1280,
    videoHeight: 720,
    srcObject: { id: "camera-a" } as unknown,
  } as unknown as HTMLVideoElement;
  const runtime: QualityMonitorRuntime = {
    now: () => now,
    createWorker: () => worker,
    loadAssets: async () => {
      if (assetError) throw assetError;
      return ASSETS;
    },
    grabFrame: async () => {
      grabCalls += 1;
      const next = frameQueue.shift();
      if (!next) return frame() as unknown as ImageBitmap;
      if (next instanceof Error) throw next;
      if (next instanceof Promise) return (await next) as unknown as ImageBitmap;
      return next as unknown as ImageBitmap;
    },
    setInterval: (fn, ms) => {
      const id = nextId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
    },
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timeouts.set(id, { fn, dueAt: now + ms, ms });
      return id;
    },
    clearTimeout: (id) => {
      timeouts.delete(id);
    },
  };

  return {
    runtime,
    worker,
    video,
    frameQueue,
    intervals,
    timeouts,
    get grabCalls() {
      return grabCalls;
    },
    get now() {
      return now;
    },
    setNow(value: number) {
      now = value;
    },
    failAssets(error: Error) {
      assetError = error;
    },
    advance(ms: number) {
      now += ms;
      for (;;) {
        const due = [...timeouts.entries()]
          .filter(([, task]) => task.dueAt <= now)
          .sort((a, b) => a[1].dueAt - b[1].dueAt)[0];
        if (!due) break;
        timeouts.delete(due[0]);
        due[1].fn();
      }
    },
    fireInterval() {
      for (const task of [...intervals.values()]) task.fn();
    },
  };
}

async function initReady(h: ReturnType<typeof harness>, monitor: ReturnType<typeof createQualityMonitorWithRuntime>) {
  await flush();
  const init = h.worker.posted[0]?.message;
  expect(init?.type).toBe("init");
  h.worker.respond({ type: "ready" });
  expect(monitor.snapshot().status).toBe("running");
  await flush();
}

describe("quality worker monitor", () => {
  it("defines explicit bounded startup, inference, stream, detect-error, and dispose budgets", () => {
    expect(QUALITY_STARTUP_TIMEOUT_MS).toBe(10_000);
    expect(QUALITY_INFERENCE_TIMEOUT_MS).toBe(5_000);
    expect(QUALITY_STREAM_UNAVAILABLE_TIMEOUT_MS).toBe(5_000);
    expect(QUALITY_DISPOSE_TIMEOUT_MS).toBe(250);
    expect(MAX_CONSECUTIVE_DETECT_ERRORS).toBe(3);
  });

  it("preserves face, hand count, and shoulder visibility thresholds in the worker helper", () => {
    expect(deriveQualityDetection(0, 0, 0.5, 0.5)).toEqual({
      faceVisible: false,
      handsVisible: 0,
      upperBodyVisible: false,
    });
    expect(deriveQualityDetection(1, 1, 0.51, 0.51)).toEqual({
      faceVisible: true,
      handsVisible: 1,
      upperBodyVisible: true,
    });
    expect(deriveQualityDetection(3, 9, 0.51, 0.49)).toEqual({
      faceVisible: true,
      handsVisible: 2,
      upperBodyVisible: false,
    });
    expect(deriveQualityDetection(0, 1, undefined, 0.51).upperBodyVisible).toBe(false);
  });

  it("filters empty landmark groups via the worker-used group-size helper", () => {
    expect(countNonEmptyLandmarkGroups([0, 0])).toBe(0);
    expect(countNonEmptyLandmarkGroups([0, 1, 3])).toBe(2);
    expect(countNonEmptyLandmarkGroups(undefined)).toBe(0);
    expect(deriveQualityDetectionFromGroupSizes([0], [0], 0.51, 0.51)).toEqual({
      faceVisible: false,
      handsVisible: 0,
      upperBodyVisible: true,
    });
    expect(deriveQualityDetectionFromGroupSizes([1], [0, 2, 5], 0.51, 0.49)).toEqual({
      faceVisible: true,
      handsVisible: 2,
      upperBodyVisible: false,
    });
  });

  it("uses worker-provided group sizes so empty face/hand groups are never detected", async () => {
    const h = harness();
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    h.frameQueue.push(frame(), frame());
    await initReady(h, monitor);
    const first = h.worker.detects()[0]!;
    h.worker.respond({
      type: "result",
      requestId: first.requestId,
      // Even stale/incorrect legacy booleans must not override non-empty group filtering.
      faceVisible: true,
      handsVisible: 1,
      upperBodyVisible: false,
      faceGroupSizes: [0],
      handGroupSizes: [0, 0],
      leftShoulderVisibility: 0,
      rightShoulderVisibility: 0,
    });
    expect(monitor.snapshot().metrics).toMatchObject({
      faceVisible: false,
      handsVisible: 0,
      upperBodyVisible: false,
      samples: 1,
    });

    h.setNow(h.now + 2100);
    h.fireInterval();
    await flush();
    const second = h.worker.detects()[1]!;
    h.worker.respond({
      type: "result",
      requestId: second.requestId,
      faceVisible: false,
      handsVisible: 0,
      upperBodyVisible: false,
      faceGroupSizes: [1],
      handGroupSizes: [0, 2, 4],
      leftShoulderVisibility: 0.8,
      rightShoulderVisibility: 0.7,
    });
    expect(monitor.snapshot().metrics).toMatchObject({
      faceVisible: true,
      handsVisible: 2,
      upperBodyVisible: true,
      samples: 2,
    });
    monitor.dispose();
  });

  it("clears healthy live observations on camera source swap before accepting a new sample", async () => {
    const h = harness();
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    h.frameQueue.push(frame());
    await initReady(h, monitor);
    const request = h.worker.detects()[0]!;
    h.worker.respond({
      type: "result",
      requestId: request.requestId,
      faceVisible: true,
      handsVisible: 1,
      upperBodyVisible: true,
    });
    const before = monitor.snapshot();
    expect(before.metrics).toMatchObject({
      faceVisible: true,
      handsVisible: 1,
      upperBodyVisible: true,
      samples: 1,
    });
    expect(before.warning).toBe("none");

    const pending = deferred<FakeFrame>();
    h.frameQueue.push(pending.promise);
    (h.video as unknown as { srcObject: unknown }).srcObject = { id: "camera-b" };
    h.setNow(h.now + 2100);
    h.fireInterval();
    await flush();
    const after = monitor.snapshot();
    expect(after.status).toBe("running");
    expect(after.warning).toBe("none");
    expect(after.metrics).toMatchObject({
      faceVisible: null,
      handsVisible: null,
      upperBodyVisible: null,
      samples: 1,
      lastSampleAtMs: request.timestampMs,
    });
    expect(after.metrics.trackingLostMs).toBe(before.metrics.trackingLostMs);
    monitor.dispose();
    const late = frame();
    pending.resolve(late);
    await flush();
    expect(late.closed).toBe(1);
  });

  it("clears an old-camera warning on source swap while preserving historical counters", async () => {
    const h = harness();
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    h.frameQueue.push(frame(), frame(), frame(), deferred<FakeFrame>().promise);
    await initReady(h, monitor);
    for (let index = 0; index < 3; index += 1) {
      const request = h.worker.detects().at(-1)!;
      h.worker.respond({
        type: "result",
        requestId: request.requestId,
        faceVisible: false,
        handsVisible: 0,
        upperBodyVisible: false,
      });
      if (index < 2) {
        h.setNow(h.now + 2100);
        h.fireInterval();
        await flush();
      }
    }
    expect(monitor.snapshot().warning).toBe("framing");
    const before = monitor.snapshot();
    expect(before.metrics.samples).toBe(3);

    (h.video as unknown as { srcObject: unknown }).srcObject = { id: "camera-b" };
    h.setNow(h.now + 2100);
    h.fireInterval();
    await flush();
    const after = monitor.snapshot();
    expect(after.status).toBe("running");
    expect(after.warning).toBe("none");
    expect(after.metrics).toMatchObject({
      faceVisible: null,
      handsVisible: null,
      upperBodyVisible: null,
      samples: 3,
      lastSampleAtMs: before.metrics.lastSampleAtMs,
    });
    expect(after.metrics.trackingLostMs).toBe(before.metrics.trackingLostMs);
    monitor.dispose();
  });

  it("sends asset URLs in an init message, runs one bounded frame at a time, and accepts advancing samples", async () => {
    const h = harness();
    const monitor = createQualityMonitorWithRuntime({ video: h.video, sampleIntervalMs: 2000 }, h.runtime);
    expect(monitor.snapshot().status).toBe("loading");
    const updates: string[] = [];
    monitor.subscribe((snapshot) => updates.push(`${snapshot.status}:${snapshot.metrics.samples}`));
    await flush();
    expect(h.worker.posted[0]).toEqual({ message: { type: "init", ...ASSETS }, transfer: undefined });

    const first = frame();
    const second = frame();
    h.frameQueue.push(first, second);
    h.worker.respond({ type: "ready" });
    expect(monitor.snapshot().status).toBe("running");
    expect(h.intervals.size).toBe(1);
    await flush();

    expect(h.grabCalls).toBe(1);
    expect(h.worker.detects()).toHaveLength(1);
    const request = h.worker.detectEntries()[0]!;
    expect(request.transfer).toEqual([first]);
    expect(first.closed).toBe(0);
    const captureAt = request.message.timestampMs;

    h.fireInterval();
    h.fireInterval();
    await flush();
    expect(h.grabCalls).toBe(1);
    expect(h.worker.detects()).toHaveLength(1);

    h.worker.respond({
      type: "result",
      requestId: request.message.requestId,
      faceVisible: true,
      handsVisible: 1,
      upperBodyVisible: true,
    });
    expect(monitor.snapshot()).toMatchObject({
      status: "running",
      warning: "none",
      metrics: { faceVisible: true, handsVisible: 1, upperBodyVisible: true, samples: 1, lastSampleAtMs: captureAt },
    });

    h.setNow(h.now + 2100);
    h.fireInterval();
    await flush();
    expect(h.grabCalls).toBe(2);
    expect(h.worker.detects()).toHaveLength(2);
    const secondRequest = h.worker.detects()[1]!;
    h.worker.respond({
      type: "result",
      requestId: secondRequest.requestId,
      faceVisible: false,
      handsVisible: 2,
      upperBodyVisible: false,
    });
    expect(monitor.snapshot().metrics.samples).toBe(2);
    expect(monitor.snapshot().metrics.lastSampleAtMs).toBe(secondRequest.timestampMs);
    expect(monitor.snapshot().metrics.lastSampleAtMs).toBeGreaterThan(captureAt);
    expect(second.closed).toBe(0);
    expect(updates).toContain("running:2");
    monitor.dispose();
  });

  it("bounds asset loading failures as unavailable and uses the graceful dispose protocol", async () => {
    const h = harness();
    h.failAssets(new Error("asset bundle unavailable"));
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    await flush();
    expect(monitor.snapshot().status).toBe("unavailable");
    expect(monitor.snapshot().reason).toContain("asset bundle unavailable");
    expect(monitor.snapshot().metrics.samples).toBe(0);
    expect(h.worker.disposeMessages()).toBe(1);
    expect(h.worker.terminated).toBe(0);
    h.worker.respond({ type: "disposed" });
    expect(h.worker.terminated).toBe(1);
  });

  it("bounds startup failure with a timeout, graceful dispose message, and bounded termination", async () => {
    const h = harness();
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    const updates: string[] = [];
    monitor.subscribe((snapshot) => updates.push(snapshot.status));
    await flush();
    expect(h.worker.posted[0]?.message.type).toBe("init");
    h.advance(QUALITY_STARTUP_TIMEOUT_MS - 1);
    expect(monitor.snapshot().status).toBe("loading");
    h.advance(1);
    const snapshot = monitor.snapshot();
    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.reason).toMatch(/startup timed out/i);
    expect(snapshot.warning).toBe("none");
    expect(snapshot.metrics).toMatchObject({
      faceVisible: null,
      handsVisible: null,
      upperBodyVisible: null,
      samples: 0,
    });
    expect(h.worker.disposeMessages()).toBe(1);
    expect(h.worker.terminated).toBe(0);
    h.advance(QUALITY_DISPOSE_TIMEOUT_MS);
    expect(h.worker.terminated).toBe(1);
    expect(h.intervals.size).toBe(0);
    expect(updates.at(-1)).toBe("unavailable");
  });

  it("bounds a hung createImageBitmap capture with the inference watchdog and releases late frames", async () => {
    const h = harness();
    const pending = deferred<FakeFrame>();
    h.frameQueue.push(pending.promise);
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    await initReady(h, monitor);
    expect(h.worker.detects()).toHaveLength(0);
    h.advance(QUALITY_INFERENCE_TIMEOUT_MS - 1);
    expect(monitor.snapshot().status).toBe("running");
    h.advance(1);
    const snapshot = monitor.snapshot();
    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.reason).toMatch(/timed out/i);
    expect(snapshot.metrics.samples).toBe(0);
    expect(snapshot.warning).toBe("none");
    expect(h.worker.disposeMessages()).toBe(1);
    h.advance(QUALITY_DISPOSE_TIMEOUT_MS);
    expect(h.worker.terminated).toBe(1);
    const late = frame();
    pending.resolve(late);
    await flush();
    expect(late.closed).toBe(1);
    expect(h.worker.detects()).toHaveLength(0);
  });

  it("bounds a stalled inference, terminates after grace, and ignores late results", async () => {
    const h = harness();
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    h.frameQueue.push(frame());
    await initReady(h, monitor);
    expect(h.worker.detects()).toHaveLength(1);
    h.advance(QUALITY_INFERENCE_TIMEOUT_MS - 1);
    expect(monitor.snapshot().status).toBe("running");
    h.advance(1);
    const snapshot = monitor.snapshot();
    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.reason).toMatch(/inference timed out/i);
    expect(snapshot.warning).toBe("none");
    expect(snapshot.metrics.samples).toBe(0);
    expect(snapshot.metrics.faceVisible).toBeNull();
    expect(h.worker.disposeMessages()).toBe(1);
    expect(h.worker.terminated).toBe(0);
    h.advance(QUALITY_DISPOSE_TIMEOUT_MS);
    expect(h.worker.terminated).toBe(1);
    expect(h.intervals.size).toBe(0);
    h.worker.respond({
      type: "result",
      requestId: h.worker.detects()[0]!.requestId,
      faceVisible: true,
      handsVisible: 1,
      upperBodyVisible: true,
    });
    expect(monitor.snapshot().metrics.samples).toBe(0);
  });

  it("reports worker unavailable/error truthfully and bounds worker shutdown", async () => {
    const h1 = harness();
    const monitor1 = createQualityMonitorWithRuntime({ video: h1.video }, h1.runtime);
    await flush();
    h1.worker.respond({ type: "unavailable", reason: "models missing" });
    expect(monitor1.snapshot()).toMatchObject({ status: "unavailable", warning: "none" });
    expect(monitor1.snapshot().reason).toContain("models missing");
    expect(monitor1.snapshot().metrics.samples).toBe(0);
    expect(h1.worker.disposeMessages()).toBe(1);
    h1.worker.respond({ type: "disposed" });
    expect(h1.worker.terminated).toBe(1);

    const h2 = harness();
    const monitor2 = createQualityMonitorWithRuntime({ video: h2.video }, h2.runtime);
    await flush();
    h2.worker.emit("error", { message: "worker crashed", error: new Error("worker crashed") });
    expect(monitor2.snapshot().status).toBe("unavailable");
    expect(monitor2.snapshot().reason).toContain("worker crashed");
    expect(monitor2.snapshot().warning).toBe("none");
    expect(h2.worker.disposeMessages()).toBe(1);
    h2.advance(QUALITY_DISPOSE_TIMEOUT_MS);
    expect(h2.worker.terminated).toBe(1);
  });

  it("leaves stale running health after repeated detect errors and reports unavailable", async () => {
    const h = harness();
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    h.frameQueue.push(frame(), frame(), frame(), frame(), frame());
    await initReady(h, monitor);
    const first = h.worker.detects()[0]!;
    h.worker.respond({
      type: "result",
      requestId: first.requestId,
      faceVisible: true,
      handsVisible: 1,
      upperBodyVisible: true,
    });
    expect(monitor.snapshot().metrics.samples).toBe(1);

    for (let index = 1; index <= MAX_CONSECUTIVE_DETECT_ERRORS; index += 1) {
      h.setNow(h.now + 2100);
      h.fireInterval();
      await flush();
      const request = h.worker.detects().at(-1)!;
      h.worker.respond({ type: "detect-error", requestId: request.requestId });
      if (index < MAX_CONSECUTIVE_DETECT_ERRORS) {
        expect(monitor.snapshot().status).toBe("running");
        expect(monitor.snapshot().metrics).toMatchObject({
          faceVisible: true,
          handsVisible: 1,
          upperBodyVisible: true,
          samples: 1,
        });
      }
    }
    const snapshot = monitor.snapshot();
    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.reason).toMatch(/detection failed.*consecutive|consecutive.*detection/i);
    expect(snapshot.warning).toBe("none");
    expect(snapshot.metrics.samples).toBe(1);
    expect(h.worker.disposeMessages()).toBe(1);
    h.advance(QUALITY_DISPOSE_TIMEOUT_MS);
    expect(h.worker.terminated).toBe(1);
  });

  it("becomes unavailable after repeated zero-size captured bitmaps instead of running forever", async () => {
    const h = harness();
    const zeroFrames = [frame(0, 0), frame(0, 0), frame(0, 0), frame(0, 0)];
    h.frameQueue.push(...zeroFrames);
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    await initReady(h, monitor);
    expect(zeroFrames[0]!.closed).toBe(1);
    expect(h.worker.detects()).toHaveLength(0);
    expect(monitor.snapshot().status).toBe("running");

    h.setNow(h.now + 2100);
    h.fireInterval();
    await flush();
    expect(zeroFrames[1]!.closed).toBe(1);
    expect(monitor.snapshot().status).toBe("running");
    expect(monitor.snapshot().metrics.samples).toBe(0);

    h.setNow(h.now + 2100);
    h.fireInterval();
    await flush();
    expect(zeroFrames[2]!.closed).toBe(1);
    const snapshot = monitor.snapshot();
    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.reason).toMatch(/detection failed.*consecutive|consecutive.*detection/i);
    expect(snapshot.warning).toBe("none");
    expect(snapshot.metrics).toMatchObject({
      faceVisible: null,
      handsVisible: null,
      upperBodyVisible: null,
      samples: 0,
      lastSampleAtMs: null,
    });
    expect(h.worker.disposeMessages()).toBe(1);
    h.advance(QUALITY_DISPOSE_TIMEOUT_MS);
    expect(h.worker.terminated).toBe(1);
  });

  it("clears nullable observed metrics on unavailable while preserving truthful last-sample history", async () => {
    const h = harness();
    const sampleFrame = frame();
    h.frameQueue.push(sampleFrame);
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    await initReady(h, monitor);
    const request = h.worker.detects()[0]!;
    h.worker.respond({
      type: "result",
      requestId: request.requestId,
      faceVisible: true,
      handsVisible: 1,
      upperBodyVisible: true,
    });
    const before = monitor.snapshot();
    expect(before.metrics).toMatchObject({
      faceVisible: true,
      handsVisible: 1,
      upperBodyVisible: true,
      samples: 1,
      lastSampleAtMs: request.timestampMs,
    });

    h.worker.respond({ type: "unavailable", reason: "worker stopped" });
    const after = monitor.snapshot();
    expect(after.status).toBe("unavailable");
    expect(after.reason).toContain("worker stopped");
    expect(after.warning).toBe("none");
    expect(after.metrics).toMatchObject({
      faceVisible: null,
      handsVisible: null,
      upperBodyVisible: null,
      samples: 1,
      lastSampleAtMs: request.timestampMs,
    });
    expect(after.metrics.trackingLostMs).toBe(before.metrics.trackingLostMs);
    h.worker.respond({ type: "disposed" });
  });

  it("becomes unavailable after a prolonged ended, disconnected, or unready stream", async () => {
    for (const mode of ["ended", "disconnected", "unready"] as const) {
      const h = harness();
      const sampleFrame = frame();
      h.frameQueue.push(sampleFrame);
      const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
      await initReady(h, monitor);
      const request = h.worker.detects()[0]!;
      h.worker.respond({
        type: "result",
        requestId: request.requestId,
        faceVisible: true,
        handsVisible: 1,
        upperBodyVisible: true,
      });
      expect(monitor.snapshot().metrics.samples).toBe(1);

      if (mode === "ended") {
        const track = { id: "track-a", readyState: "ended" };
        (h.video as unknown as { srcObject: unknown }).srcObject = {
          getVideoTracks: () => [track],
        };
      } else if (mode === "disconnected") {
        (h.video as unknown as { isConnected: boolean }).isConnected = false;
      } else {
        (h.video as unknown as { videoWidth: number; videoHeight: number }).videoWidth = 0;
        (h.video as unknown as { videoWidth: number; videoHeight: number }).videoHeight = 0;
      }

      h.setNow(h.now + 2100);
      h.fireInterval();
      await flush();
      expect(monitor.snapshot().status, mode).toBe("running");
      expect(monitor.snapshot().metrics.samples, mode).toBe(1);

      h.setNow(h.now + QUALITY_STREAM_UNAVAILABLE_TIMEOUT_MS - 1);
      h.fireInterval();
      await flush();
      expect(monitor.snapshot().status, mode).toBe("running");

      h.setNow(h.now + 1);
      h.fireInterval();
      await flush();
      const snapshot = monitor.snapshot();
      expect(snapshot.status, mode).toBe("unavailable");
      expect(snapshot.reason, mode).toMatch(/video stream unavailable/i);
      expect(snapshot.warning, mode).toBe("none");
      expect(snapshot.metrics, mode).toMatchObject({
        faceVisible: null,
        handsVisible: null,
        upperBodyVisible: null,
        samples: 1,
        lastSampleAtMs: request.timestampMs,
      });
      expect(h.worker.disposeMessages(), mode).toBe(1);
      h.worker.respond({ type: "disposed" });
      expect(h.worker.terminated, mode).toBe(1);
      expect(h.intervals.size, mode).toBe(0);
    }
  });

  it("allows brief startup/camera-swap stream unreadiness within the bounded grace and resumes sampling", async () => {
    const h = harness();
    (h.video as unknown as { videoWidth: number; videoHeight: number }).videoWidth = 0;
    (h.video as unknown as { videoWidth: number; videoHeight: number }).videoHeight = 0;
    h.frameQueue.push(frame());
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    await initReady(h, monitor);
    expect(h.worker.detects()).toHaveLength(0);

    h.setNow(h.now + 2100);
    h.fireInterval();
    await flush();
    expect(monitor.snapshot().status).toBe("running");
    expect(h.worker.detects()).toHaveLength(0);

    h.setNow(h.now + 2000);
    (h.video as unknown as { videoWidth: number; videoHeight: number }).videoWidth = 1280;
    (h.video as unknown as { videoWidth: number; videoHeight: number }).videoHeight = 720;
    h.fireInterval();
    await flush();
    expect(h.worker.detects()).toHaveLength(1);
    const request = h.worker.detects()[0]!;
    h.worker.respond({
      type: "result",
      requestId: request.requestId,
      faceVisible: true,
      handsVisible: 1,
      upperBodyVisible: true,
    });
    expect(monitor.snapshot().status).toBe("running");
    expect(monitor.snapshot().metrics.samples).toBe(1);
    monitor.dispose();
    h.worker.respond({ type: "disposed" });
  });

  it("resets disposed snapshots to idle without leaving live healthy metrics", async () => {
    const h = harness();
    h.frameQueue.push(frame());
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    await initReady(h, monitor);
    const request = h.worker.detects()[0]!;
    h.worker.respond({
      type: "result",
      requestId: request.requestId,
      faceVisible: true,
      handsVisible: 1,
      upperBodyVisible: true,
    });
    expect(monitor.snapshot().status).toBe("running");
    monitor.dispose();
    h.worker.respond({ type: "disposed" });
    const snapshot = monitor.snapshot();
    expect(snapshot.status).toBe("idle");
    expect(snapshot.warning).toBe("none");
    expect(snapshot.metrics).toMatchObject({
      faceVisible: null,
      handsVisible: null,
      upperBodyVisible: null,
      samples: 1,
      lastSampleAtMs: request.timestampMs,
    });
  });

  it("resets consecutive detect errors after a successful detection", async () => {
    const h = harness();
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    h.frameQueue.push(frame(), frame(), frame(), frame(), frame());
    await initReady(h, monitor);
    for (let index = 0; index < 2; index += 1) {
      const request = h.worker.detects().at(-1)!;
      h.worker.respond({ type: "detect-error", requestId: request.requestId });
      h.setNow(h.now + 2100);
      h.fireInterval();
      await flush();
    }
    const good = h.worker.detects().at(-1)!;
    h.worker.respond({
      type: "result",
      requestId: good.requestId,
      faceVisible: true,
      handsVisible: 1,
      upperBodyVisible: true,
    });
    expect(monitor.snapshot().metrics.samples).toBe(1);
    for (let index = 0; index < 2; index += 1) {
      h.setNow(h.now + 2100);
      h.fireInterval();
      await flush();
      const request = h.worker.detects().at(-1)!;
      h.worker.respond({ type: "detect-error", requestId: request.requestId });
    }
    expect(monitor.snapshot().status).toBe("running");
    expect(monitor.snapshot().metrics.samples).toBe(1);
    monitor.dispose();
  });

  it("closes pending and zero-size frames and uses graceful dispose with bounded fallback", async () => {
    const h = harness();
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    await flush();
    const pending = deferred<FakeFrame>();
    h.frameQueue.push(pending.promise);
    h.worker.respond({ type: "ready" });
    h.fireInterval();
    monitor.dispose();
    expect(h.worker.disposeMessages()).toBe(1);
    expect(h.intervals.size).toBe(0);
    const late = frame();
    pending.resolve(late);
    await flush();
    expect(late.closed).toBe(1);
    expect(h.worker.detects()).toHaveLength(0);
    // No disposed acknowledgement: bounded grace timer still terminates.
    h.advance(QUALITY_DISPOSE_TIMEOUT_MS);
    expect(h.worker.terminated).toBe(1);

    const h2 = harness();
    const zero = frame(0, 0);
    const valid = frame();
    h2.frameQueue.push(zero, valid);
    const monitor2 = createQualityMonitorWithRuntime({ video: h2.video }, h2.runtime);
    await initReady(h2, monitor2);
    expect(zero.closed).toBe(1);
    expect(h2.worker.detects()).toHaveLength(0);
    h2.fireInterval();
    await flush();
    expect(h2.worker.detects()).toHaveLength(1);
    monitor2.dispose();
    h2.worker.respond({ type: "disposed" });
    expect(h2.worker.terminated).toBe(1);

    const h3 = harness();
    h3.frameQueue.push(frame());
    const monitor3 = createQualityMonitorWithRuntime({ video: h3.video }, h3.runtime);
    await initReady(h3, monitor3);
    expect(h3.worker.detects()).toHaveLength(1);
    monitor3.dispose();
    expect(h3.worker.disposeMessages()).toBe(1);
    h3.worker.respond({ type: "disposed" });
    expect(h3.worker.terminated).toBe(1);
    const posted = h3.worker.detects()[0]!;
    h3.worker.respond({
      type: "result",
      requestId: posted.requestId,
      faceVisible: true,
      handsVisible: 1,
      upperBodyVisible: true,
    });
    expect(monitor3.snapshot().metrics.samples).toBe(0);
  });

  it("rejects a frame whose camera source changed before capture or before result", async () => {
    const h = harness();
    const pending = deferred<FakeFrame>();
    h.frameQueue.push(pending.promise, frame(), frame());
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    await initReady(h, monitor);
    expect(h.worker.detects()).toHaveLength(0);

    // Camera swap while createImageBitmap is pending: stale frame is closed and not posted.
    (h.video as unknown as { srcObject: unknown }).srcObject = { id: "camera-b" };
    const stale = frame();
    pending.resolve(stale);
    await flush();
    expect(stale.closed).toBe(1);
    expect(h.worker.detects()).toHaveLength(0);

    // Next tick captures the new camera and posts it.
    h.setNow(h.now + 2100);
    h.fireInterval();
    await flush();
    expect(h.worker.detects()).toHaveLength(1);
    const request = h.worker.detects()[0]!;

    // Camera swap again while the worker is processing: stale result is ignored.
    (h.video as unknown as { srcObject: unknown }).srcObject = { id: "camera-c" };
    h.worker.respond({
      type: "result",
      requestId: request.requestId,
      faceVisible: true,
      handsVisible: 1,
      upperBodyVisible: true,
    });
    expect(monitor.snapshot().metrics.samples).toBe(0);
    expect(monitor.snapshot().metrics.faceVisible).toBeNull();

    h.setNow(h.now + 2100);
    h.fireInterval();
    await flush();
    expect(h.worker.detects()).toHaveLength(2);
    const current = h.worker.detects()[1]!;
    h.worker.respond({
      type: "result",
      requestId: current.requestId,
      faceVisible: false,
      handsVisible: 2,
      upperBodyVisible: true,
    });
    expect(monitor.snapshot().metrics).toMatchObject({
      faceVisible: false,
      handsVisible: 2,
      upperBodyVisible: true,
      samples: 1,
    });
    monitor.dispose();
    h.worker.respond({ type: "disposed" });
  });

  it("marks transfer/capture failures unavailable instead of staying falsely running", async () => {
    const h = harness();
    h.frameQueue.push(frame());
    const monitor = createQualityMonitorWithRuntime({ video: h.video }, h.runtime);
    await flush();
    h.worker.throwOnPost = true;
    h.worker.respond({ type: "ready" });
    await flush();
    expect(monitor.snapshot().status).toBe("unavailable");
    expect(monitor.snapshot().reason).toMatch(/frame transfer failed/i);
    expect(monitor.snapshot().metrics.samples).toBe(0);
    // dispose post also throws, so cleanup terminates immediately.
    expect(h.worker.terminated).toBe(1);

    const h2 = harness();
    h2.frameQueue.push(new Error("createImageBitmap unavailable"));
    const monitor2 = createQualityMonitorWithRuntime({ video: h2.video }, h2.runtime);
    await initReady(h2, monitor2);
    expect(monitor2.snapshot().status).toBe("unavailable");
    expect(monitor2.snapshot().reason).toContain("createImageBitmap unavailable");
    expect(monitor2.snapshot().metrics.samples).toBe(0);
    expect(h2.worker.disposeMessages()).toBe(1);
    h2.worker.respond({ type: "disposed" });
    expect(h2.worker.terminated).toBe(1);
  });

  it("publishes a stable read-only status/sample event seam for acceptance", async () => {
    const h = harness();
    const events: Array<{ type: string; detail: QualitySnapshot }> = [];
    const originalWindow = (globalThis as { window?: unknown }).window;
    const originalCustomEvent = (globalThis as { CustomEvent?: unknown }).CustomEvent;
    (globalThis as { window?: unknown }).window = {
      dispatchEvent(event: { type: string; detail: QualitySnapshot }) {
        events.push({ type: event.type, detail: event.detail });
        return true;
      },
    };
    (globalThis as { CustomEvent?: unknown }).CustomEvent = class {
      readonly type: string;
      readonly detail: QualitySnapshot;
      constructor(type: string, init: { detail: QualitySnapshot }) {
        this.type = type;
        this.detail = init.detail;
      }
    };
    try {
      h.frameQueue.push(frame(), frame());
      const monitor = createQualityMonitorWithRuntime({ video: h.video, sampleIntervalMs: 2000 }, h.runtime);
      await initReady(h, monitor);
      const first = h.worker.detects()[0]!;
      h.worker.respond({
        type: "result",
        requestId: first.requestId,
        faceVisible: true,
        handsVisible: 1,
        upperBodyVisible: true,
      });
      h.setNow(h.now + 2100);
      h.fireInterval();
      await flush();
      const second = h.worker.detects()[1]!;
      h.worker.respond({
        type: "result",
        requestId: second.requestId,
        faceVisible: false,
        handsVisible: 0,
        upperBodyVisible: false,
      });
      monitor.dispose();
      h.worker.respond({ type: "disposed" });

      expect(events.every((event) => event.type === QUALITY_STATUS_EVENT)).toBe(true);
      const running = events.filter((event) => event.detail.status === "running");
      expect(running.length).toBeGreaterThanOrEqual(2);
      expect(running[0]?.detail.metrics.samples).toBe(0);
      const samples = events.filter((event) => event.detail.metrics.samples > 0);
      expect(samples.map((event) => event.detail.metrics.samples)).toEqual([1, 2]);
      expect(samples[1]!.detail.metrics.lastSampleAtMs!).toBeGreaterThan(
        samples[0]!.detail.metrics.lastSampleAtMs!,
      );
    } finally {
      if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = originalWindow;
      if (originalCustomEvent === undefined) delete (globalThis as { CustomEvent?: unknown }).CustomEvent;
      else (globalThis as { CustomEvent?: unknown }).CustomEvent = originalCustomEvent;
    }
  });

  it("does not create a worker when monitoring is unavailable in the environment", () => {
    const h = harness();
    let attempts = 0;
    const monitor = createQualityMonitorWithRuntime(
      { video: h.video },
      {
        ...h.runtime,
        createWorker: () => {
          attempts += 1;
          throw new Error("Web Workers unavailable");
        },
      },
    );
    expect(attempts).toBe(1);
    expect(monitor.snapshot().status).toBe("unavailable");
    expect(monitor.snapshot().reason).toContain("Web Workers unavailable");
    expect(monitor.snapshot().warning).toBe("none");
    expect(monitor.snapshot().metrics.samples).toBe(0);
  });
});
