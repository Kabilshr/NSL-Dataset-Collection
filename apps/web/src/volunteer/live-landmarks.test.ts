import { describe, expect, it } from "bun:test";
import type { FaceLandmarkerResult, HandLandmarkerResult, PoseLandmarkerResult } from "@mediapipe/tasks-vision";
import {
  clampPixelRatio,
  computeContainRect,
  createFrameThrottle,
  createInferenceGate,
  createLandmarkOverlay,
  createLandmarkOverlayWithRuntime,
  drawLandmarkFrame,
  LANDMARK_DISPOSE_TIMEOUT_MS,
  LANDMARK_INFERENCE_TIMEOUT_MS,
  MAX_CONSECUTIVE_LANDMARK_ERRORS,
  MODEL_LOAD_TIMEOUT_MS,
  normalizedToCanvas,
  nextMonotonicTimestamp,
  type LandmarkConnections,
  type LandmarkFrame,
  type LandmarkOverlayRuntime,
  type LandmarkTasks,
  type LandmarkWorkerPort,
  type OverlayLayout,
} from "./live-landmarks";
import type { LandmarkWorkerRequest, LandmarkWorkerResponse } from "./live-landmarks-protocol";

function fakeVideo(overrides: { readyState?: number } = {}): HTMLVideoElement {
  return {
    isConnected: true,
    videoWidth: 640,
    videoHeight: 480,
    readyState: overrides.readyState ?? 2,
    clientWidth: 640,
    clientHeight: 480,
  } as unknown as HTMLVideoElement;
}

function fakeCanvas(): HTMLCanvasElement {
  return {
    width: 640,
    height: 480,
    clientWidth: 640,
    clientHeight: 480,
    getContext: () => fakeContext(),
  } as unknown as HTMLCanvasElement;
}

function fakeContext(): CanvasRenderingContext2D {
  return { clearRect: () => undefined } as unknown as CanvasRenderingContext2D;
}

