import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { artifacts, csv, json, longNepali, recorderReviewFixture, reviewFixture, sandbox, startRecording, vocabulary, type Server } from "./fixture";
import { findBin, toolEnv } from "../lib/tools";

let box: Awaited<ReturnType<typeof sandbox>>;
let server: Server;
let importId: string;

test.beforeEach(async ({ page }) => {
  box = await sandbox();
  server = await box.start();
  importId = await vocabulary(server);
  await page.route((url) => url.origin !== server.address, (route) => route.abort());
});

test.afterEach(async ({ context }) => {
  try {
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

test("landmark toggle on the fake camera does not replace the stream or advance recording", async ({ page }) => {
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
  await start.fill(String(endBeforeInvalidDraft + 1));
  await expect.poll(async () => {
    const geometry = await labelSegments.evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("style")));
    return geometry.every((style, index) => style === geometryPersisted[index]);
  }).toBe(true);
  await expect(start).toHaveValue(String(endBeforeInvalidDraft + 1));
  // The invalid draft remains editable, but overview geometry reverts to the
  // last persisted interval and neighboring blocks never move.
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
