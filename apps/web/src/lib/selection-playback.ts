/**
 * DOM-independent bounded selection playback for the review source element.
 *
 * Playback is never started from a stale seek or play promise: the controller
 * waits for the native `seeked` settlement, keeps one in-flight seek at most,
 * and every stop/restart bumps a token that late callbacks must match.
 */

export interface PresentedFrameMetadata {
  mediaTime?: number;
}

export interface SelectionVideo {
  currentTime: number;
  readonly paused: boolean;
  readonly ended: boolean;
  readonly seeking?: boolean;
  readonly playbackRate?: number;
  play(): Promise<void> | void;
  pause(): void;
  requestVideoFrameCallback?(callback: (now: number, metadata?: PresentedFrameMetadata) => void): number;
  cancelVideoFrameCallback?(handle: number): void;
  addEventListener?(type: "timeupdate" | "seeked", listener: () => void): void;
  removeEventListener?(type: "timeupdate" | "seeked", listener: () => void): void;
}

export type SelectionIntent = "selection" | "normal";

export interface SelectionObserver {
  active: boolean;
  /** Bumped by every stop/new selection; late callbacks compare it. */
  token: number;
  frame: number | null;
  onTimeUpdate: (() => void) | null;
  onSeeked: (() => void) | null;
  startMs: number | null;
  endMs: number | null;
  /** Latest requested settle target, or null when no seek is pending. */
  targetMs: number | null;
  /** The target last written to `currentTime`, to avoid duplicate writes. */
  writtenMs: number | null;
  /** Inspection position captured before a pending normal-playback start seek. */
  pendingStartOriginMs: number | null;
  loop: boolean;
  intent: SelectionIntent;
  restarting: boolean;
  /** True while a returned play promise has not yet settled. */
  playPending: boolean;
  /** True while newer native/manual playback owns the element. */
  nativePlayback: boolean;
  /** Monotonic ownership token for native play promises and pause events. */
  nativeToken: number;
  /** Controller-issued pause events still awaiting delivery must not cancel a newer owner. */
  pendingPauseEvents: number;
  onBlocked?: () => void;
}

export interface SelectionOptions {
  video: SelectionVideo;
  observer: SelectionObserver;
  startMs: number;
  endMs: number;
  loop?: boolean;
  onBlocked?(): void;
}

const SAME_TARGET_MS = 1;
// Reuses the existing documented native clock settlement bound from
// SourcePreview (`NATIVE_SEEK_CLOCK_TOLERANCE_MS = 100` at 1x, scaled by
// playback rate). Native currentTime can be frame-quantized and can advance
// before `seeked`; this is a seek-settlement bound, not frame accuracy.
const NATIVE_SEEK_CLOCK_TOLERANCE_MS = 100;

export function createSelectionObserver(): SelectionObserver {
  return {
    active: false,
    token: 0,
    frame: null,
    onTimeUpdate: null,
    onSeeked: null,
    startMs: null,
    endMs: null,
    targetMs: null,
    writtenMs: null,
    pendingStartOriginMs: null,
    loop: false,
    intent: "selection",
    restarting: false,
    playPending: false,
    nativePlayback: false,
    nativeToken: 0,
    pendingPauseEvents: 0,
  };
}

/** Pause the element while marking the resulting pause event as controller-owned. */
export function pauseWithIntent(video: SelectionVideo | null, observer: SelectionObserver): void {
  if (!video || video.paused) return;
  observer.pendingPauseEvents += 1;
  try {
    video.pause();
  } catch {
    observer.pendingPauseEvents = Math.max(0, observer.pendingPauseEvents - 1);
  }
}

/** Consume a controller-issued pause event; returns false for a real user/native pause. */
export function consumeInternalPause(observer: SelectionObserver): boolean {
  if (observer.pendingPauseEvents <= 0) return false;
  observer.pendingPauseEvents -= 1;
  return true;
}

function removeListener(
  video: SelectionVideo | null,
  type: "timeupdate" | "seeked",
  listener: (() => void) | null,
) {
  if (listener && video?.removeEventListener) video.removeEventListener(type, listener);
}