function recordingContext() {
  const calls = {
    clears: [] as number[][],
    moves: [] as Array<[number, number]>,
    lines: [] as Array<[number, number]>,
    arcs: [] as number[][],
    strokes: 0,
    fills: 0,
  };
  const ctx = {
    clearRect: (...args: number[]) => calls.clears.push(args),
    save: () => undefined,
    restore: () => undefined,
    beginPath: () => undefined,
    moveTo: (x: number, y: number) => calls.moves.push([x, y]),
    lineTo: (x: number, y: number) => calls.lines.push([x, y]),
    stroke: () => {
      calls.strokes += 1;
    },
    arc: (x: number, y: number, radius: number) => calls.arcs.push([x, y, radius]),
    fill: () => {
      calls.fills += 1;
    },
    lineCap: "round",
    lineJoin: "round",
    strokeStyle: "",
    lineWidth: 1,
    fillStyle: "",
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

function emptyFace(): FaceLandmarkerResult {
  return { faceLandmarks: [], faceBlendshapes: [], facialTransformationMatrixes: [] };
}

function emptyHand(): HandLandmarkerResult {
  return { landmarks: [], worldLandmarks: [], handednesses: [], handedness: [] };
}

function emptyPose(): PoseLandmarkerResult {
  return { landmarks: [], worldLandmarks: [] } as unknown as PoseLandmarkerResult;
}

function fakeTasks(onClose: () => void, onDetect?: () => void): LandmarkTasks {
  return {
    face: {
      detectForVideo: () => {
        onDetect?.();
        return emptyFace();
      },
    },
    hand: { detectForVideo: () => emptyHand() },
    pose: { detectForVideo: () => emptyPose() },
    connections: { hand: [], pose: [], faceOval: [], faceEyes: [], faceLips: [] },
    close: onClose,
  };
}

function fakeScheduler() {
  let nextHandle = 1;
  const callbacks = new Map<number, (time: number) => void>();
  return {
    request: (callback: (time: number) => void) => {
      const handle = nextHandle++;
      callbacks.set(handle, callback);
      return handle;
    },
    cancel: (handle: number) => {
      callbacks.delete(handle);
    },
    flush: (time: number) => {
      const pending = [...callbacks.values()];
      callbacks.clear();
      for (const callback of pending) callback(time);
    },
    pending: () => callbacks.size,
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function flush(): Promise<void> {
  await settle();
  await Promise.resolve();
}

class FakeLandmarkWorker implements LandmarkWorkerPort {
  readonly posted: Array<{ message: LandmarkWorkerRequest; transfer?: Transferable[] }> = [];
  readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  terminated = 0;
  throwOnPost = false;

  postMessage(message: LandmarkWorkerRequest, transfer?: Transferable[]): void {
    if (this.throwOnPost) throw new Error("landmark frame transfer failed");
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

  respond(data: LandmarkWorkerResponse): void {
    for (const listener of this.listeners.get("message") ?? []) listener({ data });
  }

  emitError(message: string): void {
    for (const listener of this.listeners.get("error") ?? []) listener({ message, error: new Error(message) });
  }

  detects(): Array<Extract<LandmarkWorkerRequest, { type: "detect" }>> {
    return this.posted
      .map((entry) => entry.message)
      .filter((message): message is Extract<LandmarkWorkerRequest, { type: "detect" }> => message.type === "detect");
  }

  detectTransfer(requestId: number): Transferable[] | undefined {
    return this.posted.find((entry) => entry.message.type === "detect" && entry.message.requestId === requestId)?.transfer;
  }

  disposeMessages(): number {
    return this.posted.filter((entry) => entry.message.type === "dispose").length;
  }
}

interface FakeBitmap {
  width: number;
  height: number;
  closed: number;
  close(): void;
}

function bitmap(width = 640, height = 480): FakeBitmap {
  return {
    width,
    height,
    closed: 0,
    close() {
      this.closed += 1;
    },
  };
}

const LANDMARK_ASSETS = {
  visionBundleUrl: "/quality-worker-assets/vision_bundle.js",
  wasmLoaderUrl: "/quality-worker-assets/vision_wasm_internal.js",
  wasmBinaryUrl: "/quality-worker-assets/vision_wasm_internal.wasm",
};

const READY_CONNECTIONS: LandmarkConnections = {
  hand: [{ start: 0, end: 1 }],
  pose: [],
  faceOval: [],
  faceEyes: [],
  faceLips: [],
};

function landmarkWorkerHarness() {
  let now = 1000;
  let nextId = 1;
  const timeouts = new Map<number, { fn: () => void; dueAt: number }>();
  const worker = new FakeLandmarkWorker();
  const frames: Array<FakeBitmap | Promise<FakeBitmap>> = [];
  let grabCalls = 0;
  let assetError: Error | null = null;
  const video = {
    isConnected: true,
    paused: false,
    videoWidth: 640,
    videoHeight: 480,
    readyState: 2,
    clientWidth: 640,
    clientHeight: 480,
    srcObject: { id: "camera-a" },
  } as unknown as HTMLVideoElement;
  const runtime: LandmarkOverlayRuntime = {
    createWorker: () => worker,
    loadAssets: async () => {
      if (assetError) throw assetError;
      return LANDMARK_ASSETS;
    },
    grabFrame: async () => {
      grabCalls += 1;
      const next = frames.shift();
      if (!next) return bitmap() as unknown as ImageBitmap;
      return (await next) as unknown as ImageBitmap;
    },
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timeouts.set(id, { fn, dueAt: now + ms });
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
    frames,
    get grabCalls() {
      return grabCalls;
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
  };
}

async function startWorkerOverlay(
  h: ReturnType<typeof landmarkWorkerHarness>,
  scheduler: ReturnType<typeof fakeScheduler>,
  context: CanvasRenderingContext2D,
  now: () => number,
  extra: { draw?: (ctx: CanvasRenderingContext2D, frame: LandmarkFrame, layout: OverlayLayout, connections: LandmarkConnections) => void } = {},
) {
  const overlay = createLandmarkOverlayWithRuntime(
    {
      video: h.video,
      canvas: fakeCanvas(),
      context,
      now,
      pixelRatio: () => 1,
      requestFrame: scheduler.request,
      cancelFrame: scheduler.cancel,
      ...extra,
    },
    h.runtime,
  );
  await flush();
  expect(h.worker.posted[0]).toEqual({ message: { type: "init", ...LANDMARK_ASSETS }, transfer: undefined });
  h.worker.respond({ type: "ready", connections: READY_CONNECTIONS });
  expect(overlay.snapshot().status).toBe("running");
  return overlay;
}

function handDetection() {
  return {
    face: null,
    hand: {
      landmarks: [[
        { x: 0.25, y: 0.5, z: 0, visibility: 1 },
        { x: 0.75, y: 0.5, z: 0, visibility: 1 },
      ]],
    },
    pose: null,
  };
}

describe("overlay geometry", () => {
  it("fits a source into the object-fit contain box without stretching", () => {
    const wide = computeContainRect(100, 100, 1920, 1080);
    expect(wide.width).toBe(100);
    expect(wide.height).toBeCloseTo(56.25);
    expect(wide.x).toBe(0);
    expect(wide.y).toBeCloseTo(21.875);

    const tall = computeContainRect(100, 100, 640, 480);
    expect(tall.width).toBe(100);
    expect(tall.height).toBe(75);
    expect(tall.y).toBe(12.5);
  });

  it("falls back to the full canvas when dimensions are unknown", () => {
    expect(computeContainRect(320, 240, 0, 0)).toEqual({ x: 0, y: 0, width: 320, height: 240 });
    expect(computeContainRect(0, 0, 640, 480)).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });

  it("mirrors normalized x inside the content rectangle", () => {
    const rect = { x: 10, y: 20, width: 100, height: 50 };
    expect(normalizedToCanvas({ x: 0.1, y: 0.2 }, rect, true)).toEqual({ x: 100, y: 30 });
    expect(normalizedToCanvas({ x: 0.1, y: 0.2 }, rect, false)).toEqual({ x: 20, y: 30 });
    // The centre is a fixed point of mirroring.
    expect(normalizedToCanvas({ x: 0.5, y: 0.5 }, rect, true)).toEqual({ x: 60, y: 45 });
  });

  it("draws hand connections and points mirrored to match the preview", () => {
    const { ctx, calls } = recordingContext();
    const frame: LandmarkFrame = {
      face: null,
      hand: {
        landmarks: [
          [
            { x: 0.25, y: 0.5, z: 0, visibility: 1 },
            { x: 0.75, y: 0.5, z: 0, visibility: 1 },
          ],
        ],
        worldLandmarks: [],
        handednesses: [],
        handedness: [],
      },
      pose: null,
      atMs: 0,
    };
    const layout: OverlayLayout = {
      width: 100,
      height: 100,
      dpr: 1,
      rect: { x: 0, y: 0, width: 100, height: 100 },
      mirrored: true,
    };
    const connections: LandmarkConnections = {
      hand: [{ start: 0, end: 1 }],
      pose: [],
      faceOval: [],
      faceEyes: [],
      faceLips: [],
    };

    drawLandmarkFrame(ctx, frame, layout, connections);
    expect(calls.clears).toEqual([[0, 0, 100, 100]]);
    expect(calls.moves).toEqual([[75, 50]]);
    expect(calls.lines).toEqual([[25, 50]]);
    expect(calls.arcs).toEqual([
      [75, 50, 2.1],
      [25, 50, 2.1],
    ]);
    expect(calls.strokes).toBe(1);
    expect(calls.fills).toBe(2);
  });
});

describe("overlay scheduling helpers", () => {
  it("bounds the backing-store pixel ratio", () => {
    expect(clampPixelRatio(0)).toBe(1);
    expect(clampPixelRatio(1.5)).toBe(1.5);
    expect(clampPixelRatio(3)).toBe(2);
    expect(clampPixelRatio(Number.NaN)).toBe(1);
  });

  it("keeps MediaPipe timestamps strictly increasing", () => {
    expect(nextMonotonicTimestamp(100, 90)).toBe(100);
    expect(nextMonotonicTimestamp(100, 100)).toBe(101);
    expect(nextMonotonicTimestamp(80, 100)).toBe(101);
  });

  it("throttles display-rate passes without blocking later frames", () => {
    const allow = createFrameThrottle(100);
    expect(allow(0)).toBe(true);
    expect(allow(50)).toBe(false);
    expect(allow(99)).toBe(false);
    expect(allow(100)).toBe(true);
    expect(allow(199)).toBe(false);
    expect(allow(200)).toBe(true);
  });

  it("allows at most one inference pass in flight", () => {
    let runs = 0;
    let reentrant: number | undefined;
    let gate: () => number | undefined;
    gate = createInferenceGate(() => {
      runs += 1;
      reentrant = gate();
      return runs;
    });
    expect(gate()).toBe(1);
    expect(reentrant).toBeUndefined();
    expect(runs).toBe(1);
    expect(gate()).toBe(2);
  });
});

describe("landmark overlay engine", () => {
  it("loads lazily, draws throttled frames, and disposes tasks", async () => {
    let nowMs = 1000;
    let drawn = 0;
    let closed = 0;
    const scheduler = fakeScheduler();
    const overlay = createLandmarkOverlay({
      video: fakeVideo(),
      canvas: fakeCanvas(),
      context: fakeContext(),
      now: () => nowMs,
      pixelRatio: () => 1,
      requestFrame: scheduler.request,
      cancelFrame: scheduler.cancel,
      loadTasks: async () => fakeTasks(() => { closed += 1; }),
      draw: () => { drawn += 1; },
    });

    expect(overlay.snapshot().status).toBe("loading");
    await settle();
    expect(overlay.snapshot().status).toBe("running");
    expect(scheduler.pending()).toBe(1);

    scheduler.flush(1000);
    expect(drawn).toBe(1);
    expect(overlay.snapshot().frames).toBe(1);
    expect(scheduler.pending()).toBe(1);

    nowMs = 1050;
    scheduler.flush(1050);
    expect(drawn).toBe(1);

    nowMs = 1100;
    scheduler.flush(1100);
    expect(drawn).toBe(2);
    expect(overlay.snapshot().frames).toBe(2);

    overlay.dispose();
    expect(closed).toBe(1);
    expect(scheduler.pending()).toBe(0);
    expect(overlay.snapshot().status).toBe("idle");
  });

  it("reports a truthful unavailable state when models cannot load", async () => {
    const overlay = createLandmarkOverlay({
      video: fakeVideo(),
      canvas: fakeCanvas(),
      context: fakeContext(),
      requestFrame: fakeScheduler().request,
      cancelFrame: () => undefined,
      loadTasks: async () => {
        throw new Error("missing local models");
      },
      draw: () => undefined,
    });
    await settle();
    expect(overlay.snapshot().status).toBe("unavailable");
    expect(overlay.snapshot().reason).toContain("missing local models");
    overlay.dispose();
  });

  it("closes late tasks when disposed while loading", async () => {
    let closed = 0;
    let resolveTasks: ((tasks: LandmarkTasks) => void) | undefined;
    const pending = new Promise<LandmarkTasks>((resolve) => {
      resolveTasks = resolve;
    });
    const overlay = createLandmarkOverlay({
      video: fakeVideo(),
      canvas: fakeCanvas(),
      context: fakeContext(),
      requestFrame: fakeScheduler().request,
      cancelFrame: () => undefined,
      loadTasks: () => pending,
      draw: () => undefined,
    });
    overlay.dispose();
    resolveTasks?.(fakeTasks(() => { closed += 1; }));
    await settle();
    expect(closed).toBe(1);
    expect(overlay.snapshot().status).toBe("idle");
  });

  it("does not load models when there is no 2D canvas", () => {
    let loaded = false;
    const overlay = createLandmarkOverlay({
      video: fakeVideo(),
      canvas: fakeCanvas(),
      context: null,
      loadTasks: async () => {
        loaded = true;
        return fakeTasks(() => undefined);
      },
      draw: () => undefined,
    });
    expect(overlay.snapshot().status).toBe("unavailable");
    expect(loaded).toBe(false);
  });

  it("skips detection while the preview has no decoded frame", async () => {
    let detected = 0;
    let drawn = 0;
    const scheduler = fakeScheduler();
    const video = fakeVideo({ readyState: 0 });
    const overlay = createLandmarkOverlay({
      video,
      canvas: fakeCanvas(),
      context: fakeContext(),
      requestFrame: scheduler.request,
      cancelFrame: scheduler.cancel,
      loadTasks: async () => fakeTasks(() => undefined, () => { detected += 1; }),
      draw: () => { drawn += 1; },
    });
    await settle();
    scheduler.flush(1000);
    expect(detected).toBe(0);
    expect(drawn).toBe(0);
    overlay.dispose();
  });
});

describe("landmark overlay worker", () => {
  it("defines bounded startup, inference, error, and dispose budgets", () => {
    expect(MODEL_LOAD_TIMEOUT_MS).toBe(10_000);
    expect(LANDMARK_INFERENCE_TIMEOUT_MS).toBe(5_000);
    expect(MAX_CONSECUTIVE_LANDMARK_ERRORS).toBe(3);
    expect(LANDMARK_DISPOSE_TIMEOUT_MS).toBe(250);
  });

  it("loads announcer assets in init, runs one bounded frame, draws results, and throttles", async () => {
    const h = landmarkWorkerHarness();
    const scheduler = fakeScheduler();
    const { ctx, calls } = recordingContext();
    let nowMs = 1000;
    const overlay = await startWorkerOverlay(h, scheduler, ctx, () => nowMs);
    expect(scheduler.pending()).toBe(1);

    const first = bitmap();
    const second = bitmap();
    h.frames.push(first, second);
    scheduler.flush(1000);
    await flush();
    expect(h.grabCalls).toBe(1);
    expect(h.worker.detects()).toHaveLength(1);
    const request1 = h.worker.detects()[0]!;
    expect(h.worker.detectTransfer(request1.requestId)).toEqual([first]);
    expect(first.closed).toBe(0);

    nowMs = 1050;
    scheduler.flush(1050);
    await flush();
    expect(h.grabCalls).toBe(1);

    nowMs = 1100;
    scheduler.flush(1100);
    await flush();
    expect(h.grabCalls).toBe(1);
    expect(h.worker.detects()).toHaveLength(1);

    h.worker.respond({ type: "result", requestId: request1.requestId, detection: handDetection() });
    expect(calls.clears).toEqual([[0, 0, 640, 480]]);
    expect(calls.moves).toEqual([[480, 240]]);
    expect(calls.lines).toEqual([[160, 240]]);
    expect(calls.arcs).toEqual([
      [480, 240, 2.1],
      [160, 240, 2.1],
    ]);
    expect(overlay.snapshot()).toMatchObject({ status: "running", frames: 1, lastFrameAtMs: 1000 });
    expect(scheduler.pending()).toBe(1);

    nowMs = 1200;
    scheduler.flush(1200);
    await flush();
    expect(h.grabCalls).toBe(2);
    expect(h.worker.detects()).toHaveLength(2);
    const request2 = h.worker.detects()[1]!;
    expect(h.worker.detectTransfer(request2.requestId)).toEqual([second]);
    h.worker.respond({
      type: "result",
      requestId: request2.requestId,
      detection: { face: null, hand: null, pose: null },
    });
    expect(overlay.snapshot().frames).toBe(1);
    expect(calls.clears).toHaveLength(2);

    overlay.dispose();
    expect(scheduler.pending()).toBe(0);
    expect(h.worker.disposeMessages()).toBe(1);
    h.worker.respond({ type: "disposed" });
    expect(h.worker.terminated).toBe(1);
    expect(overlay.snapshot().status).toBe("idle");
  });

  it("reports worker/asset failure truthfully and never falls back to an injected main-thread seam", async () => {
    const h = landmarkWorkerHarness();
    let legacyCalled = false;
    const overlay = createLandmarkOverlayWithRuntime(
      {
        video: h.video,
        canvas: fakeCanvas(),
        context: fakeContext(),
        loadTasks: async () => {
          legacyCalled = true;
          return fakeTasks(() => undefined);
        },
      },
      {
        ...h.runtime,
        createWorker: () => {
          throw new Error("Web Workers unavailable");
        },
      },
    );
    expect(legacyCalled).toBe(false);
    expect(overlay.snapshot().status).toBe("unavailable");
    expect(overlay.snapshot().reason).toContain("Web Workers unavailable");

    const h2 = landmarkWorkerHarness();
    h2.failAssets(new Error("landmark asset bundle unavailable"));
    const overlay2 = createLandmarkOverlayWithRuntime(
      { video: h2.video, canvas: fakeCanvas(), context: fakeContext() },
      h2.runtime,
    );
    await flush();
    expect(overlay2.snapshot().status).toBe("unavailable");
    expect(overlay2.snapshot().reason).toContain("landmark asset bundle unavailable");
    expect(h2.worker.disposeMessages()).toBe(1);
    h2.worker.respond({ type: "disposed" });
    expect(h2.worker.terminated).toBe(1);

    const h3 = landmarkWorkerHarness();
    const overlay3 = createLandmarkOverlayWithRuntime(
      { video: h3.video, canvas: fakeCanvas(), context: fakeContext() },
      h3.runtime,
    );
    await flush();
    h3.worker.respond({ type: "unavailable", reason: "missing local models" });
    expect(overlay3.snapshot().status).toBe("unavailable");
    expect(overlay3.snapshot().reason).toContain("missing local models");
    h3.worker.respond({ type: "disposed" });
    expect(h3.worker.terminated).toBe(1);
  });

  it("bounds startup failure with a timeout and cleanup", async () => {
    const h = landmarkWorkerHarness();
    const scheduler = fakeScheduler();
    const overlay = createLandmarkOverlayWithRuntime(
      {
        video: h.video,
        canvas: fakeCanvas(),
        context: fakeContext(),
        requestFrame: scheduler.request,
        cancelFrame: scheduler.cancel,
      },
      h.runtime,
    );
    await flush();
    expect(h.worker.posted[0]?.message.type).toBe("init");
    h.advance(MODEL_LOAD_TIMEOUT_MS - 1);
    expect(overlay.snapshot().status).toBe("loading");
    h.advance(1);
    expect(overlay.snapshot().status).toBe("unavailable");
    expect(overlay.snapshot().reason).toMatch(/timed out/i);
    expect(h.worker.disposeMessages()).toBe(1);
    h.advance(LANDMARK_DISPOSE_TIMEOUT_MS);
    expect(h.worker.terminated).toBe(1);
    expect(scheduler.pending()).toBe(0);
  });

  it("bounds hung capture and stalled inference with visible unavailable status", async () => {
    const scheduler = fakeScheduler();
    const h = landmarkWorkerHarness();
    let resolveGrab!: (value: FakeBitmap) => void;
    h.frames.push(new Promise<FakeBitmap>((resolve) => { resolveGrab = resolve; }));
    let nowMs = 1000;
    const { ctx } = recordingContext();
    const overlay = await startWorkerOverlay(h, scheduler, ctx, () => nowMs);
    scheduler.flush(1000);
    await flush();
    expect(h.grabCalls).toBe(1);
    expect(h.worker.detects()).toHaveLength(0);
    h.advance(LANDMARK_INFERENCE_TIMEOUT_MS - 1);
    expect(overlay.snapshot().status).toBe("running");
    h.advance(1);
    expect(overlay.snapshot().status).toBe("unavailable");
    expect(overlay.snapshot().reason).toMatch(/timed out/i);
    expect(h.worker.disposeMessages()).toBe(1);
    h.advance(LANDMARK_DISPOSE_TIMEOUT_MS);
    expect(h.worker.terminated).toBe(1);
    const late = bitmap();
    resolveGrab(late);
    await flush();
    expect(late.closed).toBe(1);
    expect(h.worker.detects()).toHaveLength(0);

    const h2 = landmarkWorkerHarness();
    const scheduler2 = fakeScheduler();
    const { ctx: ctx2, calls: calls2 } = recordingContext();
    const now2 = 1000;
    const overlay2 = await startWorkerOverlay(h2, scheduler2, ctx2, () => now2);
    h2.frames.push(bitmap());
    scheduler2.flush(1000);
    await flush();
    expect(h2.worker.detects()).toHaveLength(1);
    h2.advance(LANDMARK_INFERENCE_TIMEOUT_MS);
    expect(overlay2.snapshot().status).toBe("unavailable");
    expect(overlay2.snapshot().reason).toMatch(/timed out/i);
    h2.worker.respond({
      type: "result",
      requestId: h2.worker.detects()[0]!.requestId,
      detection: handDetection(),
    });
    expect(overlay2.snapshot().frames).toBe(0);
    expect(calls2.moves).toHaveLength(0);
    expect(h2.worker.disposeMessages()).toBe(1);
    h2.advance(LANDMARK_DISPOSE_TIMEOUT_MS);
    expect(h2.worker.terminated).toBe(1);
  });

  it("uses graceful dispose with bounded fallback and cancels frames on unmount", async () => {
    const h = landmarkWorkerHarness();
    const scheduler = fakeScheduler();
    const { ctx, calls } = recordingContext();
    let nowMs = 1000;
    const overlay = await startWorkerOverlay(h, scheduler, ctx, () => nowMs);
    h.frames.push(bitmap());
    scheduler.flush(1000);
    await flush();
    const request = h.worker.detects()[0]!;
    expect(scheduler.pending()).toBe(1);
    overlay.dispose();
    expect(scheduler.pending()).toBe(0);
    expect(calls.clears.length).toBeGreaterThanOrEqual(1);
    expect(h.worker.disposeMessages()).toBe(1);
    expect(h.worker.terminated).toBe(0);
    h.worker.respond({
      type: "result",
      requestId: request.requestId,
      detection: handDetection(),
    });
    expect(overlay.snapshot().frames).toBe(0);
    expect(overlay.snapshot().status).toBe("idle");
    h.advance(LANDMARK_DISPOSE_TIMEOUT_MS);
    expect(h.worker.terminated).toBe(1);

    const h2 = landmarkWorkerHarness();
    const scheduler2 = fakeScheduler();
    const overlay2 = await startWorkerOverlay(h2, scheduler2, ctx, () => 1000);
    overlay2.dispose();
    expect(h2.worker.disposeMessages()).toBe(1);
    expect(h2.worker.terminated).toBe(0);
    h2.advance(LANDMARK_DISPOSE_TIMEOUT_MS);
    expect(h2.worker.terminated).toBe(1);
  });

  it("closes stale frames and ignores stale results after a camera swap", async () => {
    const h = landmarkWorkerHarness();
    const scheduler = fakeScheduler();
    const { ctx, calls } = recordingContext();
    let nowMs = 1000;
    let resolveGrab!: (value: FakeBitmap) => void;
    h.frames.push(new Promise<FakeBitmap>((resolve) => { resolveGrab = resolve; }));
    const overlay = await startWorkerOverlay(h, scheduler, ctx, () => nowMs);
    scheduler.flush(1000);
    await flush();
    expect(h.grabCalls).toBe(1);
    (h.video as unknown as { srcObject: unknown }).srcObject = { id: "camera-b" };
    const stale = bitmap();
    resolveGrab(stale);
    await flush();
    expect(stale.closed).toBe(1);
    expect(h.worker.detects()).toHaveLength(0);

    nowMs = 1200;
    scheduler.flush(1200);
    await flush();
    expect(h.worker.detects()).toHaveLength(1);
    const request = h.worker.detects()[0]!;
    (h.video as unknown as { srcObject: unknown }).srcObject = { id: "camera-c" };
    h.worker.respond({ type: "result", requestId: request.requestId, detection: handDetection() });
    expect(overlay.snapshot().frames).toBe(0);
    expect(calls.moves).toHaveLength(0);

    nowMs = 1400;
    scheduler.flush(1400);
    await flush();
    expect(h.worker.detects()).toHaveLength(2);
    const current = h.worker.detects()[1]!;
    h.worker.respond({ type: "result", requestId: current.requestId, detection: handDetection() });
    expect(overlay.snapshot().frames).toBe(1);
    expect(calls.moves).toHaveLength(1);
    overlay.dispose();
    h.worker.respond({ type: "disposed" });
  });

  it("does not count empty detections as drawn frames and clears the stale outline", async () => {
    const h = landmarkWorkerHarness();
    const scheduler = fakeScheduler();
    const { ctx, calls } = recordingContext();
    let nowMs = 1000;
    const overlay = await startWorkerOverlay(h, scheduler, ctx, () => nowMs);
    h.frames.push(bitmap(), bitmap());
    scheduler.flush(1000);
    await flush();
    const first = h.worker.detects()[0]!;
    h.worker.respond({ type: "result", requestId: first.requestId, detection: handDetection() });
    expect(overlay.snapshot()).toMatchObject({ frames: 1, lastFrameAtMs: 1000 });
    expect(calls.moves).toHaveLength(1);
    expect(calls.clears).toHaveLength(1);

    nowMs = 1200;
    scheduler.flush(1200);
    await flush();
    const second = h.worker.detects()[1]!;
    h.worker.respond({
      type: "result",
      requestId: second.requestId,
      detection: {
        face: { faceLandmarks: [[]] },
        hand: { landmarks: [[]] },
        pose: { landmarks: [[]] },
      },
    });
    expect(overlay.snapshot()).toMatchObject({ status: "running", frames: 1, lastFrameAtMs: 1000 });
    expect(calls.moves).toHaveLength(1);
    expect(calls.clears).toHaveLength(2);
    overlay.dispose();
    h.worker.respond({ type: "disposed" });
  });

  it("turns repeated detector errors unavailable boundedly and clears stale outlines", async () => {
    const h = landmarkWorkerHarness();
    const scheduler = fakeScheduler();
    const { ctx, calls } = recordingContext();
    let nowMs = 1000;
    const overlay = await startWorkerOverlay(h, scheduler, ctx, () => nowMs);
    h.frames.push(bitmap(), bitmap(), bitmap(), bitmap());
    scheduler.flush(1000);
    await flush();
    const initial = h.worker.detects()[0]!;
    h.worker.respond({ type: "result", requestId: initial.requestId, detection: handDetection() });
    expect(overlay.snapshot().frames).toBe(1);
    const clearsAfterFrame = calls.clears.length;

    for (let index = 1; index <= MAX_CONSECUTIVE_LANDMARK_ERRORS; index += 1) {
      nowMs += 200;
      scheduler.flush(nowMs);
      await flush();
      const request = h.worker.detects().at(-1)!;
      h.worker.respond({
        type: "detect-error",
        requestId: request.requestId,
        reason: "hand detector failed",
      });
      expect(overlay.snapshot().frames).toBe(1);
      expect(calls.moves).toHaveLength(1);
      expect(calls.clears.length).toBeGreaterThanOrEqual(clearsAfterFrame + 1);
      if (index < MAX_CONSECUTIVE_LANDMARK_ERRORS) {
        expect(overlay.snapshot().status).toBe("running");
      }
    }
    const snapshot = overlay.snapshot();
    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.reason).toMatch(/detection failed.*consecutive|consecutive.*detection/i);
    expect(snapshot.frames).toBe(1);
    expect(h.worker.disposeMessages()).toBe(1);
    h.advance(LANDMARK_DISPOSE_TIMEOUT_MS);
    expect(h.worker.terminated).toBe(1);
  });

  it("resets consecutive detector errors after a successful frame", async () => {
    const h = landmarkWorkerHarness();
    const scheduler = fakeScheduler();
    const { ctx } = recordingContext();
    let nowMs = 1000;
    const overlay = await startWorkerOverlay(h, scheduler, ctx, () => nowMs);
    h.frames.push(bitmap(), bitmap(), bitmap(), bitmap(), bitmap());
    for (let index = 0; index < 2; index += 1) {
      scheduler.flush(nowMs);
      await flush();
      const request = h.worker.detects().at(-1)!;
      h.worker.respond({ type: "detect-error", requestId: request.requestId, reason: "transient" });
      nowMs += 200;
    }
    scheduler.flush(nowMs);
    await flush();
    const good = h.worker.detects().at(-1)!;
    h.worker.respond({ type: "result", requestId: good.requestId, detection: handDetection() });
    expect(overlay.snapshot()).toMatchObject({ status: "running", frames: 1 });
    for (let index = 0; index < 2; index += 1) {
      nowMs += 200;
      scheduler.flush(nowMs);
      await flush();
      const request = h.worker.detects().at(-1)!;
      h.worker.respond({ type: "detect-error", requestId: request.requestId, reason: "transient" });
    }
    expect(overlay.snapshot().status).toBe("running");
    expect(overlay.snapshot().frames).toBe(1);
    overlay.dispose();
    h.worker.respond({ type: "disposed" });
  });

  it("clears stale canvas outlines and discards results when the camera source swaps", async () => {
    const h = landmarkWorkerHarness();
    const scheduler = fakeScheduler();
    const { ctx, calls } = recordingContext();
    let nowMs = 1000;
    const overlay = await startWorkerOverlay(h, scheduler, ctx, () => nowMs);
    h.frames.push(bitmap(), bitmap(), bitmap());
    scheduler.flush(1000);
    await flush();
    const first = h.worker.detects()[0]!;
    h.worker.respond({ type: "result", requestId: first.requestId, detection: handDetection() });
    expect(overlay.snapshot()).toMatchObject({ frames: 1, lastFrameAtMs: 1000 });
    expect(calls.moves).toHaveLength(1);
    const clearsAfterFirst = calls.clears.length;

    nowMs = 1200;
    scheduler.flush(1200);
    await flush();
    expect(h.worker.detects()).toHaveLength(2);
    const staleRequest = h.worker.detects()[1]!;
    (h.video as unknown as { srcObject: unknown }).srcObject = { id: "camera-b" };
    // A throttled/overlap rAF tick clears the old outline immediately.
    scheduler.flush(1200);
    await flush();
    expect(calls.clears.length).toBeGreaterThan(clearsAfterFirst);
    expect(calls.moves).toHaveLength(1);
    h.worker.respond({ type: "result", requestId: staleRequest.requestId, detection: handDetection() });
    expect(overlay.snapshot()).toMatchObject({ status: "running", frames: 1, lastFrameAtMs: 1000 });
    expect(calls.moves).toHaveLength(1);

    nowMs = 1400;
    scheduler.flush(1400);
    await flush();
    expect(h.worker.detects()).toHaveLength(3);
    const fresh = h.worker.detects()[2]!;
    h.worker.respond({ type: "result", requestId: fresh.requestId, detection: handDetection() });
    expect(overlay.snapshot()).toMatchObject({ status: "running", frames: 2, lastFrameAtMs: 1400 });
    expect(calls.moves).toHaveLength(2);
    overlay.dispose();
    h.worker.respond({ type: "disposed" });
  });

  it("marks frame transfer failures unavailable and bounded-terminates", async () => {
    const h = landmarkWorkerHarness();
    const scheduler = fakeScheduler();
    const overlay = await startWorkerOverlay(h, scheduler, fakeContext(), () => 1000);
    h.worker.throwOnPost = true;
    h.frames.push(bitmap());
    scheduler.flush(1000);
    await flush();
    expect(overlay.snapshot().status).toBe("unavailable");
    expect(overlay.snapshot().reason).toMatch(/frame transfer failed/i);
    expect(h.worker.terminated).toBe(1);
  });
});
