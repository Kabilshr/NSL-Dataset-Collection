import { expect, test, type Page, type Worker } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { artifacts, csv, initialRenderFixture, json, longNepali, recorderReviewFixture, reproduction48128Fixture, reviewFixture, sandbox, seedSyntheticStoredBounds, sourceEndFixture, startRecording, vocabulary, type Server } from "./fixture";
import { findBin, toolEnv } from "../lib/tools";

let box: Awaited<ReturnType<typeof sandbox>>;
let server: Server;
let importId: string;
let diagnosticSessionId: string | undefined;
let diagnosticRequests: Array<Record<string, unknown>> = [];

test.beforeEach(async ({ page }) => {
  diagnosticSessionId = undefined;
  diagnosticRequests = [];
  box = await sandbox();
  server = await box.start();
  importId = await vocabulary(server);
  await page.route((url) => url.origin !== server.address, (route) => route.abort());
});

test.afterEach(async ({ context, page }, testInfo) => {
  try {
    if ((testInfo.title.startsWith("actual camera MediaRecorder continuity:") ||
      testInfo.title.startsWith("landmark toggle on the fake camera")) && testInfo.status !== testInfo.expectedStatus) {
      const diagnostics: Record<string, unknown> = { sessionId: diagnosticSessionId };
      diagnostics.requests = diagnosticRequests;
      try {
        diagnostics.ui = await page.evaluate(() => ({
          url: location.href,
          text: document.body.innerText,
          buttons: Array.from(document.querySelectorAll("button"), (button) => ({
            text: button.innerText, disabled: button.disabled,
            ariaDisabled: button.getAttribute("aria-disabled"),
          })),
        }));
      } catch (error) {
        diagnostics.uiError = String(error);
      }
      try {
        const trace = await page.evaluate(() => (window as any).__qaCaptureTrace ?? null);
        await Bun.write(testInfo.outputPath("capture-timing.json"), JSON.stringify(trace, null, 2));
      } catch (error) {
        diagnostics.captureTraceError = String(error);
      }
      if (diagnosticSessionId) {
        try {
          const session = await server.api(`/sessions/${diagnosticSessionId}`);
          const timeline = await server.api(`/sessions/${diagnosticSessionId}/timeline`);
          diagnostics.session = { state: session.state, sourceDurationMs: session.sourceDurationMs, durationMs: session.durationMs };
          diagnostics.timeline = { events: timeline.events, chunks: timeline.chunks };
        } catch (error) {
          diagnostics.sessionError = String(error);
        }
      }
      try {
        const { jobs } = await server.api("/jobs");
        diagnostics.jobs = jobs.map((job: any) => ({
          id: job.id, kind: job.kind, state: job.state, attempts: job.attempts,
          maxAttempts: job.maxAttempts, lastError: job.lastError,
          runAfterMs: job.runAfterMs, createdAtMs: job.createdAtMs, updatedAtMs: job.updatedAtMs,
        }));
      } catch (error) {
        diagnostics.jobsError = String(error);
      }
      try {
        await Bun.write(testInfo.outputPath("failure-diagnostics.json"), JSON.stringify(diagnostics, null, 2));
        await Bun.write(testInfo.outputPath("failure-server.log"), server.logs());
      } catch (error) {
        console.error("Failed to retain synthetic failure diagnostics:", error);
      }
    }
    await context.close();
    await server?.stop();
  } finally {
    box?.clean();
  }
});

const viewports = [[1280, 800], [1440, 900], [1512, 982], [1024, 768]] as const;
const button = (page: Page, name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
// Select only sample-navigation buttons; each row also has an adjacent action
// menu trigger and must not change the meaning of list indexing/counts.
const list = (page: Page) => page.getByRole("list", { name: "Samples" }).locator(".review-sample-select");

async function visit(page: Page, route: string) {
  await page.goto(`${server.address}/#/${route}`);
}

function markedFrames(path: string) {
  const ffmpeg = findBin("ffmpeg");
  const ffprobe = findBin("ffprobe");
  if (!ffmpeg || !ffprobe) throw new Error("FFmpeg and FFprobe are required");
  const run = (tool: string, args: string[]) => {
    const command = Bun.spawnSync([tool, ...args], { env: toolEnv(), timeout: 10_000 });
    if (command.exitCode !== 0) throw new Error(`${tool} probe failed: ${command.stderr.toString()}`);
    return command.stdout;
  };
  const bytes = run(ffmpeg, ["-v", "error", "-threads", "1", "-i", path,
    "-an", "-vf", "crop=96:12:0:0,scale=8:1:flags=neighbor,format=gray", "-fps_mode", "passthrough",
    "-threads", "1", "-f", "rawvideo", "pipe:1"]);
  const { frames } = JSON.parse(run(ffprobe, ["-v", "error", "-select_streams", "v:0",
    "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", path]).toString());
  expect(frames.length).toBeGreaterThan(1);
  expect(bytes.length).toBe(frames.length * 8);
  const firstPts = Number(frames[0].best_effort_timestamp_time);
  const decoded = frames.map((frame: { best_effort_timestamp_time: string }, index: number) => {
    const marker = bytes.subarray(index * 8, index * 8 + 8)
      .reduce((bits, brightness, bit) => brightness > 128 ? bits | (1 << bit) : bits, 0);
    return { marker, ptsMs: Math.round((Number(frame.best_effort_timestamp_time) - firstPts) * 1000) };
  }) as Array<{ marker: number; ptsMs: number }>;
  return { frames: decoded, firstPtsMs: Math.round(firstPts * 1000) };
}

test("MVP review: MediaRecorder source, approve two intervals and independently play the exported clips", async ({ page, context, browser, browserName }, testInfo) => {
  const { id, samples } = await recorderReviewFixture(page, server, importId);
  const source = await server.request(`/sessions/${id}/source`);
  expect(source.ok).toBe(true);
  const sourceBytes = await source.arrayBuffer();
  const sourceSha = new Bun.CryptoHasher("sha256").update(sourceBytes).digest("hex");
  const sourcePath = join(box.dir, "verified-source.webm");
  await Bun.write(sourcePath, sourceBytes);
  await visit(page, `review/${id}`);
  const video = page.locator("video");
  const approve = button(page, "Approve & Next");
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(video).toHaveCount(1);
  await expect(video).toHaveAttribute("controls", "");
  await expect(start).toHaveValue(String(samples[0].startMs));
  const edit = async (startMs: number, endMs: number) => {
    await start.fill(String(startMs));
    await end.fill(String(endMs));
    await end.press("Tab");
  };
  await edit(600, 2350);
  const owner = await video.elementHandle();
  const playback = await presentedFrameProbe(page);
  try {
    await button(page, "Play Selection").click();
    await expect.poll(async () => (await playback.evaluate((probe) => probe.frames))
      .filter((frame) => !frame.paused && !frame.seeking && frame.mediaMs >= 650 && frame.mediaMs < 2300).length)
      .toBeGreaterThan(4);
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => ({
      paused: element.paused, nearEnd: Math.abs(element.currentTime * 1000 - 2350) <= 250,
    }))).toEqual({ paused: true, nearEnd: true });
  } finally {
    await playback.evaluate((probe) => probe.stop());
    await playback.dispose();
  }
  // Editing then tabbing out is a real user blur: the changed valid bounds are
  // autosaved, but approval/state remains proposed until the explicit action.
  await expect.poll(async () => {
    const detail = await server.api(`/samples/${samples[0].id}`);
    return { startMs: detail.startMs, endMs: detail.endMs, state: detail.state };
  }).toEqual({ startMs: 600, endMs: 2350, state: "proposed" });
  const editedProposed = await server.api(`/samples/${samples[0].id}`);
  expect(editedProposed.version).toBeGreaterThan(samples[0].version);
  await waitForSaveSettled(page);
  await approve.click();
  await expect(start).toHaveValue(String(samples[1].startMs));
  expect(await owner?.evaluate((element) => document.querySelector("video") === element)).toBe(true);
  await owner?.dispose();
  await edit(3600, 5350);
  await approve.click();
  await expect(start).toHaveValue(String(samples[2].startMs));
  await page.reload();
  await expect(start).toHaveValue(String(samples[2].startMs));
  await expect(page.getByLabel("Review progress")).toHaveText("2 of 4 approved");
  await expect(page.getByRole("list", { name: "Samples", exact: true }).locator(".review-sample-select", { hasText: /Approved$/ })).toHaveCount(2);

  const reviewed = await Promise.all(samples.slice(0, 2).map((sample: any) => server.api(`/samples/${sample.id}`)));
  expect(reviewed.map(({ state, startMs, endMs }) => ({ state, startMs, endMs }))).toEqual([
    { state: "reviewed", startMs: 600, endMs: 2350 },
    { state: "reviewed", startMs: 3600, endMs: 5350 },
  ]);
  const creation = page.waitForResponse((response) =>
    response.url().endsWith("/api/v1/exports") && response.request().method() === "POST", { timeout: 45_000 });
  await button(page, "Export Approved Clips").click();
  const created = await creation;
  expect(created.ok()).toBe(true);
  const { id: exportId } = await created.json();
  await expect.poll(async () => (await server.api(`/exports/${exportId}`)).state, { timeout: 30_000 }).toBe("succeeded");
  const manifestResponse = await server.request(`/exports/${exportId}/manifest`);
  expect(manifestResponse.ok).toBe(true);
  const manifestText = await manifestResponse.text();
  const manifest = JSON.parse(manifestText);
  expect(manifest.clips).toHaveLength(2);
  expect(manifest.filters.sessionIds).toEqual([id]);
  expect(manifest.filters.participantIds).toBeUndefined();
  expect(manifestText).not.toContain('"participantId":');
  const listing = await server.api(`/explorer/exports/${exportId}/files`);
  expect(listing.manifestIntegrity).toBe("verified");
  expect(listing.files.filter((file: any) => file.kind === "landmarks")).toHaveLength(0);
  await expect(page.getByText(/Exported 2 clips/)).toBeVisible();
  await page.getByText(/Exported files \(/, { exact: false }).click();
  const csvResponse = await server.request(`/exports/${exportId}/manifest?format=csv`);
  expect(csvResponse.ok).toBe(true);
  const exportedCsv = await csvResponse.text();
  expect(exportedCsv).not.toContain(id);
  expect(exportedCsv).toContain(longNepali);
  expect(await server.post(`/exports/${exportId}/validate`)).toMatchObject({ valid: true, clips: 2 });
  const { frames: sourceFrames, firstPtsMs: sourceFirstPtsMs } = markedFrames(sourcePath);
  const confirmed = [];
  for (const [index, sample] of reviewed.entries()) {
    const clip = manifest.clips.find((item: any) => item.sampleId === sample.id);
    expect(clip).toMatchObject({
      startMs: sample.startMs, endMs: sample.endMs, annotationVersion: sample.version,
      signId: "QA1", labelNe: longNepali, repetitionIndex: index + 1,
    });
    const file = listing.files.find((item: any) => item.path === clip.relpath);
    expect(file).toMatchObject({ kind: "clip", present: true, sha256: clip.sha256 });
    const url = new URL(file.url, server.address);
    expect(url.origin).toBe(server.address);
    const fileName = clip.relpath.split("/").at(-1);
    const download = page.waitForEvent("download");
    await page.getByRole("link", { name: fileName, exact: true }).click();
    const savedClip = await download;
    expect(savedClip.suggestedFilename()).toBe(fileName);
    const bytes = await Bun.file(await savedClip.path()).arrayBuffer();
    expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(clip.sha256);
    const clipPath = join(box.dir, `accepted-${index}.mp4`);
    await Bun.write(clipPath, bytes);
    const ffprobe = findBin("ffprobe");
    if (!ffprobe) throw new Error("FFprobe is required");
    const probe = Bun.spawnSync([ffprobe, "-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name",
      "-of", "json", clipPath], { env: toolEnv(), timeout: 10_000 });
    expect(probe.exitCode).toBe(0);
    const metadata = JSON.parse(probe.stdout.toString());
    expect(metadata.streams).toEqual([{ codec_name: "h264", codec_type: "video" }]);
    const durationMs = Math.round(Number(metadata.format.duration) * 1000);
    expect(Math.abs(durationMs - 1750)).toBeLessThan(100);
    const expectedFrames = sourceFrames.filter(({ ptsMs }) => ptsMs >= clip.startMs && ptsMs < clip.endMs);
    const { frames: clipFrames, firstPtsMs: clipFirstPtsMs } = markedFrames(clipPath);
    // A capture can repeat a painted marker. Compare each distinct visual
    // frame in order against the independently decoded half-open source range.
    const markers = (frames: typeof sourceFrames) => [...new Set(frames.map(({ marker }) => marker))];
    expect(markers(clipFrames)).toEqual(markers(expectedFrames));
    const firstSourceFrame = expectedFrames.find((frame) => frame.marker === clipFrames[0].marker)!;
    const lastSourceFrame = expectedFrames.find((frame) => frame.marker === clipFrames.at(-1)!.marker)!;
    // The first eligible source frame can be more than a nominal frame period
    // after Start. The decoded sequence above is checked against actual VFR
    // timestamps rather than a fixed gap between Start/End and the frames.

    const clipPage = await context.newPage();
    try {
      await clipPage.goto(server.address);
      await clipPage.setContent(`<video muted controls src="${url.href.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></video>`);
      const exportedVideo = clipPage.locator("video");
      await expect.poll(() => exportedVideo.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(2);
      const colors = await exportedVideo.evaluate(async (element: HTMLVideoElement) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext("2d")!;
        return new Promise<boolean[][]>((resolve, reject) => {
          const result: boolean[][] = [];
          let token: number;
          const cleanup = () => {
            window.clearTimeout(timeout);
            element.cancelVideoFrameCallback(token);
            element.pause();
          };
          const timeout = window.setTimeout(() => {
            cleanup();
            reject(new Error("Independent clip playback did not present both observation windows"));
          }, 8_000);
          const frame: VideoFrameRequestCallback = (_now, metadata) => {
            const time = metadata.mediaTime;
            if ((result.length === 0 && time >= 0.09 && time < 0.25) || (result.length === 1 && time >= 1.5)) {
              ctx.drawImage(element, 20, 20, 1, 1, 0, 0, 1, 1);
              result.push([...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map((value) => value > 128));
            }
            if (result.length === 2) {
              cleanup();
              resolve(result);
            } else {
              token = element.requestVideoFrameCallback(frame);
            }
          };
          token = element.requestVideoFrameCallback(frame);
          void element.play().catch((error) => {
            cleanup();
            reject(error);
          });
        });
      });
      expect(colors).toEqual(index === 0 ? [[true, false, false], [false, false, true]]
        : [[true, true, false], [false, true, true]]);
      confirmed.push({
        startMs: clip.startMs, endMs: clip.endMs, annotationVersion: clip.annotationVersion,
        signId: clip.signId, labelNe: clip.labelNe, repetitionIndex: clip.repetitionIndex,
        durationMs, bytes: bytes.byteLength, sha256: clip.sha256, observedRgbChannels: colors,
        firstSourceFramePtsMs: firstSourceFrame.ptsMs, lastSourceFramePtsMs: lastSourceFrame.ptsMs,
        clipFirstPtsMs, clipLastRelativePtsMs: clipFrames.at(-1)!.ptsMs, distinctMarkerCount: markers(clipFrames).length,
      });
      await testInfo.attach(`synthetic exported clip ${index + 1}`, { path: clipPath, contentType: "video/mp4" });
    } finally { await clipPage.close(); }
  }
  const unchanged = await server.request(`/sessions/${id}/source`);
  expect(new Bun.CryptoHasher("sha256").update(await unchanged.arrayBuffer()).digest("hex")).toBe(sourceSha);
  const health = await server.api("/health");
  const evidence = testInfo.outputPath("mvp-clips.json");
  await Bun.write(evidence, JSON.stringify({
    browser: `${browserName} ${browser.version()}`, backend: health.commit, asset: health.web.main,
    sourceSha256BeforeAndAfter: sourceSha, sourceFirstPtsMs, manifestIntegrity: listing.manifestIntegrity,
    exportId, manifestSha256: listing.manifestSha256, clips: confirmed,
  }, null, 2));
  await testInfo.attach("verified exported clips", { path: evidence, contentType: "application/json" });
});

async function openEditor(page: Page, id: string) {
  await visit(page, `review/${id}`);
  await expect(list(page)).toHaveCount(4);
}

type PendingSeekGate = {
  arm(): void;
  release(): Promise<void>;
  discard(): void;
  pending(): number | null;
  playCalls(): number;
};

/**
 * Holds the next programmatic `currentTime` write in a pending native-seek
 * state so browser tests can deterministically exercise cancellation races.
 * `release()` restores the native accessors and settles the real media seek.
 */
async function installPendingSeekGate(page: Page) {
  const video = page.locator("video");
  await expect(video).toHaveCount(1);
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(1);
  await video.evaluate((element: HTMLVideoElement) => {
    const win = window as Window & { __qaSeekGate?: PendingSeekGate };
    const currentTime = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime");
    const seeking = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "seeking");
    if (!currentTime?.get || !currentTime.set || !seeking?.get) {
      throw new Error("Native media accessors are unavailable");
    }
    const nativeCurrentTime = currentTime.get;
    const writeCurrentTime = currentTime.set;
    const nativeSeeking = seeking.get;
    const nativePlay = element.play.bind(element);
    let pending: number | null = null;
    let armed = false;
    let playCalls = 0;
    element.play = () => {
      playCalls += 1;
      return nativePlay();
    };
    const arm = () => {
      if (armed) return;
      armed = true;
      pending = null;
      Object.defineProperty(element, "currentTime", {
        configurable: true,
        get() { return pending ?? nativeCurrentTime.call(element); },
        set(value: number) {
          if (!Number.isFinite(value)) return;
          pending = value;
          queueMicrotask(() => {
            if (armed) element.dispatchEvent(new Event("seeking"));
          });
        },
      });
      Object.defineProperty(element, "seeking", {
        configurable: true,
        get() { return (armed && pending != null) || nativeSeeking.call(element); },
      });
    };
    const release = () => {
      const target = pending;
      pending = null;
      armed = false;
      delete (element as unknown as Record<string, unknown>).currentTime;
      delete (element as unknown as Record<string, unknown>).seeking;
      if (target == null) return Promise.resolve();
      return new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          element.removeEventListener("seeked", finish);
          resolve();
        };
        const before = nativeCurrentTime.call(element);
        if (Math.abs(before - target) <= 0.001) {
          queueMicrotask(finish);
          return;
        }
        element.addEventListener("seeked", finish);
        writeCurrentTime.call(element, target);
        if (!nativeSeeking.call(element)) queueMicrotask(finish);
      });
    };
    const discard = () => {
      pending = null;
      armed = false;
      delete (element as unknown as Record<string, unknown>).currentTime;
      delete (element as unknown as Record<string, unknown>).seeking;
    };
    win.__qaSeekGate = { arm, release, discard, pending: () => pending, playCalls: () => playCalls };
    arm();
  });
}

async function blurAndSettleBounds(page: Page, endMs: number) {
  const video = page.locator("video");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(1);
  await page.getByLabel("End (ms)", { exact: true }).evaluate((element: HTMLInputElement) => element.blur());
  await expect.poll(() => video.evaluate((element: HTMLVideoElement, target) =>
    !element.seeking && Math.abs(element.currentTime * 1000 - target) < 120, endMs)).toBe(true);
  await waitForSaveSettled(page);
}

async function presentedFrameProbe(page: Page) {
  return page.locator("video").evaluateHandle((video: HTMLVideoElement) => {
    const frames: Array<{ mediaMs: number; paused: boolean; seeking: boolean }> = [];
    let token = 0;
    const callback: VideoFrameRequestCallback = (_now, metadata) => {
      if (frames.length < 300) frames.push({
        mediaMs: metadata.mediaTime * 1000, paused: video.paused, seeking: video.seeking,
      });
      token = video.requestVideoFrameCallback(callback);
    };
    token = video.requestVideoFrameCallback(callback);
    return { frames, stop: () => video.cancelVideoFrameCallback(token) };
  });
}

type PresentedFrame = { mediaMs: number; paused: boolean; seeking: boolean };
type FrameProbe = Awaited<ReturnType<typeof presentedFrameProbe>>;
type PlaybackEventCounts = { play: number; pause: number; seeking: number; seeked: number; ended: number };
type MarkerFrame = {
  mediaMs: number;
  /** Element clock at callback time; compared against presented mediaTime. */
  clockMs: number;
  /** rVFC callback timestamp `now` (DOMHighResTimeStamp ms). */
  callbackNowMs: number;
  /** rVFC presentation/display timestamps reported by the compositor. */
  presentationTimeMs: number;
  expectedDisplayTimeMs: number;
  presentedFrames: number;
  paused: boolean;
  seeking: boolean;
  marker: "red" | "green" | "blue" | "unknown";
  expectedMarker: "red" | "green" | "blue";
  rgb: [number, number, number] | null;
  /** Coarse 3 s phase-band pixel corroboration, NOT exact frame identity. */
  markerPhaseCorroborated: boolean;
};

/**
 * Presented-frame probe: rVFC metadata.mediaTime is the frame timestamp, while
 * the visible marker box only coarsely corroborates its 3 s colour phase. It is
 * deliberate phase corroboration, not exact frame identity.
 */
async function markerFrameProbe(page: Page) {
  return page.locator("video").evaluateHandle((video: HTMLVideoElement) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const frames: MarkerFrame[] = [];
    const frameCapacity = 12_000;
    let discardedFrames = 0;
    let token = 0;
    let stopped = false;
    let wrapCount = 0;
    let lastPlayingMs: number | null = null;
    const classify = (r: number, g: number, b: number): MarkerFrame["marker"] => {
      if (r >= 120 && r > g * 1.8 && r > b * 1.8) return "red";
      if (g >= 120 && g > r * 1.8 && g > b * 1.8) return "green";
      if (b >= 120 && b > r * 1.8 && b > g * 1.8) return "blue";
      return "unknown";
    };
    const callback: VideoFrameRequestCallback = (now, metadata) => {
      if (stopped) return;
      const mediaMs = metadata.mediaTime * 1000;
      const clockMs = Number.isFinite(video.currentTime) ? video.currentTime * 1000 : Number.NaN;
      const callbackNowMs = Number.isFinite(now) ? now : Number.NaN;
      const presentationTimeMs = Number.isFinite(metadata.presentationTime) ? metadata.presentationTime : Number.NaN;
      const expectedDisplayTimeMs = Number.isFinite(metadata.expectedDisplayTime) ? metadata.expectedDisplayTime : Number.NaN;
      const presentedFrames = Number.isFinite(metadata.presentedFrames) ? metadata.presentedFrames : Number.NaN;
      let rgb: [number, number, number] | null = null;
      let marker: MarkerFrame["marker"] = "unknown";
      try {
        context?.drawImage(video, 10, 10, 1, 1, 0, 0, 1, 1);
        const data = context?.getImageData(0, 0, 1, 1).data;
        if (data) {
          rgb = [data[0], data[1], data[2]];
          marker = classify(data[0], data[1], data[2]);
        }
      } catch {
        /* a detached element can reject canvas draws */
      }
      const phase = ((mediaMs % 3000) + 3000) % 3000;
      const expectedMarker = phase < 1000 ? "red" : phase < 2000 ? "green" : "blue";
      if (frames.length < frameCapacity) {
        frames.push({
          mediaMs, clockMs, callbackNowMs, presentationTimeMs, expectedDisplayTimeMs, presentedFrames,
          paused: video.paused, seeking: video.seeking,
          marker, expectedMarker, rgb, markerPhaseCorroborated: marker === expectedMarker,
        });
      } else {
        discardedFrames++;
      }
      if (!video.paused) {
        if (lastPlayingMs != null && mediaMs + 250 < lastPlayingMs) wrapCount++;
        lastPlayingMs = mediaMs;
      }
      token = video.requestVideoFrameCallback(callback);
    };
    token = video.requestVideoFrameCallback(callback);
    return {
      frames,
      frameCapacity,
      discardedFrames: () => discardedFrames,
      wrapCount: () => wrapCount,
      stop: () => {
        stopped = true;
        video.cancelVideoFrameCallback(token);
      },
    };
  });
}

type SourceFrameInfo = {
  packetCount: number;
  firstPtsMs: number;
  lastPtsMs: number;
  lastFrameEndMs: number;
  gridMs: number;
  minStepMs: number;
  maxStepMs: number;
  cfr: boolean;
};

/**
 * Independent source frame timing from ffprobe packets. Generated QA fixtures
 * are CFR 125 fps (8 ms grid); real MediaRecorder/WebM sources may be VFR, so
 * callers must use the measured grid and treat this fixture result as such.
 */
function probeSourceFrames(path: string): SourceFrameInfo {
  const ffprobe = findBin("ffprobe");
  if (!ffprobe) throw new Error("FFprobe is required");
  const run = Bun.spawnSync([
    ffprobe, "-v", "error", "-select_streams", "v:0",
    "-show_entries", "packet=pts_time,duration_time", "-of", "json", path,
  ], { env: toolEnv(), timeout: 10_000 });
  if (run.exitCode !== 0) throw new Error(`FFprobe source frame probe failed: ${run.stderr}`);
  const raw = JSON.parse(run.stdout.toString()) as {
    packets: Array<{ pts_time?: string; duration_time?: string }>;
  };
  const packets = raw.packets
    .filter((packet) => packet.pts_time !== undefined)
    .map((packet) => ({
      ptsMs: Math.round(Number(packet.pts_time) * 1000),
      durationMs: packet.duration_time !== undefined ? Math.round(Number(packet.duration_time) * 1000) : 0,
    }))
    .sort((a, b) => a.ptsMs - b.ptsMs);
  if (packets.length < 2) throw new Error("FFprobe found fewer than two source video packets");
  const steps = packets.slice(1).map((packet, index) => packet.ptsMs - packets[index].ptsMs);
  const sortedSteps = [...steps].sort((a, b) => a - b);
  const gridMs = sortedSteps[Math.floor(sortedSteps.length / 2)]!;
  const minStepMs = sortedSteps[0]!;
  const maxStepMs = sortedSteps[sortedSteps.length - 1]!;
  const firstPtsMs = packets[0]!.ptsMs;
  const last = packets[packets.length - 1]!;
  const lastPtsMs = last.ptsMs;
  const lastFrameEndMs = lastPtsMs + (last.durationMs > 0 ? last.durationMs : gridMs);
  return {
    packetCount: packets.length,
    firstPtsMs,
    lastPtsMs,
    lastFrameEndMs,
    gridMs,
    minStepMs,
    maxStepMs,
    cfr: minStepMs === maxStepMs,
  };
}

async function downloadSourceForProbe(sessionId: string, name: string) {
  const response = await server.request(`/sessions/${sessionId}/source`);
  expect(response.ok).toBe(true);
  const path = join(box.dir, name);
  await Bun.write(path, new Uint8Array(await response.arrayBuffer()));
  return path;
}

type MediaTraceEvent = {
  order: number;
  perfMs: number;
  wallMs: number;
  type: "currentTime-write" | "play" | "playing" | "pause" | "seeking" | "seeked"
    | "ended" | "timeupdate" | "waiting" | "stalled";
  targetMs: number | null;
  currentTimeMs: number | null;
  seeking: boolean;
  paused: boolean;
  ended: boolean;
  readyState: number;
  playbackRate: number;
};

type SeekClockSnapshot = {
  writesCount: number;
  unsettledWrites: number;
  overlappingSeekWrites: number;
  seekingEvents: number;
  seekedEvents: number;
  maxAbsSeekedClockErrorMs: number | null;
  writes: Array<{
    targetMs: number;
    seekingBefore: boolean;
    settled: boolean;
    seekedClockMs: number | null;
    clockErrorMs: number | null;
  }>;
  /** Ordered media events and currentTime writes with element state at each entry. */
  events: MediaTraceEvent[];
  eventsDropped: number;
};

/**
 * Wraps currentTime writes and seek events to detect overlapping seeks and
 * measure the native event clock against each requested seek target.
 */
async function installSeekClockMonitor(page: Page) {
  await expect(page.locator("video")).toHaveCount(1);
  return page.locator("video").evaluateHandle((video: HTMLVideoElement) => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime");
    if (!descriptor?.get || !descriptor.set) {
      throw new Error("Native currentTime accessors are unavailable");
    }
    const nativeGet = descriptor.get;
    const nativeSet = descriptor.set;
    const writes: SeekClockSnapshot["writes"] = [];
    const events: MediaTraceEvent[] = [];
    const maxEvents = 20_000;
    let eventsDropped = 0;
    let order = 0;
    let overlappingSeekWrites = 0;
    let seekingEvents = 0;
    let seekedEvents = 0;
    const readClockMs = () => {
      try {
        const value = nativeGet.call(video);
        return Number.isFinite(value) ? value * 1000 : null;
      } catch {
        return null;
      }
    };
    const record = (type: MediaTraceEvent["type"], targetMs: number | null = null) => {
      if (events.length >= maxEvents) {
        eventsDropped++;
        return;
      }
      events.push({
        order: ++order,
        perfMs: performance.now(),
        wallMs: Date.now(),
        type,
        targetMs,
        currentTimeMs: readClockMs(),
        seeking: video.seeking,
        paused: video.paused,
        ended: video.ended,
        readyState: video.readyState,
        playbackRate: video.playbackRate,
      });
    };
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get() { return nativeGet.call(video); },
      set(value: number) {
        if (!Number.isFinite(value)) return;
        const seekingBefore = video.seeking;
        if (seekingBefore) overlappingSeekWrites++;
        writes.push({
          targetMs: value * 1000, seekingBefore, settled: false,
          seekedClockMs: null, clockErrorMs: null,
        });
        record("currentTime-write", value * 1000);
        nativeSet.call(video, value);
      },
    });
    const onSeeking = () => { seekingEvents++; record("seeking"); };
    const onSeeked = () => {
      seekedEvents++;
      const clockMs = nativeGet.call(video) * 1000;
      for (let index = writes.length - 1; index >= 0; index--) {
        const write = writes[index]!;
        if (!write.settled) {
          write.settled = true;
          write.seekedClockMs = clockMs;
          write.clockErrorMs = clockMs - write.targetMs;
          break;
        }
      }
      record("seeked");
    };
    const traceListeners: Array<[string, EventListener]> = [];
    const traceMediaEvents: MediaTraceEvent["type"][] = [
      "play", "playing", "pause", "ended", "timeupdate", "waiting", "stalled",
    ];
    for (const type of traceMediaEvents) {
      const listener: EventListener = () => record(type);
      traceListeners.push([type, listener]);
      video.addEventListener(type, listener);
    }
    video.addEventListener("seeking", onSeeking);
    video.addEventListener("seeked", onSeeked);
    const snapshot = (): SeekClockSnapshot => {
      const clockErrors = writes
        .map((write) => write.clockErrorMs)
        .filter((value): value is number => value !== null && Number.isFinite(value));
      return {
        writesCount: writes.length,
        unsettledWrites: writes.filter((write) => !write.settled).length,
        overlappingSeekWrites,
        seekingEvents,
        seekedEvents,
        maxAbsSeekedClockErrorMs: clockErrors.length ? Math.max(...clockErrors.map((value) => Math.abs(value))) : null,
        writes: writes.map((write) => ({ ...write })),
        events: events.map((event) => ({ ...event })),
        eventsDropped,
      };
    };
    return {
      snapshot,
      stop: () => {
        for (const [type, listener] of traceListeners) video.removeEventListener(type, listener);
        video.removeEventListener("seeking", onSeeking);
        video.removeEventListener("seeked", onSeeked);
        delete (video as unknown as Record<string, unknown>).currentTime;
      },
    };
  });
}

type SeekClockMonitor = Awaited<ReturnType<typeof installSeekClockMonitor>>;

async function seekClockSnapshot(monitor: SeekClockMonitor): Promise<SeekClockSnapshot> {
  return monitor.evaluate((handle) => handle.snapshot()) as Promise<SeekClockSnapshot>;
}

type MarkerProbe = Awaited<ReturnType<typeof markerFrameProbe>>;

async function markerFrameSnapshot(probe: MarkerProbe): Promise<MarkerFrame[]> {
  return (await probe.evaluate((handle) => handle.frames.slice())) as MarkerFrame[];
}

// Coarse 40 ms upper bound (five 8 ms source frames at the exact 125 fps
// reproduction grid). End reach and signed return are checked separately so an
// early wrap cannot hide behind a nonnegative overshoot value.
const LOOP_OVERSHOOT_BOUND_MS = 40;
// The decoded source is 125 fps (8 ms grid), while the browser presents first
// playing frames on the compositor cadence (~60 Hz = 16.67 ms ticks). Three
// display ticks (~50 ms) accommodate first-reported playing-frame delivery; the
// budget is capped at 60 ms and falls back to the source-grid bound when rVFC
// presentation cadence evidence is unavailable or contradictory.
const NOMINAL_DISPLAY_TICK_MS = 1000 / 60;
const COMPOSITOR_RETURN_BUDGET_TICKS = 3;
const COMPOSITOR_RETURN_HARD_CAP_MS = 60;

type LoopCycleMetrics = {
  cycle: number;
  frames: number;
  firstMediaMs: number;
  lastMediaMs: number;
  maxMediaMs: number;
  /** Signed first presented frame after wrap minus interval start. */
  returnErrorMs: number;
  returnAbsErrorMs: number;
  /** Actual first playing frame rVFC report (independent of return arithmetic). */
  firstCallbackNowMs: number | null;
  firstPresentationTimeMs: number | null;
  firstExpectedDisplayTimeMs: number | null;
  firstPresentedFrames: number | null;
  /** Signed last/max presented frame reach minus interval end (negative = early wrap). */
  endReachErrorMs: number;
  /** Positive part of endReachErrorMs, kept as a separate coarse overshoot metric. */
  overshootMs: number;
  maxAbsClockMinusFrameMs: number;
  markerPhaseMismatches: number;
  seekingFrames: number;
};

