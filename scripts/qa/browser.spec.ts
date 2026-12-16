import { expect, test, type Page, type Worker } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { artifacts, csv, initialRenderFixture, json, longNepali, recorderReviewFixture, reviewFixture, sandbox, startRecording, vocabulary, type Server } from "./fixture";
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
  expect(await server.api(`/samples/${samples[0].id}`)).toMatchObject({
    version: samples[0].version, state: "proposed",
  });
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
  await expect(start).toHaveValue(String(startMs));
  await expect(end).toHaveValue(String(endMs));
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
    ["collect", "New volunteer"], ["vocabulary", "Import vocabulary"], ["recordings", "History"],
    ["explorer", "Explorer"], ["exports", "Dataset export"], ["settings", "Storage volumes"],
  ]) {
    await visit(page, route);
    await expect(page.getByRole("heading", { name: marker, exact: true })).toBeVisible();
    if (route === "collect") await page.keyboard.press("Tab");
    if (route === "vocabulary") {
      await page.getByLabel("Vocabulary file").setInputFiles({
        name: "viewport-vocabulary.csv", mimeType: "text/csv", buffer: Buffer.from(csv),
      });
      await button(page, "Import").click();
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
      const { samples } = await server.api(`/samples?sessionId=${id}`);
      const sample = samples.find((item: any) => item.labelOrdinal === next.labelOrdinal &&
        item.repetitionIndex === next.repetitionIndex);
      expect(sample.attemptStartMs).toBe(0);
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

test("Review navigation opens a session queue with split progress and keeps deep links", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await visit(page, "recordings");
  await page.getByRole("navigation", { name: "Primary" }).getByRole("button", { name: "Review", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Review", exact: true })).toBeVisible();
  const table = page.getByRole("table", { name: "Sessions ready for review" });
  await expect(table.getByRole("row")).toHaveCount(2);
  await expect(table.getByRole("columnheader", { name: "Positive signs" })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "Negative samples" })).toBeVisible();
  await expect(table.getByRole("group", { name: /Positive signs reviewed 0 of 4/ })).toBeVisible();
  await expect(table.getByRole("group", { name: /Negative samples reviewed 0 of/ })).toBeVisible();
  await table.getByRole("button", { name: /review for NSL/ }).click();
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
  await start.fill("700");
  await end.fill(String(second.startMs + 100));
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
  const samplePath = `/samples/${first.id}`;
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
  expect(saved).toMatchObject({ state: "proposed", startMs: 750, endMs: 3550, version: first.version + 2 });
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

test("MVP review: the range seeks on release without saving and its controls remain reachable", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const before = (await server.api(`/samples?sessionId=${id}`)).samples
    .find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 1);
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await expect(start).toHaveValue(String(before.startMs));
  const labelSegments = page.locator(".review-overview-segment[data-kind='label']");
  const geometryPersisted = await labelSegments.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("style")));
  const activeIndex = await labelSegments.evaluateAll((elements) =>
    elements.findIndex((element) => element.getAttribute("aria-current") === "true"));
  expect(activeIndex).toBeGreaterThanOrEqual(0);
  for (const [field, name, delta] of [[start, "Selection start", 18], [end, "Selection end", -18]] as const) {
    const bounds = await page.getByRole("slider", { name, exact: true }).boundingBox();
    if (!bounds) throw new Error(`${name} handle is not visible`);
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    const initial = Number(await field.inputValue());
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + delta, y, { steps: 4 });
    await page.mouse.up();
    const target = Number(await field.inputValue());
    expect(Math.sign(target - initial)).toBe(Math.sign(delta));
    await expect.poll(() => page.locator("video").evaluate((element: HTMLVideoElement, ms) =>
      !element.seeking && Math.abs(element.currentTime * 1000 - ms) < 120, target)).toBe(true);
  }
  const geometryLive = await labelSegments.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("style")));
  expect(geometryLive[activeIndex]).not.toBe(geometryPersisted[activeIndex]);
  expect(geometryLive.filter((_, index) => index !== activeIndex)).toEqual(
    geometryPersisted.filter((_, index) => index !== activeIndex),
  );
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
  // The invalid raw field remains editable; the overview retains the latest
  // valid range edit and neighboring segments never move.
  expect(await server.api(`/samples/${before.id}`)).toMatchObject({
    version: before.version, startMs: before.startMs, endMs: before.endMs, state: "proposed",
  });
  await start.fill(String(before.startMs));
  await end.fill(String(before.endMs));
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
  const samplePath = `/samples/${first.id}`;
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
  await start.fill("720");
  await end.fill("3520");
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
    await start.fill("1400");
    await end.fill("1000");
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

    // A real range-slider edit is independently remembered before invalid input.
    await start.fill("600");
    await end.fill("1800");
    const slider = page.getByRole("slider", { name: "Selection start", exact: true });
    await slider.focus();
    await slider.press("ArrowRight");
    const rangeStart = Number(await start.inputValue());
    expect(rangeStart).toBeGreaterThan(600);
    expect(rangeStart).toBeLessThan(1800);
    const rangeDuration = 1800 - rangeStart;
    await expect(duration).toContainText(`Selection 0:${String(Math.floor(rangeDuration / 1000)).padStart(2, "0")}.${String(rangeDuration % 1000).padStart(3, "0")}`);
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
  expect(writes, "unsaved valid/invalid interval input and playback issue no API writes").toEqual([]);
  expect(await snapshotReviewState(id), "unsaved interval edits create no revisions or jobs").toEqual(baseline);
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
    expect(writes).toEqual([]);
    expect(await snapshotReviewState(id)).toEqual(baseline);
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
  expect(writes, "typing interval fields must not issue API writes").toEqual([]);
  expect(await snapshotReviewState(id), "typing interval fields must create no revisions or jobs").toEqual(baseline);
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
    ["vocabulary", "Import vocabulary"],
    ["recordings", "History"],
    ["explorer", "Explorer"],
    ["exports", "Dataset export"],
    ["settings", "Storage volumes"],
  ] as const;
  for (const [width, height] of allViewports) {
    await page.setViewportSize({ width, height });
    for (const [route, marker] of screens) {
      await visit(page, route);
      await expect(page.getByRole("heading", { name: marker, exact: true })).toBeVisible();
      const overflow = await page.evaluate(() => {
        const doc = document.scrollingElement!;
        return doc.scrollWidth - doc.clientWidth;
      });
      expect(overflow, `${route} at ${width}`).toBeLessThanOrEqual(1);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await visit(page, "collect");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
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
