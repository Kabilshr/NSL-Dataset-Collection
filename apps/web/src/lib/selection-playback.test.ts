import { describe, expect, it } from "bun:test";
import {
  claimNativePlayback,
  consumeInternalPause,
  createSelectionObserver,
  handleSelectionEnded,
  isNativePlaybackCurrent,
  pausePlaybackForBoundsEdit,
  pauseWithIntent,
  releaseNativePlayback,
  startNormalPlayback,
  startSelectionPlayback,
  stopSelectionPlayback,
  updateSelectionBounds,
  updateSelectionLoop,
  type SelectionVideo,
} from "./selection-playback";

type Listener = (...args: any[]) => void;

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
  let currentPresented = 0;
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
      add("frame", () => callback(0, { mediaTime: currentPresented }));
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
      currentPresented = seconds;
      seeking = false;
      ended = false;
      writes.length = 0;
    },
    fireFrame(presentedMediaSeconds?: number) {
      if (presentedMediaSeconds !== undefined) currentPresented = presentedMediaSeconds;
      const callbacks = [...(listeners.get("frame") ?? [])];
      listeners.delete("frame");
      for (const callback of callbacks) callback(0, { mediaTime: currentPresented });
    },
    fireTimeUpdate() { fire("timeupdate"); },
    fireEnded() { ended = true; paused = true; fire("ended"); },
    resolvePlay(index = 0) {
      const [resolve] = pendingPlay.splice(index, 1);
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

  it("Loop-off while actively playing cancels a pending normal start seek back to the inspection position", () => {
    const h = harness();
    h.video.play();
    h.advance(5);
    expect(h.state()).toMatchObject({ time: 5, paused: false, plays: 1 });

    startNormalPlayback({ video: h.video, observer: h.observer, startMs: 1000, endMs: 3000 });
    expect(h.observer.active).toBe(true);
    expect(h.observer.targetMs).toBe(1000);
    expect(h.state()).toMatchObject({ time: 1, paused: false, plays: 1, writes: [1000] });

    updateSelectionLoop(h.video, h.observer, false);

    expect(h.observer.active).toBe(false);
    expect(h.observer.nativePlayback).toBe(true);
    expect(h.state()).toMatchObject({
      time: 5,
      paused: false,
      plays: 1,
      pauses: 0,
      writes: [1000, 5000],
      frames: 0,
    });
    // Settling the obsolete native seek must not replay selection work or jump.
    h.settleSeek();
    expect(h.state()).toMatchObject({ time: 5, paused: false, plays: 1, pauses: 0 });
    expect(h.observer.active).toBe(false);
  });

  it("Loop-off keeps a paused pending normal start seek paused at the inspection position", () => {
    const h = harness();
    h.advance(5);
    startNormalPlayback({ video: h.video, observer: h.observer, startMs: 1000, endMs: 3000 });
    expect(h.observer.active).toBe(true);
    expect(h.state()).toMatchObject({ time: 1, paused: true, plays: 0, writes: [1000] });

    updateSelectionLoop(h.video, h.observer, false);
    expect(h.observer.active).toBe(false);
    expect(h.observer.nativePlayback).toBe(false);
    expect(h.state()).toMatchObject({
      time: 5,
      paused: true,
      plays: 0,
      pauses: 0,
      writes: [1000, 5000],
    });
    h.settleSeek();
    expect(h.state()).toMatchObject({ time: 5, paused: true, plays: 0 });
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
    expect(h.observer.active).toBe(true);
    expect(h.state().paused).toBe(false);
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

  it("cancels instead of settling when a user scrub supersedes a pending controller seek", () => {
    const h = harness();
    startSelectionPlayback({ video: h.video, observer: h.observer, startMs: 2000, endMs: 3000 });
    expect(h.state()).toMatchObject({ plays: 0, paused: true, writes: [2000] });

    // The user seek wins while the controller's start seek is still pending.
    h.video.currentTime = 9;
    h.settleSeek();

    expect(h.observer.active).toBe(false);
    expect(h.state()).toMatchObject({
      plays: 0,
      paused: true,
      frames: 0,
      timeUpdates: 0,
      seeked: 0,
      time: 9,
    });
  });

  it("cancels pending selection start work when Loop changes", () => {
    const h = harness();
    startSelectionPlayback({
      video: h.video, observer: h.observer, startMs: 1000, endMs: 2000, loop: false,
    });
    expect(h.state()).toMatchObject({ plays: 0, paused: true, writes: [1000] });

    updateSelectionLoop(h.video, h.observer, true);
    h.settleSeek();

    expect(h.observer.active).toBe(false);
    expect(h.state()).toMatchObject({ plays: 0, paused: true, frames: 0, timeUpdates: 0, seeked: 0 });
  });

  it("cancels a pending play promise when Loop changes before playback starts", async () => {
    const h = harness({ deferPlay: true });
    startSelectionPlayback({
      video: h.video, observer: h.observer, startMs: 1000, endMs: 2000, loop: false,
    });
    h.settleSeek();
    expect(h.state().plays).toBe(1);

    updateSelectionLoop(h.video, h.observer, true);
    h.resolvePlay();
    await Promise.resolve();
    await Promise.resolve();

    expect(h.observer.active).toBe(false);
    expect(h.state()).toMatchObject({ paused: true, frames: 0, timeUpdates: 0, seeked: 0 });
  });

  it("clears all selection state when playback is blocked", async () => {
    const h = harness({ rejectPlay: true });
    startSelectionPlayback({
      video: h.video, observer: h.observer, startMs: 2000, endMs: 3000, loop: true,
      onBlocked: h.onBlocked,
    });
    h.settleSeek();
    await Promise.resolve();
    await Promise.resolve();

    expect(h.observer).toMatchObject({
      active: false,
      startMs: null,
      endMs: null,
      targetMs: null,
      writtenMs: null,
      restarting: false,
      playPending: false,
      nativePlayback: false,
    });
    expect(h.state()).toMatchObject({ blocked: 1, frames: 0, timeUpdates: 0, seeked: 0, paused: true });

    // A later stop is a no-op: the blocked attempt left no active playback intent.
    const pausesBefore = h.state().pauses;
    stopSelectionPlayback(h.video, h.observer);
    expect(h.state().pauses).toBe(pausesBefore);
  });

  it("does not let an obsolete selection play promise pause a newer selection", async () => {
    const h = harness({ deferPlay: true });
    startSelectionPlayback({
      video: h.video, observer: h.observer, startMs: 1000, endMs: 2000, loop: false,
    });
    h.settleSeek(); // selection A play promise is pending

    startSelectionPlayback({
      video: h.video, observer: h.observer, startMs: 3000, endMs: 4000, loop: false,
    });
    h.settleSeek(); // selection B play promise is pending
    h.resolvePlay(1); // B starts first
    await Promise.resolve();
    await Promise.resolve();
    expect(h.observer.active).toBe(true);
    expect(h.observer.token).toBeGreaterThan(0);
    expect(h.observer.startMs).toBe(3000);
    expect(h.state()).toMatchObject({ paused: false, plays: 2 });

    h.resolvePlay(0); // obsolete A resolves after B is already playing
    await Promise.resolve();
    await Promise.resolve();

    expect(h.observer.active).toBe(true);
    expect(h.observer.startMs).toBe(3000);
    expect(h.state()).toMatchObject({ paused: false, plays: 2, frames: 1 });
  });

  it("does not let an obsolete selection promise pause newer native/manual playback", async () => {
    const h = harness({ deferPlay: true });
    startSelectionPlayback({
      video: h.video, observer: h.observer, startMs: 1000, endMs: 2000, loop: false,
    });
    h.settleSeek(); // A pending
    stopSelectionPlayback(h.video, h.observer);

    claimNativePlayback(h.observer);
    const manual = h.video.play(); // newer native/manual play
    expect(manual).toBeDefined();
    h.resolvePlay(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.state().paused).toBe(false);

    h.resolvePlay(0); // obsolete A resolves
    await Promise.resolve();
    await Promise.resolve();

    expect(h.observer.active).toBe(false);
    expect(h.state().paused).toBe(false);

    releaseNativePlayback(h.observer);
    stopSelectionPlayback(h.video, h.observer);
  });

  it("cancels a stale play that has no newer selection or native intent", async () => {
    const h = harness({ deferPlay: true });
    startSelectionPlayback({
      video: h.video, observer: h.observer, startMs: 1000, endMs: 2000, loop: false,
    });
    h.settleSeek();
    stopSelectionPlayback(h.video, h.observer);
    h.resolvePlay(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.state()).toMatchObject({ paused: true, frames: 0 });
  });

  it("normal loop playback resumes inside the selection without seeking", () => {
    const h = harness();
    h.video.currentTime = 1.5;
    h.settleSeek();
    h.advance(1.5);
    expect(startNormalPlayback({
      video: h.video, observer: h.observer, startMs: 1000, endMs: 2000, onBlocked: h.onBlocked,
    })).toBe(true);
    expect(h.observer).toMatchObject({ active: true, intent: "normal", loop: true, startMs: 1000, endMs: 2000 });
    expect(h.state()).toMatchObject({ plays: 1, paused: false, frames: 1, writes: [] });
  });

  it("normal loop playback starts at the selection start when the playhead is outside", () => {
    const h = harness();
    h.video.currentTime = 0.5;
    h.settleSeek();
    h.writes.length = 0;
    expect(startNormalPlayback({
      video: h.video, observer: h.observer, startMs: 1000, endMs: 2000,
    })).toBe(true);
    expect(h.state()).toMatchObject({ plays: 0, paused: true, writes: [1000], frames: 0 });
    h.settleSeek();
    expect(h.state()).toMatchObject({ plays: 1, paused: false, time: 1, frames: 1 });
  });

  it("enabling loop during already-playing native source observes in place without a new play or seek", () => {
    const h = harness();
    void h.video.play(); // ordinary native playback already started
    h.advance(1.4);
    const before = h.state();
    expect(startNormalPlayback({
      video: h.video, observer: h.observer, startMs: 1000, endMs: 2000,
    })).toBe(true);
    expect(before.plays).toBe(1);
    expect(h.state()).toMatchObject({ plays: 1, paused: false, frames: 1, writes: [] });
  });

  it("enabling loop during native playback outside the selection seeks to its start and then loops", () => {
    const h = harness();
    void h.video.play();
    h.advance(2.5); // past the end
    expect(startNormalPlayback({
      video: h.video, observer: h.observer, startMs: 1000, endMs: 2000,
    })).toBe(true);
    expect(h.state()).toMatchObject({ writes: [1000] });
    h.settleSeek();
    expect(h.state()).toMatchObject({ plays: 2, paused: false, time: 1, frames: 1 });

    h.advance(2.0);
    h.fireFrame();
    expect(h.observer.active).toBe(true);
    expect(h.state().writes.at(-1)).toBe(1000);
    h.settleSeek();
    expect(h.state()).toMatchObject({ plays: 3, paused: false, time: 1, frames: 1 });
  });

  it("disabling loop during normal loop playback restores unrestricted native playback without pausing", () => {
    const h = harness();
    void h.video.play();
    h.advance(1.4);
    startNormalPlayback({ video: h.video, observer: h.observer, startMs: 1000, endMs: 2000 });
    expect(h.observer).toMatchObject({ active: true, intent: "normal", nativePlayback: false });

    updateSelectionLoop(h.video, h.observer, false);

    expect(h.observer).toMatchObject({
      active: false, startMs: null, endMs: null, nativePlayback: true,
    });
    expect(h.state()).toMatchObject({ plays: 1, paused: false, frames: 0, timeUpdates: 0, seeked: 0 });
    h.advance(2.5);
    h.fireFrame(); // no bounded observer remains
    expect(h.state()).toMatchObject({ paused: false, time: 2.5 });
  });

  it("disabling loop during a pending normal-loop start cancels the pending seek without playing unrestricted", () => {
    const h = harness();
    h.video.currentTime = 0.5;
    h.settleSeek();
    h.writes.length = 0;
    startNormalPlayback({ video: h.video, observer: h.observer, startMs: 1000, endMs: 2000 });
    expect(h.state()).toMatchObject({ plays: 0, paused: true, writes: [1000] });

    updateSelectionLoop(h.video, h.observer, false);

    expect(h.observer).toMatchObject({
      active: false,
      nativePlayback: false,
      startMs: null,
      endMs: null,
      targetMs: null,
    });
    expect(h.state()).toMatchObject({ plays: 0, paused: true, frames: 0, timeUpdates: 0, seeked: 0 });

    // The native seek may still settle, but no playback starts and the next
    // ordinary Play is explicit and unrestricted.
    h.settleSeek();
    expect(h.state()).toMatchObject({ plays: 0, paused: true, frames: 0, timeUpdates: 0 });
    void h.video.play();
    expect(h.state()).toMatchObject({ plays: 1, paused: false, frames: 0 });
  });

  it("disabling loop during a pending normal-loop restart cancels the return seek and pauses at the selected end", () => {
    const h = harness();
    void h.video.play();
    h.advance(1.4);
    startNormalPlayback({
      video: h.video, observer: h.observer, startMs: 1000, endMs: 2000, onBlocked: h.onBlocked,
    });
    expect(h.state()).toMatchObject({ paused: false, frames: 1 });

    h.advance(2.0);
    h.fireFrame();
    expect(h.observer).toMatchObject({
      active: true, intent: "normal", loop: true, restarting: true,
    });
    expect(h.state().writes.at(-1)).toBe(1000);
    expect(h.state()).toMatchObject({ paused: false });

    updateSelectionLoop(h.video, h.observer, false);
    expect(h.observer).toMatchObject({
      active: false,
      startMs: null,
      endMs: null,
      restarting: false,
      nativePlayback: false,
    });
    expect(h.state()).toMatchObject({
      time: 2,
      paused: true,
      frames: 0,
      timeUpdates: 0,
      seeked: 0,
      plays: 1,
    });

    // The stale restart settlement must not return to the start or resume.
    h.settleSeek();
    expect(h.observer.active).toBe(false);
    expect(h.state()).toMatchObject({
      time: 2,
      paused: true,
      frames: 0,
      timeUpdates: 0,
      seeked: 0,
      plays: 1,
    });

    // The next ordinary Play with Loop off is unrestricted source playback.
    void h.video.play();
    expect(h.state()).toMatchObject({ paused: false, plays: 2 });
    h.advance(2.5);
    h.fireFrame();
    expect(h.observer.active).toBe(false);
    expect(h.state()).toMatchObject({ time: 2.5, paused: false, frames: 0 });
  });

  it("pauses ordinary native Loop-off playback and clears native ownership on a bounds edit", () => {
    const h = harness();
    claimNativePlayback(h.observer);
    void h.video.play();
    h.advance(1.4);
    expect(h.state()).toMatchObject({ paused: false, plays: 1 });

    pausePlaybackForBoundsEdit(h.video, h.observer);

    expect(h.observer).toMatchObject({
      active: false,
      nativePlayback: false,
    });
    expect(h.state()).toMatchObject({
      time: 1.4,
      paused: true,
      frames: 0,
      timeUpdates: 0,
      seeked: 0,
      plays: 1,
    });
    h.advance(1.8);
    h.fireFrame();
    expect(h.state()).toMatchObject({ time: 1.8, paused: true, plays: 1 });
  });

  it("pauses bounded selection playback and normal-loop playback on a bounds edit", () => {
    const selection = harness();
    startSelectionPlayback({
      video: selection.video, observer: selection.observer, startMs: 1000, endMs: 2000, loop: true,
    });
    selection.settleSeek();
    pausePlaybackForBoundsEdit(selection.video, selection.observer);
    expect(selection.observer.active).toBe(false);
    expect(selection.state()).toMatchObject({ paused: true, frames: 0, timeUpdates: 0, seeked: 0 });

    const normal = harness();
    void normal.video.play();
    normal.advance(1.4);
    startNormalPlayback({
      video: normal.video, observer: normal.observer, startMs: 1000, endMs: 2000,
    });
    pausePlaybackForBoundsEdit(normal.video, normal.observer);
    expect(normal.observer).toMatchObject({ active: false, nativePlayback: false });
    expect(normal.state()).toMatchObject({
      paused: true, frames: 0, timeUpdates: 0, seeked: 0, plays: 1,
    });
  });

  it("refuses invalid normal-loop bounds without touching playback", () => {
    const h = harness();
    expect(startNormalPlayback({
      video: h.video, observer: h.observer, startMs: 3000, endMs: 2000,
    })).toBe(false);
    h.advance(1.2);
    expect(h.state()).toMatchObject({ plays: 0, paused: true, frames: 0, writes: [] });
    expect(h.observer.active).toBe(false);
  });

  it("bounds by presented mediaTime when available instead of an ahead/behind currentTime", () => {
    const h = harness();
    startSelectionPlayback({
      video: h.video, observer: h.observer, startMs: 1000, endMs: 2000,
    });
    h.settleSeek();
    h.advance(2.05); // native clock ahead of the presented frame
    h.fireFrame(1.9); // presented frame is still inside [1000, 2000)
    expect(h.observer.active).toBe(true);
    expect(h.state()).toMatchObject({ paused: false, time: 2.05, frames: 1 });

    h.advance(1.6); // native clock behind, but the next presented frame is at the end
    h.fireFrame(2.0);
    expect(h.observer.active).toBe(false);
    expect(h.state()).toMatchObject({ paused: true, time: 2 });
  });

  it("keeps frame monitoring across a legitimate internal seek callback", () => {
    const h = harness();
    startSelectionPlayback({
      video: h.video, observer: h.observer, startMs: 1000, endMs: 3000,
    });
    h.settleSeek();
    h.video.currentTime = 1.5;
    expect(h.video.seeking).toBe(true);
    h.fireFrame();
    expect(h.state().frames).toBe(1);
    h.settleSeek();
    expect(h.observer.active).toBe(true);
  });

  it("consumes controller-owned pause events without swallowing a later real pause", () => {
    const h = harness();
    void h.video.play();
    pauseWithIntent(h.video, h.observer);
    expect(h.observer.pendingPauseEvents).toBe(1);
    expect(consumeInternalPause(h.observer)).toBe(true);
    expect(consumeInternalPause(h.observer)).toBe(false);
  });

  it("invalidates delayed native play promises through ownership tokens", () => {
    const h = harness();
    const firstToken = claimNativePlayback(h.observer);
    expect(isNativePlaybackCurrent(h.observer, firstToken)).toBe(true);
    releaseNativePlayback(h.observer);
    expect(isNativePlaybackCurrent(h.observer, firstToken)).toBe(false);
    const secondToken = claimNativePlayback(h.observer);
    expect(secondToken).not.toBe(firstToken);
    expect(isNativePlaybackCurrent(h.observer, firstToken)).toBe(false);
    expect(isNativePlaybackCurrent(h.observer, secondToken)).toBe(true);
  });

  it("updates an active bounded observer when a refresh changes bounds but not unchanged or unbounded playback", () => {
    const h = harness();
    void h.video.play();
    h.advance(1.5);
    startNormalPlayback({
      video: h.video, observer: h.observer, startMs: 1000, endMs: 2000,
    });
    const beforeSame = h.state();
    expect(updateSelectionBounds(h.video, h.observer, 1000, 2000)).toBe(true);
    expect(h.state().plays).toBe(beforeSame.plays);
    expect(h.state().writes).toEqual(beforeSame.writes);

    expect(updateSelectionBounds(h.video, h.observer, 1000, 1200)).toBe(true);
    expect(h.observer).toMatchObject({ startMs: 1000, endMs: 1200 });
    expect(h.state().writes.at(-1)).toBe(1000);
    h.settleSeek();
    expect(h.state()).toMatchObject({ paused: false, plays: 2, frames: 1 });

    const unbounded = harness();
    void unbounded.video.play();
    expect(updateSelectionBounds(unbounded.video, unbounded.observer, 1000, 1200)).toBe(false);
    expect(unbounded.state()).toMatchObject({ paused: false, plays: 1, frames: 0 });
  });
});