function analyzeLoopCycles(frames: MarkerFrame[], startMs: number, endMs: number, minimumDropMs = 250) {
  const groups: MarkerFrame[][] = [];
  let current: MarkerFrame[] = [];
  let previous: number | null = null;
  for (const frame of frames) {
    if (frame.paused) continue;
    if (previous != null && frame.mediaMs + minimumDropMs < previous) {
      if (current.length) groups.push(current);
      current = [];
    }
    current.push(frame);
    previous = frame.mediaMs;
  }
  if (current.length) groups.push(current);
  // groups[0] is the initial partial run before the first wrap; each following
  // group starts at a return frame. Drop the final partial group.
  const complete = groups.length > 2 ? groups.slice(1, -1) : [];
  const cycles: LoopCycleMetrics[] = complete.map((group, index) => {
    const media = group.map((frame) => frame.mediaMs);
    const first = media[0];
    const firstFrame = group[0]!;
    const max = Math.max(...media);
    const endReachErrorMs = max - endMs;
    const clockDeltas = group
      .map((frame) => frame.clockMs - frame.mediaMs)
      .filter((value) => Number.isFinite(value));
    const finiteOrNull = (value: number) => Number.isFinite(value) ? value : null;
    return {
      cycle: index + 1,
      frames: group.length,
      firstMediaMs: first,
      firstCallbackNowMs: finiteOrNull(firstFrame.callbackNowMs),
      firstPresentationTimeMs: finiteOrNull(firstFrame.presentationTimeMs),
      firstExpectedDisplayTimeMs: finiteOrNull(firstFrame.expectedDisplayTimeMs),
      firstPresentedFrames: finiteOrNull(firstFrame.presentedFrames),
      lastMediaMs: media[media.length - 1]!,
      maxMediaMs: max,
      returnErrorMs: first - startMs,
      returnAbsErrorMs: Math.abs(first - startMs),
      endReachErrorMs,
      overshootMs: Math.max(0, endReachErrorMs),
      maxAbsClockMinusFrameMs: clockDeltas.length ? Math.max(...clockDeltas.map((value) => Math.abs(value))) : 0,
      markerPhaseMismatches: group.filter((frame) => !frame.markerPhaseCorroborated).length,
      seekingFrames: group.filter((frame) => frame.seeking).length,
    };
  });
  return { groups: groups.length, cycles };
}

async function waitForSaveSettled(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect.poll(async () =>
    ((await page.locator(".editor-save").textContent()) ?? "").includes("Saving")).toBe(false);
}

function previewTimestamp(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  const millis = ms % 1000;
  return `${minutes}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

function playingFrames(frames: PresentedFrame[]): PresentedFrame[] {
  return frames.filter((frame) => !frame.paused && !frame.seeking);
}

function countFrameWraps(frames: PresentedFrame[], minimumDropMs = 250): number {
  let wraps = 0;
  let previous: number | null = null;
  for (const frame of playingFrames(frames)) {
    if (previous != null && frame.mediaMs + minimumDropMs < previous) wraps++;
    previous = frame.mediaMs;
  }
  return wraps;
}

async function frameSnapshot(probe: FrameProbe): Promise<PresentedFrame[]> {
  return (await probe.evaluate((handle) => handle.frames.slice())) as PresentedFrame[];
}

async function setPlaybackBounds(page: Page, startMs: number, endMs: number) {
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await start.fill(String(startMs));
  await end.fill(String(endMs));
  await blurAndSettleBounds(page, endMs);
  await waitForSaveSettled(page);
  await expect(start).toHaveValue(String(startMs));
  await expect(end).toHaveValue(String(endMs));
}

async function waitForActiveSampleReady(page: Page, window?: [number, number]) {
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(start).toBeEnabled();
  await expect(end).toBeEnabled();
  if (window) {
    await expect(page.locator(".review-window-feedback"))
      .toContainText(`(${window[0]}–${window[1]} ms)`);
  }
  await expect.poll(() => page.locator("video").evaluate((element: HTMLVideoElement) =>
    element.readyState >= 1 && !element.seeking)).toBe(true);
}

async function seekSource(page: Page, ms: number) {
  const video = page.locator("video");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(1);
  await video.evaluate((element: HTMLVideoElement, target) => { element.currentTime = target; }, ms / 1000);
  await expect.poll(() => video.evaluate((element: HTMLVideoElement, target) =>
    !element.seeking && Math.abs(element.currentTime * 1000 - target) < 120, ms)).toBe(true);
}

async function installPlaybackEventTrace(page: Page) {
  await page.locator("video").evaluate((element: HTMLVideoElement) => {
    const win = window as Window & { __qaPlaybackEvents?: PlaybackEventCounts };
    const counts: PlaybackEventCounts = { play: 0, pause: 0, seeking: 0, seeked: 0, ended: 0 };
    win.__qaPlaybackEvents = counts;
    for (const type of ["play", "pause", "seeking", "seeked", "ended"] as const) {
      element.addEventListener(type, () => { counts[type] += 1; });
    }
  });
}

async function playbackEventCounts(page: Page): Promise<PlaybackEventCounts> {
  return page.evaluate(() =>
    (window as Window & { __qaPlaybackEvents?: PlaybackEventCounts }).__qaPlaybackEvents!) as Promise<PlaybackEventCounts>;
}

async function pauseViaToolbar(page: Page) {
  const video = page.locator("video");
  if (!(await video.evaluate((element: HTMLVideoElement) => element.paused))) {
    await button(page, "Pause").click();
  }
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
}

async function startPlaybackMatrix(page: Page, id: string, startMs: number, endMs: number) {
  await openEditor(page, id);
  await setPlaybackBounds(page, startMs, endMs);
  const video = page.locator("video");
  await expect(video).toHaveCount(1);
  await expect(button(page, "Play")).toBeVisible();
  return video;
}

function trackApiWrites(page: Page) {
  const writes: string[] = [];
  page.on("request", (request) => {
    if (!request.url().startsWith(`${server.address}/api/v1/`)) return;
    if (request.method() !== "GET") writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });
  return writes;
}

async function snapshotReviewState(sessionId: string) {
  const { samples } = await server.api(`/samples?sessionId=${sessionId}`);
  const versions = await Promise.all(samples.map(async (sample: any) => ({
    id: sample.id,
    versions: (await server.api(`/samples/${sample.id}/versions`)).versions.map((version: any) => version.version),
  })));
  const { jobs } = await server.api("/jobs");
  return {
    samples: samples.map((sample: any) => ({
      id: sample.id, version: sample.version, state: sample.state,
      startMs: sample.startMs, endMs: sample.endMs, updatedAtMs: sample.updatedAtMs,
    })),
    versions,
    jobIds: jobs.map((job: any) => job.id).sort(),
  };
}

async function capture(page: Page, name: string) {
  const dir = join(artifacts, "screenshots");
  mkdirSync(dir, { recursive: true });
  const metrics = [];
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const stem = join(dir, `${name}-${width}x${height}`);
    await page.screenshot({ path: `${stem}.png`, animations: "disabled" });
    const layout = await page.evaluate(() => {
      const bounds = (selector: string) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const { x, y, width, height, bottom } = el.getBoundingClientRect();
        return { x, y, width, height, bottom, scrollHeight: el.scrollHeight, scrollWidth: el.scrollWidth };
      };
      const doc = document.scrollingElement!;
      const focused = document.activeElement;
      const focus = focused ? getComputedStyle(focused) : undefined;
      return {
        page: { width: doc.clientWidth, height: doc.clientHeight, scrollWidth: doc.scrollWidth, scrollHeight: doc.scrollHeight },
        video: bounds("video"), actions: bounds(".editor-actions,.volunteer-controls"),
        list: bounds(".editor-list"), inspector: bounds(".editor-inspector"),
        playback: bounds(".editor-preview .row:nth-of-type(2)"), presentation: bounds(".presentation"),
        panel: bounds(".bulk-panel"),
        focus: focused ? { tag: focused.tagName, focusVisible: focused.matches(":focus-visible"), outline: focus?.outline } : null,
      };
    });
    metrics.push({ width, height, ...layout });
  }
  await Bun.write(join(dir, `${name}.json`), JSON.stringify(metrics, null, 2));
}

async function openFakeCamera(page: Page) {
  await visit(page, "collect");
  // Collection now requires an explicit named-set selection; the fixture's
  // legacy import is migration-backfilled and remains the first available set.
  const setRegion = page.getByRole("region", { name: "Vocabulary set" });
  await expect(setRegion).toBeVisible();
  await setRegion.getByRole("combobox").selectOption({ index: 0 });
  await page.getByPlaceholder("Full name (local only)").fill("Synthetic QA volunteer");
  const saved = page.waitForResponse((r) =>
    r.url().endsWith("/collection/start") && r.request().method() === "POST");
  await button(page, "Start session").click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  const { session, participant } = await response.json();
  diagnosticSessionId = session.id;
  const persisted = await server.api(`/sessions/${session.id}`);
  expect(persisted.participantId).toBe(participant.id);
  expect(persisted.labels.map((label: any) => label.signId)).toEqual(["QA1", "QA2"]);
  await button(page, /Start/).click();
  await expect(button(page, /Start/)).toBeEnabled();
  await expect.poll(() => page.locator("video").evaluate((el: HTMLVideoElement) => el.videoWidth)).toBeGreaterThan(0);
  return session.id as string;
}

test("four viewport screenshots: populated admin and review panels, camera and recording", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  for (const [route, marker] of [
    ["collect", "New volunteer"], ["vocabulary", "Import vocabulary files"], ["recordings", "All recordings"],
    ["explorer", "Dataset"], ["exports", "Exports"], ["settings", "Storage volumes"],
  ]) {
    await visit(page, route);
    await expect(page.getByRole("heading", { name: marker, exact: true })).toBeVisible();
    if (route === "collect") await page.keyboard.press("Tab");
    if (route === "vocabulary") {
      await page.getByRole("button", { name: "Vocabulary files" }).setInputFiles({
        name: "viewport-vocabulary.csv", mimeType: "text/csv",
        buffer: Buffer.from(csv.replace("QA2,पानी,Water,2", "QA2,पानी,Water,3")),
      });
      await expect(page.getByText(longNepali, { exact: true })).toBeVisible();
    }
    await capture(page, route);
  }
  await openEditor(page, id);
  await capture(page, "review");
  await expect.poll(() => page.locator("video").evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(0);
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height });
    await expect(button(page, "Play Selection")).toBeEnabled();
    await button(page, "Play Selection").click({ trial: true });
  }
  const recordedId = await openFakeCamera(page);
  await capture(page, "camera-prep");
  await button(page, /Start/).click();
  await expect(button(page, /Next Space/)).toBeVisible();
  await capture(page, "volunteer-presentation");
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height });
    const panel = await page.getByRole("dialog", { name: "Sign presentation" }).boundingBox();
    expect(panel).not.toBeNull();
    expect(panel!.y).toBeGreaterThanOrEqual(0);
    expect(panel!.y + panel!.height).toBeLessThanOrEqual(height + 1);
    await page.locator("[data-presentation-continue]").click({ trial: true });
  }
  await page.keyboard.press("Enter");
  await expect(button(page, /Next Space/)).toBeEnabled();
  await capture(page, "volunteer-recording");
  await expect.poll(async () => (await server.api(`/sessions/${recordedId}/timeline`)).chunks.length).toBeGreaterThan(0);
  await page.keyboard.press("e");
  await expect(page.getByText("End the session early?")).toBeVisible();
  await button(page, /End session/).click();
  await expect.poll(async () => (await server.api(`/sessions/${recordedId}`)).state).toBe("completed");
});

test("landmark toggle on the fake camera does not replace the stream or advance recording", async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    const trace = { heartbeat: [] as number[], longTasks: [] as Array<{ startMs: number; durationMs: number }>,
      recorder: [] as Array<{ type: string; wallMs: number; state: string; bytes?: number }>,
      quality: [] as Array<{ status: string; samples: number; lastSampleAtMs: number | null }> };
    (window as any).__qaCaptureTrace = trace;
    window.addEventListener("nsl:quality", (event) => {
      const snapshot = (event as CustomEvent).detail;
      trace.quality.push({ status: snapshot.status, samples: snapshot.metrics.samples,
        lastSampleAtMs: snapshot.metrics.lastSampleAtMs });
    });
    window.setInterval(() => trace.heartbeat.push(Date.now()), 250);
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) trace.longTasks.push({
          startMs: Math.round(performance.timeOrigin + entry.startTime), durationMs: entry.duration,
        });
      }).observe({ type: "longtask", buffered: true });
    } catch { /* Long Tasks API is optional. */ }
    const start = MediaRecorder.prototype.start;
    MediaRecorder.prototype.start = function (...args: Parameters<MediaRecorder["start"]>) {
      for (const type of ["start", "dataavailable", "pause", "resume", "stop", "error"]) {
        this.addEventListener(type, (event) => trace.recorder.push({
          type, wallMs: Date.now(), state: this.state,
          ...(event instanceof BlobEvent ? { bytes: event.data.size } : {}),
        }));
      }
      return start.apply(this, args);
    };
  });
  page.on("request", (request) => {
    if (/\/api\/v1\/sessions\/[^/]+\/chunks$/.test(new URL(request.url()).pathname)) {
      diagnosticRequests.push({ type: "request", wallMs: Date.now(), method: request.method() });
    }
  });
  page.on("response", (response) => {
    if (/\/api\/v1\/sessions\/[^/]+\/chunks$/.test(new URL(response.url()).pathname)) {
      diagnosticRequests.push({ type: "response", wallMs: Date.now(), status: response.status() });
    }
  });
  page.on("requestfailed", (request) => {
    if (/\/api\/v1\/sessions\/[^/]+\/chunks$/.test(new URL(request.url()).pathname)) {
      diagnosticRequests.push({ type: "failed", wallMs: Date.now(), error: request.failure()?.errorText });
    }
  });
  const id = await openFakeCamera(page);
  const prepOutline = button(page, /Outline/);
  await expect(prepOutline).toHaveAttribute("aria-pressed", "false");
  await prepOutline.click();
  await expect(prepOutline).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("canvas")).toBeVisible();
  await prepOutline.click();
  await expect(page.locator("canvas")).toBeHidden();
  await button(page, /Start/).click();
  const events = async () => (await server.api(`/sessions/${id}/timeline`)).events.map((event: any) => event.type);
  await expect.poll(events).toContain("label_shown");
  await page.keyboard.press("Enter");
  await expect(button(page, /Next Space/)).toBeEnabled();
  await expect.poll(events).toContain("label_dismissed");
  const recordingOutline = button(page, /Outline/);
  await expect(recordingOutline).toHaveAttribute("aria-pressed", "false");
  await page.locator("video").evaluate((element: HTMLVideoElement) => {
    Object.assign(element, { qaCapturedStream: element.srcObject });
  });
  await recordingOutline.click();
  await expect(page.locator("canvas")).toBeVisible();
  await expect(recordingOutline).not.toHaveAttribute("aria-busy", "true", { timeout: 15_000 });
  await expect(page.getByText(/Outline unavailable/)).toHaveCount(0);
  const qualityStartIndex = await page.evaluate(() => (window as any).__qaCaptureTrace.quality.length);
  await expect.poll(() => page.evaluate((startIndex) => {
    const samples = (window as any).__qaCaptureTrace.quality.slice(startIndex)
      .filter((sample: any) => sample.status === "running" && sample.lastSampleAtMs !== null);
    return samples.some((sample: any, index: number) => samples.slice(index + 1).some((later: any) =>
      later.samples > sample.samples && later.lastSampleAtMs > sample.lastSampleAtMs));
  }, qualityStartIndex)).toBe(true);
  await expect(recordingOutline).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText(/Outline unavailable/)).toHaveCount(0);
  const chunksBeforeOutlineObservation = (await server.api(`/sessions/${id}/timeline`)).chunks.length;
  await expect.poll(async () => (await server.api(`/sessions/${id}/timeline`)).chunks.length)
    .toBeGreaterThan(chunksBeforeOutlineObservation);
  await recordingOutline.click();
  await expect(page.locator("canvas")).toBeHidden();
  expect(await page.locator("video").evaluate((element: HTMLVideoElement) =>
    element.srcObject === (element as HTMLVideoElement & { qaCapturedStream?: unknown }).qaCapturedStream)).toBe(true);
  expect(await events()).not.toContain("next");
  await expect.poll(async () => (await server.api(`/sessions/${id}/timeline`)).chunks.length).toBeGreaterThan(0);
  await button(page, /End E/).click();
  await button(page, /End session/).click();
  await expect.poll(async () => (await server.api(`/sessions/${id}`)).state).toBe("completed");
  const source = await server.request(`/sessions/${id}/source`, { headers: { Range: "bytes=0-15" } });
  expect(source.status).toBe(206);
  expect((await source.arrayBuffer()).byteLength).toBe(16);
  const trace = await page.evaluate(() => (window as any).__qaCaptureTrace);
  await Bun.write(testInfo.outputPath("outline-capture-timing.json"), JSON.stringify(trace, null, 2));
  const starts = trace.recorder.filter((event: any) => event.type === "start");
  const stops = trace.recorder.filter((event: any) => event.type === "stop");
  expect(starts).toHaveLength(1);
  expect(stops).toHaveLength(1);
  const activeStart = starts[0].wallMs;
  const activeEnd = stops[0].wallMs;
  const heartbeat = trace.heartbeat.filter((wallMs: number) => wallMs >= activeStart && wallMs <= activeEnd);
  expect(heartbeat.length).toBeGreaterThan(1);
  const heartbeatGaps = heartbeat.slice(1).map((wallMs: number, index: number) => wallMs - heartbeat[index]);
  expect(Math.max(...heartbeatGaps)).toBeLessThan(2000);
  expect(trace.longTasks.filter((task: any) => task.startMs < activeEnd &&
    task.startMs + task.durationMs > activeStart).every((task: any) => task.durationMs < 2000)).toBe(true);
  const fullSource = await server.request(`/sessions/${id}/source`);
  expect(fullSource.ok).toBe(true);
  const sourcePath = join(box.dir, "outline-source.webm");
  await Bun.write(sourcePath, await fullSource.arrayBuffer());
  const ffprobe = findBin("ffprobe");
  if (!ffprobe) throw new Error("FFprobe is required");
  const probe = Bun.spawnSync([ffprobe, "-v", "error", "-select_streams", "v:0",
    "-show_entries", "packet=pts_time", "-of", "json", sourcePath], { env: toolEnv() });
  expect(probe.exitCode, probe.stderr.toString()).toBe(0);
  await Bun.write(testInfo.outputPath("outline-source-packets.json"), probe.stdout);
  const packets = JSON.parse(probe.stdout.toString()).packets as Array<{ pts_time: string }>;
  const pts = packets.map((packet) => Number(packet.pts_time) * 1000);
  expect(pts.length).toBeGreaterThan(1);
  expect(pts.every(Number.isFinite)).toBe(true);
  expect(pts.slice(1).every((value, index) => value > pts[index] && value - pts[index] < 2000)).toBe(true);
});

test("document and real camera workers enforce offline connect-src before network", async ({ page, context }) => {
  const attempted: string[] = [];
  await context.route((url) => url.origin !== server.address, async (route) => {
    attempted.push(route.request().url());
    await route.abort();
  });
  await page.route((url) => url.origin !== server.address, async (route) => {
    attempted.push(route.request().url());
    await route.abort();
  });
  const id = await openFakeCamera(page);
  // The safety route must never be the reason fetch fails: require the browser's
  // enforced CSP violation for each execution context and zero routed requests.
  const probe = async (target: Page | Worker) => target.evaluate(async () => {
    const url = "https://telemetry.invalid/nsl-synthetic-csp-probe";
    const violation = new Promise<{ directive: string; disposition: string; blocked: string }>((resolve) => {
      globalThis.addEventListener("securitypolicyviolation", (event: Event) => {
        const csp = event as SecurityPolicyViolationEvent;
        if (csp.effectiveDirective === "connect-src") {
          resolve({ directive: csp.effectiveDirective, disposition: csp.disposition, blocked: csp.blockedURI });
        }
      }, { once: true });
    });
    const rejected = await fetch(url).then(() => false, () => true);
    const observed = await Promise.race([violation, new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000))]);
    return { rejected, violation: observed };
  });
  const assertBlocked = async (target: Page | Worker) => {
    const result = await probe(target);
    expect(result.rejected).toBe(true);
    expect(result.violation).toEqual({ directive: "connect-src", disposition: "enforce", blocked: "https://telemetry.invalid/nsl-synthetic-csp-probe" });
  };
  await assertBlocked(page);
  await expect.poll(() => page.workers().some((worker) => /quality\.worker/.test(worker.url()))).toBe(true);
  await assertBlocked(page.workers().find((worker) => /quality\.worker/.test(worker.url()))!);
  await button(page, /Start/).click();
  await expect.poll(async () => (await server.api(`/sessions/${id}/timeline`)).events.map((event: any) => event.type))
    .toContain("label_shown");
  await page.keyboard.press("Enter");
  await expect(button(page, /Next Space/)).toBeEnabled();
  await button(page, /Outline/).click();
  await expect(button(page, /Outline/)).not.toHaveAttribute("aria-busy", "true", { timeout: 15_000 });
  await expect(page.getByText(/Outline unavailable/)).toHaveCount(0);
  await expect.poll(() => page.workers().some((worker) => /live-landmarks\.worker/.test(worker.url()))).toBe(true);
  await assertBlocked(page.workers().find((worker) => /live-landmarks\.worker/.test(worker.url()))!);
  expect(attempted).toEqual([]);
  expect((await server.api(`/sessions/${id}`)).state).toBe("recording");
});

test("camera check keeps Start stable while advisory framing samples fluctuate", async ({ page }) => {
  await visit(page, "collect");
  await page.getByPlaceholder("Full name (local only)").fill("Synthetic readiness volunteer");
  const saved = page.waitForResponse((response) =>
    response.url().endsWith("/collection/start") && response.request().method() === "POST");
  await button(page, "Start session").click();
  const response = await saved;
  const { session } = await response.json();
  // Intro -> camera check; the intro Start does not begin recording yet.
  await button(page, /Start/).click();
  await expect(page.getByLabel("Camera check")).toBeVisible();
  await expect.poll(() => page.locator("video").evaluate((video: HTMLVideoElement) => video.videoWidth)).toBeGreaterThan(0);
  const start = page.getByRole("button", { name: /^सुरु \/ Start$/ });
  const states: boolean[] = [];
  for (let second = 0; second < 7; second++) {
    states.push(await start.isDisabled());
    expect(await page.locator("video").evaluate((video: HTMLVideoElement) => video.srcObject !== null)).toBe(true);
    await page.waitForTimeout(1000);
  }
  // Advisory framing/tracking warnings may appear, but they never toggle the
  // hard readiness gate once a camera stream and storage are available.
  expect(states.every((disabled) => disabled === false)).toBe(true);
  await start.click();
  await expect(button(page, /Next Space/)).toBeVisible();
  expect((await server.api(`/sessions/${session.id}`)).state).toBe("recording");
});

test("a camera track that ends disables Start and explains recovery", async ({ page }) => {
  await visit(page, "collect");
  await page.getByPlaceholder("Full name (local only)").fill("Synthetic disconnect volunteer");
  const saved = page.waitForResponse((response) =>
    response.url().endsWith("/collection/start") && response.request().method() === "POST");
  await button(page, "Start session").click();
  await saved;
  await button(page, /Start/).click();
  await expect(page.getByLabel("Camera check")).toBeVisible();
  await expect.poll(() => page.locator("video").evaluate((video: HTMLVideoElement) => video.videoWidth)).toBeGreaterThan(0);
  const start = page.getByRole("button", { name: /^सुरु \/ Start$/ });
  await expect(start).toBeEnabled();
  await page.evaluate(() => {
    const stream = (document.querySelector("video") as HTMLVideoElement | null)?.srcObject as MediaStream | null;
    stream?.getVideoTracks().forEach((track) => track.dispatchEvent(new Event("ended")));
  });
  await expect(page.getByText("Camera disconnected. Reconnect it and try again.")).toBeVisible();
  await expect(start).toBeDisabled();
  await expect(page.getByLabel("Camera check")).toBeVisible();
});

test("fake camera keyboard controls persist events and a readable source", async ({ page }) => {
  const id = await openFakeCamera(page);
  await button(page, /Start/).click();
  const events = async () => (await server.api(`/sessions/${id}/timeline`)).events.map((event: any) => event.type);
  await expect.poll(events).toContain("label_shown");
  await page.keyboard.press("Enter");
  await expect(button(page, /Next Space/)).toBeEnabled();
  await expect.poll(events).toContain("label_dismissed");
  await page.keyboard.press("d");
  await expect(page.getByRole("dialog", { name: "Operator diagnostics" })).toBeVisible();
  await page.keyboard.press("d");
  await expect(page.getByRole("dialog", { name: "Operator diagnostics" })).toHaveCount(0);
  await page.keyboard.press("v");
  await expect.poll(async () => (await server.api(`/sessions/${id}`)).state).toBe("paused");
  await page.keyboard.press("p");
  await expect.poll(async () => (await server.api(`/sessions/${id}`)).state).toBe("recording");
  await expect(button(page, /Try Again/)).toBeEnabled();
  await expect.poll(events).toContain("resume");
  await page.keyboard.press("b");
  await expect.poll(events).toContain("error");
  await expect(button(page, /Next Space/)).toBeEnabled();
  await page.keyboard.press("Space");
  await expect.poll(events).toContain("next");
  await page.keyboard.press("e");
  await button(page, /End session/).click();
  await expect.poll(async () => (await server.api(`/sessions/${id}`)).state).toBe("completed");
  const response = await server.request(`/sessions/${id}/source`, { headers: { Range: "bytes=0-15" } });
  expect(response.status).toBe(206);
  expect((await response.arrayBuffer()).byteLength).toBe(16);
});

for (const scenario of ["uninterrupted", "one pause", "pause near repetition and finish immediately after resume", "finish while paused"] as const) {
  test(`actual camera MediaRecorder continuity: ${scenario}`, async ({ page }, testInfo) => {
    await page.addInitScript(() => {
      type Trace = { heartbeat: Array<{ wallMs: number; perfMs: number }>; longTasks: Array<{ wallMs: number; durationMs: number }>;
        recorder: Array<{ type: string; wallMs: number; perfMs: number; state: string; bytes?: number }>;
        quality: Array<{ wallMs: number; status: string; samples: number; lastSampleAtMs: number | null; warning: string }> };
      const previous = sessionStorage.getItem("qa-capture-trace");
      const trace: Trace = previous ? JSON.parse(previous) : { heartbeat: [], longTasks: [], recorder: [], quality: [] };
      (window as any).__qaCaptureTrace = trace;
      window.addEventListener("nsl:quality", (event) => {
        const snapshot = (event as CustomEvent).detail;
        trace.quality.push({ wallMs: Date.now(), status: snapshot.status,
          samples: snapshot.metrics.samples, lastSampleAtMs: snapshot.metrics.lastSampleAtMs, warning: snapshot.warning });
      });
      window.setInterval(() => trace.heartbeat.push({ wallMs: Date.now(), perfMs: performance.now() }), 250);
      try {
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            trace.longTasks.push({ wallMs: Math.round(performance.timeOrigin + entry.startTime), durationMs: entry.duration });
          }
        }).observe({ type: "longtask", buffered: true });
      } catch { /* Long Tasks API is optional. */ }
      const start = MediaRecorder.prototype.start;
      MediaRecorder.prototype.start = function (...args: Parameters<MediaRecorder["start"]>) {
        for (const type of ["start", "dataavailable", "pause", "resume", "stop", "error"]) {
          this.addEventListener(type, (event) => {
            trace.recorder.push({
              type, wallMs: Date.now(), perfMs: performance.now(), state: this.state,
              ...(event instanceof BlobEvent ? { bytes: event.data.size } : {}),
            });
          });
        }
        return start.apply(this, args);
      };
      window.addEventListener("pagehide", () => sessionStorage.setItem("qa-capture-trace", JSON.stringify(trace)));
    });
    const id = await openFakeCamera(page);
    await button(page, /Start/).click();
    const eventTypes = async () => (await server.api(`/sessions/${id}/timeline`)).events.map((event: any) => event.type);
    await expect.poll(eventTypes).toContain("label_shown");
    await page.keyboard.press("Enter");
    await expect(button(page, /Next Space/)).toBeEnabled();
    await expect.poll(eventTypes).toContain("label_dismissed");
    await expect.poll(async () => (await server.api(`/sessions/${id}/timeline`)).chunks.length).toBeGreaterThan(0);
    if (scenario === "pause near repetition and finish immediately after resume") {
      await expect.poll(() => page.evaluate(() => {
        const trace = (window as any).__qaCaptureTrace;
        const started = trace.recorder.find((event: any) => event.type === "start");
        const samples = trace.quality.filter((sample: any) => started && sample.wallMs >= started.wallMs &&
          sample.status === "running" && sample.lastSampleAtMs >= started.perfMs);
        return samples.some((sample: any, index: number) => samples.slice(index + 1).some((later: any) =>
          later.samples > sample.samples && later.lastSampleAtMs > sample.lastSampleAtMs));
      })).toBe(true);
      await expect(button(page, /Next Space/)).toBeEnabled();
      await page.keyboard.press("v");
      await expect.poll(async () => (await server.api(`/sessions/${id}`)).state).toBe("paused");
      await page.waitForTimeout(1300);
      await page.keyboard.press("p");
      await expect.poll(async () => (await server.api(`/sessions/${id}`)).state).toBe("recording");
    }
    await button(page, /Next Space/).click();
    await expect.poll(async () => (await server.api(`/sessions/${id}/timeline`)).events.map((e: any) => e.type)).toContain("next");
    if (scenario !== "uninterrupted") {
      await page.keyboard.press("v");
      await expect.poll(async () => (await server.api(`/sessions/${id}`)).state).toBe("paused");
      await page.waitForTimeout(2200);
      if (scenario !== "finish while paused") {
        await page.keyboard.press("p");
        await expect.poll(async () => (await server.api(`/sessions/${id}`)).state).toBe("recording");
      }
    } else {
      await page.waitForTimeout(1200);
    }
    await expect(button(page, /End E/)).toBeEnabled();
    await button(page, /End E/).click();
    await button(page, /End session/).click();
    try {
      await expect.poll(async () => (await server.api(`/sessions/${id}`)).state).toBe("completed");
    } catch (error) {
      // Preserve only synthetic-session diagnostics before afterEach stops the
      // loopback server and removes its isolated database and storage.
      const diagnostics: Record<string, unknown> = { sessionId: id };
      try {
        const session = await server.api(`/sessions/${id}`);
        diagnostics.session = { state: session.state, sourceDurationMs: session.sourceDurationMs, durationMs: session.durationMs };
        const { jobs } = await server.api("/jobs");
        diagnostics.jobs = jobs.map((job: any) => ({
          id: job.id, kind: job.kind, state: job.state, attempts: job.attempts,
          maxAttempts: job.maxAttempts, lastError: job.lastError,
          runAfterMs: job.runAfterMs, createdAtMs: job.createdAtMs, updatedAtMs: job.updatedAtMs,
        }));
      } catch (diagnosticError) {
        diagnostics.captureError = String(diagnosticError);
      }
      try {
        await Bun.write(testInfo.outputPath("finalization-diagnostics.json"), JSON.stringify(diagnostics, null, 2));
        await Bun.write(testInfo.outputPath("synthetic-server.log"), server.logs());
      } catch (diagnosticError) {
        console.error("Failed to retain synthetic finalization diagnostics:", diagnosticError);
      }
      throw error;
    }

    const timeline = await server.api(`/sessions/${id}/timeline`);
    if (scenario === "pause near repetition and finish immediately after resume") {
      const recorderEvents = await page.evaluate(() => (window as any).__qaCaptureTrace.recorder);
      expect(recorderEvents.filter((event: any) => event.type === "start")).toHaveLength(1);
      expect(recorderEvents.filter((event: any) => event.type === "pause")).toHaveLength(2);
      expect(recorderEvents.filter((event: any) => event.type === "resume")).toHaveLength(2);
    }
    await Bun.write(testInfo.outputPath("capture-timing.json"),
      JSON.stringify(await page.evaluate(() => (window as any).__qaCaptureTrace), null, 2));
    const finish = timeline.events.find((event: any) => event.type === "finish");
    const next = timeline.events.find((event: any) => event.type === "next");
    expect(finish.mediaMs).toBeGreaterThan(next.mediaMs);
    const pauses = timeline.events.filter((event: any) => event.type === "pause");
    const resumes = timeline.events.filter((event: any) => event.type === "resume");
    const expectedPauses = scenario === "uninterrupted" ? 0 : scenario === "pause near repetition and finish immediately after resume" ? 2 : 1;
    expect(pauses).toHaveLength(expectedPauses);
    expect(resumes).toHaveLength(expectedPauses - (scenario === "finish while paused" ? 1 : 0));
    for (let index = 0; index < resumes.length; index++) {
      expect(resumes[index].wallMs - pauses[index].wallMs).toBeGreaterThan(1000);
      expect(Math.abs(resumes[index].mediaMs - pauses[index].mediaMs)).toBeLessThan(250);
    }
    const response = await server.request(`/sessions/${id}/source`);
    expect(response.ok).toBe(true);
    const bytes = Buffer.from(await response.arrayBuffer());
    const header = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
    let headers = 0;
    for (let offset = 0; (offset = bytes.indexOf(header, offset)) !== -1; offset += header.length) headers++;
    expect(headers).toBe(1);
    const source = join(box.dir, "camera-continuity.webm");
    await Bun.write(source, bytes);
    const ffprobe = findBin("ffprobe");
    if (!ffprobe) throw new Error("FFprobe is required");
    const probe = Bun.spawnSync([ffprobe, "-v", "error", "-select_streams", "v:0",
      "-show_entries", "packet=pts_time,duration_time", "-of", "json", source], { env: toolEnv() });
    expect(probe.exitCode, probe.stderr.toString()).toBe(0);
    const packetPath = testInfo.outputPath("source-packet-timestamps.json");
    await Bun.write(packetPath, probe.stdout);
    await testInfo.attach("source packet timestamps", { path: packetPath, contentType: "application/json" });
    const packets = JSON.parse(probe.stdout.toString()).packets as Array<{ pts_time: string; duration_time?: string }>;
    expect(packets.length).toBeGreaterThan(1);
    const timestamps = packets.map((packet) => Number(packet.pts_time) * 1000);
    expect(timestamps.every(Number.isFinite)).toBe(true);
    expect(timestamps.slice(1).every((value, index) => value > timestamps[index])).toBe(true);
    const mediaEnd = timestamps.at(-1)! + Number(packets.at(-1)!.duration_time ?? 0) * 1000;
    expect(Math.abs(finish.mediaMs - mediaEnd)).toBeLessThan(1000);
    expect(next.mediaMs).toBeLessThanOrEqual(mediaEnd + 1000);

    if (scenario === "pause near repetition and finish immediately after resume") {
      await expect.poll(async () => {
        const { samples } = await server.api(`/samples?sessionId=${id}`);
        return samples.find((sample: any) => sample.labelOrdinal === next.labelOrdinal &&
          sample.repetitionIndex === next.repetitionIndex)?.state;
      }).toBe("proposed");
      const dismissed = timeline.events.find((event: any) => event.type === "label_dismissed" &&
        event.labelOrdinal === next.labelOrdinal && event.mediaMs < next.mediaMs);
      expect(dismissed, "canonical timeline label dismissal before the accepted next anchor").toBeDefined();
      expect(dismissed.mediaMs).toBeGreaterThan(0);
      const { samples } = await server.api(`/samples?sessionId=${id}`);
      const sample = samples.find((item: any) => item.labelOrdinal === next.labelOrdinal &&
        item.repetitionIndex === next.repetitionIndex);
      expect(sample.attemptStartMs, "canonical proposal attempt starts at the exact label_dismissed mediaMs")
        .toBe(dismissed.mediaMs);
      expect(sample.attemptEndMs).toBe(next.mediaMs);
      expect(sample.startMs).toBeGreaterThanOrEqual(sample.attemptStartMs);
      expect(sample.endMs).toBeLessThanOrEqual(sample.attemptEndMs);
      expect(sample.endMs).toBeGreaterThan(sample.startMs);

      await visit(page, `review/${id}`);
      const video = page.locator("video");
      await expect(video).toHaveCount(1);
      await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue(String(sample.startMs));
      await expect(page.getByLabel("End (ms)", { exact: true })).toHaveValue(String(sample.endMs));
      const seekSeconds = Math.max(0, (pauses[0].mediaMs - 200) / 1000);
      await video.evaluate((element: HTMLVideoElement, target) => { element.currentTime = target; }, seekSeconds);
      await expect.poll(() => video.evaluate((element: HTMLVideoElement, target) =>
        !element.seeking && Math.abs(element.currentTime - target) < 0.25, seekSeconds)).toBe(true);
      const playback = await presentedFrameProbe(page);
      try {
        await video.evaluate((element: HTMLVideoElement) => element.play());
        await expect.poll(async () => (await playback.evaluate((probe) => probe.frames))
          .filter((frame) => !frame.paused && !frame.seeking && frame.mediaMs > seekSeconds * 1000 + 200).length)
          .toBeGreaterThan(1);
      } finally {
        await video.evaluate((element: HTMLVideoElement) => element.pause());
        await playback.evaluate((probe) => probe.stop());
        await playback.dispose();
      }
      await button(page, "Approve & Next").click();
      await expect.poll(async () => (await server.api(`/samples/${sample.id}`)).state).toBe("reviewed");
      const reviewed = await server.api(`/samples/${sample.id}`);
      expect(reviewed).toMatchObject({ startMs: sample.startMs, endMs: sample.endMs });
      await page.reload();
      expect(await server.api(`/samples/${sample.id}`)).toMatchObject({
        state: "reviewed", startMs: sample.startMs, endMs: sample.endMs, version: reviewed.version,
      });
      const creation = page.waitForResponse((result) =>
        result.url().endsWith("/api/v1/exports") && result.request().method() === "POST", { timeout: 45_000 });
      await button(page, "Export Approved Clips").click();
      const created = await creation;
      expect(created.ok()).toBe(true);
      const { id: exportId } = await created.json();
      await expect.poll(async () => (await server.api(`/exports/${exportId}`)).state, { timeout: 30_000 }).toBe("succeeded");
      const manifest = await server.api(`/exports/${exportId}/manifest`);
      expect(manifest.clips).toHaveLength(1);
      expect(manifest.clips[0]).toMatchObject({
        sampleId: sample.id, startMs: sample.startMs, endMs: sample.endMs, annotationVersion: reviewed.version,
      });
      expect(await server.post(`/exports/${exportId}/validate`)).toMatchObject({ valid: true, clips: 1 });
      const listing = await server.api(`/explorer/exports/${exportId}/files`);
      const exported = listing.files.find((file: any) => file.path === manifest.clips[0].relpath);
      expect(exported).toMatchObject({ kind: "clip", present: true, sha256: manifest.clips[0].sha256 });
      const clipUrl = new URL(exported.url, server.address);
      expect(clipUrl.origin).toBe(server.address);
      const clipResponse = await server.request(clipUrl.pathname.replace(/^\/api\/v1/, "") + clipUrl.search);
      expect(clipResponse.ok).toBe(true);
      const clipBytes = await clipResponse.arrayBuffer();
      expect(new Bun.CryptoHasher("sha256").update(clipBytes).digest("hex")).toBe(manifest.clips[0].sha256);
      const clipPath = join(box.dir, "paused-export.mp4");
      await Bun.write(clipPath, clipBytes);
      const clipProbe = Bun.spawnSync([ffprobe, "-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name",
        "-of", "json", clipPath], { env: toolEnv() });
      expect(clipProbe.exitCode, clipProbe.stderr.toString()).toBe(0);
      const clipMeta = JSON.parse(clipProbe.stdout.toString());
      expect(clipMeta.streams).toEqual([{ codec_name: "h264", codec_type: "video" }]);
      expect(Math.abs(Number(clipMeta.format.duration) * 1000 - (sample.endMs - sample.startMs))).toBeLessThan(120);
      const unchanged = await server.request(`/sessions/${id}/source`);
      expect(new Bun.CryptoHasher("sha256").update(await unchanged.arrayBuffer()).digest("hex"))
        .toBe(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
    }
  });
}

test("generic Review route opens Recordings and review stays reachable from a recording", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await visit(page, "review");
  await expect(page.getByRole("heading", { name: "Recordings", exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Primary" }).getByRole("button", { name: "Review", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Review", exact: true }).first().click();
  await expect(page.locator("video")).toBeVisible();
  expect(new URL(page.url()).hash).toBe(`#/review/${id}`);
  await page.reload();
  await expect(page.getByRole("button", { name: "← Recordings" })).toBeVisible();
  await expect(page.locator("video")).toBeVisible();
});

