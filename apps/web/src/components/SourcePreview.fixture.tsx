/** Browser-only component test entry; never imported by the application. */
import { createRef, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { SourcePreview, type SourcePreviewHandle, type SourcePreviewProps } from "./SourcePreview";

type Handle = SourcePreviewHandle & {
  beginScrub(kind: "trim" | "playhead"): void;
  endScrub(cancelled?: boolean): void;
  playEdited(): void;
};
type Props = SourcePreviewProps & {
  sampleId?: string | null;
  onPlayingChange?: (playing: boolean) => void;
};

const ref = createRef<Handle>();
const root = createRoot(document.getElementById("root")!);
let props: Props = {
  src: "/synthetic.mp4",
  startMs: 1000,
  endMs: 3000,
  sampleId: "a",
  diagnosticRuntime: {
    backend: { commit: "backend-test", builtAt: "2026-01-01T00:00:00.000Z" },
    servedUi: { main: "index-test.js", builtAt: 1 },
  },
};
let time = 0;
let paused = true;
let ended = false;
let seeking = false;
let ready = 1;
let writes: number[] = [];
let playCalls = 0;
let playingEvents: boolean[] = [];
let positions: number[] = [];
let resolvePlay: (() => void) | undefined;
let rejectPlay: ((reason: Error) => void) | undefined;
const playRequests: Array<{ resolve(): void; reject(reason: Error): void }> = [];
const frames = new Map<number, FrameRequestCallback>();
let frameId = 0;
let elapsed = 0;
const now = performance.now.bind(performance);
performance.now = () => now() + elapsed;
const monitorTimers = new Map<number, TimerHandler>();
let timerId = 0;
const nativeTimeout = window.setTimeout.bind(window);
const nativeClearTimeout = window.clearTimeout.bind(window);
window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
  if (timeout !== 100) return nativeTimeout(handler, timeout, ...args);
  const id = --timerId;
  monitorTimers.set(id, handler);
  return id;
}) as typeof window.setTimeout;
window.clearTimeout = (id) => {
  if (typeof id === "number" && id < 0) monitorTimers.delete(id);
  else nativeClearTimeout(id as number | undefined);
};
// These tests own media events; the placeholder URL is deliberately not a clip.
window.addEventListener("error", (event) => {
  if (event.isTrusted && event.target instanceof HTMLVideoElement) event.stopImmediatePropagation();
}, true);
window.requestAnimationFrame = (callback) => { frames.set(++frameId, callback); return frameId; };
window.cancelAnimationFrame = (id) => { frames.delete(id); };
// Browser media is controlled here to reproduce seek and play races exactly.
Object.defineProperties(HTMLMediaElement.prototype, {
  readyState: { configurable: true, get: () => ready },
  duration: { configurable: true, get: () => 10 },
  currentTime: { configurable: true, get: () => time, set: (value: number) => { time = value; writes.push(value); seeking = true; ended = false; } },
  paused: { configurable: true, get: () => paused },
  ended: { configurable: true, get: () => ended },
  seeking: { configurable: true, get: () => seeking },
});
HTMLMediaElement.prototype.play = function () {
  playCalls++;
  return new Promise<void>((resolve, reject) => { resolvePlay = resolve; rejectPlay = reject; playRequests.push({ resolve, reject }); });
};
HTMLMediaElement.prototype.pause = function () {
  if (paused) return;
  paused = true;
  this.dispatchEvent(new Event("pause"));
};
HTMLMediaElement.prototype.load = function () {};
// Keep frame-boundary enforcement separately triggerable from seek scheduling.
let videoFrame: VideoFrameRequestCallback | undefined;
HTMLVideoElement.prototype.requestVideoFrameCallback = (callback) => { videoFrame = callback; return 1; };
HTMLVideoElement.prototype.cancelVideoFrameCallback = () => { videoFrame = undefined; };
if (new URLSearchParams(location.search).has("no-frame-callback")) {
  Reflect.deleteProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback");
}

function render(next: Partial<Props> = {}) {
  props = {
    ...props, ...next,
    onPlayingChange: (value: boolean) => { playingEvents.push(value); },
    onPlayheadChange: (value: number) => { positions.push(value); },
  };
  flushSync(() => root.render(new URLSearchParams(location.search).has("strict")
    ? <StrictMode><SourcePreview {...props} ref={ref} /></StrictMode>
    : <SourcePreview {...props} ref={ref} />));
}
function event(name: string) {
  flushSync(() => document.querySelector("video")!.dispatchEvent(new Event(name)));
}
const harness = {
  render,
  command(name: keyof Handle, value?: number | "trim" | "playhead" | boolean) {
    const method = ref.current?.[name] as ((value?: number | string | boolean) => void) | undefined;
    if (!method) throw new Error(`Missing SourcePreview method: ${name}`);
    flushSync(() => method(value));
  },
  beginOwned(owner: string) {
    flushSync(() => (ref.current!.beginScrub as (kind: "trim", owner: string) => void)("trim", owner));
  },
  endOwned(owner: string) {
    flushSync(() => (ref.current!.endScrub as (cancelled: boolean, owner: string) => void)(true, owner));
  },
  frame() {
    const pending = [...frames.values()];
    frames.clear();
    flushSync(() => pending.forEach((callback) => callback(performance.now())));
  },
  enforce(mediaTime?: number) {
    flushSync(() => videoFrame?.(
      performance.now(),
      { mediaTime: mediaTime ?? time } as VideoFrameCallbackMetadata,
    ));
  },
  mediaEvent(name: string) { event(name); },
  settleSeek() { seeking = false; event("seeked"); },
  obsoleteSeek(ms: number) { time = ms / 1000; seeking = false; event("seeked"); },
  nativePosition(ms: number) { time = ms / 1000; seeking = false; },
  monitor(ms: number) {
    elapsed += ms;
    const callbacks = [...monitorTimers.values()];
    monitorTimers.clear();
    flushSync(() => callbacks.forEach(callback => { if (typeof callback === "function") callback(); }));
  },
  nativePlay() { paused = false; event("play"); },
  nativePause() { paused = true; event("pause"); },
  nativeEnd() { time = 10; paused = true; ended = true; event("pause"); event("ended"); },
  resolvePlay() { resolvePlay?.(); },
  rejectPlay() { rejectPlay?.(new Error("Blocked")); },
  rejectRequest(index: number) { playRequests[index]?.reject(new Error("Obsolete")); },
  metadata() { ready = 1; event("loadedmetadata"); },
  setLoading() { ready = 0; },
  resetWrites() { writes = []; },
  resetPositions() { positions = []; },
  state() { return { time, paused, seeking, writes: [...writes], playCalls, playingEvents: [...playingEvents], positions: [...positions] }; },
};
Object.assign(window, { previewTest: harness });
render();