export function clearSelectionObserver(
  video: SelectionVideo | null,
  observer: SelectionObserver,
): void {
  if (observer.frame != null && video?.cancelVideoFrameCallback) {
    video.cancelVideoFrameCallback(observer.frame);
  }
  observer.frame = null;
  removeListener(video, "timeupdate", observer.onTimeUpdate);
  observer.onTimeUpdate = null;
  removeListener(video, "seeked", observer.onSeeked);
  observer.onSeeked = null;
}

function detachSelection(video: SelectionVideo | null, observer: SelectionObserver): void {
  observer.token += 1;
  observer.active = false;
  observer.startMs = null;
  observer.endMs = null;
  observer.targetMs = null;
  observer.writtenMs = null;
  observer.pendingStartOriginMs = null;
  observer.restarting = false;
  observer.playPending = false;
  observer.onBlocked = undefined;
  clearSelectionObserver(video, observer);
}

/**
 * Cancel any playback or pending seek. `clampToMs` is applied only after the
 * element has paused, so it becomes the latest inspection target.
 */
export function stopSelectionPlayback(
  video: SelectionVideo | null,
  observer: SelectionObserver,
  options: { clampToMs?: number | null } = {},
): void {
  const wasActive = observer.active || observer.token > 0 && observer.startMs != null;
  detachSelection(video, observer);
  if (!video || !wasActive) return;

  pauseWithIntent(video, observer);
  if (options.clampToMs != null && Number.isFinite(options.clampToMs)) {
    try {
      video.currentTime = Math.max(0, options.clampToMs) / 1000;
    } catch {
      // A detached element can reject a seek; cancellation still succeeded.
    }
  }
}

/**
 * A real edit to the effective interval pauses bounded or ordinary native
 * playback and leaves the element paused for explicit user action.
 */
export function pausePlaybackForBoundsEdit(
  video: SelectionVideo | null,
  observer: SelectionObserver,
): void {
  const wasActive = observer.active;
  releaseNativePlayback(observer);
  if (wasActive) stopSelectionPlayback(video, observer);
  if (!video || video.paused) return;
  pauseWithIntent(video, observer);
}

/** Record that newer native/manual playback owns the element. */
export function claimNativePlayback(observer: SelectionObserver): number {
  observer.nativePlayback = true;
  observer.nativeToken += 1;
  return observer.nativeToken;
}

export function releaseNativePlayback(observer: SelectionObserver): void {
  observer.nativePlayback = false;
  observer.nativeToken += 1;
}

export function isNativePlaybackCurrent(observer: SelectionObserver, token: number): boolean {
  return observer.nativePlayback && observer.nativeToken === token;
}

function atTarget(video: SelectionVideo, targetMs: number): boolean {
  return !video.seeking &&
    Number.isFinite(video.currentTime) &&
    Math.abs(video.currentTime * 1000 - targetMs) <= SAME_TARGET_MS;
}

function settledAtTarget(video: SelectionVideo, targetMs: number): boolean {
  if (video.seeking || !Number.isFinite(video.currentTime)) return false;
  const rate = Number.isFinite(video.playbackRate) && (video.playbackRate ?? 0) > 0
    ? Math.max(1, video.playbackRate ?? 1)
    : 1;
  return Math.abs(video.currentTime * 1000 - targetMs) <= NATIVE_SEEK_CLOCK_TOLERANCE_MS * rate;
}

export function startSelectionPlayback({
  video,
  observer,
  startMs,
  endMs,
  loop = false,
  onBlocked,
}: SelectionOptions): boolean {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return false;

  stopSelectionPlayback(video, observer, { clampToMs: null });
  if (!video.paused) pauseWithIntent(video, observer);
  const token = ++observer.token;
  observer.active = true;
  observer.intent = "selection";
  observer.startMs = Math.max(0, startMs);
  observer.endMs = endMs;
  observer.loop = loop;
  observer.restarting = false;
  observer.playPending = false;
  observer.nativePlayback = false;
  observer.nativeToken += 1;
  observer.pendingStartOriginMs = null;
  observer.onBlocked = onBlocked;

  ensureSeekedListener(video, observer, token);
  requestSeek(video, observer, token, observer.startMs);
  return true;
}

export interface NormalPlaybackOptions {
  video: SelectionVideo;
  observer: SelectionObserver;
  startMs: number;
  endMs: number;
  onBlocked?(): void;
}