test("MVP review: failed reapproval keeps the saved correction selected and retry uses its version", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const [first, second] = (await server.api(`/samples?sessionId=${id}`)).samples.filter((sample: any) => sample.labelOrdinal > 0);
  const route = `/samples/${first.id}`;
  const approved = await server.api(route, json("PATCH", { expectedVersion: first.version, state: "reviewed" }));
  await openEditor(page, id);
  await list(page).first().click();
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(start).toHaveValue(String(first.startMs));
  const labelSegments = page.locator(".review-overview-segment[data-kind='label']");
  const geometryPersisted = await labelSegments.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("style")));
  const activeSegmentIndex = await labelSegments.evaluateAll((elements) =>
    elements.findIndex((element) => element.getAttribute("aria-current") === "true"));
  expect(activeSegmentIndex).toBeGreaterThanOrEqual(0);
  const approve = button(page, "Approve & Next");
  // Enter the invalid End first: moving focus to Start while End is invalid must
  // not autosave a transient valid Start-only change over the approved record.
  await end.fill(String(second.startMs + 100));
  await start.fill("700");
  await expect(approve).toBeDisabled();
  await expect(page.getByRole("status").filter({ hasText: "inside the verified window" })).toBeVisible();
  expect(await server.api(route)).toMatchObject({ version: approved.version, state: "reviewed", endMs: first.endMs });
  await end.fill("3500");
  await expect(approve).toBeEnabled();
  const geometryDraft = await labelSegments.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("style")));
  expect(geometryDraft[activeSegmentIndex]).not.toBe(geometryPersisted[activeSegmentIndex]);
  expect(geometryDraft.filter((_, index) => index !== activeSegmentIndex)).toEqual(
    geometryPersisted.filter((_, index) => index !== activeSegmentIndex),
  );

  await page.route(`**/api/v1${route}`, async (request) => {
    if (request.request().method() === "PATCH" && request.request().postDataJSON().state === "reviewed") {
      await request.fulfill({ status: 503, json: { error: { message: "Approval unavailable; try again." } } });
    } else {
      await request.continue();
    }
  });
  await approve.click();
  await expect(page.getByText(/Approval unavailable; try again/)).toBeVisible();
  await expect(start).toHaveValue("700");
  await expect(end).toHaveValue("3500");
  expect(await labelSegments.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("style")))).toEqual(geometryDraft);
  const saved = await server.api(route);
  expect(saved).toMatchObject({ startMs: 700, endMs: 3500, state: "proposed" });
  expect(saved.version).toBe(approved.version + 1);
  expect(await server.api(`/samples/${second.id}`)).toMatchObject({ state: "proposed", version: second.version });
  await page.unroute(`**/api/v1${route}`);
  await approve.click();
  await expect(start).toHaveValue(String(second.startMs));
  expect(await server.api(route)).toMatchObject({
    startMs: 700, endMs: 3500, state: "reviewed", version: saved.version + 1,
  });
});

test("MVP review: a version conflict offers reload without replaying the review write", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const first = (await server.api(`/samples?sessionId=${id}`)).samples
    .find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(start).toHaveValue(String(first.startMs));
  await start.fill("700");
  await end.fill("3500");
  await end.evaluate((element: HTMLInputElement) => element.blur());
  const samplePath = `/samples/${first.id}`;
  await expect.poll(async () => {
    const detail = await server.api(samplePath);
    return { startMs: detail.startMs, endMs: detail.endMs };
  }).toEqual({ startMs: 700, endMs: 3500 });
  const autosaved = await server.api(samplePath);
  expect(autosaved).toMatchObject({ state: "proposed", startMs: 700, endMs: 3500 });
  expect(autosaved.version).toBeGreaterThan(first.version);
  await waitForSaveSettled(page);
  let reviewWrites = 0;
  await page.route(`**/api/v1${samplePath}`, async (request) => {
    if (request.request().method() === "PATCH" && request.request().postDataJSON().state === "reviewed") {
      reviewWrites++;
      if (reviewWrites === 1) {
        const saved = await server.api(samplePath);
        await server.api(samplePath, json("PATCH", {
          expectedVersion: saved.version, startMs: 750, endMs: 3550,
        }));
      }
    }
    await request.continue();
  });
  await button(page, "Approve & Next").click();
  const reload = page.getByRole("alert").getByRole("button", { name: "Reload", exact: true });
  await expect(reload).toBeVisible();
  await expect(start).toHaveValue("700");
  await expect(end).toHaveValue("3500");
  expect(reviewWrites).toBe(1);
  const saved = await server.api(samplePath);
  expect(saved).toMatchObject({
    state: "proposed", startMs: 750, endMs: 3550, version: autosaved.version + 1,
  });
  await reload.click();
  await expect(start).toHaveValue("750");
  await expect(end).toHaveValue("3550");
  expect(reviewWrites).toBe(1);
  expect(await server.api(samplePath)).toMatchObject({ state: "proposed", version: saved.version });
});

test("review row actions change persisted status without changing the active sample", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const target = samples[1];
  await visit(page, `review/${id}`);
  await expect(list(page).first()).toHaveAttribute("aria-current", "true");
  const activeBefore = await list(page).evaluateAll((buttons) =>
    buttons.findIndex((button) => button.getAttribute("aria-current") === "true"));

  await page.locator(".review-sample-actions").nth(1).click();
  await expect(page.getByRole("dialog", { name: /Annotation actions/ })).toBeVisible();
  await expect(list(page).nth(1)).not.toHaveAttribute("aria-current", "true");
  await page.getByRole("menuitem", { name: "Mark reviewed" }).click();
  await expect(page.getByRole("dialog", { name: /Annotation actions/ })).toHaveCount(0);
  await expect.poll(async () => (await server.api(`/samples/${target.id}`)).state).toBe("reviewed");
  expect(await list(page).evaluateAll((buttons) =>
    buttons.findIndex((button) => button.getAttribute("aria-current") === "true"))).toBe(activeBefore);

  await page.locator(".review-sample-actions").nth(1).click();
  await page.getByRole("menuitem", { name: "Remove approval" }).click();
  await expect.poll(async () => (await server.api(`/samples/${target.id}`)).state).toBe("proposed");

  const excluded = samples[2];
  await page.locator(".review-sample-actions").nth(2).click();
  await page.getByRole("menuitem", { name: /^Exclude/ }).click();
  const confirm = page.getByRole("alertdialog", { name: "Exclude this sample?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Exclude", exact: true }).click();
  await expect.poll(async () => (await server.api(`/samples/${excluded.id}`)).state).toBe("skipped");
  await page.locator(".review-sample-actions").nth(2).click();
  await expect(page.getByRole("menuitem", { name: /terminal/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Mark reviewed" })).toHaveCount(0);
});

test("review status actions cannot approve an older pending autosave", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const first = samples.find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  await server.api(`/samples/${first.id}`, json("PATCH", {
    expectedVersion: first.version, startMs: 1000, endMs: 3000,
  }));
  await openEditor(page, id);
  await waitForActiveSampleReady(page);
  const start = page.getByLabel("Start (ms)", { exact: true });
  await expect(start).toHaveValue("1000");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let signal!: () => void;
  const started = new Promise<void>((resolve) => { signal = resolve; });
  let held = false;
  await page.route(`**/api/v1/samples/${first.id}`, async (route) => {
    if (route.request().method() === "PATCH" && !held) {
      held = true;
      signal();
      await gate;
    }
    await route.continue();
  });
  try {
    await start.fill("1100");
    await start.evaluate((element: HTMLInputElement) => element.blur());
    await started;
    await start.fill("1000");
    await page.locator(".review-sample-actions").first().click();
    const mark = page.getByRole("menuitem", { name: "Mark reviewed" });
    await expect(mark).toHaveAttribute("aria-disabled", "true");
  } finally {
    release();
  }
});

test("review status reload waits for a pending trim autosave before applying server detail", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const first = samples.find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  await server.api(`/samples/${first.id}`, json("PATCH", {
    expectedVersion: first.version, startMs: 1000, endMs: 3000,
  }));
  await openEditor(page, id);
  await waitForActiveSampleReady(page);

  let releaseSave!: () => void;
  const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
  let signalSave!: () => void;
  const saveStarted = new Promise<void>((resolve) => { signalSave = resolve; });
  let holdSave = false;
  let signalReload!: () => void;
  const reloadStarted = new Promise<void>((resolve) => { signalReload = resolve; });
  let reloadSeen = false;
  await page.route(`**/api/v1/samples/${first.id}`, async (route) => {
    const request = route.request();
    if (request.method() === "GET" && !reloadSeen) {
      reloadSeen = true;
      signalReload();
      await route.continue();
      return;
    }
    if (request.method() === "PATCH") {
      const body = request.postDataJSON();
      if (body.state === "reviewed") {
        await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({
          error: { code: "synthetic_status_failure", message: "Synthetic status failure" },
        }) });
        return;
      }
      if (holdSave) {
        holdSave = false;
        signalSave();
        await saveGate;
      }
    }
    await route.continue();
  });

  await page.locator(".review-sample-actions").first().click();
  await page.getByRole("menuitem", { name: "Mark reviewed" }).click();
  await expect(page.getByText("Status change failed", { exact: true })).toBeVisible();
  const start = page.getByLabel("Start (ms)", { exact: true });
  await start.fill("1100");
  holdSave = true;
  await start.evaluate((element: HTMLInputElement) => element.blur());
  await saveStarted;

  const reload = page.getByRole("button", { name: "Reload", exact: true });
  await expect(reload).toBeDisabled();
  releaseSave();
  await expect.poll(async () => (await server.api(`/samples/${first.id}`)).startMs).toBe(1100);
  await expect(reload).toBeEnabled();
  await reload.click();
  await reloadStarted;
  await expect(start).toHaveValue("1100");
});

test("review overview selects a labeled interval without adding a player or edit gesture", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const versions = new Map(samples.map((sample: any) => [sample.id, sample.version]));
  await visit(page, `review/${id}`);
  await expect(page.getByRole("region", { name: "Source overview" })).toBeVisible();
  await expect(page.locator("video")).toHaveCount(1);
  const target = samples[1];
  const segment = page.locator(".review-overview-segment[data-kind='label']").nth(1);
  await expect(segment).toHaveAttribute("aria-label", new RegExp(`Rep ${target.repetitionIndex}`));
  await segment.click();
  await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue(String(target.startMs));
  await expect(page.getByLabel("End (ms)", { exact: true })).toHaveValue(String(target.endMs));
  await expect(page.locator("video")).toHaveCount(1);
  const unknown = page.locator(".review-overview-segment[data-kind='unknown']").first();
  await expect(unknown).toBeVisible();
  const activeBefore = await list(page).evaluateAll((buttons) =>
    buttons.findIndex((button) => button.getAttribute("aria-current") === "true"));
  await unknown.click();
  expect(await list(page).evaluateAll((buttons) =>
    buttons.findIndex((button) => button.getAttribute("aria-current") === "true"))).toBe(activeBefore);
  await expect(page.locator("video")).toHaveCount(1);
  const after = (await server.api(`/samples?sessionId=${id}`)).samples;
  expect(after.map((sample: any) => [sample.id, sample.version])).toEqual(
    samples.map((sample: any) => [sample.id, versions.get(sample.id)]),
  );
  for (const [width, height] of [[900, 900], [480, 844]] as const) {
    await page.setViewportSize({ width, height });
    const layout = await page.evaluate(() => {
      const root = document.scrollingElement!;
      const bounds = (selector: string) => {
        const element = document.querySelector(selector);
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        return { left: rect.left, right: rect.right, bottom: rect.bottom };
      };
      return {
        width: window.innerWidth,
        height: window.innerHeight,
        scrollWidth: root.scrollWidth,
        toolbar: bounds(".review-source-controls"),
        actions: bounds(".editor-actions"),
      };
    });
    expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width);
    for (const bounds of [layout.toolbar, layout.actions]) {
      expect(bounds).not.toBeNull();
      expect(bounds!.left).toBeGreaterThanOrEqual(0);
      expect(bounds!.right).toBeLessThanOrEqual(width);
      expect(bounds!.bottom).toBeLessThanOrEqual(height);
    }
    if (width === 480) {
      await page.screenshot({ path: join(artifacts, "screenshots", "review-editor-480x844.png") });
    }
  }
});

test("review overview: clicking the current segment reseeks without GET or replacing an unsaved invalid draft", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const first = samples.find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  const persisted = await server.api(`/samples/${first.id}`, json("PATCH", {
    expectedVersion: first.version, startMs: 1000, endMs: 3000,
  }));
  expect(persisted).toMatchObject({ startMs: 1000, endMs: 3000, state: "proposed" });
  const samplePath = `/samples/${first.id}`;
  const baseline = await snapshotReviewState(id);
  const writes = trackApiWrites(page);
  const detailGets: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "GET" && new URL(request.url()).pathname === `/api/v1${samplePath}`) {
      detailGets.push(request.url());
    }
  });
  await openEditor(page, id);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  const duration = page.locator(".review-source-selection");
  const video = page.locator("video");
  const active = page.locator(".review-overview-segment[data-active='true']");
  await expect(list(page).first()).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page);
  await expect(start).toHaveValue("1000");
  await expect(end).toHaveValue("3000");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
    element.readyState >= 1 && !element.seeking && element.paused &&
    Math.abs(element.currentTime * 1000 - 1000) <= 120)).toBe(true);
  expect(detailGets.length, "opening the editor fetched authoritative detail once").toBeGreaterThanOrEqual(1);

  // A valid unsaved End edit becomes the last valid interval; a later invalid
  // reversed Start remains raw/local without moving that effective interval.
  // Put Start outside the interval before changing fields: switching focus
  // must not blur a valid changed End and trigger the intended autosave.
  await start.fill("4000");
  await end.fill("2600");
  await start.fill("1000");
  await expect(end).toHaveValue("2600");
  await expect(duration).toContainText("Selection 0:01.600");
  await expect(active).toHaveAttribute("aria-label", /0:01\.000 to 0:02\.600/);
  await start.fill("4000");
  await expect(start).toHaveValue("4000");
  await expect(end).toHaveValue("2600");
  await expect(duration).toContainText("Selection 0:01.600");
  const activeLabel = await active.getAttribute("aria-label");
  expect(activeLabel).toContain("0:01.000 to 0:02.600");
  await seekSource(page, 500);
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
    !element.seeking && element.paused && Math.abs(element.currentTime * 1000 - 500) <= 120)).toBe(true);
  const getsBeforeReseek = detailGets.length;
  const writesBeforeReseek = writes.length;

  await active.click();
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
    !element.seeking && element.paused && Math.abs(element.currentTime * 1000 - 1000) <= 120)).toBe(true);
  await waitForSaveSettled(page);
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(start, "same-current overview reseek preserves the raw invalid Start").toHaveValue("4000");
  await expect(end).toHaveValue("2600");
  await expect(duration).toContainText("Selection 0:01.600");
  await expect(active).toHaveAttribute("aria-label", activeLabel!);
  await expect(list(page).first()).toHaveAttribute("aria-current", "true");
  expect(detailGets.length, "same-current overview reseek issues no sample-detail GET").toBe(getsBeforeReseek);
  expect(writes.length, "invalid raw draft and overview reseek issue no API writes").toBe(writesBeforeReseek);
  expect(writes).toEqual([]);
  expect(await server.api(samplePath)).toMatchObject({
    startMs: 1000, endMs: 3000, version: persisted.version, state: "proposed",
  });
  expect(await snapshotReviewState(id)).toEqual(baseline);
});

test("bulk trim is collapsed, previews exact targets, and confirms approved inclusion", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const approved = await server.api(`/samples/${samples[0].id}`, json("PATCH", {
    expectedVersion: samples[0].version,
    state: "reviewed",
  }));
  await visit(page, `review/${id}`);
  await expect(page.getByRole("region", { name: "Bulk trim" })).toHaveCount(0);
  await button(page, "Bulk trim…").click();
  const panel = page.getByRole("region", { name: "Bulk trim" });
  await expect(panel).toBeVisible();
  await page.getByLabel("Bulk scope").selectOption("eligible");
  await page.getByLabel("Beginning removal (ms)").fill("120");
  await page.getByLabel("Ending removal (ms)").fill("150");
  await panel.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(panel.getByText(/affected [1-9]/)).toBeVisible();
  await expect(panel.getByText(new RegExp(approved.id.slice(0, 8)))).toBeVisible();
  await panel.getByRole("button", { name: /Apply to/ }).click();
  const confirm = page.getByRole("alertdialog", { name: "Include approved samples?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Trim and reopen" }).click();
  await expect.poll(async () => (await server.api(`/samples/${approved.id}`)).state).toBe("proposed");
  expect(await server.api(`/samples/${approved.id}`)).toMatchObject({
    startMs: approved.autoStartMs + 120,
    endMs: approved.autoEndMs - 150,
  });
});

test("bulk trim rejects a stale preview without editing the remaining rows", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const positives = (await server.api(`/samples?sessionId=${id}`)).samples
    .filter((sample: any) => sample.labelOrdinal > 0);
  await visit(page, `review/${id}`);
  await button(page, "Bulk trim…").click();
  const panel = page.getByRole("region", { name: "Bulk trim" });
  await page.getByLabel("Beginning removal (ms)").fill("100");
  await page.getByLabel("Ending removal (ms)").fill("100");
  await panel.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(panel.getByText(/affected [1-9]/)).toBeVisible();
  await server.api(`/samples/${positives[0].id}`, json("PATCH", {
    expectedVersion: positives[0].version,
    state: "reviewed",
  }));
  await panel.getByRole("button", { name: /Apply to/ }).click();
  await expect(page.getByRole("alert").filter({ hasText: /stale.*preview again/i })).toBeVisible();
  await expect(page.getByLabel("Beginning removal (ms)")).toHaveValue("100");
  await expect(page.getByLabel("Ending removal (ms)")).toHaveValue("100");
  expect(await server.api(`/samples/${positives[1].id}`)).toMatchObject({
    version: positives[1].version,
    startMs: positives[1].startMs,
    endMs: positives[1].endMs,
  });
  expect((await server.api(`/samples/${positives[0].id}`)).state).toBe("reviewed");
});

test("selection loop repeats the chosen interval on the single source player", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const positives = (await server.api(`/samples?sessionId=${id}`)).samples
    .filter((sample: any) => sample.labelOrdinal > 0);
  await openEditor(page, id);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await start.fill("500");
  await end.fill("1100");
  const video = page.locator("video");
  await expect(video).toHaveCount(1);
  await video.evaluate((element: HTMLVideoElement) => {
    const state = window as Window & { __selectionLoopWraps?: number; __selectionLoopLast?: number };
    state.__selectionLoopWraps = 0;
    state.__selectionLoopLast = element.currentTime;
    element.addEventListener("timeupdate", () => {
      const current = element.currentTime;
      if (state.__selectionLoopLast != null && current + 0.08 < state.__selectionLoopLast) {
        state.__selectionLoopWraps = (state.__selectionLoopWraps ?? 0) + 1;
      }
      state.__selectionLoopLast = current;
    });
  });
  const loop = button(page, "Loop selection");
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  await button(page, "Play Selection").click();
  await expect.poll(() => video.evaluate(() => (window as Window & { __selectionLoopWraps?: number }).__selectionLoopWraps ?? 0), {
    timeout: 8000,
  }).toBeGreaterThanOrEqual(1);
  await expect(video).toHaveCount(1);
  await button(page, "Pause").click();
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
  await expect(button(page, "Play")).toBeVisible();
  await button(page, "Next sample").click();
  await expect(start).toHaveValue(String(positives[1].startMs));
  expect(await Promise.all(positives.slice(0, 2).map(async (sample: any) =>
    (await server.api(`/samples/${sample.id}`)).state))).toEqual(["proposed", "proposed"]);
});

test("MVP review: the range seeks and autosaves one revision on release without approval and its controls remain reachable", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const baseline = await snapshotReviewState(id);
  const writes = trackApiWrites(page);
  await openEditor(page, id);
  const before = (await server.api(`/samples?sessionId=${id}`)).samples
    .find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  const samplePath = `/samples/${before.id}`;
  const baselineVersions = (await server.api(`${samplePath}/versions`)).versions.length;
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(start).toHaveValue(String(before.startMs));
  const labelSegments = page.locator(".review-overview-segment[data-kind='label']");
  const geometryPersisted = await labelSegments.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("style")));
  const activeIndex = await labelSegments.evaluateAll((elements) =>
    elements.findIndex((element) => element.getAttribute("aria-current") === "true"));
  expect(activeIndex).toBeGreaterThanOrEqual(0);
  let expectedRevisions = 0;
  for (const [field, name, delta] of [[start, "Selection start", 18], [end, "Selection end", -18]] as const) {
    const bounds = await page.getByRole("slider", { name, exact: true }).boundingBox();
    if (!bounds) throw new Error(`${name} handle is not visible`);
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    const initial = Number(await field.inputValue());
    const persistedBeforeDrag = await server.api(samplePath);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + delta, y, { steps: 4 });
    const target = Number(await field.inputValue());
    expect(Math.sign(target - initial)).toBe(Math.sign(delta));
    // The live range draft is local until release; no API write occurs mid-gesture.
    expect(writes).toEqual(Array(expectedRevisions).fill(`PATCH /api/v1${samplePath}`));
    expect(await server.api(samplePath)).toMatchObject({
      version: persistedBeforeDrag.version,
      startMs: persistedBeforeDrag.startMs,
      endMs: persistedBeforeDrag.endMs,
      state: "proposed",
    });
    await page.mouse.up();
    await expect.poll(async () => (await server.api(samplePath)).version)
      .toBe(persistedBeforeDrag.version + 1);
    await waitForSaveSettled(page);
    expectedRevisions++;
    const saved = await server.api(samplePath);
    expect(saved).toMatchObject({
      startMs: Number(await start.inputValue()),
      endMs: Number(await end.inputValue()),
      version: persistedBeforeDrag.version + 1,
      state: "proposed",
    });
    expect(saved.processingState).toBe(persistedBeforeDrag.processingState);
    expect(writes).toEqual(Array(expectedRevisions).fill(`PATCH /api/v1${samplePath}`));
    await expect.poll(() => page.locator("video").evaluate((element: HTMLVideoElement, ms) =>
      !element.seeking && Math.abs(element.currentTime * 1000 - ms) < 120, target)).toBe(true);
  }
  const geometryLive = await labelSegments.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("style")));
  expect(geometryLive[activeIndex]).not.toBe(geometryPersisted[activeIndex]);
  expect(geometryLive.filter((_, index) => index !== activeIndex)).toEqual(
    geometryPersisted.filter((_, index) => index !== activeIndex),
  );
  const savedAfterDrags = await server.api(samplePath);
  expect(savedAfterDrags).toMatchObject({
    version: before.version + 2, startMs: Number(await start.inputValue()), endMs: Number(await end.inputValue()),
    state: "proposed",
  });
  expect((await server.api(`${samplePath}/versions`)).versions.length).toBe(baselineVersions + 2);
  const endBeforeInvalidDraft = Number(await end.inputValue());
  const startBeforeInvalidDraft = Number(await start.inputValue());
  const geometryBeforeInvalidDraft = geometryLive.slice();
  await start.fill(String(endBeforeInvalidDraft + 1));
  await expect.poll(async () => {
    const geometry = await labelSegments.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("style")));
    return geometry.every((style, index) => style === geometryBeforeInvalidDraft[index]);
  }).toBe(true);
  await expect(start).toHaveValue(String(endBeforeInvalidDraft + 1));
  await expect(end).toHaveValue(String(endBeforeInvalidDraft));
  const effectiveDuration = endBeforeInvalidDraft - startBeforeInvalidDraft;
  await expect(page.locator(".review-source-selection")).toContainText(
    `Selection 0:${String(Math.floor(effectiveDuration / 1000)).padStart(2, "0")}.${String(effectiveDuration % 1000).padStart(3, "0")}`,
  );
  // The invalid raw field remains editable and local; the overview retains the
  // latest valid autosaved range and neighboring segments never move.
  expect(await server.api(samplePath)).toMatchObject({
    version: savedAfterDrags.version, startMs: savedAfterDrags.startMs, endMs: savedAfterDrags.endMs, state: "proposed",
  });
  expect(writes.length).toBe(2);
  await start.fill(String(savedAfterDrags.startMs));
  await end.fill(String(savedAfterDrags.endMs));
  await expect(start).toHaveValue(String(savedAfterDrags.startMs));
  await expect(end).toHaveValue(String(savedAfterDrags.endMs));
  for (const [width, height] of allViewports) {
    await page.setViewportSize({ width, height });
    await expect.poll(() => page.evaluate(() => {
      const doc = document.scrollingElement!;
      return doc.scrollWidth - doc.clientWidth;
    })).toBeLessThanOrEqual(1);
    await button(page, "Play Selection").click({ trial: true });
    await button(page, "Approve & Next").click({ trial: true });
  }
  for (const name of ["Use Proposal", "Reject", "Follow playhead", "Export diagnostics"]) {
    await expect(button(page, name)).toHaveCount(0);
  }
  expect(writes).toEqual(Array(2).fill(`PATCH /api/v1${samplePath}`));
  const finalState = await snapshotReviewState(id);
  expect(finalState.jobIds, "range autosave does not create jobs").toEqual(baseline.jobIds);
  expect(finalState.samples.find((sample: any) => sample.id === before.id)).toMatchObject({
    version: savedAfterDrags.version, startMs: savedAfterDrags.startMs, endMs: savedAfterDrags.endMs, state: "proposed",
  });
  for (const sample of baseline.samples.filter((entry: any) => entry.id !== before.id)) {
    expect(finalState.samples.find((entry: any) => entry.id === sample.id)).toEqual(sample);
  }
  expect(finalState.versions.find((entry: any) => entry.id === before.id).versions.length)
    .toBe(baselineVersions + 2);
});

