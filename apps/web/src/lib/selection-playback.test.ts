import { describe, expect, it } from "bun:test";
import {
  createSelectionObserver,
  handleSelectionEnded,
  startSelectionPlayback,
  stopSelectionPlayback,
  updateSelectionLoop,
  type SelectionVideo,
} from "./selection-playback";

type Listener = () => void;

/**
 * Minimal native-media double. `currentTime` writes mark the element seeking,
 * so a test must settle the seek before playback may begin. Play may be
 * deferred to reproduce play-promise races.
 */
function harness(options: {
  frameCallbacks?: boolean;
  rejectPlay?: boolean;
  deferPlay?: boolean;
} = {}) {
  let time = 0;
  let paused = true;
  let ended = false;
  let seeking = false;
  let plays = 0;
  let pauses = 0;
  let blocked = 0;
  const writes: number[] = [];
  const listeners = new Map<string, Set<Listener>>();
  const pendingPlay: Array<() => void> = [];

  const add = (type: string, listener: Listener) => {
    const set = listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    listeners.set(type, set);
  };
  const remove = (type: string, listener: Listener) => {
    listeners.get(type)?.delete(listener);
  };
  const fire = (type: string) => {
    for (const listener of [...(listeners.get(type) ?? [])]) listener();
  };

  const video: SelectionVideo = {
    get currentTime() { return time; },
    set currentTime(value: number) {
      const next = Math.round(value * 1000);
      if (Math.abs(time * 1000 - next) <= 1) {
        time = value;
        return;
      }
      time = value;
      seeking = true;
      writes.push(next);
    },
    get paused() { return paused; },
    get ended() { return ended; },
    get seeking() { return seeking; },
    play() {
      plays += 1;
      if (options.rejectPlay) return Promise.reject(new Error("blocked"));
      if (options.deferPlay) {
        return new Promise<void>((resolve) => {
          pendingPlay.push(() => { paused = false; resolve(); });
        });
      }
      paused = false;
      return Promise.resolve();
    },
    pause() {
      pauses += 1;
      paused = true;
    },
    addEventListener(type: "timeupdate" | "seeked", listener: Listener) { add(type, listener); },
    removeEventListener(type: "timeupdate" | "seeked", listener: Listener) { remove(type, listener); },
  };
  if (options.frameCallbacks !== false) {
    video.requestVideoFrameCallback = (callback) => {
      add("frame", callback);
      return 1;
    };
    video.cancelVideoFrameCallback = () => { listeners.delete("frame"); };
  }

  return {
    video,
    observer: createSelectionObserver(),
    onBlocked: () => { blocked += 1; },
    /** Finish the in-flight native seek after an optional replacement write. */
    settleSeek() {
      seeking = false;
      fire("seeked");
    },
    /** Advance the decode clock without a seek write (a playing frame). */
    advance(seconds: number) {
      time = seconds;
      seeking = false;
      ended = false;
      writes.length = 0;
    },
    fireFrame() {
      const callbacks = [...(listeners.get("frame") ?? [])];
      listeners.delete("frame");
      for (const callback of callbacks) callback();
    },
    fireTimeUpdate() { fire("timeupdate"); },
    fireEnded() { ended = true; paused = true; fire("ended"); },
    resolvePlay() {
      const resolve = pendingPlay.shift();
      resolve?.();
    },
    writes,
    state() {
      return {
        time,
        paused,
        plays,
        pauses,
        blocked,
        writes: [...writes],
        frames: listeners.get("frame")?.size ?? 0,
        timeUpdates: listeners.get("timeupdate")?.size ?? 0,
        seeked: listeners.get("seeked")?.size ?? 0,
      };
    },
  };
}