/**
 * Normal source playback with Loop enabled. It is constrained to the selected
 * interval: inside the interval it continues in place (or resumes from the
 * current position when paused), otherwise it seeks to the interval start.
 */
export function startNormalPlayback({
  video,
  observer,
  startMs,
  endMs,
  onBlocked,
}: NormalPlaybackOptions): boolean {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return false;

  stopSelectionPlayback(video, observer);
  const token = ++observer.token;
  observer.active = true;
  observer.intent = "normal";
  observer.startMs = Math.max(0, startMs);
  observer.endMs = endMs;
  observer.loop = true;
  observer.restarting = false;
  observer.playPending = false;
  observer.nativePlayback = false;
  observer.nativeToken += 1;
  observer.pendingStartOriginMs = null;
  observer.onBlocked = onBlocked;

  const currentMs = Number.isFinite(video.currentTime) ? video.currentTime * 1000 : Number.NaN;
  const inside = !video.ended && Number.isFinite(currentMs) &&
    currentMs >= observer.startMs && currentMs < observer.endMs;
  if (inside) {
    if (!video.paused) {
      attachFrameObserver(video, observer, token);
    } else {
      observer.pendingStartOriginMs = Number.isFinite(currentMs) ? currentMs : null;
      requestSeek(video, observer, token, currentMs);
    }
    return true;
  }
  observer.pendingStartOriginMs = Number.isFinite(currentMs) ? currentMs : null;
  requestSeek(video, observer, token, observer.startMs);
  return true;
}

/**
 * Loop changes: disabling during normal play restores unrestricted native
 * source playback without pausing; Play Selection cancels pending work and
 * finishes once/pauses at its end; pending selection starts are invalidated.
 */
export function updateSelectionLoop(
  video: SelectionVideo | null,
  observer: SelectionObserver,
  loop: boolean,
): void {
  observer.loop = loop;
  if (!observer.active) return;
  if (observer.intent === "normal") {
    if (!loop) {
      if (observer.restarting) {
        // A pending end-to-start return seek is part of the loop, not ordinary
        // playback. Cancel it at the selected end and remain paused; the next
        // explicit Play is unrestricted source inspection.
        stopSelectionPlayback(video, observer, { clampToMs: observer.endMs });
      } else if (observer.targetMs != null) {
        if (video == null) {
          stopSelectionPlayback(video, observer);
        } else if (video.paused) {
          // Cancelling Loop while the initial bounded seek is still pending must
          // not start unrestricted playback before that seek settles. Redirect
          // the pending seek back to the captured inspection position and stay
          // paused; the next explicit Play is unrestricted.
          const origin = observer.pendingStartOriginMs;
          stopSelectionPlayback(
            video,
            observer,
            origin != null && Number.isFinite(origin) ? { clampToMs: origin } : {},
          );
        } else {
          // Actively playing ordinary playback outside the interval: disabling
          // Loop restores unrestricted playback without pausing, and must not
          // let the obsolete start seek jump. Replace that target with the
          // captured inspection position instead of queuing a competing seek.
          restoreUnrestrictedPlayback(video, observer, {
            replacePendingWithMs: observer.pendingStartOriginMs,
          });
        }
      } else {
        restoreUnrestrictedPlayback(video, observer);
      }
    }
    return;
  }
  if (observer.restarting) {
    if (!loop) stopSelectionPlayback(video, observer, { clampToMs: observer.endMs });
    return;
  }
  if (observer.targetMs != null || (observer.playPending && (video == null || video.paused))) {
    stopSelectionPlayback(video, observer);
  }
}

function restoreUnrestrictedPlayback(
  video: SelectionVideo | null,
  observer: SelectionObserver,
  options: { replacePendingWithMs?: number | null } = {},
): void {
  const onBlocked = observer.onBlocked;
  detachSelection(video, observer);
  if (!video) return;
  const token = observer.token;
  const nativeToken = claimNativePlayback(observer);
  const replaceMs = options.replacePendingWithMs;
  if (replaceMs != null && Number.isFinite(replaceMs)) {
    try {
      video.currentTime = Math.max(0, replaceMs) / 1000;
    } catch {
      // A detached element cannot redirect the pending seek; transport is paused.
    }
  }
  if (!video.paused) return;
  let result: Promise<void> | void;
  try {
    result = video.play();
  } catch {
    if (observer.token === token && isNativePlaybackCurrent(observer, nativeToken)) {
      releaseNativePlayback(observer);
    }
    onBlocked?.();
    return;
  }
  if (result && typeof result.then === "function") {
    void result.catch(() => {
      if (observer.token !== token || observer.active || !isNativePlaybackCurrent(observer, nativeToken)) return;
      releaseNativePlayback(observer);
      onBlocked?.();
    });
  }
}