test("review detail reload refreshes the selected sidebar row and overview", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const first = samples.find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  expect(first).toMatchObject({ state: "proposed" });
  await openEditor(page, id);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(start).toHaveValue(String(first.startMs));
  await expect(end).toHaveValue(String(first.endMs));
  await start.fill("700");
  await end.fill("3500");
  await end.evaluate((element: HTMLInputElement) => element.blur());
  const samplePath = `/samples/${first.id}`;
  await expect.poll(async () => {
    const detail = await server.api(samplePath);
    return { startMs: detail.startMs, endMs: detail.endMs };
  }).toEqual({ startMs: 700, endMs: 3500 });
  await waitForSaveSettled(page);
  let reviewWrites = 0;
  await page.route(`**/api/v1${samplePath}`, async (request) => {
    if (request.request().method() === "PATCH" && request.request().postDataJSON().state === "reviewed") {
      reviewWrites++;
      if (reviewWrites === 1) {
        const saved = await server.api(samplePath);
        const changed = await server.api(samplePath, json("PATCH", {
          expectedVersion: saved.version, startMs: 750, endMs: 3550,
        }));
        await server.api(samplePath, json("PATCH", {
          expectedVersion: changed.version, state: "reviewed",
        }));
      }
    }
    await request.continue();
  });
  await button(page, "Approve & Next").click();
  const reload = page.getByRole("alert").getByRole("button", { name: "Reload", exact: true });
  await expect(reload).toBeVisible();
  await expect(start).toHaveValue("700");
  await expect(end).toHaveValue("3500");
  expect(reviewWrites).toBe(1);
  const saved = await server.api(samplePath);
  expect(saved).toMatchObject({ state: "reviewed", startMs: 750, endMs: 3550 });
  await reload.click();
  await expect(start).toHaveValue("750");
  await expect(end).toHaveValue("3550");
  await expect(list(page).first()).toHaveAttribute("aria-label", /Approved/);
  await expect(page.locator(".review-progress")).toContainText("1 of 4 approved");
  const activeSegment = page.locator(".review-overview-segment[data-active='true']");
  await expect(activeSegment).toHaveAttribute("data-state", "reviewed");
  await expect(activeSegment).toHaveAttribute("aria-label", /0:00\.750 to 0:03\.550/);
  const detail = page.locator(".review-overview-detail");
  await expect(detail).toContainText("0:00.750–0:03.550");
  await expect(detail).toContainText("Approved");
  expect(reviewWrites).toBe(1);
  expect(await server.api(samplePath)).toMatchObject({
    state: "reviewed", startMs: 750, endMs: 3550, version: saved.version,
  });
});

test("review same-sample reload disables stale bounds until latest detail arrives", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const first = samples.find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  await openEditor(page, id);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  const approve = button(page, "Approve & Next");
  await expect(start).toHaveValue(String(first.startMs));
  await expect(start).toBeEnabled();
  const samplePath = `/samples/${first.id}`;
  const changed = await server.api(samplePath, json("PATCH", {
    expectedVersion: first.version, startMs: 750, endMs: 3550,
  }));
  expect(changed).toMatchObject({ version: first.version + 1, startMs: 750, endMs: 3550 });
  await start.fill("700");
  await end.fill("3500");
  await approve.click();
  const reload = page.getByRole("alert").getByRole("button", { name: "Reload", exact: true });
  await expect(reload).toBeVisible();
  let markReloadStarted!: () => void;
  const reloadStarted = new Promise<void>((resolve) => { markReloadStarted = resolve; });
  let releaseReload!: () => void;
  const reloadGate = new Promise<void>((resolve) => { releaseReload = resolve; });
  let heldGets = 0;
  await page.route(`**/api/v1${samplePath}`, async (request) => {
    if (request.request().method() === "GET") {
      heldGets += 1;
      markReloadStarted();
      await reloadGate;
    }
    await request.continue();
  });
  await reload.click();
  await reloadStarted;
  const range = page.locator(".review-range");
  expect(await start.isDisabled(), "stale start field must not be actionable during same-sample reload").toBe(true);
  expect(await end.isDisabled(), "stale end field must not be actionable during same-sample reload").toBe(true);
  expect(await range.getAttribute("aria-disabled"), "range slider must not edit stale bounds during reload")
    .toBe("true");
  expect(await approve.isDisabled(), "stale approval must not be actionable during same-sample reload").toBe(true);
  expect(heldGets).toBe(1);
  expect(await server.api(samplePath)).toMatchObject({
    version: changed.version, startMs: 750, endMs: 3550, state: "proposed",
  });
  releaseReload();
  await expect(start).toHaveValue("750");
  await expect(end).toHaveValue("3550");
  await expect(start).toBeEnabled();
  await expect(end).toBeEnabled();
  await expect(approve).toBeEnabled();
  expect(await range.getAttribute("aria-disabled")).toBeNull();
  expect(await server.api(samplePath)).toMatchObject({ version: changed.version });
  // Move through an invalid intermediate draft so focusing from Start to End
  // does not autosave a start-only change; the final blur commits 720–3520 once.
  await start.fill("3600");
  await end.fill("3520");
  await start.fill("720");
  await expect(start).toHaveValue("720");
  await expect(end).toHaveValue("3520");
  await approve.click();
  await expect.poll(async () => (await server.api(samplePath)).state).toBe("reviewed");
  expect(await server.api(samplePath)).toMatchObject({
    startMs: 720, endMs: 3520, version: changed.version + 2,
  });
});

test("review scrub during a pending selection seek cancels out-of-scope playback", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await start.fill("2000");
  await end.fill("3000");
  await blurAndSettleBounds(page, 3000);
  const video = page.locator("video");
  await installPendingSeekGate(page);
  await button(page, "Play Selection").click();
  await expect.poll(() => page.evaluate(() => (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate?.pending()))
    .toBe(2);
  await video.evaluate((element: HTMLVideoElement) => { element.currentTime = 0.5; });
  await expect.poll(() => page.evaluate(() => (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate?.pending()))
    .toBe(0.5);
  await expect(page.getByLabel("Source position")).toContainText("0:00.500");
  await video.evaluate(() => (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate!.release());
  const outcome = await video.evaluate((element: HTMLVideoElement) => {
    const gate = (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate!;
    return {
      paused: element.paused,
      seeking: element.seeking,
      currentTime: element.currentTime,
      playCalls: gate.playCalls(),
    };
  });
  expect(outcome.playCalls, "scrub cancelled pending selection playback").toBe(0);
  expect(outcome.paused).toBe(true);
  expect(outcome.seeking).toBe(false);
  expect(outcome.currentTime).toBeGreaterThan(0.4);
  expect(outcome.currentTime).toBeLessThan(0.6);
  await expect(button(page, "Play")).toBeVisible();
  await expect(page.locator("video")).toHaveCount(1);
});

test("review selecting B during a bulk refresh keeps B selected with refreshed bounds", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const positives = samples.filter((sample: any) => sample.labelOrdinal > 0);
  const first = positives[0];
  const second = positives[1];
  await openEditor(page, id);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(start).toHaveValue(String(first.startMs));
  await expect(start).toBeEnabled();
  await button(page, "Bulk trim…").click();
  const panel = page.getByRole("region", { name: "Bulk trim" });
  await page.getByLabel("Beginning removal (ms)").fill("100");
  await page.getByLabel("Ending removal (ms)").fill("100");
  await panel.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(panel.getByText(/affected [1-9]/)).toBeVisible();
  let markRefreshStarted!: () => void;
  const refreshStarted = new Promise<void>((resolve) => { markRefreshStarted = resolve; });
  let releaseRefresh!: () => void;
  const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
  let heldRefresh = false;
  await page.route((url) =>
    url.pathname === "/api/v1/samples" && url.searchParams.get("sessionId") === id, async (route) => {
    if (!heldRefresh) {
      heldRefresh = true;
      markRefreshStarted();
      await refreshGate;
    }
    await route.continue();
  });
  await panel.getByRole("button", { name: /Apply to/ }).click();
  await refreshStarted;
  const refreshedSecond = await server.api(`/samples/${second.id}`);
  expect(refreshedSecond).toMatchObject({
    startMs: second.autoStartMs + 100, endMs: second.autoEndMs - 100,
  });
  await expect(panel).toHaveCount(0);
  await list(page).nth(1).click();
  await expect(list(page).nth(1)).toHaveAttribute("aria-current", "true");
  await expect(start).toHaveValue(String(refreshedSecond.startMs));
  await expect(end).toHaveValue(String(refreshedSecond.endMs));
  const refreshResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/v1/samples" &&
    new URL(response.url()).searchParams.get("sessionId") === id &&
    response.request().method() === "GET");
  releaseRefresh();
  await refreshResponse;
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(list(page).nth(1)).toHaveAttribute("aria-current", "true");
  await expect(start).toHaveValue(String(refreshedSecond.startMs));
  await expect(end).toHaveValue(String(refreshedSecond.endMs));
});

test("review changing Loop cancels pending selection playback in both directions", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const positives = samples.filter((sample: any) => sample.labelOrdinal > 0);
  await openEditor(page, id);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await start.fill("2000");
  await end.fill("3000");
  await blurAndSettleBounds(page, 3000);
  const video = page.locator("video");
  await installPendingSeekGate(page);
  const loop = button(page, "Loop selection");
  await expect(loop).toHaveAttribute("aria-pressed", "false");
  await button(page, "Play Selection").click();
  await expect.poll(() => page.evaluate(() => (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate?.pending()))
    .toBe(2);
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  await video.evaluate(() => (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate!.release());
  expect(await page.evaluate(() => (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate!.playCalls()),
    "enabling Loop cancelled pending selection playback").toBe(0);
  expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
  await expect(button(page, "Play")).toBeVisible();

  const currentMs = await video.evaluate((element: HTMLVideoElement) => Math.round(element.currentTime * 1000));
  const other = positives.find((sample: any, index: number) =>
    index > 0 && sample.startMs != null && Math.abs(sample.startMs - currentMs) > 100);
  expect(other).toBeDefined();
  const otherIndex = positives.indexOf(other);
  await list(page).nth(otherIndex).click();
  await expect(list(page).nth(otherIndex)).toHaveAttribute("aria-current", "true");
  await expect(start).toHaveValue(String(other.startMs));
  await expect(end).toHaveValue(String(other.endMs));
  await expect(start).toBeEnabled();
  // Play Selection must have a real seek to wait on; otherwise it correctly
  // starts immediately when the sample-change seek already landed at start.
  await seekSource(page, other.startMs + 500);
  await page.evaluate(() => (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate!.arm());
  await button(page, "Play Selection").click();
  await expect.poll(() => page.evaluate(() => (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate?.pending()))
    .toBe(other.startMs / 1000);
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "false");
  expect(await page.evaluate(() => (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate!.playCalls()),
    "disabling Loop did not immediately start pending selection playback").toBe(0);
  await video.evaluate(() => (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate!.release());
  expect(await page.evaluate(() => (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate!.playCalls()),
    "disabling Loop cancelled pending selection playback").toBe(0);
  expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
  await expect(button(page, "Play")).toBeVisible();
});

test("review terminal invalid and skipped samples stay selectable and playable without edits", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const positives = samples.filter((sample: any) => sample.labelOrdinal > 0);
  const invalid = await server.api(`/samples/${positives[0].id}`, json("PATCH", {
    expectedVersion: positives[0].version, state: "invalid",
  }));
  const skipped = await server.api(`/samples/${positives[1].id}`, json("PATCH", {
    expectedVersion: positives[1].version, state: "skipped",
  }));
  expect(invalid.state).toBe("invalid");
  expect(skipped.state).toBe("skipped");
  await openEditor(page, id);
  await expect(list(page).nth(2)).toHaveAttribute("aria-current", "true");
  await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue(String(positives[2].startMs));
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  const approve = button(page, "Approve & Next");
  const range = page.locator(".review-range");
  for (const [index, sample] of [[0, invalid], [1, skipped]] as const) {
    await list(page).nth(index).click();
    await expect(list(page).nth(index)).toHaveAttribute("aria-current", "true");
    await expect(start).toHaveValue(String(sample.startMs));
    await expect(end).toHaveValue(String(sample.endMs));
    expect(await start.isDisabled(), `${sample.state} start bounds must be read-only`).toBe(true);
    expect(await end.isDisabled(), `${sample.state} end bounds must be read-only`).toBe(true);
    expect(await range.getAttribute("aria-disabled"), `${sample.state} range slider must be read-only`)
      .toBe("true");
    expect(await approve.isDisabled(), `${sample.state} sample must not be approvable`).toBe(true);
  }
  await list(page).nth(0).click();
  await expect(list(page).nth(0)).toHaveAttribute("aria-current", "true");
  await expect(button(page, "Play Selection")).toBeEnabled();
  await button(page, "Play Selection").click();
  const video = page.locator("video");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
  await button(page, "Pause").click();
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
  await expect(video).toHaveCount(1);
  expect(await server.api(`/samples/${invalid.id}`)).toMatchObject({
    state: "invalid", version: invalid.version, startMs: invalid.startMs, endMs: invalid.endMs,
  });
  expect(await server.api(`/samples/${skipped.id}`)).toMatchObject({
    state: "skipped", version: skipped.version, startMs: skipped.startMs, endMs: skipped.endMs,
  });
});

test("review playback matrix: Play with Loop off stays unrestricted", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const video = await startPlaybackMatrix(page, id, 1000, 2200);
  const loop = button(page, "Loop selection");
  await expect(loop).toHaveAttribute("aria-pressed", "false");
  await seekSource(page, 1800);
  const probe = await presentedFrameProbe(page);
  try {
    await button(page, "Play").click();
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
    await expect.poll(async () => {
      const frames = playingFrames(await frameSnapshot(probe));
      return frames.length ? Math.max(...frames.map((frame) => frame.mediaMs)) : 0;
    }).toBeGreaterThan(3000);
    const frames = playingFrames(await frameSnapshot(probe));
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.some((frame) => frame.mediaMs > 2800), "unrestricted Play crossed the selected end").toBe(true);
    expect(countFrameWraps(frames)).toBe(0);
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
    await expect(button(page, "Pause")).toBeVisible();
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
  await pauseViaToolbar(page);
});

test("review playback matrix: normal Play with Loop on repeats the selected interval", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const video = await startPlaybackMatrix(page, id, 1000, 2200);
  const loop = button(page, "Loop selection");
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  await seekSource(page, 1500);
  const probe = await presentedFrameProbe(page);
  try {
    await button(page, "Play").click();
    await expect.poll(async () => countFrameWraps(await frameSnapshot(probe))).toBeGreaterThanOrEqual(2);
    const frames = playingFrames(await frameSnapshot(probe));
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.every((frame) => frame.mediaMs >= 850 && frame.mediaMs <= 2400),
      "normal Play with Loop stayed within the selected interval").toBe(true);
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
    await expect(loop).toHaveAttribute("aria-pressed", "true");
    await expect(button(page, "Pause")).toBeVisible();
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
  await pauseViaToolbar(page);
});

test("review playback matrix: enabling Loop continues inside and restarts outside the selected interval", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const video = await startPlaybackMatrix(page, id, 1000, 2800);
  const loop = button(page, "Loop selection");
  await expect(loop).toHaveAttribute("aria-pressed", "false");
  await installPlaybackEventTrace(page);
  await seekSource(page, 1500);
  const probe = await presentedFrameProbe(page);
  try {
    await button(page, "Play").click();
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
      !element.paused && element.currentTime * 1000 >= 1700 && element.currentTime * 1000 < 2500)).toBe(true);
    const beforeEnable = await video.evaluate((element: HTMLVideoElement) => element.currentTime * 1000);
    await loop.click();
    await expect(loop).toHaveAttribute("aria-pressed", "true");
    const afterEnable = await video.evaluate((element: HTMLVideoElement) => element.currentTime * 1000);
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
    expect(afterEnable, "enabling Loop inside the interval must not jump to the start")
      .toBeGreaterThanOrEqual(beforeEnable - 100);
    expect((await playbackEventCounts(page)).pause, "enabling Loop inside the interval must not pause").toBe(0);
    const insideIndex = (await frameSnapshot(probe)).length;
    await expect.poll(async () => countFrameWraps((await frameSnapshot(probe)).slice(insideIndex)))
      .toBeGreaterThanOrEqual(1);
    const looped = playingFrames((await frameSnapshot(probe)).slice(insideIndex));
    expect(looped.length).toBeGreaterThan(0);
    expect(looped.every((frame) => frame.mediaMs >= 850 && frame.mediaMs <= 3000),
      "Loop enabled during play enforced the selected interval").toBe(true);

    await pauseViaToolbar(page);
    await loop.click();
    await expect(loop).toHaveAttribute("aria-pressed", "false");
    await seekSource(page, 3600);
    await button(page, "Play").click();
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
      !element.paused && element.currentTime * 1000 >= 3700)).toBe(true);
    const outsideIndex = (await frameSnapshot(probe)).length;
    await loop.click();
    await expect(loop).toHaveAttribute("aria-pressed", "true");
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
    const inScope = async () => playingFrames((await frameSnapshot(probe)).slice(outsideIndex))
      .filter((frame) => frame.mediaMs >= 850 && frame.mediaMs <= 3000);
    await expect.poll(async () => (await inScope()).length).toBeGreaterThan(0);
    expect((await inScope())[0].mediaMs, "enabling Loop outside seeks to the selected start")
      .toBeLessThanOrEqual(1500);
    await expect.poll(async () => countFrameWraps((await frameSnapshot(probe)).slice(outsideIndex)
      .filter((frame) => frame.mediaMs >= 850 && frame.mediaMs <= 3000))).toBeGreaterThanOrEqual(1);
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
  await pauseViaToolbar(page);
});

test("review playback matrix: manual scrub outside pauses, preserves Loop and restarts at the start", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const video = await startPlaybackMatrix(page, id, 1000, 2200);
  const loop = button(page, "Loop selection");
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  await installPlaybackEventTrace(page);
  await seekSource(page, 1400);
  const probe = await presentedFrameProbe(page);
  try {
    for (const outsideMs of [4000, 300]) {
      if (outsideMs === 4000) {
        await button(page, "Play").click();
        await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
          !element.paused && element.currentTime * 1000 > 1450)).toBe(true);
      }
      await video.evaluate((element: HTMLVideoElement, target) => { element.currentTime = target; }, outsideMs / 1000);
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused),
        `manual scrub to ${outsideMs} ms pauses looping playback`).toBe(true);
      await expect.poll(() => video.evaluate((element: HTMLVideoElement, target) =>
        !element.seeking && Math.abs(element.currentTime * 1000 - target) < 150, outsideMs)).toBe(true);
      await expect(loop).toHaveAttribute("aria-pressed", "true");
      const restartIndex = (await frameSnapshot(probe)).length;
      await button(page, "Play").click();
      const restartFrames = async () => playingFrames((await frameSnapshot(probe)).slice(restartIndex))
        .filter((frame) => frame.mediaMs >= 850 && frame.mediaMs <= 2700);
      await expect.poll(async () => (await restartFrames()).length).toBeGreaterThan(0);
      expect((await restartFrames())[0].mediaMs, `Play after scrub to ${outsideMs} ms restarts at start`)
        .toBeLessThanOrEqual(1500);
      await expect.poll(async () => countFrameWraps((await frameSnapshot(probe)).slice(restartIndex)
        .filter((frame) => frame.mediaMs >= 850 && frame.mediaMs <= 2700))).toBeGreaterThanOrEqual(1);
      expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
    }
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
  await pauseViaToolbar(page);
});

test("review playback matrix: disabling Loop restores unrestricted source playback", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const video = await startPlaybackMatrix(page, id, 1000, 3000);
  const loop = button(page, "Loop selection");
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  await installPlaybackEventTrace(page);
  await seekSource(page, 1300);
  const probe = await presentedFrameProbe(page);
  try {
    await button(page, "Play").click();
    await expect.poll(async () => countFrameWraps(await frameSnapshot(probe))).toBeGreaterThanOrEqual(1);
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
      !element.paused && element.currentTime * 1000 >= 1050 && element.currentTime * 1000 <= 2000)).toBe(true);
    const eventsBeforeDisable = await playbackEventCounts(page);
    const disableIndex = (await frameSnapshot(probe)).length;
    await loop.click();
    await expect(loop).toHaveAttribute("aria-pressed", "false");
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
    expect((await playbackEventCounts(page)).pause, "disabling Loop during playback must not pause").toBe(eventsBeforeDisable.pause);
    await expect.poll(async () => {
      const frames = playingFrames((await frameSnapshot(probe)).slice(disableIndex));
      return frames.length ? Math.max(...frames.map((frame) => frame.mediaMs)) : 0;
    }).toBeGreaterThan(3700);
    const frames = playingFrames((await frameSnapshot(probe)).slice(disableIndex));
    expect(frames.some((frame) => frame.mediaMs > 3600), "disabling Loop crossed the selected end").toBe(true);
    expect(countFrameWraps(frames)).toBe(0);
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
    await expect(button(page, "Pause")).toBeVisible();
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
  await pauseViaToolbar(page);
});

test("review playback matrix: Play Selection one-shot stops once and disabling Loop finishes once", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const video = await startPlaybackMatrix(page, id, 1000, 2200);
  const loop = button(page, "Loop selection");
  await expect(loop).toHaveAttribute("aria-pressed", "false");
  await installPlaybackEventTrace(page);
  await seekSource(page, 5000);
  const probe = await presentedFrameProbe(page);
  try {
    await button(page, "Play Selection").click();
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
      element.paused && Math.abs(element.currentTime * 1000 - 2200) <= 250)).toBe(true);
    const frames = playingFrames(await frameSnapshot(probe));
    expect(frames.length).toBeGreaterThan(0);
    expect(frames[0].mediaMs).toBeGreaterThanOrEqual(850);
    expect(frames[0].mediaMs).toBeLessThanOrEqual(1500);
    expect(frames.every((frame) => frame.mediaMs >= 850 && frame.mediaMs <= 2400)).toBe(true);
    expect(countFrameWraps(frames)).toBe(0);
    expect((await playbackEventCounts(page)).play).toBe(1);
    await expect(button(page, "Play")).toBeVisible();

    await setPlaybackBounds(page, 1000, 3000);
    await loop.click();
    await expect(loop).toHaveAttribute("aria-pressed", "true");
    await installPlaybackEventTrace(page);
    await seekSource(page, 5000);
    await button(page, "Play Selection").click();
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
      !element.paused && element.currentTime * 1000 >= 1150 && element.currentTime * 1000 <= 2300)).toBe(true);
    const beforeDisable = (await frameSnapshot(probe)).length;
    const eventsBefore = await playbackEventCounts(page);
    await loop.click();
    await expect(loop).toHaveAttribute("aria-pressed", "false");
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
      element.paused && Math.abs(element.currentTime * 1000 - 3000) <= 250)).toBe(true);
    const afterDisable = playingFrames((await frameSnapshot(probe)).slice(beforeDisable));
    expect(afterDisable.length).toBeGreaterThan(0);
    expect(afterDisable.every((frame) => frame.mediaMs >= 850 && frame.mediaMs <= 3250)).toBe(true);
    expect(countFrameWraps(afterDisable)).toBe(0);
    const eventsAfter = await playbackEventCounts(page);
    expect(eventsAfter.play, "disabling Loop during Play Selection must not restart playback").toBe(eventsBefore.play);
    expect(eventsAfter.pause).toBeGreaterThanOrEqual(eventsBefore.pause + 1);
    await expect(button(page, "Play")).toBeVisible();
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
});

test("review loop native controls: native play respects Loop on/off and continues inside the current interval", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId, "native-controls-marker.webm", true, { visualMarker: true });
  await openEditor(page, id);
  await setPlaybackBounds(page, 1000, 2200);
  const video = page.locator("video");
  await expect(video).toHaveCount(1);
  const loop = button(page, "Loop selection");
  await expect(loop).toHaveAttribute("aria-pressed", "false");
  // Two real clicks establish user activation and leave Loop off.
  await loop.click();
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "false");
  const probe = await markerFrameProbe(page);
  try {
    await seekSource(page, 1300);
    const beforeNativeOff = await markerFrameSnapshot(probe);
    expect(beforeNativeOff.filter((frame) => !frame.paused && !frame.markerPhaseCorroborated)).toEqual([]);
    await video.evaluate((element: HTMLVideoElement) => { void element.play().catch(() => {}); });
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => !element.paused)).toBe(true);
    await expect(button(page, "Pause")).toBeVisible();
    await expect.poll(async () => {
      const frames = playingFrames(await markerFrameSnapshot(probe));
      return frames.length ? Math.max(...frames.map((frame) => frame.mediaMs)) : 0;
    }).toBeGreaterThan(2800);
    const nativeOffFrames = playingFrames((await markerFrameSnapshot(probe)).slice(beforeNativeOff.length));
    expect(nativeOffFrames.some((frame) => frame.mediaMs > 2600)).toBe(true);
    expect(countFrameWraps(nativeOffFrames)).toBe(0);
    expect(nativeOffFrames.filter((frame) => !frame.markerPhaseCorroborated)).toEqual([]);
    await pauseViaToolbar(page);

    // Loop on: native Play from outside the selection must enter the bounded interval.
    await loop.click();
    await expect(loop).toHaveAttribute("aria-pressed", "true");
    await seekSource(page, 5000);
    const outsideIndex = (await markerFrameSnapshot(probe)).length;
    await video.evaluate((element: HTMLVideoElement) => { void element.play().catch(() => {}); });
    await expect.poll(async () => {
      const frames = playingFrames((await markerFrameSnapshot(probe)).slice(outsideIndex));
      return frames.length ? countFrameWraps(frames) : 0;
    }).toBeGreaterThanOrEqual(1);
    const outsideFrames = playingFrames((await markerFrameSnapshot(probe)).slice(outsideIndex));
    expect(outsideFrames.length).toBeGreaterThan(0);
    expect(outsideFrames.every((frame) => frame.mediaMs >= 850 && frame.mediaMs <= 2400),
      "native Play with Loop on stayed in the selected interval").toBe(true);
    expect(outsideFrames.filter((frame) => !frame.markerPhaseCorroborated)).toEqual([]);
    expect(outsideFrames[0].mediaMs, "native Play from outside enters at the selected start")
      .toBeGreaterThanOrEqual(850);
    expect(outsideFrames[0].mediaMs).toBeLessThanOrEqual(1300);
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
    await expect(button(page, "Pause")).toBeVisible();
    await expect(loop).toHaveAttribute("aria-pressed", "true");
    await pauseViaToolbar(page);

    // Loop on and already inside: native Play resumes in place, then wraps in-bounds.
    await seekSource(page, 1500);
    const insideIndex = (await markerFrameSnapshot(probe)).length;
    await video.evaluate((element: HTMLVideoElement) => { void element.play().catch(() => {}); });
    await expect.poll(async () => {
      const frames = playingFrames((await markerFrameSnapshot(probe)).slice(insideIndex));
      return frames.length ? countFrameWraps(frames) : 0;
    }).toBeGreaterThanOrEqual(1);
    const insideFrames = playingFrames((await markerFrameSnapshot(probe)).slice(insideIndex));
    expect(insideFrames.length).toBeGreaterThan(0);
    expect(insideFrames[0].mediaMs, "native Play inside the interval continues instead of restarting")
      .toBeGreaterThan(1300);
    expect(insideFrames.every((frame) => frame.mediaMs >= 850 && frame.mediaMs <= 2400),
      "inside-start native Play stayed in the selected interval").toBe(true);
    expect(insideFrames.filter((frame) => !frame.markerPhaseCorroborated)).toEqual([]);
    await pauseViaToolbar(page);
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
  await expect(page.locator("video")).toHaveCount(1);
});

test("review loop native controls: failed bounded request with Loop on cannot fall through to ordinary Play", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId, "disjoint-window-marker.webm", true, { visualMarker: true });
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const positives = samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.labelOrdinal - b.labelOrdinal || a.repetitionIndex - b.repetitionIndex);
  expect(positives).toHaveLength(4);
  expect(positives[0]).toMatchObject({ editWindowStartMs: 0, editWindowEndMs: 4500 });
  expect(positives[1]).toMatchObject({ editWindowStartMs: 4500, editWindowEndMs: 7800 });
  // Make the first positive's saved bounds source-invalid so no resolved
  // interval exists for Loop-on playback at this entry point.
  seedSyntheticStoredBounds(box.dir, positives[0].id, { startMs: 30000, endMs: 31000 });
  const valid = await server.api(`/samples/${positives[1].id}`, json("PATCH", {
    expectedVersion: positives[1].version, startMs: 5000, endMs: 5600,
  }));
  expect(valid).toMatchObject({ startMs: 5000, endMs: 5600, state: "proposed" });
  await openEditor(page, id);
  await list(page).nth(1).click();
  await expect(list(page).nth(1)).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [4500, 7800]);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(start).toHaveValue("5000");
  await expect(end).toHaveValue("5600");
  const loop = button(page, "Loop selection");
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  // Switch to the empty-intersection sample while Loop preference remains on.
  await list(page).nth(0).click();
  await expect(list(page).nth(0)).toHaveAttribute("aria-current", "true");
  await expect.poll(() => page.locator("video").evaluate((element: HTMLVideoElement) =>
    element.readyState >= 1 && !element.seeking)).toBe(true);
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  const video = page.locator("video");
  const probe = await presentedFrameProbe(page);
  try {
    await seekSource(page, 2000);
    const beforeToolbar = await frameSnapshot(probe);
    await installPlaybackEventTrace(page);
    await button(page, "Play").click();
    await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 250)));
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused),
      "toolbar Play with Loop on and no resolved interval must not play unrestricted").toBe(true);
    expect(playingFrames((await frameSnapshot(probe)).slice(beforeToolbar.length))).toEqual([]);
    await expect(button(page, "Play")).toBeVisible();
    if (!(await loop.isDisabled())) {
      // A failed startNormal must not fall through even if the control was
      // still enabled; the observable guard is paused playback above.
      expect(await loop.getAttribute("aria-pressed")).toBe("true");
    }
    const beforeNative = await frameSnapshot(probe);
    await video.evaluate(async (element: HTMLVideoElement) => {
      try { await element.play(); } catch { /* expected block/stop path */ }
    });
    await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 250)));
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused),
      "native video.play with Loop on and no resolved interval must be stopped, not unrestricted").toBe(true);
    expect(playingFrames((await frameSnapshot(probe)).slice(beforeNative.length)),
      "no ordinary playback frames are presented after a failed bounded request").toEqual([]);
    await expect(button(page, "Play")).toBeVisible();
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
  await expect(page.locator("video")).toHaveCount(1);
});

test("review empty intersection: source-bounded saved footage stays inspectable without edits or writes", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const first = samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.labelOrdinal - b.labelOrdinal || a.repetitionIndex - b.repetitionIndex)[0];
  expect(first).toMatchObject({ editWindowStartMs: 0, editWindowEndMs: 4500 });
  seedSyntheticStoredBounds(box.dir, first.id, { startMs: 4600, endMs: 4700 });
  const baseline = await snapshotReviewState(id);
  const writes = trackApiWrites(page);
  await openEditor(page, id);
  await expect(list(page).first()).toHaveAttribute("aria-current", "true");
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(page.locator(".review-window-feedback")).toContainText("(0–4500 ms)");
  await expect(start).toHaveValue("4600");
  await expect(end).toHaveValue("4700");
  expect(await start.isDisabled(), "disjoint saved bounds are not editable").toBe(true);
  expect(await end.isDisabled()).toBe(true);
  expect(await page.locator(".review-range").getAttribute("aria-disabled")).toBe("true");
  expect(await button(page, "Approve & Next").isDisabled()).toBe(true);
  await expect(page.locator(".review-source-selection")).toContainText("Selection 0:00.100");
  await expect(button(page, "Play Selection"), "source-bounded saved footage remains inspectable").toBeEnabled();
  const video = page.locator("video");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(1);
  const probe = await presentedFrameProbe(page);
  try {
    await seekSource(page, 1000);
    const frameIndex = (await frameSnapshot(probe)).length;
    await button(page, "Play Selection").click();
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
      element.paused && !element.seeking && Math.abs(element.currentTime * 1000 - 4700) <= 250)).toBe(true);
    const played = playingFrames((await frameSnapshot(probe)).slice(frameIndex));
    expect(played.length).toBeGreaterThan(0);
    expect(played.every((frame) => frame.mediaMs >= 4500 && frame.mediaMs <= 4800)).toBe(true);
    expect(countFrameWraps(played)).toBe(0);
    await expect(button(page, "Play")).toBeVisible();
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
  await expect(page.locator("video")).toHaveCount(1);
  expect(writes, "inspection and initialization must not write").toEqual([]);
  expect(await snapshotReviewState(id), "inspection creates no revisions or jobs").toEqual(baseline);
});

