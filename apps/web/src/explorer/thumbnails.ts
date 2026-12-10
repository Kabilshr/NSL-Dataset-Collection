/**
 * Bounded thumbnail loading for the dataset explorer.
 *
 * Thumbnail rendering is best-effort: a busy worker answers 503, so retrying a
 * couple of times with jitter recovers most tiles without turning a browse into
 * a request storm. Only two image requests run at once, transient failures are
 * retried a fixed number of times, and every timer/request is cancelled when
 * the tile leaves the page or scrolls away before loading.
 */

export const THUMBNAIL_MAX_ATTEMPTS = 3;
export const THUMBNAIL_MAX_CONCURRENT = 2;
export const THUMBNAIL_RETRY_BASE_MS = 600;
export const THUMBNAIL_RETRY_MAX_MS = 6000;
/** A 409 recording pause may recover once per SSE completion stage; never loop. */
export const THUMBNAIL_MAX_RECOVERIES = 2;

/** Exponential backoff with 50–100% jitter, capped so retries stay responsive. */
export function thumbnailRetryDelay(attempt: number, random: () => number = Math.random): number {
  const step = Math.max(0, Math.min(Math.floor(attempt), 5));
  const base = Math.min(THUMBNAIL_RETRY_MAX_MS, THUMBNAIL_RETRY_BASE_MS * 2 ** step);
  return Math.round(base * (0.5 + random() * 0.5));
}

/** 503/429/5xx may clear; 404 and other 4xx will not. */
export function isTransientThumbnailStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * A 409 during recording is a pause, not a permanent failure: the source is
 * still being written. Other 409s (failed generation, empty image) will not
 * heal themselves and must fall back immediately.
 */
export function isThumbnailRecordingConflict(status: number, message: string | undefined): boolean {
  return status === 409 && /recording is in progress/i.test(message ?? "");
}

/** Session completion/source stages are the only times a paused thumbnail can recover. */
export function isThumbnailRecoveryEvent(type: string, payload: unknown): boolean {
  if (type !== "session" || typeof payload !== "object" || payload === null) return false;
  const record = payload as Record<string, unknown>;
  return (
    record["stage"] === "source_written" ||
    record["stage"] === "completed" ||
    record["state"] === "completed" ||
    record["state"] === "interrupted" ||
    record["state"] === "failed"
  );
}

let recoveryEpoch = 0;
const recoveryListeners = new Set<() => void>();

/** Bumped once per completed recording stage; deferred tiles may try again. */
export function thumbnailRecoveryEpoch(): number {
  return recoveryEpoch;
}

export function requestThumbnailRecovery(): void {
  recoveryEpoch += 1;
  for (const listener of recoveryListeners) listener();
}

export function subscribeThumbnailRecovery(listener: () => void): () => void {
  recoveryListeners.add(listener);
  return () => {
    recoveryListeners.delete(listener);
  };
}

/** Cache-bust retries without touching the first, canonical URL. */
export function thumbnailAttemptUrl(url: string, attempt: number): string {
  if (attempt <= 0) return url;
  return `${url}${url.includes("?") ? "&" : "?"}retry=${attempt}`;
}

interface Waiter {
  grant: (release: () => void) => void;
  cancel: () => void;
}

export interface ThumbnailLease {
  promise: Promise<() => void>;
  /** Removes a still-queued request; a granted lease is released by its owner. */
  cancel: () => void;
}

export interface ThumbnailLimiter {
  acquire: () => ThumbnailLease;
  active: () => number;
  queued: () => number;
}

/**
 * A tiny FIFO limiter. Grants are synchronous once a slot is available; the
 * caller must invoke the returned release exactly once.
 */
export function createThumbnailLimiter(maxConcurrent = THUMBNAIL_MAX_CONCURRENT): ThumbnailLimiter {
  const max = Math.max(1, Math.floor(maxConcurrent));
  let active = 0;
  const queue: Waiter[] = [];

  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active = Math.max(0, active - 1);
      const next = queue.shift();
      if (next) {
        active += 1;
        next.grant(makeRelease());
      }
    };
  };

  return {
    acquire() {
      let cancelWait: (() => void) | undefined;
      const promise = new Promise<() => void>((resolve) => {
        if (active < max) {
          active += 1;
          resolve(makeRelease());
          return;
        }
        const waiter: Waiter = {
          grant: (release) => resolve(release),
          cancel: () => {
            const index = queue.indexOf(waiter);
            if (index !== -1) queue.splice(index, 1);
            resolve(() => {});
          },
        };
        queue.push(waiter);
        cancelWait = waiter.cancel;
      });
      return {
        promise,
        cancel: () => cancelWait?.(),
      };
    },
    active: () => active,
    queued: () => queue.length,
  };
}

/** Shared limiter for every explorer tile. */
export const thumbnailLimiter = createThumbnailLimiter();
