import { describe, expect, it } from "bun:test";
import {
  createSelectionObserver,
  startSelectionPlayback,
  stopSelectionPlayback,
  type SelectionVideo,
} from "./selection-playback";

function harness(options: { frameCallbacks?: boolean; rejectPlay?: boolean } = {}) {
  let frame: (() => void) | null = null;
  let frameId = 0;
  let time = 0;
  let paused = true;
  let ended = false;
  let seeking = false;
  let plays = 0;
  let pauses = 0;
  let blocked = 0;
  const listeners = new Map<string, () => void>();

  const video: SelectionVideo = {
    get currentTime() { return time; },
    set currentTime(value: number) { time = value; },
    get paused() { return paused; },
    get ended() { return ended; },
    get seeking() { return seeking; },
    play() {
      plays += 1;
      if (options.rejectPlay) return Promise.reject(new Error("blocked"));
      paused = false;
      return Promise.resolve();
    },
    pause() {
      pauses += 1;
      paused = true;
    },
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener(type, listener) {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  if (options.frameCallbacks !== false) {
    video.requestVideoFrameCallback = (callback) => {
      frame = callback;
      frameId += 1;
      return frameId;
    };
    video.cancelVideoFrameCallback = () => { frame = null; };
  }

  return {
    video,
    observer: createSelectionObserver(),
    onBlocked: () => { blocked += 1; },
    setSeeking(value: boolean) { seeking = value; },
    fireFrame() {
      const callback = frame;
      frame = null;
      callback?.();
    },
    fireTimeUpdate() { listeners.get("timeupdate")?.(); },
    state() {
      return {
        time,
        paused,
        ended,
        plays,
        pauses,
        blocked,
        hasFrame: frame !== null,
        hasTimeUpdate: listeners.has("timeupdate"),
      };
    },
  };
}

describe("selection playback controller", () => {
  it("starts at the selection start and attaches exactly one frame observer", () => {
    const h = harness();
    expect(startSelectionPlayback({
      video: h.video,
      observer: h.observer,
      startMs: 2000,
      endMs: 3000,
      onBlocked: h.onBlocked,
    })).toBe(true);

    expect(h.state()).toMatchObject({
      time: 2,
      paused: false,
      plays: 1,
      hasFrame: true,
      hasTimeUpdate: false,
    });
    expect(h.observer.active).toBe(true);
  });

  it("stops once at the selection end and releases the observer", () => {
    const h = harness();
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 2000, endMs: 3000 });

    h.video.currentTime = 3.1;
    h.fireFrame();

    expect(h.state()).toMatchObject({
      time: 3,
      paused: true,
      hasFrame: false,
      hasTimeUpdate: false,
    });
    expect(h.observer.active).toBe(false);
  });

  it("does not stop on a stale position while the selection seek is still settling", () => {
    const h = harness();
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 2000, endMs: 3000 });

    h.video.currentTime = 3.1;
    h.setSeeking(true);
    h.fireFrame();
    expect(h.state()).toMatchObject({ paused: false, hasFrame: true });
    expect(h.observer.active).toBe(true);

    h.setSeeking(false);
    h.fireFrame();
    expect(h.state()).toMatchObject({ time: 3, paused: true, hasFrame: false });
  });

  it("falls back to one timeupdate listener when frame callbacks are unavailable", () => {
    const h = harness({ frameCallbacks: false });
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 2000, endMs: 3000 });
    expect(h.state()).toMatchObject({ hasFrame: false, hasTimeUpdate: true });

    h.video.currentTime = 3.1;
    h.fireTimeUpdate();
    expect(h.state()).toMatchObject({ time: 3, paused: true, hasTimeUpdate: false });
    expect(h.observer.active).toBe(false);
  });

  it("cleans up when the browser blocks playback", async () => {
    const h = harness({ rejectPlay: true });
    startSelectionPlayback({
      video: h.video,
      observer: h.observer,
      startMs: 2000,
      endMs: 3000,
      onBlocked: h.onBlocked,
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(h.state()).toMatchObject({ blocked: 1, hasFrame: false });
    expect(h.observer.active).toBe(false);
  });

  it("stops without clamping when playback is interrupted", () => {
    const h = harness();
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 2000, endMs: 3000 });

    stopSelectionPlayback(h.video, h.observer, { clampToMs: null });
    expect(h.state()).toMatchObject({ time: 2, paused: true, hasFrame: false });
    expect(h.observer.active).toBe(false);
  });

  it("refuses invalid bounds without touching the element", () => {
    const h = harness();
    expect(startSelectionPlayback({
      video: h.video,
      observer: h.observer,
      startMs: 3000,
      endMs: 2000,
    })).toBe(false);
    expect(h.state()).toMatchObject({ plays: 0, hasFrame: false });
    expect(h.observer.active).toBe(false);
  });
});