/**
 * A same-sample refresh can replace the effective interval without a trim.
 * Active bounded playback must not retain stale bounds, while unchanged bounds
 * and unbounded (Loop-off) playback are left untouched.
 */
export function updateSelectionBounds(
  video: SelectionVideo | null,
  observer: SelectionObserver,
  startMs: number,
  endMs: number,
): boolean {
  if (!observer.active) return false;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs <= startMs) {
    stopSelectionPlayback(video, observer);
    if (video) pauseWithIntent(video, observer);
    return false;
  }
  const nextStart = Math.max(0, startMs);
  if (observer.startMs === nextStart && observer.endMs === endMs) return true;
  observer.startMs = nextStart;
  observer.endMs = endMs;
  if (!video) return false;
  const token = observer.token;
  if (observer.targetMs != null) {
    requestSeek(video, observer, token, nextStart);
    return true;
  }
  if (!video.paused && !video.seeking) {
    const currentMs = Number.isFinite(video.currentTime) ? video.currentTime * 1000 : Number.NaN;
    if (Number.isFinite(currentMs) && (currentMs < nextStart || currentMs >= endMs)) {
      if (observer.loop) {
        restart(video, observer, token);
      } else {
        stopSelectionPlayback(video, observer, { clampToMs: currentMs < nextStart ? nextStart : endMs });
      }
      return true;
    }
  }
  attachFrameObserver(video, observer, token);
  return true;
}

/** Native `ended` is a valid end signal too; honour loop or stop at the end. */
export function handleSelectionEnded(
  video: SelectionVideo | null,
  observer: SelectionObserver,
): void {
  if (!video || !observer.active) return;
  if (observer.loop) restart(video, observer, observer.token);
  else stopSelectionPlayback(video, observer, { clampToMs: observer.endMs });
}

function ensureSeekedListener(video: SelectionVideo, observer: SelectionObserver, token: number) {
  if (observer.onSeeked || !video.addEventListener) return;
  observer.onSeeked = () => {
    if (!observer.active || observer.token !== token) return;
    const target = observer.targetMs;
    if (target == null) return; // a native/user seek, not ours
    if (target !== observer.writtenMs) {
      requestSeek(video, observer, token, target);
      return;
    }
    if (!settledAtTarget(video, target)) {
      // A user/native scrub superseded the pending controller seek. It neither
      // settles our target nor permits playback to start outside the selection.
      stopSelectionPlayback(video, observer);
      return;
    }
    observer.targetMs = null;
    observer.writtenMs = null;
    playFromSettledPosition(video, observer, token);
  };
  video.addEventListener("seeked", observer.onSeeked);
}

function requestSeek(
  video: SelectionVideo,
  observer: SelectionObserver,
  token: number,
  targetMs: number,
): void {
  if (!observer.active || observer.token !== token) return;
  observer.targetMs = targetMs;
  ensureSeekedListener(video, observer, token);
  // Keep exactly one native seek in flight: if the decoder is busy, the
  // seeked handler replaces the queued target instead of writing again.
  if (video.seeking) return;
  if (atTarget(video, targetMs)) {
    observer.targetMs = null;
    observer.writtenMs = null;
    playFromSettledPosition(video, observer, token);
    return;
  }
  observer.writtenMs = targetMs;
  try {
    video.currentTime = targetMs / 1000;
  } catch {
    observer.targetMs = null;
    observer.writtenMs = null;
    block(video, observer, token);
    return;
  }
  // Some elements settle a no-op write without dispatching `seeked`.
  if (!video.seeking) {
    observer.targetMs = null;
    playFromSettledPosition(video, observer, token);
  }
}

