import { afterEach, describe, expect, it } from "bun:test";
import { createRecorderFactory } from "./browser";
import type { RecorderHandlers } from "./types";

const originalMediaRecorder = globalThis.MediaRecorder;

class NativeMediaRecorder {
  static instances: NativeMediaRecorder[] = [];
  state: "inactive" | "recording" | "paused" = "inactive";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onerror: ((event: { error?: unknown }) => void) | null = null;
  onstop: (() => void) | null = null;
  startTimeslice: number | null = null;
  pauseCalls = 0;
  resumeCalls = 0;
  stopCalls = 0;

  constructor(readonly stream: unknown, readonly options: unknown) {
    NativeMediaRecorder.instances.push(this);
  }

  start(timesliceMs: number): void {
    this.startTimeslice = timesliceMs;
    this.state = "recording";
  }

  pause(): void {
    this.pauseCalls += 1;
    this.state = "paused";
  }

  resume(): void {
    this.resumeCalls += 1;
    this.state = "recording";
  }

  stop(): void {
    this.stopCalls += 1;
    this.state = "inactive";
  }
}

class LegacyMediaRecorder {
  state: "inactive" | "recording" = "inactive";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onerror: ((event: { error?: unknown }) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor(readonly stream: unknown, readonly options: unknown) {}

  start(): void {
    this.state = "recording";
  }

  stop(): void {
    this.state = "inactive";
  }
}

function handlersHarness() {
  const data: Blob[] = [];
  const errors: unknown[] = [];
  let stops = 0;
  const handlers: RecorderHandlers = {
    onData: (blob) => data.push(blob),
    onError: (error) => errors.push(error),
    onStop: () => {
      stops += 1;
    },
  };
  return { handlers, data, errors, stops: () => stops };
}

function installMediaRecorder(value: unknown): void {
  Object.defineProperty(globalThis, "MediaRecorder", {
    value,
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  if (originalMediaRecorder) installMediaRecorder(originalMediaRecorder);
  else delete (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
  NativeMediaRecorder.instances = [];
});

describe("createRecorderFactory", () => {
  it("exposes native pause/resume on the wrapper and routes recorder events", () => {
    installMediaRecorder(NativeMediaRecorder);
    const { handlers, data, errors, stops } = handlersHarness();
    const factory = createRecorderFactory({} as MediaStream, 2_500_000);
    const recorder = factory("video/webm;codecs=vp8", handlers);
    const native = NativeMediaRecorder.instances[0]!;

    expect(native.options).toEqual({ mimeType: "video/webm;codecs=vp8", videoBitsPerSecond: 2_500_000 });
    expect(typeof recorder.pause).toBe("function");
    expect(typeof recorder.resume).toBe("function");

    recorder.start(1000);
    expect(native.startTimeslice).toBe(1000);
    expect(recorder.state).toBe("recording");

    recorder.pause?.();
    expect(native.pauseCalls).toBe(1);
    expect(recorder.state).toBe("paused");
    recorder.resume?.();
    expect(native.resumeCalls).toBe(1);
    expect(recorder.state).toBe("recording");

    native.ondataavailable?.({ data: new Blob([Uint8Array.from([1, 2])]) });
    native.ondataavailable?.({ data: new Blob([]) });
    expect(data).toHaveLength(1);
    expect(data[0]?.size).toBe(2);

    native.onerror?.({ error: new Error("encoder failed") });
    native.onerror?.({ error: "non-error" });
    expect(errors[0]).toBeInstanceOf(Error);
    expect((errors[0] as Error).message).toBe("encoder failed");
    expect(errors[1]).toBeInstanceOf(Error);

    recorder.pause?.();
    recorder.stop();
    expect(native.stopCalls).toBe(1);
    expect(recorder.state).toBe("inactive");
    recorder.stop();
    expect(native.stopCalls).toBe(1);
    native.onstop?.();
    expect(stops()).toBe(1);
  });

  it("omits pause/resume when the browser recorder has no native methods", () => {
    installMediaRecorder(LegacyMediaRecorder);
    const { handlers } = handlersHarness();
    const factory = createRecorderFactory({} as MediaStream, 2_500_000);
    const recorder = factory("video/webm;codecs=vp8", handlers);

    expect("pause" in recorder).toBe(false);
    expect("resume" in recorder).toBe(false);
    recorder.start(1000);
    expect(recorder.state).toBe("recording");
    recorder.stop();
    expect(recorder.state).toBe("inactive");
  });
});