test("review loop current interval: loop follows a valid edited draft before and after autosave", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const first = (await server.api(`/samples?sessionId=${id}`)).samples
    .find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  const samplePath = `/samples/${first.id}`;
  await openEditor(page, id);
  await setPlaybackBounds(page, 1000, 2200);
  const persistedBeforeDraft = await server.api(samplePath);
  expect(persistedBeforeDraft).toMatchObject({ startMs: 1000, endMs: 2200, state: "proposed" });
  const writes = trackApiWrites(page);
  const video = page.locator("video");
  const loop = button(page, "Loop selection");
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  const probe = await presentedFrameProbe(page);
  try {
    await seekSource(page, 1500);
    await button(page, "Play Selection").click();
    await expect.poll(async () => countFrameWraps(await frameSnapshot(probe))).toBeGreaterThanOrEqual(1);
    const firstFrames = playingFrames(await frameSnapshot(probe));
    expect(firstFrames.every((frame) => frame.mediaMs >= 850 && frame.mediaMs <= 2400)).toBe(true);
    await button(page, "Pause").evaluate((element: HTMLButtonElement) => element.click());
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
    const end = page.getByLabel("End (ms)", { exact: true });
    await end.fill("1800");
    await expect(page.locator(".review-source-selection")).toContainText("Selection 0:00.800");
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
    expect(await server.api(samplePath), "the edited End remains a local draft before blur").toMatchObject({
      startMs: 1000, endMs: 2200, version: persistedBeforeDraft.version,
    });
    const draftIndex = (await frameSnapshot(probe)).length;
    // Programmatic button click keeps focus in End, so no blur save occurs yet.
    await button(page, "Play Selection").evaluate((element: HTMLButtonElement) => element.click());
    await expect.poll(async () => {
      const frames = playingFrames((await frameSnapshot(probe)).slice(draftIndex));
      return frames.length ? countFrameWraps(frames) : 0;
    }).toBeGreaterThanOrEqual(1);
    const draftFrames = playingFrames((await frameSnapshot(probe)).slice(draftIndex));
    expect(draftFrames.length).toBeGreaterThan(0);
    expect(draftFrames.every((frame) => frame.mediaMs >= 850 && frame.mediaMs <= 1950),
      "loop used the current 1000–1800 draft, not the persisted 1000–2200 bound").toBe(true);
    expect(Math.max(...draftFrames.map((frame) => frame.mediaMs))).toBeLessThan(1950);
    await button(page, "Pause").evaluate((element: HTMLButtonElement) => element.click());
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
    expect(writes, "previewing a local draft issues no write").toEqual([]);
    expect(await server.api(samplePath)).toMatchObject({
      startMs: 1000, endMs: 2200, version: persistedBeforeDraft.version,
    });
    await end.evaluate((element: HTMLInputElement) => element.blur());
    await expect.poll(async () => {
      const detail = await server.api(samplePath);
      return { startMs: detail.startMs, endMs: detail.endMs, version: detail.version, state: detail.state };
    }).toEqual({
      startMs: 1000, endMs: 1800, version: persistedBeforeDraft.version + 1, state: "proposed",
    });
    expect(writes).toEqual([`PATCH /api/v1${samplePath}`]);
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
});

test("review sample switch while looping cancels loop playback and pauses at the new effective start", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const positives = samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.labelOrdinal - b.labelOrdinal || a.repetitionIndex - b.repetitionIndex);
  const second = positives[1]!;
  const video = await startPlaybackMatrix(page, id, 1000, 1800);
  const loop = button(page, "Loop selection");
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  const baseline = await snapshotReviewState(id);
  const writes = trackApiWrites(page);
  const owner = await video.elementHandle();
  await expect(loop).toHaveAttribute("aria-pressed", "false");
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  await installPlaybackEventTrace(page);
  const probe = await presentedFrameProbe(page);
  try {
    await seekSource(page, 1500);
    await button(page, "Play").click();
    await expect.poll(async () => countFrameWraps(await frameSnapshot(probe))).toBeGreaterThanOrEqual(1);
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
    const eventsBeforeSwitch = await playbackEventCounts(page);
    await list(page).nth(1).click();
    await expect(list(page).nth(1), "the next sample is selected while looping").toHaveAttribute("aria-current", "true");
    await expect(list(page).nth(0)).not.toHaveAttribute("aria-current", "true");
    await expect(start).toHaveValue(String(second.startMs));
    await expect(end).toHaveValue(String(second.endMs));
    await expect(start).toBeEnabled();
    await expect.poll(() => video.evaluate((element: HTMLVideoElement, target) =>
      element.paused && !element.seeking && Math.abs(element.currentTime * 1000 - target) <= 120,
    second.startMs)).toBe(true);
    await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 150)));
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused),
      "the new sample remains paused while Loop preference is retained").toBe(true);
    expect(await video.evaluate((element: HTMLVideoElement, target) =>
      !element.seeking && Math.abs(element.currentTime * 1000 - target) <= 120, second.startMs),
    "the new sample settles at its effective start").toBe(true);
    const eventsAfterSwitch = await playbackEventCounts(page);
    expect(eventsAfterSwitch.play, "sample switch must not auto-start playback")
      .toBe(eventsBeforeSwitch.play);
    expect(eventsAfterSwitch.pause, "sample switch while looping pauses the old bounded loop")
      .toBeGreaterThanOrEqual(eventsBeforeSwitch.pause + 1);
    await expect(loop).toHaveAttribute("aria-pressed", "true");
    await expect(button(page, "Play")).toBeVisible();
    await expect(page.locator("video")).toHaveCount(1);
    expect(await owner?.evaluate((element) => document.querySelector("video") === element)).toBe(true);
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
    await owner?.dispose();
  }
  expect(writes, "switching samples while looping issues no API writes").toEqual([]);
  expect(await snapshotReviewState(id)).toEqual(baseline);
});

test("review loop rapid controls: rapid Play/Pause clicks converge on truthful element state", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  await setPlaybackBounds(page, 1000, 2000);
  const video = page.locator("video");
  const loop = button(page, "Loop selection");
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await page.evaluate(() => {
    const state = window as Window & { __qaUnhandled?: string[] };
    state.__qaUnhandled = [];
    window.addEventListener("unhandledrejection", (event) => {
      state.__qaUnhandled!.push(String(event.reason));
    });
  });
  const probe = await presentedFrameProbe(page);
  try {
    await seekSource(page, 1500);
    await button(page, "Play Selection").click();
    await expect.poll(async () => countFrameWraps(await frameSnapshot(probe))).toBeGreaterThanOrEqual(1);
    await page.evaluate(async () => {
      const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      for (let index = 0; index < 6; index++) {
        const control = document.querySelector(
          '.review-source-controls button[aria-label="Pause"], .review-source-controls button[aria-label="Play"]',
        ) as HTMLButtonElement | null;
        control?.click();
        await wait(20);
      }
    });
    await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 400)));
    const pausedAfterRapid = await video.evaluate((element: HTMLVideoElement) => element.paused);
    if (pausedAfterRapid) await expect(button(page, "Play")).toBeVisible();
    else await expect(button(page, "Pause")).toBeVisible();
    if (pausedAfterRapid) await button(page, "Play").click();
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => !element.paused)).toBe(true);
    const afterIndex = (await frameSnapshot(probe)).length;
    await expect.poll(async () => {
      const frames = playingFrames((await frameSnapshot(probe)).slice(afterIndex));
      return frames.length ? countFrameWraps(frames) : 0;
    }).toBeGreaterThanOrEqual(1);
    const converged = playingFrames((await frameSnapshot(probe)).slice(afterIndex));
    expect(converged.length).toBeGreaterThan(0);
    expect(converged.every((frame) => frame.mediaMs >= 850 && frame.mediaMs <= 2250),
      "rapid toggles converged on bounded Loop playback").toBe(true);
    await expect(loop).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("video")).toHaveCount(1);
    await pauseViaToolbar(page);
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
  expect(pageErrors).toEqual([]);
  expect(await page.evaluate(() => (window as Window & { __qaUnhandled?: string[] }).__qaUnhandled ?? []))
    .toEqual([]);
});

test("review loop source-end: Play Selection loops at exact source end and Loop-off stops once", async ({ page }, testInfo) => {
  const id = await sourceEndFixture(server, box.dir, importId);
  const sourcePath = await downloadSourceForProbe(id, "source-end-24000.webm");
  const sourceFrames = probeSourceFrames(sourcePath);
  expect(sourceFrames.gridMs, "generated synthetic fixture is CFR 125 fps (real WebM may be VFR)").toBe(8);
  expect(sourceFrames.cfr).toBe(true);
  expect(sourceFrames.firstPtsMs).toBe(0);
  expect(Math.abs(sourceFrames.lastPtsMs - 23992), "source end last frame PTS near 23992 ms")
    .toBeLessThanOrEqual(sourceFrames.gridMs);
  expect(Math.abs(sourceFrames.lastFrameEndMs - 24000), "source last frame end near 24000 ms")
    .toBeLessThanOrEqual(sourceFrames.gridMs);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const positives = samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.labelOrdinal - b.labelOrdinal || a.repetitionIndex - b.repetitionIndex);
  const last = positives.at(-1);
  expect(last).toMatchObject({
    startMs: 18100, endMs: 24000, editWindowStartMs: 18100, editWindowEndMs: 24000,
  });
  const edited = await server.api(`/samples/${last.id}`, json("PATCH", {
    expectedVersion: last.version, startMs: 23400, endMs: 24000,
  }));
  expect(edited).toMatchObject({ startMs: 23400, endMs: 24000, state: "proposed" });
  await openEditor(page, id);
  await list(page).nth(3).click();
  await expect(list(page).nth(3)).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [18100, 24000]);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(start).toHaveValue("23400");
  await expect(end).toHaveValue("24000");
  const video = page.locator("video");
  const loop = button(page, "Loop selection");
  await expect(loop).toHaveAttribute("aria-pressed", "false");
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  await installPlaybackEventTrace(page);
  const probe = await markerFrameProbe(page);
  try {
    await button(page, "Play Selection").click();
    await expect.poll(() => probe.evaluate((handle) => handle.wrapCount()), { timeout: 15_000 })
      .toBeGreaterThanOrEqual(3);
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => !element.paused)).toBe(true);
    const frames = await markerFrameSnapshot(probe);
    const discardedFrames = await probe.evaluate((handle) => handle.discardedFrames());
    expect(discardedFrames, "presented-frame probe retained every callback frame").toBe(0);
    const playing = playingFrames(frames);
    expect(playing.length).toBeGreaterThan(0);
    const maxPlayingMs = Math.max(...playing.map((frame) => frame.mediaMs));
    const loopClockDeltas = playing
      .map((frame) => frame.clockMs - frame.mediaMs)
      .filter((value) => Number.isFinite(value));
    const maxAbsClockMinusFrameMs = loopClockDeltas.length
      ? Math.max(...loopClockDeltas.map((value) => Math.abs(value)))
      : 0;
    expect(maxAbsClockMinusFrameMs, "event clock stays near frame timestamp at source end")
      .toBeLessThanOrEqual(100);
    expect(countFrameWraps(frames)).toBeGreaterThanOrEqual(3);
    expect(playing.every((frame) => frame.mediaMs >= 23400 - LOOP_OVERSHOOT_BOUND_MS &&
      frame.mediaMs <= 24000 + LOOP_OVERSHOOT_BOUND_MS),
    "source-end looping frames stayed in the exact selection").toBe(true);
    expect(maxPlayingMs, "source-end loop reaches the final frame region (at least end - grid)")
      .toBeGreaterThanOrEqual(24000 - sourceFrames.gridMs);
    expect(frames.filter((frame) => !frame.paused && !frame.markerPhaseCorroborated),
      "coarse visible-marker phase corroborates every presented frame's rVFC mediaTime").toEqual([]);
    await pauseViaToolbar(page);

    await loop.click();
    await expect(loop).toHaveAttribute("aria-pressed", "false");
    const oneShotIndex = (await markerFrameSnapshot(probe)).length;
    await button(page, "Play Selection").click();
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
      element.paused && (element.ended || Math.abs(element.currentTime * 1000 - 24000) <= 250)),
    { timeout: 10_000 }).toBe(true);
    const oneShot = playingFrames((await markerFrameSnapshot(probe)).slice(oneShotIndex));
    expect(oneShot.length).toBeGreaterThan(0);
    expect(countFrameWraps(oneShot)).toBe(0);
    expect(oneShot.every((frame) => frame.mediaMs >= 23400 - LOOP_OVERSHOOT_BOUND_MS &&
      frame.mediaMs <= 24000 + LOOP_OVERSHOOT_BOUND_MS)).toBe(true);
    expect(Math.max(...oneShot.map((frame) => frame.mediaMs)),
      "one-shot source-end playback reaches the final frame region").toBeGreaterThanOrEqual(24000 - sourceFrames.gridMs);
    await expect(button(page, "Play")).toBeVisible();
    await Bun.write(testInfo.outputPath("review-loop-source-end.json"), JSON.stringify({
      sessionId: id, sourceFrames, interval: [23400, 24000],
      maxPlayingMs, maxOneShotMs: Math.max(...oneShot.map((frame) => frame.mediaMs)),
      maxAbsClockMinusFrameMs, discardedFrames,
      sourceFixtureCaveat: "Generated fixture is CFR 125 fps; real MediaRecorder/WebM sources may be VFR.",
      markerPhaseNote: "Coarse 3 s visible-marker phase corroboration only; rVFC mediaTime is the frame timestamp.",
      markerPhaseCorroboratedFrames: playing.filter((frame) => frame.markerPhaseCorroborated).length,
    }, null, 2));
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
  await expect(page.locator("video")).toHaveCount(1);
});

test("review loop precision: 20+ rVFC cycles measure end reach, signed return and coarse-marker phase on trimmed House bounds", async ({ page }, testInfo) => {
  // Right handle trim target is not specified by the task; use a symmetric
  // 60 ms inward trim for House (10311->10371 left, 13165->13105 right).
  const rightTrimMs = 13105;
  const id = await reproduction48128Fixture(server, box.dir);
  const sourcePath = await downloadSourceForProbe(id, "exact-48128-source.webm");
  const sourceFrames = probeSourceFrames(sourcePath);
  expect(sourceFrames.gridMs, "generated synthetic fixture is CFR 125 fps; real MediaRecorder/WebM sources may be VFR")
    .toBe(8);
  expect(sourceFrames.cfr).toBe(true);
  expect(sourceFrames.firstPtsMs).toBe(0);
  expect(sourceFrames.lastFrameEndMs, "exact generated source ends at 48128 ms").toBe(48128);
  expect(sourceFrames.lastPtsMs).toBeGreaterThanOrEqual(48128 - sourceFrames.gridMs);
  const sourceGridReturnToleranceMs = sourceFrames.gridMs * 2;
  const nativeSeekTargetToleranceMs = sourceFrames.gridMs;
  const eventClockToleranceMs = 100;
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const house = samples.find((sample: any) => sample.labelOrdinal === 2 && sample.repetitionIndex === 1);
  const housePath = `/samples/${house.id}`;
  await openEditor(page, id);
  await list(page).nth(2).click();
  await expect(list(page).nth(2)).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [10311, 13165]);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(start).toHaveValue("10311");
  await expect(end).toHaveValue("13165");
  await start.fill("10371");
  await start.evaluate((element: HTMLInputElement) => element.blur());
  await expect.poll(async () => (await server.api(housePath)).startMs).toBe(10371);
  await waitForSaveSettled(page);
  await end.fill(String(rightTrimMs));
  await end.evaluate((element: HTMLInputElement) => element.blur());
  await expect.poll(async () => (await server.api(housePath)).endMs).toBe(rightTrimMs);
  const trimmed = await server.api(housePath);
  expect(trimmed).toMatchObject({
    startMs: 10371, endMs: rightTrimMs, state: "proposed",
  });
  await waitForSaveSettled(page);
  await expect(start).toHaveValue("10371");
  await expect(end).toHaveValue(String(rightTrimMs));

  const video = page.locator("video");
  const loop = button(page, "Loop selection");
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await page.evaluate(() => {
    const state = window as Window & { __qaUnhandled?: string[] };
    state.__qaUnhandled = [];
    window.addEventListener("unhandledrejection", (event) => {
      state.__qaUnhandled!.push(String(event.reason));
    });
  });
  await installPlaybackEventTrace(page);
  const toolbarBox = async () => page.getByRole("toolbar", { name: "Playback" }).boundingBox();
  const beforeBoxes = {
    toolbar: await toolbarBox(),
    loop: await loop.boundingBox(),
    playSelection: await button(page, "Play Selection").boundingBox(),
  };
  const probe = await markerFrameProbe(page);
  const seekMonitor = await installSeekClockMonitor(page);
  const capturePrecisionTimeoutDiagnostics = async (
    error: unknown,
    timing: { startedAtWallMs: number; startedAtPerfMs: number },
  ) => {
    const captures: Record<string, unknown> = {};
    const capture = async (key: string, read: () => Promise<unknown> | unknown) => {
      try {
        captures[key] = await read();
      } catch (readError) {
        captures[key] = { captureError: String(readError) };
      }
    };
    await capture("seekClock", () => seekClockSnapshot(seekMonitor));
    await capture("rvfcFrames", async () => {
      const all = await markerFrameSnapshot(probe);
      const discardedFrames = await probe.evaluate((handle) => handle.discardedFrames());
      const frameCapacity = await probe.evaluate((handle) => handle.frameCapacity);
      const wraps = await probe.evaluate((handle) => handle.wrapCount());
      let lastWrapIndex = -1;
      let previous: number | null = null;
      for (let index = 0; index < all.length; index++) {
        const frame = all[index]!;
        if (frame.paused) continue;
        if (previous != null && frame.mediaMs + 250 < previous) lastWrapIndex = index;
        previous = frame.mediaMs;
      }
      const firstPlayingIndex = all.findIndex((frame) => !frame.paused);
      let lastPlayingIndex = -1;
      for (let index = all.length - 1; index >= 0; index--) {
        if (!all[index]!.paused) { lastPlayingIndex = index; break; }
      }
      return {
        totalFrames: all.length,
        frameCapacity,
        discardedFrames,
        wraps,
        firstPlayingIndex,
        lastPlayingIndex,
        first: all.slice(0, 12),
        last: all.slice(-12),
        tail: all.slice(-100),
        aroundLastWrap: lastWrapIndex >= 0
          ? all.slice(Math.max(0, lastWrapIndex - 8), Math.min(all.length, lastWrapIndex + 12))
          : [],
      };
    });
    await capture("eventsDuringTimeout", () => playbackEventCounts(page));
    await capture("boxesAtTimeout", async () => ({
      before: beforeBoxes,
      atTimeout: {
        toolbar: await toolbarBox(),
        loop: await loop.boundingBox(),
        playSelection: await button(page, "Play Selection").boundingBox(),
      },
    }));
    await capture("uiState", () => page.evaluate(() => {
      const video = document.querySelector<HTMLVideoElement>("video");
      const box = (element: Element | null) => {
        if (!element) return null;
        const rect = element.getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      };
      const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>(".review-source-controls button"))
        .map((button) => {
          const style = getComputedStyle(button);
          return {
            text: (button.textContent ?? "").trim(),
            ariaLabel: button.getAttribute("aria-label"),
            ariaPressed: button.getAttribute("aria-pressed"),
            disabled: button.disabled,
            visible: style.display !== "none" && style.visibility !== "hidden" &&
              (button.offsetWidth > 0 || button.offsetHeight > 0) && button.getClientRects().length > 0,
            box: box(button),
          };
        });
      let mediaError: { code: number; message: string } | null = null;
      try {
        if (video?.error) mediaError = { code: video.error.code, message: video.error.message };
      } catch { /* media error access is best effort */ }
      return {
        url: location.href,
        video: video ? {
          currentTimeMs: Number.isFinite(video.currentTime) ? video.currentTime * 1000 : null,
          paused: video.paused,
          seeking: video.seeking,
          ended: video.ended,
          readyState: video.readyState,
          networkState: video.networkState,
          durationMs: Number.isFinite(video.duration) ? video.duration * 1000 : null,
          playbackRate: video.playbackRate,
          error: mediaError,
          box: box(video),
        } : null,
        controls: {
          text: (document.querySelector(".review-source-controls")?.textContent ?? "").replace(/\s+/g, " ").trim(),
          buttons,
          playVisible: buttons.some((button) => button.ariaLabel === "Play" && button.visible),
          pauseVisible: buttons.some((button) => button.ariaLabel === "Pause" && button.visible),
          loopPressed: document.querySelector('[aria-label="Loop selection"]')?.getAttribute("aria-pressed") ?? null,
        },
        timerText: document.querySelector('[aria-label="Source position"]')?.textContent ?? null,
        selectionText: document.querySelector(".review-source-selection")?.textContent ?? null,
        playerWarning: document.querySelector(".review-source-player .form-error")?.textContent ?? null,
        alerts: Array.from(document.querySelectorAll('[role="alert"]')).map((element) => element.textContent),
        saveText: document.querySelector(".editor-save")?.textContent ?? null,
        activeRow: document.querySelector('.review-sample-select[aria-current="true"]')
          ?.getAttribute("aria-label") ?? null,
      };
    }));
    await capture("pageErrors", () => pageErrors.slice());
    await capture("unhandledRejections", () => page.evaluate(() =>
      (window as Window & { __qaUnhandled?: string[] }).__qaUnhandled ?? []));
    const capturedAtWallMs = Date.now();
    const capturedAtPerfMs = performance.now();
    const diagnostics = {
      failure: String(error),
      bounds: { startMs: 10371, endMs: rightTrimMs },
      expectedCycles: 21,
      timing: {
        startedAtWallMs: timing.startedAtWallMs,
        startedAtPerfMs: timing.startedAtPerfMs,
        capturedAtWallMs,
        capturedAtPerfMs,
        elapsedMs: capturedAtPerfMs - timing.startedAtPerfMs,
      },
      ...captures,
    };
    const diagnosticsJson = JSON.stringify(diagnostics, null, 2);
    const artifactPath = join(artifacts, "review-loop-precision-timeout.json");
    const testPath = testInfo.outputPath("precision-timeout-diagnostics.json");
    for (const path of [artifactPath, testPath]) {
      try {
        await Bun.write(path, diagnosticsJson);
      } catch (writeError) {
        console.error(`Failed to write precision timeout diagnostics to ${path}:`, writeError);
      }
    }
    try {
      mkdirSync(join(artifacts, "screenshots"), { recursive: true });
      await page.screenshot({ path: testInfo.outputPath("precision-timeout.png") });
    } catch (screenshotError) {
      console.error("Failed to capture precision timeout screenshot:", screenshotError);
    }
    try {
      await testInfo.attach("precision timeout diagnostics", { path: testPath, contentType: "application/json" });
    } catch (attachError) {
      console.error("Failed to attach precision timeout diagnostics:", attachError);
    }
    return artifactPath;
  };
  try {
    const loopTiming = { startedAtWallMs: Date.now(), startedAtPerfMs: performance.now() };
    try {
      await button(page, "Play Selection").click();
      await expect.poll(() => probe.evaluate((handle) => handle.wrapCount()), {
        timeout: 90_000, intervals: [500],
      }).toBeGreaterThanOrEqual(21);
    } catch (error) {
      // Preserve event order, rVFC first/last/tail, seek/currentTime writes,
      // timing and visible paused/UI state before the timeout propagates.
      await capturePrecisionTimeoutDiagnostics(error, loopTiming);
      throw error;
    }
    const duringBoxes = {
      toolbar: await toolbarBox(),
      loop: await loop.boundingBox(),
      playSelection: await button(page, "Play Selection").boundingBox(),
    };
    const eventsDuringLoop = await playbackEventCounts(page);
    const pausedDuringLoop = await video.evaluate((element: HTMLVideoElement) => element.paused);
    const pauseButtonVisibleDuringLoop = await button(page, "Pause").isVisible();
    const videoCountDuringLoop = await page.locator("video").count();
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => !element.seeking)).toBe(true);
    await pauseViaToolbar(page);
    await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
    const playButtonVisibleAfterPause = await button(page, "Play").isVisible();
    const seekClock = await seekClockSnapshot(seekMonitor);
    const afterBoxes = {
      toolbar: await toolbarBox(),
      loop: await loop.boundingBox(),
      playSelection: await button(page, "Play Selection").boundingBox(),
    };
    const frames = await markerFrameSnapshot(probe);
    const discardedFrames = await probe.evaluate((handle) => handle.discardedFrames());
    const frameCapacity = await probe.evaluate((handle) => handle.frameCapacity);
    const wraps = await probe.evaluate((handle) => handle.wrapCount());
    const analysis = analyzeLoopCycles(frames, 10371, rightTrimMs);
    const cycles = analysis.cycles;
    const markerPhaseMismatches = frames.filter((frame) => !frame.paused && !frame.markerPhaseCorroborated);
    const playing = frames.filter((frame) => !frame.paused);
    const positiveDeltas = (values: number[]) => values.slice(1)
      .map((value, index) => value - values[index]!)
      .filter((delta) => Number.isFinite(delta) && delta > 0.5);
    const median = (values: number[]): number | null => {
      if (values.length === 0) return null;
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)] ?? null;
    };
    const span = (values: number[]): number | null =>
      values.length ? Math.max(...values) - Math.min(...values) : null;
    const expectedReports = playing.filter((frame) => Number.isFinite(frame.expectedDisplayTimeMs));
    const callbackReports = playing.filter((frame) => Number.isFinite(frame.callbackNowMs));
    const presentationReports = playing.filter((frame) => Number.isFinite(frame.presentationTimeMs));
    const expectedDeltas = positiveDeltas(expectedReports.map((frame) => frame.expectedDisplayTimeMs));
    const callbackDeltas = positiveDeltas(callbackReports.map((frame) => frame.callbackNowMs));
    const presentationDeltas = positiveDeltas(presentationReports.map((frame) => frame.presentationTimeMs));
    const expectedCadenceMs = median(expectedDeltas);
    const callbackCadenceMs = median(callbackDeltas);
    const cadenceSource = expectedDeltas.length >= 10
      ? "expectedDisplayTime"
      : callbackDeltas.length >= 10
        ? "callbackNow"
        : "source-grid-fallback";
    const observedCadenceMs = cadenceSource === "expectedDisplayTime"
      ? expectedCadenceMs
      : cadenceSource === "callbackNow"
        ? callbackCadenceMs
        : null;
    const cadencePlausible = observedCadenceMs !== null && observedCadenceMs >= 2 && observedCadenceMs <= 100;
    const frameReturnBudgetMs = cadencePlausible
      ? Math.min(
        COMPOSITOR_RETURN_HARD_CAP_MS,
        Math.max(COMPOSITOR_RETURN_BUDGET_TICKS * NOMINAL_DISPLAY_TICK_MS,
          COMPOSITOR_RETURN_BUDGET_TICKS * observedCadenceMs!),
      )
      : sourceGridReturnToleranceMs;
    const finiteOrNull = (value: number | undefined) => value !== undefined && Number.isFinite(value) ? value : null;
    const presentationMetrics = {
      cadenceSource,
      cadenceMs: observedCadenceMs,
      cadencePlausible,
      returnBudgetTicks: COMPOSITOR_RETURN_BUDGET_TICKS,
      nominal60HzTickMs: NOMINAL_DISPLAY_TICK_MS,
      hardCapMs: COMPOSITOR_RETURN_HARD_CAP_MS,
      frameReturnBudgetMs,
      fallbackSourceGridToleranceMs: sourceGridReturnToleranceMs,
      playingFrameReports: playing.length,
      expectedDisplayTimeReportCount: expectedReports.length,
      expectedDisplayTimeDeltaCount: expectedDeltas.length,
      expectedDisplayTimeMedianDeltaMs: expectedCadenceMs,
      expectedDisplayTimeSpreadMs: span(expectedReports.map((frame) => frame.expectedDisplayTimeMs)),
      presentationTimeReportCount: presentationReports.length,
      presentationTimeMedianDeltaMs: median(presentationDeltas),
      presentationTimeSpreadMs: span(presentationReports.map((frame) => frame.presentationTimeMs)),
      callbackNowReportCount: callbackReports.length,
      callbackNowDeltaCount: callbackDeltas.length,
      callbackNowMedianDeltaMs: callbackCadenceMs,
      callbackNowSpreadMs: span(callbackReports.map((frame) => frame.callbackNowMs)),
      presentedFramesFirst: finiteOrNull(playing.find((frame) => Number.isFinite(frame.presentedFrames))?.presentedFrames),
      presentedFramesLast: finiteOrNull([...playing].reverse()
        .find((frame) => Number.isFinite(frame.presentedFrames))?.presentedFrames),
      firstPlayingReport: playing[0] ?? null,
      lastPlayingReport: playing[playing.length - 1] ?? null,
    };
    const boxDelta = (left: { x: number; y: number; width: number; height: number } | null,
      right: { x: number; y: number; width: number; height: number } | null) => left && right ? {
      x: Math.abs(right.x - left.x), y: Math.abs(right.y - left.y),
      width: Math.abs(right.width - left.width), height: Math.abs(right.height - left.height),
    } : null;
    const boxDeltas = {
      during: Object.fromEntries(["toolbar", "loop", "playSelection"].map((key) => [
        key, boxDelta(beforeBoxes[key as keyof typeof beforeBoxes], duringBoxes[key as keyof typeof duringBoxes]),
      ])),
      after: Object.fromEntries(["toolbar", "loop", "playSelection"].map((key) => [
        key, boxDelta(beforeBoxes[key as keyof typeof beforeBoxes], afterBoxes[key as keyof typeof afterBoxes]),
      ])),
    };
    const metricMax = (values: number[]) => values.length ? Math.max(...values) : null;
    const metricMin = (values: number[]) => values.length ? Math.min(...values) : null;
    const evidence = {
      sessionId: id,
      sampleId: house.id,
      sourceDurationMs: 48128,
      sourceFrames,
      sourceFixtureCaveat: "Generated fixture is CFR 125 fps; real MediaRecorder/WebM sources may be VFR and need measured grid.",
      frameGridMs: sourceFrames.gridMs,
      returnToleranceMs: sourceGridReturnToleranceMs,
      nativeSeekTargetToleranceMs,
      frameReturnBudgetMs,
      presentationMetrics,
      overshootCoarseBoundMs: LOOP_OVERSHOOT_BOUND_MS,
      eventClockToleranceMs,
      bounds: { startMs: 10371, endMs: rightTrimMs },
      rightTrimAssumptionMs: rightTrimMs,
      wraps,
      totalFrames: frames.length,
      frameCapacity,
      discardedFrames,
      completeCycles: cycles.length,
      maxOvershootMs: metricMax(cycles.map((cycle) => cycle.overshootMs)),
      maxReturnAbsErrorMs: metricMax(cycles.map((cycle) => cycle.returnAbsErrorMs)),
      maxReturnSignedErrorMs: metricMax(cycles.map((cycle) => cycle.returnErrorMs)),
      minReturnSignedErrorMs: metricMin(cycles.map((cycle) => cycle.returnErrorMs)),
      maxEndReachErrorMs: metricMax(cycles.map((cycle) => cycle.endReachErrorMs)),
      minEndReachErrorMs: metricMin(cycles.map((cycle) => cycle.endReachErrorMs)),
      markerPhaseMismatches: markerPhaseMismatches.length,
      markerPhaseNote: "Coarse 3 s visible-marker phase corroboration only; rVFC mediaTime is the frame timestamp.",
      maxAbsClockMinusFrameMs: metricMax(cycles.map((cycle) => cycle.maxAbsClockMinusFrameMs)),
      seekClock,
      eventsDuringLoop,
      boxes: { before: beforeBoxes, during: duringBoxes, after: afterBoxes },
      boxDeltas,
      cycles,
    };
    mkdirSync(join(artifacts, "screenshots"), { recursive: true });
    await page.screenshot({ path: join(artifacts, "screenshots", "review-loop-20cycles-house.png") });
    const evidenceJson = JSON.stringify(evidence, null, 2);
    await Bun.write(join(artifacts, "review-loop-20cycles-house.json"), evidenceJson);
    await Bun.write(testInfo.outputPath("review-loop-20cycles-house.json"), evidenceJson);

    // Every precision metric above is retained before any assertion can fail.
    for (const [phase, boxes] of [["during", duringBoxes], ["after", afterBoxes]] as const) {
      for (const key of ["toolbar", "loop", "playSelection"] as const) {
        expect(boxes[key], `${phase} ${key} box`).not.toBeNull();
        expect(Math.abs(boxes[key]!.x - beforeBoxes[key]!.x), `${phase} ${key} x drift`).toBeLessThanOrEqual(1);
        expect(Math.abs(boxes[key]!.y - beforeBoxes[key]!.y), `${phase} ${key} y drift`).toBeLessThanOrEqual(1);
        expect(Math.abs(boxes[key]!.width - beforeBoxes[key]!.width), `${phase} ${key} width drift`).toBeLessThanOrEqual(1);
        expect(Math.abs(boxes[key]!.height - beforeBoxes[key]!.height), `${phase} ${key} height drift`).toBeLessThanOrEqual(1);
      }
    }
    expect(eventsDuringLoop.pause, "no in-loop pause").toBe(0);
    expect(eventsDuringLoop.play, "one continuous bounded playback run").toBe(1);
    expect(pausedDuringLoop, "video stayed playing during bounded loop").toBe(false);
    expect(pauseButtonVisibleDuringLoop, "Pause control visible while looping").toBe(true);
    expect(videoCountDuringLoop, "one source video element during loop").toBe(1);
    expect(playButtonVisibleAfterPause, "Play control visible after toolbar pause").toBe(true);
    expect(discardedFrames, "presented-frame probe retained every callback frame (no capacity drops)").toBe(0);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.length).toBeLessThanOrEqual(frameCapacity);
    expect(cycles.length, "at least 20 complete measured return cycles").toBeGreaterThanOrEqual(20);
    expect(markerPhaseMismatches,
      "coarse visible-marker phase corroborates rVFC mediaTime for every presented frame").toEqual([]);
    expect(seekClock.overlappingSeekWrites, "no currentTime write while a prior seek is still seeking").toBe(0);
    expect(seekClock.unsettledWrites, "every monitored seek write settled").toBe(0);
    expect(seekClock.seekedEvents, "native seek settlements observed").toBeGreaterThanOrEqual(20);
    expect(seekClock.maxAbsSeekedClockErrorMs, "seeked event clock agrees with requested target")
      .not.toBeNull();
    expect(seekClock.maxAbsSeekedClockErrorMs!, "native seeked clock within one source-frame grid target")
      .toBeLessThanOrEqual(nativeSeekTargetToleranceMs);
    expect(seekClock.maxAbsSeekedClockErrorMs!).toBeLessThanOrEqual(eventClockToleranceMs);
    expect(presentationMetrics.expectedDisplayTimeReportCount + presentationMetrics.callbackNowReportCount,
      "actual rVFC timing reports captured").toBeGreaterThan(0);
    if (presentationMetrics.cadencePlausible) {
      expect(presentationMetrics.cadenceMs, "rVFC presentation cadence evidence was collected").not.toBeNull();
      expect(presentationMetrics.cadenceMs!).toBeGreaterThan(0);
    } else {
      // Bounded source-grid fallback when presentation-cadence evidence is
      // unavailable or contradicts a plausible display cadence.
      expect(frameReturnBudgetMs).toBe(sourceGridReturnToleranceMs);
    }
    expect(frameReturnBudgetMs).toBeLessThanOrEqual(COMPOSITOR_RETURN_HARD_CAP_MS);
    for (const cycle of cycles) {
      expect(cycle.frames, `cycle ${cycle.cycle} has presented frames`).toBeGreaterThan(0);
      // Signed first-playing-frame return is bounded by the documented
      // compositor presentation budget, not the 125 fps source grid alone.
      expect(cycle.returnErrorMs, `cycle ${cycle.cycle} signed first-playing-frame return error`)
        .toBeGreaterThanOrEqual(-frameReturnBudgetMs);
      expect(cycle.returnErrorMs, `cycle ${cycle.cycle} signed first-playing-frame return error`)
        .toBeLessThanOrEqual(frameReturnBudgetMs);
      expect(cycle.returnAbsErrorMs, `cycle ${cycle.cycle} first-playing-frame return error`)
        .toBeLessThanOrEqual(frameReturnBudgetMs);
      // End reach must not hide an early wrap: last/max presented frame reaches
      // at least end - source grid; signed reach reports early wrap explicitly.
      expect(cycle.maxMediaMs, `cycle ${cycle.cycle} max frame reaches end - source grid`)
        .toBeGreaterThanOrEqual(rightTrimMs - sourceFrames.gridMs);
      expect(cycle.lastMediaMs, `cycle ${cycle.cycle} last frame reaches end - source grid`)
        .toBeGreaterThanOrEqual(rightTrimMs - sourceFrames.gridMs);
      expect(cycle.endReachErrorMs, `cycle ${cycle.cycle} signed end reach`).toBeGreaterThanOrEqual(-sourceFrames.gridMs);
      expect(cycle.overshootMs, `cycle ${cycle.cycle} coarse overshoot bound`)
        .toBeLessThanOrEqual(LOOP_OVERSHOOT_BOUND_MS);
      expect(cycle.maxAbsClockMinusFrameMs, `cycle ${cycle.cycle} event clock vs frame timestamp`)
        .toBeLessThanOrEqual(eventClockToleranceMs);
    }
    expect(pageErrors).toEqual([]);
    expect(await page.evaluate(() => (window as Window & { __qaUnhandled?: string[] }).__qaUnhandled ?? []))
      .toEqual([]);
  } finally {
    await seekMonitor.evaluate((handle) => handle.stop());
    await seekMonitor.dispose();
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
});