function playFromSettledPosition(
  video: SelectionVideo,
  observer: SelectionObserver,
  token: number,
): void {
  if (!observer.active || observer.token !== token) return;
  let result: Promise<void> | void;
  try {
    result = video.play();
  } catch {
    block(video, observer, token);
    return;
  }
  // Attach the frame observer synchronously; frames cannot advance until the
  // element actually plays, and a rejected/stale play is cancelled below.
  attachFrameObserver(video, observer, token);
  if (result && typeof result.then === "function") {
    observer.playPending = true;
    void result.then(
      () => {
        if (!observer.active || observer.token !== token) {
          // A stale play promise must not disturb a newer selection or
          // native/manual playback; only undo it when nothing newer owns the
          // element.
          if (!observer.active && !observer.nativePlayback) {
            try { if (!video.paused) video.pause(); } catch { /* detached */ }
          }
          return;
        }
        observer.playPending = false;
        observer.restarting = false;
      },
      () => block(video, observer, token),
    );
  } else {
    observer.playPending = false;
    observer.restarting = false;
  }
  if (observer.restarting && !video.paused) observer.restarting = false;
}

function block(video: SelectionVideo, observer: SelectionObserver, token: number): void {
  if (!observer.active || observer.token !== token) return;
  const onBlocked = observer.onBlocked;
  observer.active = false;
  observer.token += 1;
  observer.startMs = null;
  observer.endMs = null;
  observer.targetMs = null;
  observer.writtenMs = null;
  observer.pendingStartOriginMs = null;
  observer.restarting = false;
  observer.playPending = false;
  observer.nativePlayback = false;
  observer.nativeToken += 1;
  observer.onBlocked = undefined;
  clearSelectionObserver(video, observer);
  pauseWithIntent(video, observer);
  onBlocked?.();
}

function reachedEnd(video: SelectionVideo, endMs: number, presentedMs?: number | null): boolean {
  if (video.ended) return true;
  const observed = presentedMs != null && Number.isFinite(presentedMs)
    ? presentedMs
    : Number.isFinite(video.currentTime) ? video.currentTime * 1000 : null;
  return observed !== null && observed >= endMs;
}

function attachFrameObserver(video: SelectionVideo, observer: SelectionObserver, token: number): void {
  if (!observer.active || observer.token !== token) return;
  if (observer.frame != null || observer.onTimeUpdate) return;

  const check = (presentedMs?: number | null) => {
    if (!observer.active || observer.token !== token) return;
    if (video.seeking) {
      // The controller owns the pending seek; keep monitoring so a legitimate
      // internal seek resumes boundary checks once the element presents again.
      scheduleFrame();
      return;
    }
    const endMs = observer.endMs;
    if (endMs == null) return;
    if (reachedEnd(video, endMs, presentedMs)) {
      if (observer.loop) restart(video, observer, token);
      else stopSelectionPlayback(video, observer, { clampToMs: endMs });
      return;
    }
    scheduleFrame();
  };

  function scheduleFrame() {
    if (!observer.active || observer.token !== token) return;
    if (typeof video.requestVideoFrameCallback === "function") {
      observer.frame = video.requestVideoFrameCallback((_now, metadata) => {
        observer.frame = null;
        const mediaTime = metadata?.mediaTime;
        const presentedMs = typeof mediaTime === "number" && Number.isFinite(mediaTime) && mediaTime >= 0
          ? mediaTime * 1000
          : null;
        check(presentedMs);
      });
    }
  }

  if (typeof video.requestVideoFrameCallback === "function") {
    scheduleFrame();
    return;
  }
  if (video.addEventListener) {
    observer.onTimeUpdate = check;
    video.addEventListener("timeupdate", observer.onTimeUpdate);
  }
}

function restart(video: SelectionVideo, observer: SelectionObserver, token: number): void {
  if (!observer.active || observer.token !== token) return;
  const start = observer.startMs;
  if (start == null) return stopSelectionPlayback(video, observer, { clampToMs: observer.endMs });
  observer.restarting = true;
  if (observer.frame != null && video.cancelVideoFrameCallback) {
    video.cancelVideoFrameCallback(observer.frame);
  }
  observer.frame = null;
  removeListener(video, "timeupdate", observer.onTimeUpdate);
  observer.onTimeUpdate = null;
  requestSeek(video, observer, token, start);
}
