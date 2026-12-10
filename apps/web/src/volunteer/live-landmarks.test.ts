import { describe, expect, it } from "bun:test";
import type { FaceLandmarkerResult, HandLandmarkerResult, PoseLandmarkerResult } from "@mediapipe/tasks-vision";
import {
  clampPixelRatio,
  computeContainRect,
  createFrameThrottle,
  createInferenceGate,
  createLandmarkOverlay,
  drawLandmarkFrame,
  normalizedToCanvas,
  nextMonotonicTimestamp,
  type LandmarkConnections,
  type LandmarkFrame,
  type LandmarkTasks,
  type OverlayLayout,
} from "./live-landmarks";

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