test("review initial render: reproduction intervals render visible selection treatment before any interaction", async ({ page }) => {
  const id = await initialRenderFixture(server, box.dir);
  const session = await server.api(`/sessions/${id}`);
  expect(session.durationMs).toBeGreaterThan(47000);
  expect(session.durationMs).toBeLessThan(49000);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const positives = samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.labelOrdinal - b.labelOrdinal || a.repetitionIndex - b.repetitionIndex);
  expect(positives.map((sample: any) => [sample.startMs, sample.endMs])).toEqual([
    [1996, 4693], [4693, 8815], [8815, 13165], [13165, 17000],
  ]);
  const baseline = await snapshotReviewState(id);
  const writes = trackApiWrites(page);
  await openEditor(page, id);
  const expected = [
    { labelNe: "नमस्ते", labelEn: "Hello", repetition: 1, startMs: 1996, endMs: 4693 },
    { labelNe: "नमस्ते", labelEn: "Hello", repetition: 2, startMs: 4693, endMs: 8815 },
    { labelNe: "घर", labelEn: "House", repetition: 1, startMs: 8815, endMs: 13165 },
    { labelNe: "घर", labelEn: "House", repetition: 2, startMs: 13165, endMs: 17000 },
  ];
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(start).toHaveValue("1996");
  await expect(end).toHaveValue("4693");
  await expect(start).toBeEnabled();
  await expect(end).toBeEnabled();
  await expect(list(page).first()).toHaveAttribute("aria-current", "true");
  await expect(list(page).first()).toHaveAttribute("aria-label", /नमस्ते Rep 1, Proposed/);
  await expect(page.locator(".review-source-selection")).toContainText("Selection 0:02.697");
  const detail = page.locator(".review-overview-detail");
  await expect(detail).toContainText("नमस्ते");
  await expect(detail).toContainText("Hello");
  await expect(detail).toContainText("Rep 1");
  await expect(detail).toContainText("0:01.996–0:04.693");
  await expect(detail).toContainText("0:02.697");
  await expect(detail).toContainText("Proposed");

  const segments = page.locator(".review-overview-segment[data-kind='label']");
  await expect(segments).toHaveCount(4);
  for (const [index, segmentExpectation] of expected.entries()) {
    const segment = segments.nth(index);
    await expect(segment).toBeVisible();
    await expect(segment).toHaveAttribute("data-kind", "label");
    await expect(segment).toHaveAttribute("data-state", "proposed");
    const label = await segment.getAttribute("aria-label");
    for (const part of [
      segmentExpectation.labelNe,
      segmentExpectation.labelEn,
      `Rep ${segmentExpectation.repetition}`,
      `${previewTimestamp(segmentExpectation.startMs)} to ${previewTimestamp(segmentExpectation.endMs)}`,
      `${previewTimestamp(segmentExpectation.endMs - segmentExpectation.startMs)} long`,
      "Proposed",
    ]) {
      expect(label, `segment ${index + 1} label`).toContain(part);
    }
  }
  await expect(segments.nth(0)).toHaveAttribute("data-active", "true");
  await expect(segments.nth(0)).toHaveAttribute("aria-current", "true");
  for (let index = 1; index < expected.length; index++) {
    await expect(segments.nth(index)).not.toHaveAttribute("data-active", "true");
  }
  const axisBox = await page.locator(".review-overview-axis").boundingBox();
  expect(axisBox).not.toBeNull();
  const geometry = await segments.evaluateAll((elements) => elements.map((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      left: rect.left, right: rect.right, width: rect.width, height: rect.height,
      opacity: Number(style.opacity), visibility: style.visibility, display: style.display,
      borderColor: style.borderColor, boxShadow: style.boxShadow, color: style.color, zIndex: style.zIndex,
    };
  }));
  expect(geometry).toHaveLength(expected.length);
  for (const [index, entry] of geometry.entries()) {
    const interval = expected[index];
    expect(entry.width, `segment ${index + 1} width must be non-zero`).toBeGreaterThan(0);
    expect(entry.height, `segment ${index + 1} height must be non-zero`).toBeGreaterThan(0);
    expect(entry.opacity).toBeGreaterThan(0);
    expect(entry.visibility).toBe("visible");
    expect(entry.display).not.toBe("none");
    const expectedLeft = axisBox!.x + (interval.startMs / session.durationMs) * axisBox!.width;
    const expectedWidth = ((interval.endMs - interval.startMs) / session.durationMs) * axisBox!.width;
    expect(Math.abs(entry.left - expectedLeft), `segment ${index + 1} left geometry`).toBeLessThan(3);
    expect(Math.abs(entry.width - expectedWidth), `segment ${index + 1} width geometry`).toBeLessThan(3);
    if (index > 0) expect(entry.left).toBeGreaterThanOrEqual(geometry[index - 1].right - 3);
  }
  const active = geometry[0];
  expect(active.opacity).toBeGreaterThanOrEqual(0.95);
  expect(active.boxShadow).not.toBe("none");
  expect(active.borderColor).not.toBe("rgba(0, 0, 0, 0)");
  for (const neighbor of geometry.slice(1)) {
    expect(neighbor.opacity, "neighbor segment remains visible").toBeGreaterThan(0);
    expect(active.opacity, "selected segment has stronger opacity treatment").toBeGreaterThan(neighbor.opacity);
    expect(active.borderColor, "selected segment border treatment differs").not.toBe(neighbor.borderColor);
    expect(active.color, "selected segment text color treatment differs").not.toBe(neighbor.color);
  }

  mkdirSync(join(artifacts, "screenshots"), { recursive: true });
  await page.screenshot({ path: join(artifacts, "screenshots", "review-initial-render-48128.png") });
  const evidence = {
    sessionId: id, durationMs: session.durationMs, intervals: expected, geometry,
    selectedRow: await list(page).first().getAttribute("aria-label"),
    fields: { start: await start.inputValue(), end: await end.inputValue() },
    selectionDuration: await page.locator(".review-source-selection").textContent(),
    overviewDetail: await detail.textContent(),
  };
  await Bun.write(join(artifacts, "review-initial-render-48128.json"), JSON.stringify(evidence, null, 2));
  await capture(page, "review-initial-render-48128-viewports");
  expect(writes, "opening Review must not issue API writes").toEqual([]);
  expect(await snapshotReviewState(id), "opening Review must not create revisions or jobs")
    .toEqual(baseline);
  expect(await server.api(`/sessions/${id}`)).toMatchObject({
    state: "completed", durationMs: session.durationMs, lastSeq: session.lastSeq, lastEventSeq: session.lastEventSeq,
  });
});

test("review initial render: exact 48128 ms reproduction initializes normalized drafts without writes", async ({ page }, testInfo) => {
  const id = await reproduction48128Fixture(server, box.dir);
  const session = await server.api(`/sessions/${id}`);
  expect(session.state).toBe("completed");
  expect(session.durationMs).toBe(48_128);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const positives = samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.labelOrdinal - b.labelOrdinal || a.repetitionIndex - b.repetitionIndex);
  const expected = [
    {
      labelEn: "Hello", labelNe: "नमस्ते", repetition: 1,
      saved: [193, 4693], window: [1916, 4693], normalized: [1916, 4693],
    },
    {
      labelEn: "Hello", labelNe: "नमस्ते", repetition: 2,
      saved: [4693, 8815], window: [4694, 8815], normalized: [4694, 8815],
    },
    {
      labelEn: "House", labelNe: "घर", repetition: 1,
      saved: [8815, 13165], window: [10311, 13165], normalized: [10311, 13165],
    },
    {
      labelEn: "Water", labelNe: "पानी", repetition: 1,
      saved: [17193, 21019], window: [18779, 21019], normalized: [18779, 21019],
    },
  ];
  expect(positives).toHaveLength(expected.length);
  expect(positives.map((sample: any) => [sample.startMs, sample.endMs]))
    .toEqual(expected.map((entry) => entry.saved));
  const details = await Promise.all(positives.map((sample: any) => server.api(`/samples/${sample.id}`)));
  expect(details.map((detail: any) => [detail.editWindowStartMs, detail.editWindowEndMs]))
    .toEqual(expected.map((entry) => entry.window));
  expect(details.map((detail: any) => [detail.attemptStartMs, detail.attemptEndMs]))
    .toEqual([[0, 4693], [4693, 8815], [8815, 13165], [17193, 21019]]);
  expect(details.map((detail: any) => [detail.autoStartMs, detail.autoEndMs]))
    .toEqual(expected.map((entry) => entry.saved));
  expect(details.map((detail: any) => [detail.state, detail.version]))
    .toEqual(expected.map(() => ["proposed", 2]));

  const baseline = await snapshotReviewState(id);
  const writes = trackApiWrites(page);
  await openEditor(page, id);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  const windowHint = page.locator(".review-window-feedback");
  const video = page.locator("video");
  const rows: Array<Record<string, unknown>> = [];
  for (const [index, entry] of expected.entries()) {
    if (index > 0) await list(page).nth(index).click();
    await expect(list(page).nth(index)).toHaveAttribute("aria-current", "true");
    // Wait for the authoritative detail/window response and enabled edit
    // controls before recording steady-state diagnostics. A row's saved draft
    // can render briefly while its detail request is still in flight.
    await expect(start).toBeEnabled();
    await expect(end).toBeEnabled();
    await expect(windowHint).toContainText(`(${entry.window[0]}–${entry.window[1]} ms)`);
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
      element.readyState >= 1 && !element.seeking)).toBe(true);
    await page.evaluate(() => new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const startValue = await start.inputValue();
    const endValue = await end.inputValue();
    const immovable = async (name: string) => {
      const control = button(page, name);
      return {
        disabled: await control.isDisabled(),
        ariaDisabled: await control.getAttribute("aria-disabled"),
        title: await control.getAttribute("title"),
        description: await control.getAttribute("aria-description"),
      };
    };
    rows.push({
      index,
      labelEn: entry.labelEn,
      expectedSaved: entry.saved,
      expectedWindow: entry.window,
      expectedNormalized: entry.normalized,
      start: startValue,
      end: endValue,
      windowHint: await windowHint.textContent(),
      selection: await page.locator(".review-source-selection").textContent(),
      overviewDetail: await page.locator(".review-overview-detail").textContent(),
      activeOverview: await page.locator(".review-overview-segment[data-active='true']").getAttribute("aria-label"),
      sliderStart: await page.getByRole("slider", { name: "Selection start", exact: true }).getAttribute("aria-valuenow"),
      sliderEnd: await page.getByRole("slider", { name: "Selection end", exact: true }).getAttribute("aria-valuenow"),
      rowLabel: await list(page).nth(index).getAttribute("aria-label"),
      video: {
        currentTimeMs: await video.evaluate((element: HTMLVideoElement) => element.currentTime * 1000),
        paused: await video.evaluate((element: HTMLVideoElement) => element.paused),
        readyState: await video.evaluate((element: HTMLVideoElement) => element.readyState),
        duration: await video.evaluate((element: HTMLVideoElement) => element.duration),
      },
      playSelection: await immovable("Play Selection"),
      loopSelection: await immovable("Loop selection"),
    });
  }
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const writesAfterOpen = [...writes];
  const stateAfterOpen = await snapshotReviewState(id);
  const evidence = {
    sessionId: id,
    durationMs: session.durationMs,
    browser: `${testInfo.project.use.browserName ?? "chromium"}`,
    expected,
    persisted: details.map((detail: any) => ({
      id: detail.id, labelOrdinal: detail.labelOrdinal, repetitionIndex: detail.repetitionIndex,
      startMs: detail.startMs, endMs: detail.endMs, autoStartMs: detail.autoStartMs, autoEndMs: detail.autoEndMs,
      attemptStartMs: detail.attemptStartMs, attemptEndMs: detail.attemptEndMs,
      editWindowStartMs: detail.editWindowStartMs, editWindowEndMs: detail.editWindowEndMs,
      editWindowSource: detail.editWindowSource, state: detail.state, version: detail.version,
    })),
    ui: rows,
    writesAfterOpen,
    baseline,
    stateAfterOpen,
  };
  mkdirSync(join(artifacts, "screenshots"), { recursive: true });
  await page.screenshot({ path: join(artifacts, "screenshots", "review-initial-normalized-48128.png") });
  const evidenceJson = JSON.stringify(evidence, null, 2);
  await Bun.write(join(artifacts, "review-initial-normalized-48128.json"), evidenceJson);
  await Bun.write(testInfo.outputPath("review-initial-normalized-48128.json"), evidenceJson);

  expect(rows.map((row) => [Number(row.start), Number(row.end)]), "initial editor drafts use saved/window intersections")
    .toEqual(expected.map((entry) => entry.normalized));
  for (const [index, entry] of expected.entries()) {
    const row = rows[index];
    const [normalizedStart, normalizedEnd] = entry.normalized;
    const durationMs = normalizedEnd - normalizedStart;
    const durationLabel = `Selection 0:${String(Math.floor(durationMs / 1000)).padStart(2, "0")}.${String(durationMs % 1000).padStart(3, "0")}`;
    expect(row.selection, `row ${index + 1} selection duration uses normalized bounds`).toContain(durationLabel);
    expect(row.overviewDetail, `row ${index + 1} overview detail uses normalized bounds`)
      .toContain(`${previewTimestamp(normalizedStart)}–${previewTimestamp(normalizedEnd)}`);
    expect(String(row.activeOverview), `row ${index + 1} active overview label uses normalized bounds`)
      .toContain(`${previewTimestamp(normalizedStart)} to ${previewTimestamp(normalizedEnd)}`);
    expect([Number(row.sliderStart), Number(row.sliderEnd)], `row ${index + 1} slider uses normalized bounds`)
      .toEqual(entry.normalized);
  }
  expect(writesAfterOpen, "initialization must not issue API writes").toEqual([]);
  expect(stateAfterOpen, "initialization must not save drafts or create revisions/jobs").toEqual(baseline);
  expect(positives.map((sample: any) => [sample.startMs, sample.endMs]))
    .toEqual(expected.map((entry) => entry.saved));
});

test("review autosave: Water Rep 1 historical bounds stay intact until an intentional normalized commit", async ({ page }, testInfo) => {
  const id = await reproduction48128Fixture(server, box.dir);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const water = samples.find((sample: any) => sample.labelOrdinal === 3 && sample.repetitionIndex === 1);
  const waterPath = `/samples/${water.id}`;
  const initial = await server.api(waterPath);
  expect(initial).toMatchObject({
    labelOrdinal: 3, repetitionIndex: 1, state: "proposed",
    startMs: 17193, endMs: 21019, version: 2,
    attemptStartMs: 17193, attemptEndMs: 21019,
    autoStartMs: 17193, autoEndMs: 21019,
    editWindowStartMs: 18779, editWindowEndMs: 21019, editWindowSource: "attempt",
  });
  const versionsBefore = (await server.api(`${waterPath}/versions`)).versions;
  expect(versionsBefore.map((version: any) => version.version)).toEqual([2, 1]);
  expect(versionsBefore[0]).toMatchObject({
    version: 2, startMs: 17193, endMs: 21019, state: "proposed", source: "proposal",
  });
  const baseline = await snapshotReviewState(id);
  const baselineRows = (await server.api(`/samples?sessionId=${id}`)).samples as Array<Record<string, any>>;
  const writes = trackApiWrites(page);
  const patches: Array<Record<string, any>> = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname === `/api/v1${waterPath}`) {
      patches.push(request.postDataJSON());
    }
  });
  await openEditor(page, id);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  const duration = page.locator(".review-source-selection");
  const video = page.locator("video");

  // Water Rep 1 initializes its local draft to the trusted-window intersection
  // [18779,21019) while the persisted annotation remains [17193,21019).
  await list(page).nth(3).click();
  await expect(list(page).nth(3)).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [18779, 21019]);
  await expect(start).toHaveValue("18779");
  await expect(end).toHaveValue("21019");
  await expect(page.getByRole("slider", { name: "Selection start", exact: true }))
    .toHaveAttribute("aria-valuenow", "18779");
  await expect(duration).toContainText("Selection 0:02.240");
  await expect(page.locator(".review-overview-segment[data-active='true']"))
    .toHaveAttribute("aria-label", /0:18\.779 to 0:21\.019/);
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
    element.readyState >= 1 && !element.seeking && element.paused &&
    Math.abs(element.currentTime * 1000 - 18779) <= 120)).toBe(true);
  expect(writes, "selection and local normalization issue no API writes").toEqual([]);
  expect(await server.api(waterPath), "initialization leaves historical persisted bounds intact").toMatchObject({
    startMs: 17193, endMs: 21019, version: 2, state: "proposed",
  });
  expect(await snapshotReviewState(id)).toEqual(baseline);

  // Click/blur unchanged initial fields must not write or persist normalization.
  await start.click();
  await start.evaluate((element: HTMLInputElement) => element.blur());
  await end.click();
  await end.evaluate((element: HTMLInputElement) => element.blur());
  await waitForSaveSettled(page);
  expect(writes, "click/blur of unchanged normalized fields issues no write").toEqual([]);
  expect(await snapshotReviewState(id)).toEqual(baseline);

  // Selecting another Rep 2 sample, returning, and reloading still leaves
  // Water Rep 1's persisted historical bounds and revisions untouched.
  await list(page).nth(1).click();
  await expect(list(page).nth(1)).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [4694, 8815]);
  await expect(start).toHaveValue("4694");
  await expect(end).toHaveValue("8815");
  await list(page).nth(3).click();
  await expect(list(page).nth(3)).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [18779, 21019]);
  await expect(start).toHaveValue("18779");
  await expect(end).toHaveValue("21019");
  await page.reload();
  await expect(list(page)).toHaveCount(4);
  await waitForActiveSampleReady(page, [1916, 4693]);
  await expect(start).toHaveValue("1916");
  await list(page).nth(3).click();
  await expect(list(page).nth(3)).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [18779, 21019]);
  await expect(start).toHaveValue("18779");
  await expect(end).toHaveValue("21019");
  await waitForSaveSettled(page);
  expect(writes, "Rep 2 selection, return and reload issue no API writes").toEqual([]);
  expect(await snapshotReviewState(id)).toEqual(baseline);
  expect(await server.api(waterPath)).toMatchObject({
    startMs: 17193, endMs: 21019, version: 2, state: "proposed",
  });

  // Intentional valid Start editing away from 18779 and back to the normalized
  // 18779 while focused, then one blur, commits exactly one manual revision to
  // the normalized [18779,21019) interval.
  await start.fill("19000");
  await expect(start).toHaveValue("19000");
  await expect(duration).toContainText("Selection 0:02.019");
  expect(writes, "valid local Start edit is transient before blur").toEqual([]);
  await start.fill("18779");
  await expect(start).toHaveValue("18779");
  await expect(duration).toContainText("Selection 0:02.240");
  expect(writes, "returning the focused field to normalized Start stays local before blur").toEqual([]);
  expect(patches).toEqual([]);
  const savedResponse = page.waitForResponse((response) =>
    response.request().method() === "PATCH" && new URL(response.url()).pathname === `/api/v1${waterPath}`);
  await start.evaluate((element: HTMLInputElement) => element.blur());
  const response = await savedResponse;
  expect(response.ok()).toBe(true);
  await waitForSaveSettled(page);
  await expect.poll(async () => {
    const detail = await server.api(waterPath);
    return { startMs: detail.startMs, endMs: detail.endMs, version: detail.version, state: detail.state };
  }).toEqual({ startMs: 18779, endMs: 21019, version: 3, state: "proposed" });
  const normalized = await server.api(waterPath);
  expect(normalized).toMatchObject({
    startMs: 18779, endMs: 21019, version: 3, state: "proposed", editSource: "manual",
    autoStartMs: 17193, autoEndMs: 21019, attemptStartMs: 17193, attemptEndMs: 21019,
  });
  expect(normalized.state, "intentional bounds commit is not implicit approval").toBe("proposed");
  expect(patches, "one intentional normalized commit sends one versioned PATCH").toEqual([
    { expectedVersion: 2, startMs: 18779, endMs: 21019 },
  ]);
  expect(writes, "one intentional normalized commit writes once").toEqual([`PATCH /api/v1${waterPath}`]);
  const finalVersions = (await server.api(`${waterPath}/versions`)).versions;
  expect(finalVersions.map((version: any) => version.version)).toEqual([3, 2, 1]);
  expect(finalVersions[0]).toMatchObject({
    version: 3, startMs: 18779, endMs: 21019, state: "proposed", source: "manual",
  });
  expect(finalVersions[1], "prior historical revision is retained").toMatchObject({
    version: 2, startMs: 17193, endMs: 21019, state: "proposed", source: "proposal",
  });
  const finalState = await snapshotReviewState(id);
  expect(finalState.jobIds, "normalized bounds commit creates no jobs").toEqual(baseline.jobIds);
  expect(finalState.samples.find((sample: any) => sample.id === water.id)).toMatchObject({
    version: 3, startMs: 18779, endMs: 21019, state: "proposed",
  });
  const finalRows = (await server.api(`/samples?sessionId=${id}`)).samples as Array<Record<string, any>>;
  for (const row of baselineRows.filter((entry) => entry.labelOrdinal > 0 && entry.id !== water.id)) {
    expect(finalRows.find((entry) => entry.id === row.id), `other positive sample ${row.labelOrdinal}:${row.repetitionIndex}`)
      .toEqual(row);
  }
  const evidence = {
    sessionId: id, waterId: water.id,
    historical: { startMs: initial.startMs, endMs: initial.endMs, version: initial.version },
    normalizedDraft: [18779, 21019],
    persistedAfterIntentionalCommit: {
      startMs: normalized.startMs, endMs: normalized.endMs, version: normalized.version,
      state: normalized.state, editSource: normalized.editSource,
    },
    versions: finalVersions.map((version: any) => ({
      version: version.version, startMs: version.startMs ?? null, endMs: version.endMs ?? null,
      state: version.state, source: version.source,
    })),
    patches,
    writes,
    jobIdsBefore: baseline.jobIds,
    jobIdsAfter: finalState.jobIds,
  };
  await Bun.write(testInfo.outputPath("review-water-historical-normalized.json"), JSON.stringify(evidence, null, 2));
});

test("review autosave: real slider release persists one revision per gesture without approval or rendering", async ({ page }, testInfo) => {
  const id = await reproduction48128Fixture(server, box.dir);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const house = samples.find((sample: any) => sample.labelOrdinal === 2 && sample.repetitionIndex === 1);
  const housePath = `/samples/${house.id}`;
  const beforeDetail = await server.api(housePath);
  expect(beforeDetail).toMatchObject({ startMs: 8815, endMs: 13165, version: 2, state: "proposed" });
  const baseline = await snapshotReviewState(id);
  const baselineHouseVersions = (await server.api(`${housePath}/versions`)).versions.length;
  const patches: Array<Record<string, any>> = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname === `/api/v1${housePath}`) {
      patches.push(request.postDataJSON());
    }
  });
  const writes = trackApiWrites(page);
  await openEditor(page, id);
  await list(page).nth(2).click();
  await expect(list(page).nth(2)).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [10311, 13165]);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  const detail = page.locator(".review-overview-detail");
  await expect(start).toHaveValue("10311");
  await expect(end).toHaveValue("13165");

  // Drag the real start thumb and hold before release: the live draft is local.
  const startSlider = page.getByRole("slider", { name: "Selection start", exact: true });
  const startBox = await startSlider.boundingBox();
  expect(startBox).not.toBeNull();
  const initialStart = Number(await start.inputValue());
  await page.mouse.move(startBox!.x + startBox!.width / 2, startBox!.y + startBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(startBox!.x + startBox!.width / 2 + 18, startBox!.y + startBox!.height / 2, { steps: 4 });
  const liveStart = Number(await start.inputValue());
  expect(liveStart).toBeGreaterThan(initialStart);
  expect(liveStart).toBeLessThan(13165);
  await expect(detail).toContainText(`${previewTimestamp(liveStart)}–0:13.165`);
  await expect(page.locator(".review-source-selection")).toContainText(
    `Selection 0:${String(Math.floor((13165 - liveStart) / 1000)).padStart(2, "0")}.${String((13165 - liveStart) % 1000).padStart(3, "0")}`,
  );
  expect(patches, "slider drag before release stays a transient local draft").toEqual([]);
  expect(await server.api(housePath)).toMatchObject({ startMs: 8815, endMs: 13165, version: 2, state: "proposed" });
  await page.mouse.up();
  await expect.poll(async () => (await server.api(housePath)).startMs).toBe(liveStart);
  await waitForSaveSettled(page);
  const afterStartDrag = await server.api(housePath);
  expect(afterStartDrag).toMatchObject({
    startMs: liveStart, endMs: 13165, version: 3, state: "proposed",
  });
  expect(afterStartDrag.processingState).toBe(beforeDetail.processingState);
  expect(patches, "one real slider release creates exactly one revision").toEqual([
    { expectedVersion: 2, startMs: liveStart, endMs: 13165 },
  ]);
  expect((await server.api(`${housePath}/versions`)).versions.length).toBe(baselineHouseVersions + 1);
  expect(writes).toEqual([`PATCH /api/v1${housePath}`]);

  // Drag the real end thumb left; another single commit, no approval/job.
  const endSlider = page.getByRole("slider", { name: "Selection end", exact: true });
  const endBox = await endSlider.boundingBox();
  expect(endBox).not.toBeNull();
  const initialEnd = Number(await end.inputValue());
  await page.mouse.move(endBox!.x + endBox!.width / 2, endBox!.y + endBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(endBox!.x + endBox!.width / 2 - 18, endBox!.y + endBox!.height / 2, { steps: 4 });
  const liveEnd = Number(await end.inputValue());
  expect(liveEnd).toBeLessThan(initialEnd);
  expect(liveEnd).toBeGreaterThan(liveStart);
  expect(patches.length, "end-handle drag before release issues no second request").toBe(1);
  expect(await server.api(housePath)).toMatchObject({
    startMs: liveStart, endMs: 13165, version: 3, state: "proposed",
  });
  await page.mouse.up();
  await expect.poll(async () => (await server.api(housePath)).endMs).toBe(liveEnd);
  const afterEndDrag = await server.api(housePath);
  expect(afterEndDrag).toMatchObject({
    startMs: liveStart, endMs: liveEnd, version: 4, state: "proposed",
  });
  expect(afterEndDrag.processingState).toBe(beforeDetail.processingState);
  expect(patches).toEqual([
    { expectedVersion: 2, startMs: liveStart, endMs: 13165 },
    { expectedVersion: 3, startMs: liveStart, endMs: liveEnd },
  ]);
  expect(writes).toEqual([`PATCH /api/v1${housePath}`, `PATCH /api/v1${housePath}`]);
  const after = await snapshotReviewState(id);
  expect(after.jobIds, "autosave does not queue rendering jobs").toEqual(baseline.jobIds);
  expect(after.samples.find((sample: any) => sample.id === house.id)).toMatchObject({
    startMs: liveStart, endMs: liveEnd, version: 4, state: "proposed",
  });
  for (const sample of baseline.samples.filter((entry: any) => entry.id !== house.id)) {
    expect(after.samples.find((entry: any) => entry.id === sample.id)).toEqual(sample);
  }
  expect(after.versions.find((entry: any) => entry.id === house.id).versions.length)
    .toBe(baselineHouseVersions + 2);
  await waitForSaveSettled(page);
  const evidence = {
    sessionId: id, sampleId: house.id, liveStart, liveEnd,
    patches, persisted: after.samples.find((sample: any) => sample.id === house.id),
    jobIdsBefore: baseline.jobIds, jobIdsAfter: after.jobIds,
  };
  await Bun.write(testInfo.outputPath("review-autosave-slider.json"), JSON.stringify(evidence, null, 2));
});

test("review autosave: keyboard slider step commits one revision without approval or rendering", async ({ page }) => {
  const id = await reproduction48128Fixture(server, box.dir);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const house = samples.find((sample: any) => sample.labelOrdinal === 2 && sample.repetitionIndex === 1);
  const housePath = `/samples/${house.id}`;
  const beforeDetail = await server.api(housePath);
  expect(beforeDetail).toMatchObject({ startMs: 8815, endMs: 13165, version: 2, state: "proposed" });
  const baseline = await snapshotReviewState(id);
  const baselineHouseVersions = (await server.api(`${housePath}/versions`)).versions.length;
  const patches: Array<Record<string, any>> = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname === `/api/v1${housePath}`) {
      patches.push(request.postDataJSON());
    }
  });
  const writes = trackApiWrites(page);
  await openEditor(page, id);
  await list(page).nth(2).click();
  await expect(list(page).nth(2)).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [10311, 13165]);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(start).toHaveValue("10311");
  await expect(end).toHaveValue("13165");

  // Radix keyboard steps are user-initiated commits; they must persist a
  // changed valid interval even when no pointer drag or blur occurred.
  const slider = page.getByRole("slider", { name: "Selection start", exact: true });
  await slider.focus();
  await slider.press("ArrowRight");
  const rangeStart = Number(await start.inputValue());
  expect(rangeStart).toBeGreaterThan(10311);
  expect(rangeStart).toBeLessThan(13165);
  await expect.poll(async () => {
    const detail = await server.api(housePath);
    return { startMs: detail.startMs, endMs: detail.endMs, version: detail.version, state: detail.state };
  }).toEqual({
    startMs: rangeStart, endMs: 13165, version: beforeDetail.version + 1, state: "proposed",
  });
  await waitForSaveSettled(page);
  const after = await server.api(housePath);
  expect(after).toMatchObject({
    startMs: rangeStart, endMs: 13165, version: beforeDetail.version + 1, state: "proposed",
  });
  expect(after.processingState).toBe(beforeDetail.processingState);
  expect(patches, "one keyboard commit creates exactly one revision").toEqual([
    { expectedVersion: beforeDetail.version, startMs: rangeStart, endMs: 13165 },
  ]);
  expect((await server.api(`${housePath}/versions`)).versions.length).toBe(baselineHouseVersions + 1);
  expect(writes).toEqual([`PATCH /api/v1${housePath}`]);
  const afterState = await snapshotReviewState(id);
  expect(afterState.jobIds, "keyboard commit does not queue rendering jobs").toEqual(baseline.jobIds);
  for (const sample of baseline.samples.filter((entry: any) => entry.id !== house.id)) {
    expect(afterState.samples.find((entry: any) => entry.id === sample.id)).toEqual(sample);
  }
});

