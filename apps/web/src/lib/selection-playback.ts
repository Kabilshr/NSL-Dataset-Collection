/** DOM-independent selection playback used by the review source player. */

export interface SelectionVideo {
  currentTime: number;
  readonly paused: boolean;
  readonly ended: boolean;
  readonly seeking?: boolean;
  play(): Promise<void> | void;
  pause(): void;
  requestVideoFrameCallback?(callback: () => void): number;
  cancelVideoFrameCallback?(handle: number): void;
  addEventListener?(type: "timeupdate", listener: () => void): void;
  removeEventListener?(type: "timeupdate", listener: () => void): void;
}

export interface SelectionObserver {
  active: boolean;
  frame: number | null;
  onTimeUpdate: (() => void) | null;
  token: number;
}

export function createSelectionObserver(): SelectionObserver {
  return { active: false, frame: null, onTimeUpdate: null, token: 0 };
}

export function clearSelectionObserver(
  video: SelectionVideo | null,
  observer: SelectionObserver,
): void {
  if (observer.frame != null && video?.cancelVideoFrameCallback) {
    video.cancelVideoFrameCallback(observer.frame);
  }
  if (observer.onTimeUpdate && video?.removeEventListener) {
    video.removeEventListener("timeupdate", observer.onTimeUpdate);
  }
  observer.frame = null;
  observer.onTimeUpdate = null;
}

export function stopSelectionPlayback(
  video: SelectionVideo | null,
  observer: SelectionObserver,
  options: { clampToMs?: number | null } = {},
): void {
  const wasActive = observer.active;
  observer.active = false;
  clearSelectionObserver(video, observer);
  if (!video || !wasActive) return;
  video.pause();
  if (options.clampToMs != null && Number.isFinite(options.clampToMs)) {
    video.currentTime = Math.max(0, options.clampToMs) / 1000;
  }
}

function reachedEnd(video: SelectionVideo, endMs: number): boolean {
  // A just-requested seek can still report the previous position for a frame.
  if (video.seeking) return false;
  return video.ended || video.currentTime * 1000 >= endMs - 30;
}

export function startSelectionPlayback({
  video,
  observer,
  startMs,
  endMs,
  onBlocked,
}: {
  video: SelectionVideo;
  observer: SelectionObserver;
  startMs: number;
  endMs: number;
  onBlocked?(): void;
}): boolean {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return false;

  stopSelectionPlayback(video, observer);
  const token = ++observer.token;
  observer.active = true;
  video.currentTime = Math.max(0, startMs) / 1000;

  const blocked = () => {
    if (!observer.active || observer.token !== token) return;
    observer.active = false;
    clearSelectionObserver(video, observer);
    onBlocked?.();
  };

  try {
    const play = video.play();
    if (play && typeof play.catch === "function") void play.catch(blocked);
  } catch {
    blocked();
    return true;
  }

  if (typeof video.requestVideoFrameCallback === "function") {
    const tick = () => {
      if (!observer.active || observer.token !== token) return;
      if (reachedEnd(video, endMs)) {
        stopSelectionPlayback(video, observer, { clampToMs: endMs });
        return;
      }
      observer.frame = video.requestVideoFrameCallback!(tick);
    };
    observer.frame = video.requestVideoFrameCallback(tick);
  } else if (video.addEventListener) {
    const onTimeUpdate = () => {
      if (!observer.active || observer.token !== token) return;
      if (reachedEnd(video, endMs)) {
        stopSelectionPlayback(video, observer, { clampToMs: endMs });
      }
    };
    observer.onTimeUpdate = onTimeUpdate;
    video.addEventListener("timeupdate", onTimeUpdate);
  }

  return true;
}
