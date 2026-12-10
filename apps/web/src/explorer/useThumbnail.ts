import { useEffect, useRef, useState } from "react";
import {
  THUMBNAIL_MAX_ATTEMPTS,
  THUMBNAIL_MAX_RECOVERIES,
  isThumbnailRecordingConflict,
  isTransientThumbnailStatus,
  subscribeThumbnailRecovery,
  thumbnailAttemptUrl,
  thumbnailLimiter,
  thumbnailRecoveryEpoch,
  thumbnailRetryDelay,
} from "./thumbnails";

export interface ThumbnailLoader {
  src: string | null;
  failed: boolean;
  onImageError: () => void;
}

async function responseErrorMessage(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    return body.error?.message;
  } catch {
    return undefined;
  }
}

/**
 * Loads one thumbnail only when `enabled` (the tile is near the viewport).
 *
 * Transient failures (503/429/5xx, network errors) retry twice with jitter and
 * a bounded delay. A recording conflict (409) pauses quietly until the SSE
 * stream reports the source/completed stage, then retries at most twice; it
 * never polls while the recording is running. Permanent failures fall back
 * immediately. The effect aborts the in-flight request, clears pending timers,
 * unsubscribes, releases the concurrency slot and revokes the object URL on
 * unmount or when the URL/enabled state changes.
 */
export function useThumbnailLoader(url: string | undefined, enabled: boolean): ThumbnailLoader {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const objectUrlRef = useRef<string | null>(null);

  useEffect(() => {
    const revoke = () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
    revoke();
    setSrc(null);
    setFailed(false);
    if (!url || !enabled) return;

    let cancelled = false;
    let attempt = 0;
    let timer: number | undefined;
    let release: (() => void) | undefined;
    let pendingLease: ReturnType<typeof thumbnailLimiter.acquire> | undefined;
    let controller: AbortController | undefined;
    let deferred = false;
    let recoveries = 0;
    let seenRecovery = thumbnailRecoveryEpoch();
    let unsubscribeRecovery: (() => void) | undefined;

    const releaseSlot = () => {
      if (release) {
        release();
        release = undefined;
      }
    };

    const finish = () => {
      if (!cancelled) {
        setSrc(null);
        setFailed(true);
      }
    };

    const scheduleRetry = () => {
      releaseSlot();
      if (cancelled) return;
      if (attempt + 1 >= THUMBNAIL_MAX_ATTEMPTS) {
        finish();
        return;
      }
      const delay = thumbnailRetryDelay(attempt);
      timer = window.setTimeout(() => {
        timer = undefined;
        attempt += 1;
        void load();
      }, delay);
    };

    const load = async () => {
      if (cancelled) return;
      const lease = thumbnailLimiter.acquire();
      pendingLease = lease;
      const releaseLease = await lease.promise;
      pendingLease = undefined;
      if (cancelled) {
        releaseLease();
        return;
      }
      release = releaseLease;
      controller = new AbortController();
      try {
        const response = await fetch(thumbnailAttemptUrl(url, attempt), {
          signal: controller.signal,
          cache: attempt === 0 ? "default" : "no-store",
        });
        if (cancelled) {
          releaseSlot();
          return;
        }
        if (!response.ok) {
          if (response.status === 409) {
            const message = await responseErrorMessage(response);
            if (cancelled) {
              releaseSlot();
              return;
            }
            if (isThumbnailRecordingConflict(response.status, message)) {
              deferForRecording();
            } else {
              releaseSlot();
              finish();
            }
            return;
          }
          if (isTransientThumbnailStatus(response.status)) {
            scheduleRetry();
          } else {
            releaseSlot();
            finish();
          }
          return;
        }
        const blob = await response.blob();
        if (cancelled) {
          releaseSlot();
          return;
        }
        const objectUrl = URL.createObjectURL(blob);
        objectUrlRef.current = objectUrl;
        releaseSlot();
        setSrc(objectUrl);
      } catch (error) {
        const aborted = (error as { name?: string } | null)?.name === "AbortError";
        if (cancelled || aborted) {
          releaseSlot();
          return;
        }
        scheduleRetry();
      }
    };

    const retryAfterRecovery = () => {
      if (cancelled || !deferred) return;
      seenRecovery = thumbnailRecoveryEpoch();
      if (recoveries >= THUMBNAIL_MAX_RECOVERIES) {
        deferred = false;
        finish();
        return;
      }
      recoveries += 1;
      deferred = false;
      attempt = 0;
      void load();
    };

    const deferForRecording = () => {
      releaseSlot();
      deferred = true;
      if (recoveries >= THUMBNAIL_MAX_RECOVERIES) {
        deferred = false;
        finish();
        return;
      }
      // The finish event may have arrived while the 409 was in flight.
      if (thumbnailRecoveryEpoch() > seenRecovery) retryAfterRecovery();
    };

    unsubscribeRecovery = subscribeThumbnailRecovery(() => {
      // Only a deferred tile reacts; a completion that arrived while a 409 was
      // in flight is picked up by deferForRecording's epoch check below.
      if (!deferred) return;
      retryAfterRecovery();
    });

    void load();

    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      controller?.abort();
      pendingLease?.cancel();
      pendingLease = undefined;
      unsubscribeRecovery?.();
      releaseSlot();
      revoke();
    };
    // `url` and `enabled` fully describe the request; setState helpers are stable.
  }, [url, enabled]);

  const onImageError = () => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    setSrc(null);
    setFailed(true);
  };

  return { src, failed, onImageError };
}