test("review autosave: numeric blur saves House left trim 10371 and right trim once each", async ({ page }, testInfo) => {
  const id = await reproduction48128Fixture(server, box.dir);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const house = samples.find((sample: any) => sample.labelOrdinal === 2 && sample.repetitionIndex === 1);
  const housePath = `/samples/${house.id}`;
  const beforeDetail = await server.api(housePath);
  const baseline = await snapshotReviewState(id);
  const baselineHouseVersions = (await server.api(`${housePath}/versions`)).versions.length;
  const patches: Array<Record<string, any>> = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname === `/api/v1${housePath}`) {
      patches.push(request.postDataJSON());
    }
  });
  const writes = trackApiWrites(page);
  await openEditor(page, id);
  await list(page).nth(2).click();
  await expect(list(page).nth(2)).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [10311, 13165]);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(start).toHaveValue("10311");
  await expect(end).toHaveValue("13165");

  await start.fill("10371");
  await expect(start).toHaveValue("10371");
  await expect(page.locator(".review-source-selection")).toContainText("Selection 0:02.794");
  await expect(page.locator(".review-overview-detail")).toContainText("0:10.371–0:13.165");
  await expect(page.locator(".review-overview-segment[data-active='true']"))
    .toHaveAttribute("aria-label", /0:10\.371 to 0:13\.165/);
  expect(patches, "typing a valid Start alone must not write before blur").toEqual([]);
  expect(await server.api(housePath)).toMatchObject({ startMs: 8815, endMs: 13165, version: 2 });
  await start.evaluate((element: HTMLInputElement) => element.blur());
  await expect.poll(async () => (await server.api(housePath)).startMs).toBe(10371);
  await waitForSaveSettled(page);
  const leftTrim = await server.api(housePath);
  expect(leftTrim).toMatchObject({ startMs: 10371, endMs: 13165, version: 3, state: "proposed" });
  expect(leftTrim.processingState).toBe(beforeDetail.processingState);
  expect(patches).toEqual([{ expectedVersion: 2, startMs: 10371, endMs: 13165 }]);
  expect((await server.api(`${housePath}/versions`)).versions.length).toBe(baselineHouseVersions + 1);

  await end.fill("13105");
  await expect(end).toHaveValue("13105");
  await expect(page.locator(".review-source-selection")).toContainText("Selection 0:02.734");
  await expect(page.locator(".review-overview-detail")).toContainText("0:10.371–0:13.105");
  expect(patches.length, "typing the right trim does not write before blur").toBe(1);
  expect(await server.api(housePath)).toMatchObject({
    startMs: 10371, endMs: 13165, version: 3, state: "proposed",
  });
  await end.evaluate((element: HTMLInputElement) => element.blur());
  await expect.poll(async () => (await server.api(housePath)).endMs).toBe(13105);
  await waitForSaveSettled(page);
  const rightTrim = await server.api(housePath);
  expect(rightTrim).toMatchObject({ startMs: 10371, endMs: 13105, version: 4, state: "proposed" });
  expect(rightTrim.processingState).toBe(beforeDetail.processingState);
  expect(patches).toEqual([
    { expectedVersion: 2, startMs: 10371, endMs: 13165 },
    { expectedVersion: 3, startMs: 10371, endMs: 13105 },
  ]);
  expect((await server.api(`${housePath}/versions`)).versions.length).toBe(baselineHouseVersions + 2);

  // Unchanged blurs and an invalid draft blur must not create more revisions.
  await start.focus();
  await start.evaluate((element: HTMLInputElement) => element.blur());
  await end.focus();
  await end.evaluate((element: HTMLInputElement) => element.blur());
  await end.fill("10000");
  await expect(end).toHaveValue("10000");
  await expect(page.locator(".review-source-selection")).toContainText("Selection 0:02.734");
  await end.evaluate((element: HTMLInputElement) => element.blur());
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(patches.length, "invalid/unchanged blurs must not write").toBe(2);
  expect(writes).toEqual([`PATCH /api/v1${housePath}`, `PATCH /api/v1${housePath}`]);
  expect(await server.api(housePath)).toMatchObject({
    startMs: 10371, endMs: 13105, version: 4, state: "proposed",
  });
  await end.fill("13105");
  await expect(end).toHaveValue("13105");
  const finalState = await snapshotReviewState(id);
  expect(finalState.jobIds).toEqual(baseline.jobIds);
  for (const sample of baseline.samples.filter((entry: any) => entry.id !== house.id)) {
    expect(finalState.samples.find((entry: any) => entry.id === sample.id)).toEqual(sample);
  }
  await Bun.write(testInfo.outputPath("review-autosave-house-trims.json"), JSON.stringify({
    sessionId: id, sampleId: house.id,
    leftTrim: { ...leftTrim, requested: [10371, 13165] },
    rightTrim: { ...rightTrim, requested: [10371, 13105] },
    patches, finalPersisted: finalState.samples.find((sample: any) => sample.id === house.id),
  }, null, 2));
});

test("review autosave: navigation waits for a pending save and reload keeps one committed revision", async ({ page }) => {
  const id = await reproduction48128Fixture(server, box.dir);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const house = samples.find((sample: any) => sample.labelOrdinal === 2 && sample.repetitionIndex === 1);
  const housePath = `/samples/${house.id}`;
  const baseline = await snapshotReviewState(id);
  const patches: Array<Record<string, any>> = [];
  const writes = trackApiWrites(page);
  await openEditor(page, id);
  await list(page).nth(2).click();
  await expect(list(page).nth(2)).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [10311, 13165]);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let held = false;
  await page.route(`**/api/v1${housePath}`, async (route) => {
    if (route.request().method() === "PATCH" && !held) {
      held = true;
      patches.push(route.request().postDataJSON());
      markStarted();
      await gate;
    }
    await route.continue();
  });
  await start.fill("10371");
  await start.evaluate((element: HTMLInputElement) => element.blur());
  await started;
  await list(page).nth(0).click();
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(list(page).nth(2), "navigation must wait while the autosave is pending")
    .toHaveAttribute("aria-current", "true");
  await expect(list(page).nth(0)).not.toHaveAttribute("aria-current", "true");
  await expect(start).toHaveValue("10371");
  expect(await server.api(housePath), "held save has not reached the server yet").toMatchObject({
    startMs: 8815, endMs: 13165, version: 2, state: "proposed",
  });
  const savedResponse = page.waitForResponse((response) =>
    response.request().method() === "PATCH" && new URL(response.url()).pathname === `/api/v1${housePath}`);
  release();
  const response = await savedResponse;
  expect(response.ok()).toBe(true);
  await expect(list(page).nth(0), "queued navigation completes after the save").toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [1916, 4693]);
  await expect(start).toHaveValue("1916");
  await expect(end).toHaveValue("4693");
  const savedHouse = await server.api(housePath);
  expect(savedHouse).toMatchObject({ startMs: 10371, endMs: 13165, version: 3, state: "proposed" });
  expect(patches).toEqual([{ expectedVersion: 2, startMs: 10371, endMs: 13165 }]);
  expect(writes).toEqual([`PATCH /api/v1${housePath}`]);
  await page.unroute(`**/api/v1${housePath}`);
  const stateBeforeReload = await snapshotReviewState(id);
  expect(stateBeforeReload.jobIds).toEqual(baseline.jobIds);

  await page.reload();
  await expect(list(page)).toHaveCount(4);
  await expect(list(page).first()).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [1916, 4693]);
  await expect(start).toHaveValue("1916");
  await expect(end).toHaveValue("4693");
  await list(page).nth(2).click();
  await expect(list(page).nth(2)).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [10311, 13165]);
  await expect(start).toHaveValue("10371");
  await expect(end).toHaveValue("13165");
  await waitForSaveSettled(page);
  expect(writes, "reload and reslection must not write again").toEqual([`PATCH /api/v1${housePath}`]);
  expect(await snapshotReviewState(id)).toEqual(stateBeforeReload);
});

test("review autosave: version conflict preserves the draft/correctable sign and creates no stale revision", async ({ page }) => {
  const id = await reproduction48128Fixture(server, box.dir);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const house = samples.find((sample: any) => sample.labelOrdinal === 2 && sample.repetitionIndex === 1);
  const housePath = `/samples/${house.id}`;
  const versionsBeforeNote = (await server.api(`${housePath}/versions`)).versions;
  expect(versionsBeforeNote.map((version: any) => version.version)).toEqual([2, 1]);
  const patches: Array<Record<string, any>> = [];
  const writes = trackApiWrites(page);
  await openEditor(page, id);
  await list(page).nth(2).click();
  await expect(list(page).nth(2)).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [10311, 13165]);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  const concurrent = await server.api(housePath, json("PATCH", {
    expectedVersion: 2, note: "synthetic concurrent autosave conflict",
  }));
  expect(concurrent).toMatchObject({
    version: 3, startMs: 8815, endMs: 13165, state: "proposed",
    note: "synthetic concurrent autosave conflict",
  });
  // The external note edit is the one legitimate new revision (v3). Capture
  // the conflict baseline after it so the stale PATCH must add nothing.
  const baselineHouseVersions = (await server.api(`${housePath}/versions`)).versions;
  expect(baselineHouseVersions.map((version: any) => version.version)).toEqual([3, 2, 1]);
  expect(baselineHouseVersions[0]).toMatchObject({
    version: 3, startMs: 8815, endMs: 13165, state: "proposed",
    note: "synthetic concurrent autosave conflict",
  });
  const baseline = await snapshotReviewState(id);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let held = false;
  await page.route(`**/api/v1${housePath}`, async (route) => {
    if (route.request().method() === "PATCH") {
      patches.push(route.request().postDataJSON());
      if (!held) {
        held = true;
        markStarted();
        await gate;
      }
    }
    // Forward the injected stale PATCH unchanged so the server itself returns
    // 409 and can be checked not to create a stale revision.
    await route.continue();
  });
  await start.fill("10371");
  await start.evaluate((element: HTMLInputElement) => element.blur());
  await started;
  await list(page).nth(0).click();
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(list(page).nth(2), "navigation waits during the pending conflicting save")
    .toHaveAttribute("aria-current", "true");
  const staleResponse = page.waitForResponse((response) =>
    response.request().method() === "PATCH" && new URL(response.url()).pathname === `/api/v1${housePath}`);
  release();
  const stale = await staleResponse;
  expect(stale.status()).toBe(409);
  expect(await stale.json(), "stale expectedVersion maps to backend 409 version_conflict")
    .toMatchObject({ error: { code: "version_conflict" } });
  const alert = page.getByRole("alert");
  await expect(alert).toBeVisible();
  const reload = alert.getByRole("button", { name: "Reload", exact: true });
  await expect(reload).toBeVisible();
  await expect(list(page).nth(2), "failed save keeps the current sign selected")
    .toHaveAttribute("aria-current", "true");
  await expect(list(page).nth(0)).not.toHaveAttribute("aria-current", "true");
  await expect(start).toHaveValue("10371");
  await expect(end).toHaveValue("13165");
  await expect(page.locator(".review-source-selection")).toContainText("Selection 0:02.794");
  await expect.poll(async () => (await server.api(housePath)).version).toBe(3);
  const conflicted = await server.api(housePath);
  expect(conflicted).toMatchObject({
    version: 3, startMs: 8815, endMs: 13165, state: "proposed",
  });
  expect((await server.api(`${housePath}/versions`)).versions, "stale conflict forwards a 409 and adds no revision")
    .toEqual(baselineHouseVersions);
  expect(patches).toEqual([{ expectedVersion: 2, startMs: 10371, endMs: 13165 }]);
  expect(await snapshotReviewState(id), "conflict changes no persisted bounds, revisions or jobs")
    .toEqual(baseline);
  const writesBeforeReload = writes.length;

  const refresh = page.waitForResponse((response) =>
    response.request().method() === "GET" && new URL(response.url()).pathname === `/api/v1${housePath}`);
  await reload.click();
  await refresh;
  await expect(reload).toHaveCount(0);
  await waitForActiveSampleReady(page, [10311, 13165]);
  await expect(start).toHaveValue("10311");
  await expect(end).toHaveValue("13165");
  expect(await server.api(housePath)).toMatchObject({
    version: 3, startMs: 8815, endMs: 13165, state: "proposed",
  });
  expect(writes.length, "reload is read-only").toBe(writesBeforeReload);

  await start.fill("10371");
  await expect(start).toHaveValue("10371");
  await start.evaluate((element: HTMLInputElement) => element.blur());
  await expect.poll(async () => (await server.api(housePath)).version).toBe(4);
  const corrected = await server.api(housePath);
  expect(corrected).toMatchObject({
    startMs: 10371, endMs: 13165, version: 4, state: "proposed",
  });
  expect(corrected.processingState).toBe(conflicted.processingState);
  expect(patches).toEqual([
    { expectedVersion: 2, startMs: 10371, endMs: 13165 },
    { expectedVersion: 3, startMs: 10371, endMs: 13165 },
  ]);
  expect(writes).toEqual([`PATCH /api/v1${housePath}`, `PATCH /api/v1${housePath}`]);
  const finalState = await snapshotReviewState(id);
  expect(finalState.jobIds).toEqual(baseline.jobIds);
  const finalHouseVersions = (await server.api(`${housePath}/versions`)).versions;
  expect(finalHouseVersions.map((version: any) => version.version)).toEqual([4, 3, 2, 1]);
  expect(finalHouseVersions.length).toBe(baselineHouseVersions.length + 1);
  await page.unroute(`**/api/v1${housePath}`);
});

test("review autosave: backend 409 conflict keeps bounds correction editable instead of sticky version conflict", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const first = samples.find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  const second = samples.find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 2);
  // Seed a legacy active overlap inside the first sample's trusted window so a
  // real backend bounds PATCH returns 409 code "conflict" (not version_conflict).
  seedSyntheticStoredBounds(box.dir, second.id, { startMs: 3000, endMs: 9000 });
  const seededSecond = await server.api(`/samples/${second.id}`);
  expect(seededSecond).toMatchObject({ startMs: 3000, endMs: 9000, state: "proposed" });
  const samplePath = `/samples/${first.id}`;
  const baseline = await snapshotReviewState(id);
  const baselineVersions = (await server.api(`${samplePath}/versions`)).versions.length;
  const writes = trackApiWrites(page);
  const patches: Array<Record<string, any>> = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname === `/api/v1${samplePath}`) {
      patches.push(request.postDataJSON());
    }
  });
  await openEditor(page, id);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(list(page).first()).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [0, 4500]);
  await expect(start).toHaveValue("0");
  await expect(end).toHaveValue("4500");

  const conflictResponsePromise = page.waitForResponse((response) =>
    response.request().method() === "PATCH" && new URL(response.url()).pathname === `/api/v1${samplePath}`);
  await end.fill("4300");
  await expect(end).toHaveValue("4300");
  await end.evaluate((element: HTMLInputElement) => element.blur());
  const conflictResponse = await conflictResponsePromise;
  expect(conflictResponse.status()).toBe(409);
  expect(await conflictResponse.json(), "overlap rejection is backend 409 code conflict")
    .toMatchObject({ error: { code: "conflict" } });
  await waitForSaveSettled(page);
  const conflictAlert = page.getByRole("alert");
  await expect(conflictAlert).toBeVisible();
  await expect(conflictAlert).toContainText(/overlap/i);
  await expect(start).toBeEnabled();
  await expect(end).toBeEnabled();
  await expect(start).toHaveValue("0");
  await expect(end).toHaveValue("4300");
  await expect(conflictAlert.getByRole("button", { name: "Retry", exact: true }),
    "code conflict stays a correctable save failure (Retry), not sticky version conflict Reload")
    .toBeVisible();
  await expect(conflictAlert.getByRole("button", { name: "Reload", exact: true })).toHaveCount(0);
  expect(await server.api(samplePath), "conflicting overlap writes nothing").toMatchObject({
    startMs: first.startMs, endMs: first.endMs, version: first.version, state: "proposed",
  });
  expect(await snapshotReviewState(id), "rejected 409 conflict leaves persisted state at baseline")
    .toEqual(baseline);

  // Correct the local bounds without clicking Reload/Reconcile: a new explicit
  // edit must remain editable and save against the latest persisted version.
  await end.fill("3000");
  await expect(end).toHaveValue("3000");
  const correctedResponsePromise = page.waitForResponse((response) =>
    response.request().method() === "PATCH" && new URL(response.url()).pathname === `/api/v1${samplePath}`);
  await end.evaluate((element: HTMLInputElement) => element.blur());
  const correctedResponse = await correctedResponsePromise;
  expect(correctedResponse.ok()).toBe(true);
  await waitForSaveSettled(page);
  await expect.poll(async () => {
    const detail = await server.api(samplePath);
    return { startMs: detail.startMs, endMs: detail.endMs, version: detail.version, state: detail.state };
  }).toEqual({
    startMs: 0, endMs: 3000, version: first.version + 1, state: "proposed",
  });
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(patches).toEqual([
    { expectedVersion: first.version, startMs: 0, endMs: 4300 },
    { expectedVersion: first.version, startMs: 0, endMs: 3000 },
  ]);
  expect(writes).toEqual([`PATCH /api/v1${samplePath}`, `PATCH /api/v1${samplePath}`]);
  expect((await server.api(`${samplePath}/versions`)).versions.length).toBe(baselineVersions + 1);
  const finalState = await snapshotReviewState(id);
  expect(finalState.jobIds).toEqual(baseline.jobIds);
  expect(finalState.samples.find((sample: any) => sample.id === first.id)).toMatchObject({
    startMs: 0, endMs: 3000, version: first.version + 1, state: "proposed",
  });
  for (const sample of baseline.samples.filter((entry: any) => entry.id !== first.id)) {
    expect(finalState.samples.find((entry: any) => entry.id === sample.id)).toEqual(sample);
  }
});

test("review autosave: approval respects a pending save and uses the latest saved version", async ({ page }) => {
  const id = await reproduction48128Fixture(server, box.dir);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const house = samples.find((sample: any) => sample.labelOrdinal === 2 && sample.repetitionIndex === 1);
  const housePath = `/samples/${house.id}`;
  const beforeDetail = await server.api(housePath);
  const baseline = await snapshotReviewState(id);
  const baselineHouseVersions = (await server.api(`${housePath}/versions`)).versions.length;
  const patches: Array<Record<string, any>> = [];
  const writes = trackApiWrites(page);
  await openEditor(page, id);
  await list(page).nth(2).click();
  await expect(list(page).nth(2)).toHaveAttribute("aria-current", "true");
  await waitForActiveSampleReady(page, [10311, 13165]);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const approve = button(page, "Approve & Next");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let held = false;
  await page.route(`**/api/v1${housePath}`, async (route) => {
    if (route.request().method() === "PATCH") {
      patches.push(route.request().postDataJSON());
      if (!held) {
        held = true;
        markStarted();
        await gate;
      }
    }
    await route.continue();
  });
  await start.fill("10371");
  await start.evaluate((element: HTMLInputElement) => element.blur());
  await started;
  const clickedWhilePending = await approve.isEnabled();
  if (clickedWhilePending) {
    await approve.evaluate((element: HTMLButtonElement) => element.click());
  }
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(patches.length, "approval must not issue a second write while autosave is pending").toBe(1);
  expect(await server.api(housePath), "approval must not race the unsaved bounds").toMatchObject({
    version: 2, startMs: 8815, endMs: 13165, state: "proposed",
  });
  const saveResponse = page.waitForResponse((response) =>
    response.request().method() === "PATCH" && new URL(response.url()).pathname === `/api/v1${housePath}`);
  release();
  expect((await saveResponse).ok()).toBe(true);
  if (clickedWhilePending) {
    // The queued approval completes against the autosave version after it settles.
    await expect.poll(async () => (await server.api(housePath)).state).toBe("reviewed");
  } else {
    await expect.poll(async () => {
      const detail = await server.api(housePath);
      return { version: detail.version, state: detail.state };
    }).toEqual({ version: 3, state: "proposed" });
    await waitForSaveSettled(page);
    await expect(approve).toBeEnabled();
    await approve.click();
    await expect.poll(async () => (await server.api(housePath)).state).toBe("reviewed");
  }
  const reviewed = await server.api(housePath);
  expect(reviewed).toMatchObject({
    startMs: 10371, endMs: 13165, version: 4, state: "reviewed",
  });
  expect(reviewed.processingState).toBe(beforeDetail.processingState);
  expect(patches.length, "one autosave revision plus one approval revision").toBe(2);
  expect(patches[0]).toEqual({ expectedVersion: 2, startMs: 10371, endMs: 13165 });
  expect(patches[1].expectedVersion).toBe(3);
  expect(patches[1].state).toBe("reviewed");
  if (patches[1].startMs !== undefined) expect(patches[1]).toMatchObject({ startMs: 10371, endMs: 13165 });
  expect(writes).toEqual([`PATCH /api/v1${housePath}`, `PATCH /api/v1${housePath}`]);
  const finalState = await snapshotReviewState(id);
  expect(finalState.jobIds, "approval does not start rendering").toEqual(baseline.jobIds);
  expect((await server.api(`${housePath}/versions`)).versions.length).toBe(baselineHouseVersions + 2);
});

test("review invalid draft resolution uses last valid bounds while preserving typed values", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const first = samples.find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  const session = await server.api(`/sessions/${id}`);
  const persisted = await server.api(`/samples/${first.id}`, json("PATCH", {
    expectedVersion: first.version, startMs: 600, endMs: 1800,
  }));
  expect(persisted).toMatchObject({ startMs: 600, endMs: 1800, state: "proposed" });
  const editWindowEnd = persisted.editWindowEndMs ?? first.editWindowEndMs ?? 4500;
  const outOfWindowEnd = Math.min(session.durationMs - 100, editWindowEnd + 1500);
  expect(outOfWindowEnd).toBeGreaterThan(editWindowEnd);
  const baseline = await snapshotReviewState(id);
  const writes = trackApiWrites(page);
  await openEditor(page, id);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  const approve = button(page, "Approve & Next");
  const duration = page.locator(".review-source-selection");
  await expect(start).toHaveValue("600");
  await expect(end).toHaveValue("1800");
  await expect(start).toBeEnabled();
  await expect(duration).toContainText("Selection 0:01.200");
  const segments = page.locator(".review-overview-segment[data-kind='label']");
  const active = page.locator(".review-overview-segment[data-active='true']");
  await expect(active).toHaveCount(1);
  await expect(active).toBeVisible();
  await expect(active).toHaveAttribute("data-state", "proposed");
  const persistedLabel = await active.getAttribute("aria-label");
  expect(persistedLabel).toContain("0:00.600 to 0:01.800");
  expect(persistedLabel).toContain("0:01.200 long");
  const persistedStyles = await segments.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("style")));
  const persistedRect = await active.boundingBox();
  expect(persistedRect).not.toBeNull();
  expect(persistedRect!.width).toBeGreaterThan(0);
  const video = page.locator("video");
  await expect(video).toHaveCount(1);
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(1);
  await installPlaybackEventTrace(page);
  const cases = [
    { name: "reversed", start: "1900", end: null },
    { name: "out-of-source", start: "600", end: String(session.durationMs + 1000) },
    { name: "out-of-verified-window", start: "600", end: String(outOfWindowEnd) },
  ];
  const probe = await presentedFrameProbe(page);
  try {
    for (const invalid of cases) {
      await start.fill(invalid.start);
      if (invalid.end !== null) await end.fill(invalid.end);
      await expect(start, `${invalid.name} typed start is preserved`).toHaveValue(invalid.start);
      await expect(end, `${invalid.name} typed end is preserved`).toHaveValue(invalid.end ?? "1800");
      expect(await start.isEnabled(), `${invalid.name} numeric start remains available for correction`).toBe(true);
      expect(await end.isEnabled(), `${invalid.name} numeric end remains available for correction`).toBe(true);
      expect(await approve.isDisabled(), `${invalid.name} draft must not be approvable`).toBe(true);
      await expect(duration, `${invalid.name} preview uses last valid duration`).toContainText("Selection 0:01.200");
      await expect(active, `${invalid.name} selected overview block does not disappear`).toHaveCount(1);
      await expect(active).toBeVisible();
      await expect(active).toHaveAttribute("data-active", "true");
      await expect(active).toHaveAttribute("data-state", "proposed");
      expect(await active.getAttribute("aria-label")).toBe(persistedLabel);
      expect(await segments.evaluateAll((elements) =>
        elements.map((element) => element.getAttribute("style")))).toEqual(persistedStyles);
      if (invalid.end !== null) {
        await end.evaluate((element: HTMLInputElement) => element.blur());
        await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
          element.paused && !element.seeking && Math.abs(element.currentTime * 1000 - 1800) <= 120)).toBe(true);
      }
      const rect = await active.boundingBox();
      expect(rect).not.toBeNull();
      expect(rect!.width).toBeGreaterThan(0);
      expect(Math.abs(rect!.x - persistedRect!.x)).toBeLessThan(2);
      expect(Math.abs(rect!.width - persistedRect!.width)).toBeLessThan(2);

      await seekSource(page, 5000);
      const frameIndex = (await frameSnapshot(probe)).length;
      const playEventsBefore = (await playbackEventCounts(page)).play;
      await expect(button(page, "Play Selection"), `${invalid.name} Play Selection stays usable`).toBeEnabled();
      await button(page, "Play Selection").click();
      await expect.poll(async () => (await playbackEventCounts(page)).play)
        .toBeGreaterThan(playEventsBefore);
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
        element.paused && Math.abs(element.currentTime * 1000 - 1800) <= 250)).toBe(true);
      const played = playingFrames((await frameSnapshot(probe)).slice(frameIndex));
      expect(played.length).toBeGreaterThan(0);
      expect(played[0].mediaMs).toBeGreaterThanOrEqual(450);
      expect(played[0].mediaMs).toBeLessThanOrEqual(1000);
      expect(played.every((frame) => frame.mediaMs >= 450 && frame.mediaMs <= 2050),
        `${invalid.name} playback stayed in the last valid interval`).toBe(true);
      expect(countFrameWraps(played)).toBe(0);
      await expect(button(page, "Play")).toBeVisible();

      await start.fill("600");
      await end.fill("1800");
      await expect(start).toHaveValue("600");
      await expect(end).toHaveValue("1800");
      await expect(start).toBeEnabled();
      await expect(end).toBeEnabled();
      await expect(approve, `${invalid.name} corrected valid draft becomes approvable`).toBeEnabled();
    }
    const loop = button(page, "Loop selection");
    await loop.click();
    await expect(loop).toHaveAttribute("aria-pressed", "true");
    // Reach the invalid reversed draft through invalid intermediates so moving
    // between fields never blurs a transient valid changed interval into a save.
    await start.fill("1900");
    await end.fill("1000");
    await start.fill("1400");
    await expect(start).toHaveValue("1400");
    await expect(end).toHaveValue("1000");
    const loopIndex = (await frameSnapshot(probe)).length;
    await button(page, "Play Selection").click();
    await expect.poll(async () => countFrameWraps((await frameSnapshot(probe)).slice(loopIndex)))
      .toBeGreaterThanOrEqual(1);
    const looped = playingFrames((await frameSnapshot(probe)).slice(loopIndex));
    expect(looped.length).toBeGreaterThan(0);
    expect(looped.every((frame) => frame.mediaMs >= 450 && frame.mediaMs <= 2050),
      "Loop during invalid draft repeated the last valid interval").toBe(true);
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
    await pauseViaToolbar(page);
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
  expect(writes, "typing invalid drafts and previewing must not issue API writes").toEqual([]);
  expect(await snapshotReviewState(id), "invalid drafts must not create revisions or jobs").toEqual(baseline);
});

test("review invalid draft keeps the latest unsaved Start and range bounds effective", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const first = samples.find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  await server.api(`/samples/${first.id}`, json("PATCH", {
    expectedVersion: first.version, startMs: 600, endMs: 1800,
  }));
  const baseline = await snapshotReviewState(id);
  const writes = trackApiWrites(page);
  await openEditor(page, id);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  const duration = page.locator(".review-source-selection");
  const active = page.locator(".review-overview-segment[data-active='true']");
  const video = page.locator("video");
  await expect(video).toHaveCount(1);
  const baselineSample = baseline.samples.find((sample: any) => sample.id === first.id);
  let rangeStart = Number.NaN;
  const probe = await presentedFrameProbe(page);
  try {
    // A valid unsaved Start edit becomes the fallback for an invalid Start.
    await start.fill("800");
    await expect(start).toHaveValue("800");
    await expect(duration).toContainText("Selection 0:01.000");
    await start.fill("1900");
    await expect(start).toHaveValue("1900");
    await expect(end).toHaveValue("1800");
    await expect(duration).toContainText("Selection 0:01.000");
    await expect(active).toHaveAttribute("aria-label", /0:00\.800 to 0:01\.800/);
    await expect(page.getByRole("slider", { name: "Selection start", exact: true }))
      .toHaveAttribute("aria-valuenow", "800");
    await start.evaluate((element: HTMLInputElement) => element.blur());
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
      !element.seeking && element.paused && Math.abs(element.currentTime * 1000 - 800) < 120)).toBe(true);
    // Start outside the interval so Play Selection must execute an observable
    // seek and present frames inside the effective, not raw typed, bounds.
    await seekSource(page, 5000);
    await installPlaybackEventTrace(page);
    const playEventsBefore = (await playbackEventCounts(page)).play;
    let frameIndex = (await frameSnapshot(probe)).length;
    await button(page, "Play Selection").click();
    await expect.poll(async () => (await playbackEventCounts(page)).play)
      .toBeGreaterThan(playEventsBefore);
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
      element.paused && Math.abs(element.currentTime * 1000 - 1800) <= 250)).toBe(true);
    let frames = playingFrames((await frameSnapshot(probe)).slice(frameIndex));
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((frame) => frame.mediaMs >= 650 && frame.mediaMs <= 2050)).toBe(true);

    // A real pointer drag of the start thumb changes the effective interval
    // locally; the mandatory user-initiated slider release persists exactly one
    // versioned bounds revision without approval.
    await start.fill("600");
    await end.fill("1800");
    await expect(start).toHaveValue("600");
    await expect(end).toHaveValue("1800");
    const slider = page.getByRole("slider", { name: "Selection start", exact: true });
    const sliderBox = await slider.boundingBox();
    expect(sliderBox).not.toBeNull();
    await page.mouse.move(sliderBox!.x + sliderBox!.width / 2, sliderBox!.y + sliderBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      sliderBox!.x + sliderBox!.width / 2 + 24,
      sliderBox!.y + sliderBox!.height / 2,
      { steps: 4 },
    );
    rangeStart = Number(await start.inputValue());
    expect(rangeStart).toBeGreaterThan(600);
    expect(rangeStart).toBeLessThan(1800);
    const rangeDuration = 1800 - rangeStart;
    await expect(duration).toContainText(`Selection 0:${String(Math.floor(rangeDuration / 1000)).padStart(2, "0")}.${String(rangeDuration % 1000).padStart(3, "0")}`);
    expect(writes, "slider drag stays a transient local draft until release").toEqual([]);
    expect(await server.api(`/samples/${first.id}`), "no bounds write before slider release").toMatchObject({
      startMs: 600, endMs: 1800, version: baselineSample.version, state: "proposed",
    });
    await page.mouse.up();
    await expect.poll(async () => {
      const detail = await server.api(`/samples/${first.id}`);
      return {
        startMs: detail.startMs, endMs: detail.endMs, version: detail.version, state: detail.state,
      };
    }).toEqual({
      startMs: rangeStart, endMs: 1800, version: baselineSample.version + 1, state: "proposed",
    });
    await waitForSaveSettled(page);
    await start.fill("1900");
    await expect(start).toHaveValue("1900");
    await expect(duration).toContainText(`Selection 0:${String(Math.floor(rangeDuration / 1000)).padStart(2, "0")}.${String(rangeDuration % 1000).padStart(3, "0")}`);
    await expect(active).toHaveAttribute("aria-label", new RegExp(`${previewTimestamp(rangeStart)} to 0:01\\.800`));
    await expect(slider).toHaveAttribute("aria-valuenow", String(rangeStart));
    await seekSource(page, 5000);
    const rangePlayEventsBefore = (await playbackEventCounts(page)).play;
    frameIndex = (await frameSnapshot(probe)).length;
    await button(page, "Play Selection").click();
    await expect.poll(async () => (await playbackEventCounts(page)).play)
      .toBeGreaterThan(rangePlayEventsBefore);
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
      element.paused && Math.abs(element.currentTime * 1000 - 1800) <= 250)).toBe(true);
    frames = playingFrames((await frameSnapshot(probe)).slice(frameIndex));
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((frame) => frame.mediaMs >= rangeStart - 150 && frame.mediaMs <= 2050)).toBe(true);
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
  }
  expect(writes, "only the explicit slider commit writes; invalid drafts and playback do not")
    .toEqual([`PATCH /api/v1/samples/${first.id}`]);
  const finalState = await snapshotReviewState(id);
  expect(finalState.jobIds, "slider commit and invalid drafts create no jobs").toEqual(baseline.jobIds);
  expect(finalState.samples.find((sample: any) => sample.id === first.id)).toMatchObject({
    version: baselineSample.version + 1, startMs: rangeStart, endMs: 1800, state: "proposed",
  });
  for (const sample of baseline.samples.filter((entry: any) => entry.id !== first.id)) {
    expect(finalState.samples.find((entry: any) => entry.id === sample.id)).toEqual(sample);
  }
});

