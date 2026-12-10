import { describe, expect, it } from "bun:test";
import {
  THUMBNAIL_MAX_ATTEMPTS,
  THUMBNAIL_MAX_CONCURRENT,
  THUMBNAIL_MAX_RECOVERIES,
  createThumbnailLimiter,
  isThumbnailRecoveryEvent,
  isThumbnailRecordingConflict,
  isTransientThumbnailStatus,
  requestThumbnailRecovery,
  subscribeThumbnailRecovery,
  thumbnailAttemptUrl,
  thumbnailRecoveryEpoch,
  thumbnailRetryDelay,
} from "./thumbnails";

const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("thumbnail retry policy", () => {
  it("backs off exponentially with jitter and a cap", () => {
    expect(thumbnailRetryDelay(0, () => 0)).toBe(300);
    expect(thumbnailRetryDelay(0, () => 1)).toBe(600);
    expect(thumbnailRetryDelay(1, () => 0)).toBe(600);
    expect(thumbnailRetryDelay(2, () => 1)).toBe(2400);
    expect(thumbnailRetryDelay(5, () => 1)).toBe(6000);
    expect(thumbnailRetryDelay(20, () => 1)).toBe(6000);
    // The deterministic bounds always stay within the configured maximum.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(thumbnailRetryDelay(attempt, () => 0)).toBeGreaterThan(0);
      expect(thumbnailRetryDelay(attempt, () => 1)).toBeLessThanOrEqual(6000);
    }
  });

  it("retries only transient failures", () => {
    expect(isTransientThumbnailStatus(503)).toBe(true);
    expect(isTransientThumbnailStatus(500)).toBe(true);
    expect(isTransientThumbnailStatus(429)).toBe(true);
    expect(isTransientThumbnailStatus(404)).toBe(false);
    expect(isTransientThumbnailStatus(415)).toBe(false);
    expect(isTransientThumbnailStatus(200)).toBe(false);
  });

  it("keeps the first URL canonical and cache-busts retries", () => {
    expect(thumbnailAttemptUrl("/thumb", 0)).toBe("/thumb");
    expect(thumbnailAttemptUrl("/thumb", 1)).toBe("/thumb?retry=1");
    expect(thumbnailAttemptUrl("/thumb?asset=1", 2)).toBe("/thumb?asset=1&retry=2");
  });

  it("keeps the attempt budget small and fixed", () => {
    expect(THUMBNAIL_MAX_ATTEMPTS).toBe(3);
    expect(THUMBNAIL_MAX_CONCURRENT).toBe(2);
    expect(THUMBNAIL_MAX_RECOVERIES).toBe(2);
  });

  it("treats only an active-recording 409 as recoverable", () => {
    expect(
      isThumbnailRecordingConflict(409, "a recording is in progress; thumbnail generation is paused"),
    ).toBe(true);
    expect(isThumbnailRecordingConflict(409, "thumbnail generation failed for this source")).toBe(false);
    expect(isThumbnailRecordingConflict(409, "sample boundaries are not set")).toBe(false);
    expect(isThumbnailRecordingConflict(503, "a recording is in progress")).toBe(false);
  });

  it("recovers only on session source/completion stages", () => {
    expect(isThumbnailRecoveryEvent("session", { stage: "source_written" })).toBe(true);
    expect(isThumbnailRecoveryEvent("session", { stage: "completed" })).toBe(true);
    expect(isThumbnailRecoveryEvent("session", { state: "completed" })).toBe(true);
    expect(isThumbnailRecoveryEvent("session", { state: "interrupted" })).toBe(true);
    expect(isThumbnailRecoveryEvent("session", { state: "failed" })).toBe(true);
    expect(isThumbnailRecoveryEvent("session", { state: "recording" })).toBe(false);
    expect(isThumbnailRecoveryEvent("session", { stage: "capture_mismatch" })).toBe(false);
    expect(isThumbnailRecoveryEvent("sample", { state: "completed" })).toBe(false);
  });

  it("notifies recovery subscribers once per completed recording and unsubscribes", () => {
    const before = thumbnailRecoveryEpoch();
    let calls = 0;
    const unsubscribe = subscribeThumbnailRecovery(() => {
      calls += 1;
    });
    requestThumbnailRecovery();
    requestThumbnailRecovery();
    expect(calls).toBe(2);
    expect(thumbnailRecoveryEpoch()).toBe(before + 2);
    unsubscribe();
    requestThumbnailRecovery();
    expect(calls).toBe(2);
  });
});

describe("thumbnail concurrency limiter", () => {
  it("never exceeds the configured number of active requests", async () => {
    const limiter = createThumbnailLimiter(2);
    const first = limiter.acquire();
    const second = limiter.acquire();
    const third = limiter.acquire();

    const releaseFirst = await first.promise;
    const releaseSecond = await second.promise;
    expect(limiter.active()).toBe(2);
    expect(limiter.queued()).toBe(1);

    let thirdGranted = false;
    third.promise.then(() => {
      thirdGranted = true;
    });
    await tick();
    expect(thirdGranted).toBe(false);

    releaseFirst();
    await tick();
    expect(thirdGranted).toBe(true);
    expect(limiter.active()).toBe(2);

    releaseSecond();
    expect(limiter.active()).toBe(1);
  });

  it("cancels a queued request without consuming a slot", async () => {
    const limiter = createThumbnailLimiter(1);
    const held = limiter.acquire();
    const release = await held.promise;
    const queued = limiter.acquire();
    expect(limiter.queued()).toBe(1);

    queued.cancel();
    expect(limiter.queued()).toBe(0);
    release();
    expect(limiter.active()).toBe(0);
  });

  it("releases idempotently", async () => {
    const limiter = createThumbnailLimiter(1);
    const lease = limiter.acquire();
    const release = await lease.promise;
    expect(limiter.active()).toBe(1);
    release();
    release();
    expect(limiter.active()).toBe(0);
  });

  it("hands a released slot to the oldest waiter", async () => {
    const limiter = createThumbnailLimiter(1);
    const first = limiter.acquire();
    const release = await first.promise;
    const second = limiter.acquire();
    const third = limiter.acquire();
    const order: string[] = [];
    second.promise.then(() => order.push("second"));
    third.promise.then(() => order.push("third"));

    release();
    await tick();
    expect(order).toEqual(["second"]);
    expect(limiter.queued()).toBe(1);
  });
});