describe("selection playback controller", () => {
  it("waits for native seek settlement before it starts playback", () => {
    const h = harness();
    expect(startSelectionPlayback({
      video: h.video, observer: h.observer, startMs: 2000, endMs: 3000, onBlocked: h.onBlocked,
    })).toBe(true);

    expect(h.state()).toMatchObject({ plays: 0, paused: true, writes: [2000] });
    expect(h.observer.active).toBe(true);

    h.settleSeek();
    expect(h.state()).toMatchObject({ plays: 1, paused: false, frames: 1 });
  });

  it("starts immediately when the element is already settled at the start", () => {
    const h = harness();
    h.video.currentTime = 2;
    h.settleSeek();
    h.advance(2);
    expect(startSelectionPlayback({
      video: h.video, observer: h.observer, startMs: 2000, endMs: 3000,
    })).toBe(true);
    expect(h.state()).toMatchObject({ plays: 1, paused: false, writes: [] });
  });

  it("replaces a pending start seek with the latest target and plays only once", () => {
    const h = harness();
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 2000, endMs: 3000 });
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 2500, endMs: 3500 });
    expect(h.state()).toMatchObject({ plays: 0, writes: [2000] });

    h.settleSeek();
    expect(h.state()).toMatchObject({ plays: 0, writes: [2000, 2500] });
    h.settleSeek();
    expect(h.state()).toMatchObject({ plays: 1, time: 2.5, frames: 1 });
  });

  it("never autoplays after a stop lands between the seek and its promise", async () => {
    const h = harness({ deferPlay: true });
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 2000, endMs: 3000 });
    h.settleSeek();
    expect(h.state().plays).toBe(1);

    stopSelectionPlayback(h.video, h.observer);
    h.resolvePlay();
    await Promise.resolve();
    await Promise.resolve();

    expect(h.observer.active).toBe(false);
    expect(h.state()).toMatchObject({ paused: true, frames: 0 });
  });

  it("does nothing when a stale seek settles after the observer stopped", () => {
    const h = harness();
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 2000, endMs: 3000 });
    stopSelectionPlayback(h.video, h.observer);
    h.settleSeek();
    expect(h.state()).toMatchObject({ plays: 0, frames: 0 });
  });

  it("stops once at the selection end without loop and clamps to the end", () => {
    const h = harness();
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 2000, endMs: 3000 });
    h.settleSeek();
    h.advance(3.05);
    h.fireFrame();

    expect(h.observer.active).toBe(false);
    expect(h.state()).toMatchObject({ time: 3, paused: true, frames: 0, timeUpdates: 0 });
  });

  it("loops a short selection by seeking back through native settlement", () => {
    const h = harness();
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 1000, endMs: 1120, loop: true });
    h.settleSeek();
    expect(h.state()).toMatchObject({ plays: 1, frames: 1 });

    for (let i = 0; i < 5; i += 1) {
      h.advance(1.12);
      h.fireFrame();
      expect(h.observer.active).toBe(true);
      expect(h.state().plays).toBe(i + 1);
      h.settleSeek();
      expect(h.state()).toMatchObject({ plays: i + 2, time: 1, frames: 1 });
    }
  });

  it("cancels a pending loop restart when loop is turned off at the end", () => {
    const h = harness();
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 1000, endMs: 2000, loop: true });
    h.settleSeek();
    h.advance(2);
    h.fireFrame();
    // Restart requested a seek back to the start; the element has not settled.
    expect(h.state().writes.at(-1)).toBe(1000);

    updateSelectionLoop(h.video, h.observer, false);
    h.settleSeek();

    expect(h.observer.active).toBe(false);
    expect(h.state()).toMatchObject({ time: 2, paused: true, frames: 0 });
    expect(h.state().plays).toBe(1);
  });

  it("finishes normally when loop is turned off while still playing", () => {
    const h = harness();
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 1000, endMs: 2000, loop: true });
    h.settleSeek();
    updateSelectionLoop(h.video, h.observer, false);
    h.advance(2);
    h.fireFrame();
    expect(h.observer.active).toBe(false);
    expect(h.state()).toMatchObject({ time: 2, paused: true });
  });

  it("handles a native ended event with and without loop", () => {
    const h = harness();
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 1000, endMs: 2000, loop: false });
    h.settleSeek();
    handleSelectionEnded(h.video, h.observer);
    expect(h.state()).toMatchObject({ time: 2, paused: true });
    expect(h.observer.active).toBe(false);

    const looping = harness();
    startSelectionPlayback({ video: looping.video, observer: looping.observer, startMs: 1000, endMs: 2000, loop: true });
    looping.settleSeek();
    handleSelectionEnded(looping.video, looping.observer);
    expect(looping.observer.active).toBe(true);
    looping.settleSeek();
    expect(looping.state()).toMatchObject({ time: 1, plays: 2, paused: false });
  });

  it("falls back to one timeupdate listener when frame callbacks are unavailable", () => {
    const h = harness({ frameCallbacks: false });
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 2000, endMs: 3000 });
    h.settleSeek();
    expect(h.state()).toMatchObject({ frames: 0, timeUpdates: 1 });

    h.advance(3.1);
    h.fireTimeUpdate();
    expect(h.state()).toMatchObject({ time: 3, paused: true, timeUpdates: 0 });
    expect(h.observer.active).toBe(false);
  });

  it("cleans up when the browser blocks playback", async () => {
    const h = harness({ rejectPlay: true });
    startSelectionPlayback({
      video: h.video, observer: h.observer, startMs: 2000, endMs: 3000, onBlocked: h.onBlocked,
    });
    h.settleSeek();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.state()).toMatchObject({ blocked: 1, frames: 0 });
    expect(h.observer.active).toBe(false);
  });

  it("stops without clamping when playback is interrupted", () => {
    const h = harness();
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 2000, endMs: 3000 });
    h.settleSeek();
    stopSelectionPlayback(h.video, h.observer, { clampToMs: null });
    expect(h.state()).toMatchObject({ time: 2, paused: true, frames: 0 });
    expect(h.observer.active).toBe(false);
  });

  it("refuses invalid bounds without touching the element", () => {
    const h = harness();
    expect(startSelectionPlayback({
      video: h.video, observer: h.observer, startMs: 3000, endMs: 2000,
    })).toBe(false);
    expect(h.state()).toMatchObject({ plays: 0, frames: 0, writes: [] });
    expect(h.observer.active).toBe(false);
  });

  it("keeps a single seek listener across repeated starts", () => {
    const h = harness();
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 1000, endMs: 2000 });
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 1200, endMs: 2200 });
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 1400, endMs: 2400 });
    expect(h.state().seeked).toBe(1);
  });
});