test("review disabling Loop cancels a pending normal-play restart and next Play is unrestricted", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const baseline = await startPlaybackMatrix(page, id, 1000, 2200);
  const owner = await baseline.elementHandle();
  const loop = button(page, "Loop selection");
  await loop.click();
  await expect(loop).toHaveAttribute("aria-pressed", "true");
  await seekSource(page, 1800);
  const probe = await presentedFrameProbe(page);
  try {
    await installPendingSeekGate(page);
    await button(page, "Play").click();
    await expect.poll(() => page.evaluate(() =>
      (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate?.pending()))
      .toBe(1);
    await loop.click();
    await expect(loop).toHaveAttribute("aria-pressed", "false");
    await expect.poll(() => baseline.evaluate((video: HTMLVideoElement) => video.paused)).toBe(true);
    const gated = await page.evaluate(() =>
      (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate!.pending());
    expect(gated, "Loop-off must replace the pending return seek with the selected end")
      .not.toBeNull();
    expect(Math.abs((gated! - 2.2)), "pending native seek target is selected End, not selected Start")
      .toBeLessThanOrEqual(0.25);
    // Loop-off replaces the pending wrap-to-start with a seek to End; settle
    // that end seek instead of dropping it, then prove no wrap occurred.
    await page.evaluate(() =>
      (window as Window & { __qaSeekGate?: PendingSeekGate }).__qaSeekGate!.release());
    await expect.poll(() => baseline.evaluate((video: HTMLVideoElement) =>
      video.paused && Math.abs(video.currentTime - 2.2) <= 0.25)).toBe(true);
    expect(await baseline.evaluate((video: HTMLVideoElement) => video.currentTime))
      .toBeGreaterThan(1.75);
    await expect.poll(() => baseline.evaluate((video: HTMLVideoElement) =>
      Math.abs(video.currentTime * 1000 - 2200) <= 250)).toBe(true);
    expect(await owner?.evaluate((video) => document.querySelector("video") === video)).toBe(true);
    await expect(page.locator("video")).toHaveCount(1);

    const index = (await frameSnapshot(probe)).length;
    await button(page, "Play").click();
    await expect.poll(() => baseline.evaluate((video: HTMLVideoElement) =>
      !video.paused && video.currentTime * 1000 > 3000)).toBe(true);
    const frames = playingFrames((await frameSnapshot(probe)).slice(index));
    expect(frames.some((frame) => frame.mediaMs > 2500), "subsequent Loop-off Play advanced beyond selection").toBe(true);
    expect(countFrameWraps(frames)).toBe(0);
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
    await owner?.dispose();
  }
});

test("review real interval edit pauses ordinary playback until explicit Play", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const video = await startPlaybackMatrix(page, id, 1000, 4000);
  const owner = await video.elementHandle();
  const loop = button(page, "Loop selection");
  await expect(loop).toHaveAttribute("aria-pressed", "false");
  const baseline = await snapshotReviewState(id);
  const writes = trackApiWrites(page);
  const firstSample = (await server.api(`/samples?sessionId=${id}`)).samples
    .find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  const baselineSample = baseline.samples.find((sample: any) => sample.id === firstSample.id);
  const baselineVersions = (await server.api(`/samples/${firstSample.id}/versions`)).versions.length;
  const baselineRows = (await server.api(`/samples?sessionId=${id}`)).samples as Array<Record<string, any>>;
  const baselineIds = new Set(baselineRows.map((row) => row.id));
  const leadingCoverage = baselineRows.find((row) =>
    row.labelOrdinal === 0 && row.state === "proposed" && row.startMs === 0 && row.endMs === 1000);
  const rightCoverage = baselineRows.find((row) =>
    row.labelOrdinal === 0 && row.state === "proposed" && row.startMs === 4000 && row.endMs === 4500);
  expect(leadingCoverage, "baseline automatic UNKNOWN coverage before the trimmed Start").toMatchObject({
    labelOrdinal: 0, state: "proposed", startMs: 0, endMs: 1000, version: 1,
    negativeClass: "unknown", editSource: "automatic", algorithmVersion: "negative-coverage-v1",
    note: "automatic unrecognized coverage; review required",
  });
  expect(rightCoverage, "baseline automatic UNKNOWN coverage released by the trimmed End").toMatchObject({
    labelOrdinal: 0, state: "proposed", startMs: 4000, endMs: 4500, version: 1,
    negativeClass: "unknown", editSource: "automatic", algorithmVersion: "negative-coverage-v1",
    note: "automatic unrecognized coverage; review required",
  });
  if (!leadingCoverage || !rightCoverage) throw new Error("Baseline automatic UNKNOWN coverage rows are missing");
  let introducedCoverage: Record<string, any> | undefined;
  const coverageHistory = async (sampleId: string) =>
    (await server.api(`/samples/${sampleId}/versions`)).versions.map((version: any) => ({
      version: version.version, startMs: version.startMs ?? null, endMs: version.endMs ?? null,
      state: version.state, negativeClass: version.negativeClass ?? null,
      source: version.source, note: version.note ?? null,
    }));
  const probe = await presentedFrameProbe(page);
  try {
    await seekSource(page, 1500);
    await button(page, "Play").click();
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => !element.paused)).toBe(true);
    await expect.poll(async () => (await frameSnapshot(probe)).filter((frame) => !frame.paused).length)
      .toBeGreaterThan(1);
    const start = page.getByLabel("Start (ms)", { exact: true });
    const end = page.getByLabel("End (ms)", { exact: true });
    // The first raw keystroke can make the draft invalid without moving the
    // effective interval; beginning a trim must still pause immediately.
    await start.fill("");
    await expect(start).toHaveValue("");
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
    await start.fill("1200");
    await end.fill("4500");
    // Moving focus from Start to End is a real blur of the valid Start edit:
    // one autosave revision commits 1200–4000, while End=4500 stays a local draft.
    await expect.poll(async () => {
      const detail = await server.api(`/samples/${firstSample.id}`);
      return {
        startMs: detail.startMs, endMs: detail.endMs, version: detail.version, state: detail.state,
      };
    }).toEqual({
      startMs: 1200, endMs: 4000, version: baselineSample.version + 1, state: "proposed",
    });
    await waitForSaveSettled(page);
    expect(writes).toEqual([`PATCH /api/v1/samples/${firstSample.id}`]);
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
      !element.seeking && Math.abs(element.currentTime * 1000 - 1200) < 120)).toBe(true);
    const pausedAt = await video.evaluate((element: HTMLVideoElement) => element.currentTime);
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() =>
      requestAnimationFrame(() => resolve()))));
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
    expect(Math.abs(await video.evaluate((element: HTMLVideoElement) => element.currentTime) - pausedAt)).toBeLessThan(0.04);
    expect(await owner?.evaluate((element) => document.querySelector("video") === element)).toBe(true);
    await expect(page.locator("video")).toHaveCount(1);
    const afterFirstBlur = await snapshotReviewState(id);
    expect(afterFirstBlur.jobIds).toEqual(baseline.jobIds);
    expect(afterFirstBlur.samples.find((sample: any) => sample.id === firstSample.id)).toMatchObject({
      startMs: 1200, endMs: 4000, version: baselineSample.version + 1, state: "proposed",
    });
    for (const sample of baseline.samples.filter((entry: any) => entry.id !== firstSample.id)) {
      expect(afterFirstBlur.samples.find((entry: any) => entry.id === sample.id)).toEqual(sample);
    }
    const firstVersions = afterFirstBlur.versions.find((entry: any) => entry.id === firstSample.id).versions;
    expect(firstVersions.length).toBe(baselineVersions + 1);
    expect(firstVersions).toContain(baselineSample.version + 1);
    // Shrinking Start from 1000 to 1200 legitimately creates one automatic
    // UNKNOWN proposal covering the released [1000,1200) interval.
    const afterFirstBlurRows = (await server.api(`/samples?sessionId=${id}`)).samples as Array<Record<string, any>>;
    const introducedCoverageRows = afterFirstBlurRows.filter((row) => !baselineIds.has(row.id));
    expect(introducedCoverageRows, "first blur introduces only the automatic UNKNOWN coverage row").toHaveLength(1);
    const createdCoverage = introducedCoverageRows[0]!;
    introducedCoverage = createdCoverage;
    expect(createdCoverage).toMatchObject({
      labelOrdinal: 0, state: "proposed", startMs: 1000, endMs: 1200, version: 1,
      negativeClass: "unknown", editSource: "automatic", algorithmVersion: "negative-coverage-v1",
      note: "automatic unrecognized coverage; review required",
    });
    expect(await coverageHistory(createdCoverage.id)).toEqual([
      { version: 1, startMs: 1000, endMs: 1200, state: "proposed", negativeClass: "unknown",
        source: "automatic", note: "automatic unrecognized coverage; review required" },
    ]);
    for (const row of baselineRows.filter((entry) => entry.id !== firstSample.id)) {
      expect(afterFirstBlurRows.find((entry) => entry.id === row.id)).toEqual(row);
    }
    // Blurring the End draft commits the second user-initiated valid change and
    // must leave playback paused until the explicit Play click below.
    await end.evaluate((element: HTMLInputElement) => element.blur());
    await expect.poll(async () => {
      const detail = await server.api(`/samples/${firstSample.id}`);
      return {
        startMs: detail.startMs, endMs: detail.endMs, version: detail.version, state: detail.state,
      };
    }).toEqual({
      startMs: 1200, endMs: 4500, version: baselineSample.version + 2, state: "proposed",
    });
    await waitForSaveSettled(page);
    expect(await video.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
    await button(page, "Play").click();
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => !element.paused)).toBe(true);
    await expect.poll(async () => {
      const frames = playingFrames(await frameSnapshot(probe));
      return frames.some((frame) => frame.mediaMs > 1300);
    }).toBe(true);
  } finally {
    await probe.evaluate((handle) => handle.stop());
    await probe.dispose();
    await owner?.dispose();
  }
  expect(writes, "each real valid blur writes one revision; no approval or job is created")
    .toEqual([`PATCH /api/v1/samples/${firstSample.id}`, `PATCH /api/v1/samples/${firstSample.id}`]);
  const finalState = await snapshotReviewState(id);
  expect(finalState.jobIds).toEqual(baseline.jobIds);
  expect(finalState.samples.find((sample: any) => sample.id === firstSample.id)).toMatchObject({
    version: baselineSample.version + 2, startMs: 1200, endMs: 4500, state: "proposed",
  });
  expect(introducedCoverage, "released Start coverage row was created before final reconciliation").toBeDefined();
  const createdCoverage = introducedCoverage!;
  const finalRows = (await server.api(`/samples?sessionId=${id}`)).samples as Array<Record<string, any>>;
  expect(finalRows.find((row) => row.id === firstSample.id)).toMatchObject({
    labelOrdinal: 1, repetitionIndex: 1, state: "proposed", startMs: 1200, endMs: 4500,
    version: baselineSample.version + 2, editSource: "manual", algorithmVersion: "boundary-v1",
  });
  // The second blur expands End into [4000,4500): the leading automatic
  // UNKNOWN row is reconciled to [0,1200) with its history retained, while the
  // two now-overlapped automatic rows are invalidated (history kept). Other
  // positives and protected/inactive coverage rows remain byte-for-byte
  // equivalent to baseline.
  const reconciledCoverageIds = new Set([leadingCoverage.id, rightCoverage.id]);
  for (const row of baselineRows.filter((entry) =>
    entry.id !== firstSample.id && !reconciledCoverageIds.has(entry.id))) {
    expect(finalRows.find((entry) => entry.id === row.id),
      `unchanged sample ${row.labelOrdinal}:${row.repetitionIndex} ${row.id}`).toEqual(row);
  }
  for (const sample of baseline.samples.filter((entry: any) =>
    entry.id !== firstSample.id && !reconciledCoverageIds.has(entry.id))) {
    expect(finalState.samples.find((entry: any) => entry.id === sample.id)).toEqual(sample);
  }
  expect(finalRows.find((row) => row.id === leadingCoverage.id)).toMatchObject({
    labelOrdinal: 0, repetitionIndex: leadingCoverage.repetitionIndex,
    state: "proposed", startMs: 0, endMs: 1200, version: leadingCoverage.version + 1,
    negativeClass: "unknown", editSource: "automatic", algorithmVersion: "negative-coverage-v1",
    note: "automatic unrecognized coverage; review required",
  });
  expect(await coverageHistory(leadingCoverage.id)).toEqual([
    { version: 2, startMs: 0, endMs: 1200, state: "proposed", negativeClass: "unknown",
      source: "automatic", note: "automatic unrecognized coverage; review required" },
    { version: 1, startMs: 0, endMs: 1000, state: "proposed", negativeClass: "unknown",
      source: "automatic", note: "automatic unrecognized coverage; review required" },
  ]);
  expect(finalRows.find((row) => row.id === rightCoverage.id)).toMatchObject({
    labelOrdinal: 0, repetitionIndex: rightCoverage.repetitionIndex,
    state: "invalid", startMs: 4000, endMs: 4500, version: rightCoverage.version + 1,
    negativeClass: "unknown", editSource: "automatic", algorithmVersion: "negative-coverage-v1",
    note: "automatic unrecognized coverage; review required",
  });
  expect(await coverageHistory(rightCoverage.id)).toEqual([
    { version: 2, startMs: 4000, endMs: 4500, state: "invalid", negativeClass: "unknown",
      source: "automatic", note: "automatic unrecognized coverage; review required" },
    { version: 1, startMs: 4000, endMs: 4500, state: "proposed", negativeClass: "unknown",
      source: "automatic", note: "automatic unrecognized coverage; review required" },
  ]);
  expect(finalRows.find((row) => row.id === createdCoverage.id)).toMatchObject({
    labelOrdinal: 0, repetitionIndex: createdCoverage.repetitionIndex,
    state: "invalid", startMs: 1000, endMs: 1200, version: 2,
    negativeClass: "unknown", editSource: "automatic", algorithmVersion: "negative-coverage-v1",
    note: "automatic unrecognized coverage; review required",
  });
  expect(await coverageHistory(createdCoverage.id)).toEqual([
    { version: 2, startMs: 1000, endMs: 1200, state: "invalid", negativeClass: "unknown",
      source: "automatic", note: "automatic unrecognized coverage; review required" },
    { version: 1, startMs: 1000, endMs: 1200, state: "proposed", negativeClass: "unknown",
      source: "automatic", note: "automatic unrecognized coverage; review required" },
  ]);
  expect(finalRows.map((row) => row.id).sort(),
    "second blur creates no extra rows beyond the one automatic UNKNOWN row").toEqual(
    [...baselineRows.map((row) => row.id), createdCoverage.id].sort(),
  );
  expect((await server.api(`/samples/${firstSample.id}/versions`)).versions.length).toBe(baselineVersions + 2);
});

test("review same-sample detail refresh preserves ordinary playback", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const first = samples.find((sample: any) => sample.labelOrdinal > 0 && sample.repetitionIndex === 1);
  const persisted = await server.api(`/samples/${first.id}`, json("PATCH", {
    expectedVersion: first.version, startMs: 1000, endMs: 4000,
  }));
  await openEditor(page, id);
  const video = page.locator("video");
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(video).toHaveCount(1);
  await expect(start).toHaveValue("1000");
  await expect(end).toHaveValue("4000");
  await seekSource(page, 1500);
  const owner = await video.elementHandle();
  await button(page, "Play").click();
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
    !element.paused && element.currentTime * 1000 > 1500)).toBe(true);

  // Simulate another reviewer changing metadata after this editor loaded it.
  const concurrent = await server.api(`/samples/${first.id}`, json("PATCH", {
    expectedVersion: persisted.version, note: "synthetic concurrent refresh",
  }));
  expect(concurrent.version).toBe(persisted.version + 1);
  const baseline = await snapshotReviewState(id);
  const writes = trackApiWrites(page);
  await page.locator(".review-sample-actions").first().click();
  await page.getByRole("menuitem", { name: "Mark reviewed" }).click();
  const reload = page.getByRole("alert").getByRole("button", { name: "Reload", exact: true });
  await expect(reload).toBeVisible();
  const beforeReload = await video.evaluate((element: HTMLVideoElement) => element.currentTime);
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => !element.paused)).toBe(true);

  const refresh = page.waitForResponse((response) =>
    new URL(response.url()).pathname === `/api/v1/samples/${first.id}` &&
    response.request().method() === "GET");
  await reload.click();
  await refresh;
  await expect(start).toHaveValue("1000");
  await expect(end).toHaveValue("4000");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement, before) =>
    !element.paused && element.currentTime > before + 0.2, beforeReload)).toBe(true);
  await expect(page.locator("video")).toHaveCount(1);
  expect(await owner?.evaluate((element) => document.querySelector("video") === element)).toBe(true);
  expect(writes).toEqual([`PATCH /api/v1/samples/${first.id}`]);
  expect(await snapshotReviewState(id)).toEqual(baseline);
  await owner?.dispose();
});

test("review selected-start seek: initial, B and rapid A-to-B-to-C settle on the selected start", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const positives = samples.filter((sample: any) => sample.labelOrdinal > 0);
  const first = positives.find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  const setup = await server.api(`/samples/${first.id}`, json("PATCH", {
    expectedVersion: first.version, startMs: 1000, endMs: 3000,
  }));
  expect(setup).toMatchObject({ startMs: 1000, endMs: 3000, state: "proposed" });
  const second = positives[1];
  const third = positives[2];
  const baseline = await snapshotReviewState(id);
  const writes = trackApiWrites(page);
  await openEditor(page, id);
  const video = page.locator("video");
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(video).toHaveCount(1);
  await expect(start).toHaveValue("1000");
  await expect(start).toBeEnabled();
  await expect.poll(() => video.evaluate((element: HTMLVideoElement, target) =>
    element.readyState >= 1 && !element.seeking && element.paused &&
    Math.abs(element.currentTime * 1000 - target) <= 120, 1000)).toBe(true);
  const owner = await video.elementHandle();
  const sourceSrc = await video.getAttribute("src");
  expect(sourceSrc).toContain(`/sessions/${id}/source`);

  await list(page).nth(1).click();
  await expect(list(page).nth(1)).toHaveAttribute("aria-current", "true");
  await expect(start).toHaveValue(String(second.startMs));
  await expect(end).toHaveValue(String(second.endMs));
  await expect(start).toBeEnabled();
  await expect.poll(() => video.evaluate((element: HTMLVideoElement, target) =>
    !element.seeking && element.paused && Math.abs(element.currentTime * 1000 - target) <= 120,
  second.startMs)).toBe(true);
  await expect(page.locator("video")).toHaveCount(1);
  expect(await owner?.evaluate((element) => document.querySelector("video") === element)).toBe(true);
  expect(await video.getAttribute("src")).toBe(sourceSrc);

  await list(page).nth(0).click();
  await expect(list(page).nth(0)).toHaveAttribute("aria-current", "true");
  await expect(start).toHaveValue("1000");
  await expect(start).toBeEnabled();
  await expect.poll(() => video.evaluate((element: HTMLVideoElement, target) =>
    !element.seeking && element.paused && Math.abs(element.currentTime * 1000 - target) <= 120, 1000)).toBe(true);

  let markBStarted!: () => void;
  const bStarted = new Promise<void>((resolve) => { markBStarted = resolve; });
  let releaseB!: () => void;
  const bGate = new Promise<void>((resolve) => { releaseB = resolve; });
  let markCStarted!: () => void;
  const cStarted = new Promise<void>((resolve) => { markCStarted = resolve; });
  let releaseC!: () => void;
  const cGate = new Promise<void>((resolve) => { releaseC = resolve; });
  await page.route((url) =>
    url.pathname === `/api/v1/samples/${second.id}` || url.pathname === `/api/v1/samples/${third.id}`,
  async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const path = new URL(route.request().url()).pathname;
    if (path === `/api/v1/samples/${second.id}`) {
      markBStarted();
      await bGate;
    } else {
      markCStarted();
      await cGate;
    }
    await route.continue();
  });
  await list(page).nth(1).click();
  await bStarted;
  await list(page).nth(2).click();
  await cStarted;
  releaseC();
  await expect(list(page).nth(2)).toHaveAttribute("aria-current", "true");
  await expect(start).toHaveValue(String(third.startMs));
  await expect(end).toHaveValue(String(third.endMs));
  await expect(start).toBeEnabled();
  await expect.poll(() => video.evaluate((element: HTMLVideoElement, target) =>
    !element.seeking && element.paused && Math.abs(element.currentTime * 1000 - target) <= 120,
  third.startMs)).toBe(true);
  const bResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname === `/api/v1/samples/${second.id}` &&
    response.request().method() === "GET");
  releaseB();
  await bResponse;
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(list(page).nth(2)).toHaveAttribute("aria-current", "true");
  await expect(start).toHaveValue(String(third.startMs));
  await expect(end).toHaveValue(String(third.endMs));
  await expect.poll(() => video.evaluate((element: HTMLVideoElement, target) =>
    !element.seeking && element.paused && Math.abs(element.currentTime * 1000 - target) <= 120,
  third.startMs)).toBe(true);
  await expect(page.locator("video")).toHaveCount(1);
  expect(await owner?.evaluate((element) => document.querySelector("video") === element)).toBe(true);
  expect(await video.getAttribute("src")).toBe(sourceSrc);
  expect(writes).toEqual([]);
  expect(await snapshotReviewState(id)).toEqual(baseline);
  await owner?.dispose();
});

test("review selected-start seek: same-id reload keeps the current inspection position", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const first = samples.find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  const persisted = await server.api(`/samples/${first.id}`, json("PATCH", {
    expectedVersion: first.version, startMs: 1000, endMs: 3000,
  }));
  await openEditor(page, id);
  const video = page.locator("video");
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(video).toHaveCount(1);
  await expect(start).toHaveValue("1000");
  await expect(start).toBeEnabled();
  await expect.poll(() => video.evaluate((element: HTMLVideoElement, target) =>
    element.readyState >= 1 && !element.seeking && element.paused &&
    Math.abs(element.currentTime * 1000 - target) <= 120, 1000)).toBe(true);
  const owner = await video.elementHandle();
  await video.evaluate((element: HTMLVideoElement) => { element.currentTime = 5; });
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
    !element.seeking && element.paused && Math.abs(element.currentTime * 1000 - 5000) <= 120)).toBe(true);
  const changed = await server.api(`/samples/${first.id}`, json("PATCH", {
    expectedVersion: persisted.version, note: "external refresh",
  }));
  expect(changed).toMatchObject({ version: persisted.version + 1, startMs: 1000, endMs: 3000 });
  const baseline = await snapshotReviewState(id);
  await page.locator(".review-sample-actions").first().click();
  await page.getByRole("menuitem", { name: "Mark reviewed" }).click();
  const reload = page.getByRole("alert").getByRole("button", { name: "Reload", exact: true });
  await expect(reload).toBeVisible();
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
    !element.seeking && element.paused && Math.abs(element.currentTime * 1000 - 5000) <= 120)).toBe(true);
  const writes = trackApiWrites(page);
  const refresh = page.waitForResponse((response) =>
    new URL(response.url()).pathname === `/api/v1/samples/${first.id}` &&
    response.request().method() === "GET");
  await reload.click();
  await refresh;
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(reload).toHaveCount(0);
  await expect(start).toBeEnabled();
  await expect(start).toHaveValue("1000");
  await expect(end).toHaveValue("3000");
  await expect(list(page).first()).toHaveAttribute("aria-current", "true");
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) =>
    !element.seeking && element.paused && Math.abs(element.currentTime * 1000 - 5000) <= 120)).toBe(true);
  await expect(page.locator("video")).toHaveCount(1);
  expect(await owner?.evaluate((element) => document.querySelector("video") === element)).toBe(true);
  expect(writes, "same-id reload must only read the refreshed detail").toEqual([]);
  expect(await snapshotReviewState(id)).toEqual(baseline);
  await owner?.dispose();
});

async function approveFirst(page: Page, id: string) {
  await openEditor(page, id);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const first = samples.find((sample: any) => sample.startMs === 0);
  await expect(page.getByLabel("End (ms)", { exact: true })).toHaveValue(String(first.endMs));
  await button(page, "Approve & Next").click();
  const read = () => server.api(`/samples/${first.id}`);
  await expect.poll(async () => (await read()).state).toBe("reviewed");
  expect((await read()).processingState).not.toBe("ready");
  return { first, read };
}

test("explicit API processing followed by browser export, validation and Explorer snapshot previews", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { first, read } = await approveFirst(page, id);
  // The full dataset export still includes landmarks, independently of the video-only review action.
  expect(await server.post(`/sessions/${id}/process`, { scope: "approved" })).toMatchObject({ queued: 1, sampleIds: [first.id] });
  await expect.poll(async () => (await read()).processingState, { timeout: 30_000 }).toBe("ready");
  await visit(page, "exports");
  await page.getByLabel("Dataset name").fill("Synthetic QA export");
  await page.getByLabel("Export format").selectOption("both");
  await button(page, /Create/).click();
  await expect.poll(async () => {
    const { exports } = await server.api("/exports");
    return exports.find((entry: any) => entry.name === "Synthetic QA export")?.state;
  }).toBe("succeeded");
  const entry = (await server.api("/exports")).exports.find((item: any) => item.name === "Synthetic QA export");
  expect(entry.sampleCount).toBe(1);
  const manifest = await server.api(`/exports/${entry.id}/manifest`);
  expect(manifest.clips).toHaveLength(1);
  expect(manifest.clips[0]).toMatchObject({ sampleId: first.id, annotationVersion: (await read()).version });
  const validated = page.waitForResponse((r) => r.url().endsWith(`/exports/${entry.id}/validate`));
  await button(page, "Validate").click();
  expect(await (await validated).json()).toMatchObject({ valid: true });
  await visit(page, "explorer");
  await page.getByRole("navigation", { name: "Dataset category" }).getByRole("button", { name: "Exports", exact: true }).click();
  const files = page.getByRole("table", { name: "Dataset files" });
  await files.getByRole("button", { name: /Synthetic QA export/ }).click();
  const selected = page.getByRole("region", { name: "Selected item" });
  const clip = selected.getByRole("button", { name: /\.mp4/ }).first();
  await clip.click();
  await expect.poll(() => selected.locator("video").evaluate((el: HTMLVideoElement) => el.videoWidth)).toBeGreaterThan(0);
  await capture(page, "export-video");
  await selected.getByRole("button", { name: /\.jsonl/ }).first().click();
  const landmark = selected.getByRole("link", { name: "Landmark preview" });
  await expect(landmark).toBeVisible();
  const href = await landmark.getAttribute("href");
  if (!href) throw new Error("Missing landmark preview URL");
  const url = new URL(href, server.address);
  expect(url.origin).toBe(server.address);
  const preview = await page.request.get(url.href);
  expect(preview.ok()).toBe(true);
  expect(await preview.text()).toContain("sourceTMs");
  await capture(page, "export-landmarks");
});

test("Explorer loading and failed request states", async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/v1/explorer?*", async (route) => {
    await gate;
    await route.fulfill({ status: 503, json: { error: { message: "Synthetic inventory unavailable" } } });
  });
  try {
    await visit(page, "explorer");
    await expect(page.getByText(/Loading/).last()).toBeVisible();
    await capture(page, "explorer-loading");
  } finally {
    release();
  }
  await expect(button(page, "Retry")).toBeVisible();
  await capture(page, "explorer-error");
});

test("recording page reload keeps acknowledged synthetic chunks and exposes recovery", async ({ page }) => {
  const id = await openFakeCamera(page);
  await button(page, /Start/).click();
  const timeline = () => server.api(`/sessions/${id}/timeline`);
  await expect.poll(async () => (await timeline()).chunks.length).toBeGreaterThan(0);
  const before = (await timeline()).chunks[0];
  await page.reload();
  await expect(page.getByRole("heading", { name: /Welcome/ })).toBeVisible();
  expect((await timeline()).chunks[0]).toEqual(before);
  await server.post(`/sessions/${id}/finish`);
  await expect.poll(async () => (await server.api(`/sessions/${id}`)).state).toBe("completed");
});

test("repeated editor session switching and sample selection collect Chromium heap observations", async ({ page, context }) => {
  const ids = [
    await reviewFixture(server, box.dir, importId),
    await reviewFixture(server, box.dir, importId, "second-session.webm"),
  ];
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");
  const observations = [];
  for (let i = 0; i < 12; i++) {
    const started = performance.now();
    const id = ids[i % 2]!;
    await openEditor(page, id);
    await expect.poll(() => page.locator("video").evaluate((video: HTMLVideoElement) => video.readyState)).toBeGreaterThan(0);
    const switchMs = performance.now() - started;
    const mark = performance.now();
    await list(page).nth(1).click();
    await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue("4500");
    const sampleMs = performance.now() - mark;
    const { metrics } = await cdp.send("Performance.getMetrics");
    observations.push({ switchMs, sampleMs, jsHeapUsedBytes: metrics.find((entry) => entry.name === "JSHeapUsedSize")?.value });
  }
  expect(observations.every((sample) => (sample.jsHeapUsedBytes ?? 0) > 0)).toBe(true);
  await Bun.write(join(artifacts, "chromium-heap.json"), JSON.stringify(observations, null, 2));
});

const allViewports = [[1024, 768], [1280, 800], [1440, 900], [1512, 982], [900, 900], [480, 844]] as const;

test("migrated admin screens keep layout, navigation and focus at every viewport", async ({ page }) => {
  const screens = [
    ["collect", "New volunteer"],
    ["vocabulary", "Import vocabulary files"],
    ["recordings", "All recordings"],
    ["explorer", "Dataset"],
    ["exports", "Exports"],
    ["settings", "Storage volumes"],
  ] as const;
  for (const [width, height] of allViewports) {
    await page.setViewportSize({ width, height });
    for (const [route, marker] of screens) {
      await visit(page, route);
      await expect(page.getByRole("heading", { name: marker, exact: true })).toBeVisible();
      if (route === "settings") {
        const path = page.locator(".settings-path").first();
        if (await path.count()) await path.locator("summary").click();
      }
      const overflow = await page.evaluate(() => {
        const doc = document.scrollingElement!;
        return doc.scrollWidth - doc.clientWidth;
      });
      expect(overflow, `${route} at ${width}`).toBeLessThanOrEqual(1);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await visit(page, "collect");
  await expect(page.getByRole("heading", { name: "Collect", exact: true })).toBeVisible();
  await page.getByRole("heading", { name: "Collect", exact: true }).click();
  await page.keyboard.press("Tab");
  const focused = await page.evaluate(() => {
    const element = document.activeElement as HTMLElement | null;
    return {
      tag: element?.tagName ?? null,
      label: element?.getAttribute("aria-label") ?? element?.className ?? "",
      focusVisible: element?.matches(":focus-visible") ?? false,
    };
  });
  expect(focused.tag).not.toBe("BODY");
  expect(focused.focusVisible, JSON.stringify(focused)).toBe(true);
});

test("sidebar collapse persists and the narrow navigation drawer dismisses accessibly", async ({ page }) => {
  await visit(page, "recordings");
  const collapse = page.getByRole("button", { name: "Collapse navigation" });
  await collapse.click();
  await expect(page.getByRole("button", { name: "Expand navigation" })).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("button", { name: "Dataset" })).toHaveAttribute("title", "Dataset");
  expect(await page.evaluate(() => localStorage.getItem("nsl-sidebar-collapsed"))).toBe("true");

  await page.setViewportSize({ width: 480, height: 844 });
  const header = page.getByRole("banner");
  const open = header.getByRole("button", { name: "Open navigation" });
  await open.click();
  await expect(header.getByRole("button", { name: "Close navigation" })).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(header.getByRole("button", { name: "Open navigation" })).toHaveAttribute("aria-expanded", "false");
  await header.getByRole("button", { name: "Open navigation" }).click();
  await page.locator(".drawer-scrim").click();
  await expect(header.getByRole("button", { name: "Open navigation" })).toHaveAttribute("aria-expanded", "false");
  expect(await page.evaluate(() => document.scrollingElement!.scrollWidth - document.scrollingElement!.clientWidth)).toBeLessThanOrEqual(1);
});

test("finalize confirmation is an accessible dialog and cancel keeps the session untouched", async ({ page }) => {
  const session = await startRecording(server, importId);
  await visit(page, "recordings");
  await expect(page.getByRole("heading", { name: "In progress", exact: true })).toBeVisible();
  await button(page, "Finalize").first().click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Finalize this session?" })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  expect((await server.api(`/sessions/${session.id}`)).state).toBe("recording");
});

test("Settings reports the running frontend and backend build identifiers", async ({ page }) => {
  const servedAssets = new Set<string>();
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.ok() && url.origin === server.address && url.pathname.startsWith("/assets/")) {
      servedAssets.add(url.pathname.slice(1));
    }
  });
  await visit(page, "settings");
  await expect(page.getByTestId("build-frontend")).toContainText(/Frontend [0-9a-z]+/);
  await expect(page.getByTestId("build-backend")).toContainText(/Backend [0-9a-z]+/);
  await expect(page.getByTestId("build-served-ui")).toContainText(/Served UI assets\/index-/);
  // Both identifiers come from the same build in the acceptance environment.
  await expect(page.getByTestId("build-mismatch")).toHaveCount(0);
  const pathDetails = page.locator(".settings-path").first();
  await expect(pathDetails.locator("summary")).toHaveText("Path");
  await expect(pathDetails.locator("code")).toBeHidden();
  await pathDetails.locator("summary").click();
  await expect(pathDetails.locator("code")).toBeVisible();
  await expect(pathDetails.getByRole("button", { name: "Copy path" })).toBeVisible();
  const meta = await page.locator('meta[name="nsl-build"]').getAttribute("content");
  expect(meta).toMatch(/^[0-9a-f]{7,}$/);
  const health = await server.api("/health");
  expect(health.commit).toBe(meta);
  expect([...servedAssets]).toEqual(expect.arrayContaining([health.web.main, health.web.css]));
});

test("switching review sessions removes the previous session's editable intervals", async ({ page }) => {
  const first = await reviewFixture(server, box.dir, importId);
  const second = await reviewFixture(server, box.dir, importId, "second-review.webm");
  await openEditor(page, first);
  await expect(button(page, "Approve & Next")).toBeEnabled();
  let release: () => void = () => {};
  const hold = new Promise<void>((resolve) => { release = resolve; });
  await page.route((url) => url.pathname.endsWith("/samples") && url.searchParams.get("sessionId") === second, async (route) => {
    await hold;
    await route.continue();
  });
  try {
    await page.evaluate((id) => { location.hash = `#/review/${id}`; }, second);
    await expect(page.locator(`video[src="/api/v1/sessions/${first}/source"]`)).toHaveCount(0);
    await expect(list(page)).toHaveCount(0);
    await expect(button(page, "Approve & Next").filter({ visible: true }).and(page.locator(":enabled"))).toHaveCount(0);
  } finally {
    release();
  }
  await expect(page.locator("video")).toHaveAttribute("src", `/api/v1/sessions/${second}/source`);
  await expect(list(page)).toHaveCount(4);
  await expect(button(page, "Approve & Next")).toBeEnabled();
});
