import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { artifacts, csv, json, longNepali, reviewFixture, sandbox, startRecording, vocabulary, type Server } from "./fixture";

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
// Only the row-title button activates a sample; flag buttons also live in the list.
const list = (page: Page) => page.getByRole("list", { name: "Samples" }).locator("button.editor-item");

async function visit(page: Page, route: string) {
  await page.goto(`${server.address}/#/${route}`);
}

async function openEditor(page: Page, id: string) {
  await visit(page, `review/${id}`);
  await page.getByLabel("Filter by sample type").selectOption("positive");
  await expect(list(page)).toHaveCount(4);
}

async function openMarkerInterval(page: Page) {
  const identityPath = test.info().outputPath("served-identity.json");
  await Bun.write(identityPath, JSON.stringify(await server.api("/health"), null, 2));
  await test.info().attach("served-identity", { path: identityPath, contentType: "application/json" });
  const id = await reviewFixture(server, box.dir, importId, "marker.webm", true, { visualMarker: true });
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const second = samples.find((sample: any) => sample.labelOrdinal === 1 && sample.repetitionIndex === 2);
  const target = await server.api(`/samples/${second.id}`, json("PATCH", {
    expectedVersion: second.version, startMs: 4500, endMs: 7800,
  }));
  await openEditor(page, id);
  await list(page).nth(1).click();
  await button(page, "Trim").click();
  await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue("4500");
  await expect(page.getByLabel("End (ms)", { exact: true })).toHaveValue("7800");
  await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) =>
    !v.seeking && Math.abs(v.currentTime - 4.5) < 0.034)).toBe(true);
  return { id, target, read: () => server.api(`/samples/${target.id}`) };
}

async function presentedFrameProbe(page: Page) {
  return page.locator("video").evaluateHandle((video: HTMLVideoElement) => {
    const frames: Array<{ at: number; mediaMs: number; pixel: number[]; phase: string; paused: boolean; seeking: boolean }> = [];
    const events: Array<{ at: number; type: string; mediaMs: number; phase: string }> = [];
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    let phase = "initial";
    let token = 0;
    const callback: VideoFrameRequestCallback = (now, metadata) => {
      ctx.drawImage(video, 20, 20, 1, 1, 0, 0, 1, 1);
      if (frames.length < 1800) frames.push({
        at: now, mediaMs: metadata.mediaTime * 1000, phase, paused: video.paused, seeking: video.seeking,
        pixel: [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3),
      });
      token = video.requestVideoFrameCallback(callback);
    };
    const listener = (event: Event) => {
      if (events.length < 300) events.push({ at: performance.now(), type: event.type, mediaMs: video.currentTime * 1000, phase });
    };
    const names = ["play", "playing", "pause", "seeking", "seeked", "waiting", "stalled", "error"];
    names.forEach(name => video.addEventListener(name, listener));
    token = video.requestVideoFrameCallback(callback);
    return {
      mark: (next: string) => { phase = next; },
      read: () => ({ frames, events, sameNode: document.querySelector("video") === video }),
      stop: () => {
        video.cancelVideoFrameCallback(token);
        names.forEach(name => video.removeEventListener(name, listener));
        return { frames, events, sameNode: document.querySelector("video") === video };
      },
    };
  });
}

test("marker playback: opt-in local diagnostics capture native playback without creating revisions", async ({ page }) => {
  const { id, target, read } = await openMarkerInterval(page);
  const exporter = button(page, "Export diagnostics");
  await expect(exporter).toHaveCount(0);
  await page.goto(`${server.address}/?diag=playback#/review/${id}`);
  await page.getByLabel("Filter by sample type").selectOption("positive");
  await list(page).nth(1).click();
  await expect(exporter).toBeVisible();
  await expect(button(page, "Play")).toBeEnabled();
  await button(page, "⟵ Start").click();
  await expect.poll(() => page.locator("video").evaluate((video: HTMLVideoElement) =>
    !video.seeking && Math.abs(video.currentTime - 4.5) < 0.034)).toBe(true);
  await button(page, "Play").click();
  await expect.poll(() => page.locator("video").evaluate((video: HTMLVideoElement) =>
    !video.paused && video.currentTime > 4.8)).toBe(true);
  await button(page, "Pause").click();

  const downloadPromise = page.waitForEvent("download");
  await exporter.click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("nsl-playback-diagnostics.json");
  const text = await Bun.file(await download.path()).text();
  const trace = JSON.parse(text);
  const health = await server.api("/health");
  expect(trace).toMatchObject({
    schema: "nsl.playback-diagnostic.v1",
    frameClock: "rvfc",
    build: {
      frontend: { commit: await page.locator('meta[name="nsl-build"]').getAttribute("content") },
      backend: { commit: health.commit },
      servedUi: { main: health.web.main },
    },
  });
  expect(trace.events).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "seek", event: "queued", targetMs: 4500 }),
    expect.objectContaining({ kind: "media", event: "playing", paused: false }),
  ]));
  expect(trace.presentedMs).toBeGreaterThan(4500);
  expect(trace.presentedAtMs).toBeGreaterThanOrEqual(0);
  expect(trace.presentedAtMs).toBeLessThanOrEqual(trace.events.at(-1).atMs);
  expect(trace.events.length).toBeLessThanOrEqual(trace.limit);
  for (const privateValue of [id, target.id, server.address, "/api/v1/"]) {
    expect(text).not.toContain(privateValue);
  }
  expect(await read()).toMatchObject({ version: target.version, startMs: 4500, endMs: 7800 });
});

test("marker playback: exact 3.3 to 2.2 second LEFT trim, outside scrub and Play present advancing frames", async ({ page }, testInfo) => {
  const { id, target, read } = await openMarkerInterval(page);
  const probe = await presentedFrameProbe(page);
  try {
    // Astra order: native Play with Loop on, decoded advancement, Pause, LEFT trim.
    // A native pause may land between decoded frame timestamps; do not round it
    // into an expected frame or require it to equal the interval start.
    const beforePlayback = await read();
    await expect(page.getByRole("checkbox", { name: "Loop", exact: true })).toBeChecked();
    await probe.evaluate(p => p.mark("initial-play"));
    await button(page, "Play").click();
    await expect.poll(async () => (await probe.evaluate(p => p.read())).frames
      .filter(f => f.phase === "initial-play" && !f.paused && !f.seeking).length).toBeGreaterThan(30);
    await button(page, "Pause").click();
    await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.paused && !v.seeking)).toBe(true);
    const initialFrames = (await probe.evaluate(p => p.read())).frames
      .filter(f => f.phase === "initial-play" && !f.paused && !f.seeking);
    expect(Math.max(...initialFrames.map(f => f.mediaMs)) - Math.min(...initialFrames.map(f => f.mediaMs))).toBeGreaterThan(750);
    expect(await read()).toEqual(beforePlayback);
    await probe.evaluate(p => p.mark("initial-paused"));
    // Keyboard on the actual timeline handle gives an exact 1.1 s LEFT trim:
    // Shift+Right = 500 ms; Right = 50 ms (not an inspector-only PATCH).
    const handle = page.locator(".tl-handle-start");
    await handle.focus();
    for (const [key, startMs] of [["Shift+ArrowRight", 5000], ["Shift+ArrowRight", 5500], ["ArrowRight", 5550], ["ArrowRight", 5600]] as const) {
      await handle.press(key);
      await expect.poll(read).toMatchObject({ startMs, endMs: 7800 });
      await expect(page.getByLabel("Draft interval feedback")).toBeHidden();
      await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue(String(startMs));
      await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement, ms: number) =>
        !v.seeking && Math.abs(v.currentTime * 1000 - ms) < 34, startMs)).toBe(true);
    }
    expect((await read()).endMs - (await read()).startMs).toBe(2200);
    await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
    await probe.evaluate(p => p.mark("trimmed-play"));
    await button(page, "Play").click();
    await expect.poll(async () => (await probe.evaluate(p => p.read())).frames.filter(f => f.phase === "trimmed-play").length).toBeGreaterThan(40);
    await expect.poll(async () => new Set((await probe.evaluate(p => p.read())).frames
      .filter(f => f.phase === "trimmed-play" && !f.paused && !f.seeking)
      .map(f => f.pixel.indexOf(Math.max(...f.pixel)))).size).toBe(3);
    await button(page, "Pause").click();
    const ruler = page.getByRole("slider", { name: "Seek ruler" });
    await button(page, "Fit").click();
    const rect = (await ruler.boundingBox())!;
    await page.mouse.click(rect.x + rect.width * 0.5, rect.y + rect.height / 2);
    await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) =>
      v.paused && !v.seeking && Math.abs(v.currentTime - 12) < 0.1)).toBe(true);
    await probe.evaluate(p => p.mark("outside-play"));
    await button(page, "Play").click();
    await expect.poll(async () => (await probe.evaluate(p => p.read())).frames.filter(f => f.phase === "outside-play").length).toBeGreaterThan(75);
    await button(page, "Pause").click();
    const result = await probe.evaluate(p => p.read());
    expect(result.sameNode).toBe(true);
    for (const phase of ["trimmed-play", "outside-play"]) {
      const frames = result.frames.filter(f => f.phase === phase && !f.paused && !f.seeking);
      expect(Math.max(...frames.map(f => f.mediaMs)) - Math.min(...frames.map(f => f.mediaMs))).toBeGreaterThan(1000);
      expect(frames.at(-1)!.at - frames[0].at).toBeGreaterThan(1000);
      expect(frames.every(f => f.mediaMs >= 5600 - 34 && f.mediaMs < 7800 + 34)).toBe(true);
      // Marker is blue at 5.6 s, then red at 6 s and green at 7 s.
      expect(new Set(frames.map(f => f.pixel.indexOf(Math.max(...f.pixel)))).size).toBe(3);
    }
    expect(result.events.filter(e => e.type === "stalled" || e.type === "error")).toEqual([]);
    expect(await versionsOf(target.id)).toBe(target.versions.length + 4);
    expect((await read()).sessionId).toBe(id);
  } finally {
    const trace = await probe.evaluate(p => p.stop());
    const path = testInfo.outputPath("marker-native-frame-trace.json");
    await Bun.write(path, JSON.stringify(trace, null, 2));
    await testInfo.attach("marker-native-frame-trace", { path, contentType: "application/json" });
    await probe.dispose();
  }
});

for (const failure of ["cancelled", "rejected"] as const) {
  test(`marker playback: ${failure} LEFT trim restores the pregesture decoded frame without a revision`, async ({ page }, testInfo) => {
    const { target, read } = await openMarkerInterval(page);
    const before = await read();
    await button(page, "⟵ Start").click();
    await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) =>
      v.paused && !v.seeking && Math.abs(v.currentTime - 4.5) < 0.034)).toBe(true);
    if (failure === "rejected") {
      await page.route(`**/api/v1/samples/${target.id}`, route => route.request().method() === "PATCH"
        ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: { code: "conflict", message: "Synthetic rejected edit" } }) })
        : route.continue());
    }
    const probe = await presentedFrameProbe(page);
    try {
      const handle = (await page.locator(".tl-handle-start").boundingBox())!;
      await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
      await page.mouse.down();
      await probe.evaluate(p => p.mark("preview"));
      await page.mouse.move(handle.x + handle.width / 2 + 35, handle.y + handle.height / 2, { steps: 5 });
      await page.mouse.move(handle.x + handle.width / 2 + 60, handle.y + handle.height / 2, { steps: 5 });
      await expect.poll(async () => (await probe.evaluate(p => p.read())).frames
        .filter(f => f.phase === "preview" && !f.seeking && f.mediaMs > 4700).length).toBeGreaterThan(0);
      await probe.evaluate(p => p.mark("restored"));
      if (failure === "cancelled") await page.keyboard.press("Escape");
      await page.mouse.up();
      await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue("4500");
      await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => ({
        paused: v.paused, seeking: v.seeking, restored: Math.abs(v.currentTime - 4.5) < 0.034,
      }))).toEqual({ paused: true, seeking: false, restored: true });
      if (failure === "rejected") await expect(page.getByRole("alert")).toContainText("Synthetic rejected edit");
      // A restored currentTime is not enough: a decoded frame for the restored
      // source position must actually be presented while paused.
      await expect.poll(async () => (await probe.evaluate(p => p.read())).frames
        .filter(f => f.phase === "restored" && f.paused && !f.seeking &&
          Math.abs(f.mediaMs - 4500) < 34).length).toBeGreaterThan(0);
      await expect(page.getByText(/Inspecting source/)).toHaveCount(0);
      expect(await read()).toEqual(before);
    } finally {
      const trace = await probe.evaluate(p => p.stop());
      const path = testInfo.outputPath(`${failure}-restored-frame-trace.json`);
      await Bun.write(path, JSON.stringify(trace, null, 2));
      await testInfo.attach(`${failure}-restored-frame-trace`, { path, contentType: "application/json" });
      await probe.dispose();
    }
  });
}

test("marker playback: shortening End immediately after requesting End returns to the new scope", async ({ page }) => {
  const { read } = await openMarkerInterval(page);
  await expect(page.getByRole("checkbox", { name: "Loop", exact: true })).toBeChecked();
  await button(page, "Play").click();
  await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true);
  // Request an end-adjacent seek, then move the effective end behind it.
  await button(page, "End ⟶").click();
  const end = page.getByLabel("End (ms)", { exact: true });
  await end.fill("6000");
  await end.press("Tab");
  await expect.poll(read).toMatchObject({ startMs: 4500, endMs: 6000 });
  await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => ({
    paused: v.paused, seeking: v.seeking, inScope: v.currentTime * 1000 >= 4500 - 34 && v.currentTime * 1000 <= 6000 + 34,
  }))).toEqual({ paused: false, seeking: false, inScope: true });
  const probe = await presentedFrameProbe(page);
  try {
    await expect.poll(async () => {
      const { frames } = await probe.evaluate(p => p.read());
      let runStart: number | null = null;
      let previous: number | null = null;
      for (const { mediaMs, paused, seeking } of frames) {
        if (paused || seeking || mediaMs < 4500 - 34 || mediaMs > 6000 + 34) {
          runStart = previous = null;
          continue;
        }
        // Loop returns and isolated jumps do not prove forward playback.
        if (previous === null || mediaMs < previous || mediaMs - previous > 150) runStart = mediaMs;
        previous = mediaMs;
        if (runStart !== null && mediaMs - runStart > 150) return true;
      }
      return false;
    }).toBe(true);
  } finally {
    await probe.evaluate(p => p.stop());
    await probe.dispose();
  }
  await expect(page.getByLabel("Playback position", { exact: true })).toContainText("interval 00:00:01.5");
  await button(page, "Pause").click();
});

test("marker playback: a delayed rejected trim on A cannot rewind B's preview", async ({ page }) => {
  const { id, target } = await openMarkerInterval(page);
  const beforeSamples = await server.api(`/samples?sessionId=${id}`);
  await button(page, "⟵ Start").click();
  await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) =>
    v.paused && !v.seeking && Math.abs(v.currentTime - 4.5) < 0.034)).toBe(true);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const requestStarted = new Promise<void>(resolve => { started = resolve; });
  await page.route(`**/api/v1/samples/${target.id}`, async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    started();
    await gate;
    await route.fulfill({ status: 409, contentType: "application/json",
      body: JSON.stringify({ error: { code: "conflict", message: "Synthetic delayed rejection" } }) });
  });
  try {
    const handle = (await page.locator(".tl-handle-start").boundingBox())!;
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 + 60, handle.y + handle.height / 2, { steps: 6 });
    await page.mouse.up();
    await requestStarted;
    // The A save is still in flight. Select a different sample and settle it.
    await list(page).nth(2).click();
    const bStart = Number(await page.getByLabel("Start (ms)", { exact: true }).inputValue());
    expect(bStart).not.toBe(4500);
    await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement, start: number) =>
      v.paused && !v.seeking && Math.abs(v.currentTime * 1000 - start) < 34, bStart)).toBe(true);
    await expect(page.getByRole("slider", { name: "Playhead" })).toHaveAttribute("aria-valuenow", String(bStart));
    release();
    await expect(page.getByRole("alert")).toContainText("Synthetic delayed rejection");
    // A's failed completion must not restore A's old source position over B.
    await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement, start: number) =>
      v.paused && !v.seeking && Math.abs(v.currentTime * 1000 - start) < 34, bStart)).toBe(true);
    await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue(String(bStart));
    await expect(page.getByRole("slider", { name: "Playhead" })).toHaveAttribute("aria-valuenow", String(bStart));
    const afterSamples = await server.api(`/samples?sessionId=${id}`);
    expect(afterSamples.samples.map((s: any) => [s.id, s.version]))
      .toEqual(beforeSamples.samples.map((s: any) => [s.id, s.version]));
  } finally {
    release();
    await page.unroute(`**/api/v1/samples/${target.id}`);
  }
});

test("marker playback: shortening End during playback keeps the clock advancing inside the new interval", async ({ page }) => {
  const { read } = await openMarkerInterval(page);
  await expect(page.getByRole("checkbox", { name: "Loop", exact: true })).toBeChecked();
  await button(page, "Play").click();
  await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => !v.paused)).toBe(true);
  const fields = page.getByLabel("End (ms)", { exact: true });
  await fields.fill("6000");
  await fields.press("Tab");
  await expect.poll(read).toMatchObject({ startMs: 4500, endMs: 6000 });
  // Loop is on, so the shortened end returns to the effective start and keeps
  // presenting frames rather than freezing the clock outside the interval.
  await button(page, "Fit").click();
  const clock = page.getByLabel("Playback position", { exact: true });
  const sample = async () => page.locator("video").evaluate((v: HTMLVideoElement) => ({
    paused: v.paused, seeking: v.seeking, ms: v.currentTime * 1000,
  }));
  await expect.poll(async () => {
    const s = await sample();
    return !s.seeking && !s.paused && s.ms >= 4500 - 34 && s.ms <= 6000 + 34;
  }).toBe(true);
  const first = await sample();
  await expect.poll(async () => {
    const next = await sample();
    return !next.paused && !next.seeking && Math.abs(next.ms - first.ms) > 200;
  }).toBe(true);
  await expect(clock).toContainText("interval 00:00:01.5");
  await button(page, "Pause").click();
});


test("marker playback: rapid sample switches during playing and pending seek retain one advancing decoder", async ({ page }, testInfo) => {
  const { read } = await openMarkerInterval(page);
  const before = await read();
  const probe = await presentedFrameProbe(page);
  try {
    await button(page, "Play").click();
    await expect.poll(async () => (await probe.evaluate(p => p.read())).frames.length).toBeGreaterThan(6);
    // Actual clicks change selection while the previous play/seek work is active.
    await list(page).nth(2).click();
    await list(page).nth(0).click();
    await list(page).nth(1).click();
    await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue("4500");
    await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => !v.seeking)).toBe(true);
    // Selection must retain playback intent and the latest decoder position
    // before any recovery click or seek assertion can mask a stale owner.
    await probe.evaluate(p => p.mark("switch-settle"));
    await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) =>
      !v.seeking && !v.paused && v.currentTime >= 4.45 && v.currentTime < 7.8)).toBe(true);
    await expect.poll(async () => (await probe.evaluate(p => p.read())).frames
      .filter(f => f.phase === "switch-settle" && !f.paused && !f.seeking).length).toBeGreaterThan(6);
    await expect(button(page, "Pause")).toBeVisible();
    await button(page, "Pause").click();
    await button(page, "⟵ Start").click();
    await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) =>
      !v.seeking && Math.abs(v.currentTime - 4.5) < 0.034)).toBe(true);
    await probe.evaluate(p => p.mark("latest"));
    await button(page, "Play").click();
    await expect.poll(async () => (await probe.evaluate(p => p.read())).frames.filter(f => f.phase === "latest").length).toBeGreaterThan(45);
    const result = await probe.evaluate(p => p.read());
    const frames = result.frames.filter(f => f.phase === "latest");
    expect(Math.max(...frames.map(f => f.mediaMs)) - Math.min(...frames.map(f => f.mediaMs))).toBeGreaterThan(1000);
    expect(frames.every(f => f.mediaMs >= 4500 - 34 && f.mediaMs < 7800 + 34)).toBe(true);
    expect(result.sameNode).toBe(true);
    await expect(page.locator("video")).toHaveCount(1);
    expect(await read()).toEqual(before);
  } finally {
    const trace = await probe.evaluate(p => p.stop());
    const path = testInfo.outputPath("rapid-switch-frame-trace.json");
    await Bun.write(path, JSON.stringify(trace, null, 2));
    await testInfo.attach("rapid-switch-frame-trace", { path, contentType: "application/json" });
    await probe.dispose();
  }
});

test("marker playback: absolute source clock and interval elapsed remain distinct after LEFT trim and outside inspection", async ({ page }) => {
  const { read } = await openMarkerInterval(page);
  const clock = page.getByLabel("Playback position", { exact: true });
  const elapsed = page.getByLabel("Interval elapsed", { exact: true });
  await button(page, "⟵ Start").click();
  await expect(clock).toContainText("00:00:04.5");
  await expect(clock).toContainText("interval 00:00:03.3");
  await expect(elapsed).toContainText("00:00:00.0");
  const start = page.getByLabel("Start (ms)", { exact: true });
  await start.fill("5600");
  await start.press("Tab");
  await expect.poll(read).toMatchObject({ startMs: 5600, endMs: 7800 });
  await button(page, "⟵ Start").click();
  await expect(clock).toContainText("00:00:05.6");
  await expect(clock).toContainText("interval 00:00:02.2");
  await expect(elapsed).toContainText("00:00:00.0");
  await button(page, "End ⟶").click();
  await expect(clock).toContainText("00:00:07.8");
  await expect(elapsed).toContainText("00:00:02.2");
  await button(page, "Fit").click();
  const rect = (await page.getByRole("slider", { name: "Seek ruler" }).boundingBox())!;
  await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) =>
    v.paused && !v.seeking && Math.abs(v.currentTime - 12) < 0.1)).toBe(true);
  await expect(clock).toContainText("00:00:12.0");
  await expect(clock).toContainText("interval 00:00:02.2");
  await expect(page.getByRole("status").filter({ hasText: "Inspecting source" })).toBeVisible();
});

test("marker playback: repeated edge trims survive Undo Redo reopen and playing mode switches preserve advancing source frames", async ({ page }, testInfo) => {
  const { read } = await openMarkerInterval(page);
  for (const [label, value, bounds] of [
    ["Start (ms)", "5600", { startMs: 5600, endMs: 7800 }],
    ["End (ms)", "7300", { startMs: 5600, endMs: 7300 }],
  ] as const) {
    const field = page.getByLabel(label, { exact: true });
    await field.fill(value);
    await field.press("Tab");
    await expect.poll(read).toMatchObject(bounds);
    await expect(page.getByLabel("Draft interval feedback")).toBeHidden();
  }
  for (const [command, bounds] of [
    ["Undo", { startMs: 5600, endMs: 7800 }],
    ["Undo", { startMs: 4500, endMs: 7800 }],
    ["Redo", { startMs: 5600, endMs: 7800 }],
    ["Redo", { startMs: 5600, endMs: 7300 }],
  ] as const) {
    await button(page, command).click();
    await expect.poll(read).toMatchObject(bounds);
    await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue(String(bounds.startMs));
    await expect(page.getByLabel("End (ms)", { exact: true })).toHaveValue(String(bounds.endMs));
  }
  const saved = await read();
  await page.reload();
  await page.getByLabel("Filter by sample type").selectOption("positive");
  await list(page).nth(1).click();
  await button(page, "Trim").click();
  await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue("5600");
  await expect(page.getByLabel("End (ms)", { exact: true })).toHaveValue("7300");
  const video = page.locator("video");
  const probe = await presentedFrameProbe(page);
  try {
    await button(page, "Full source").click();
    await button(page, "Fit").click();
    const ruler = (await page.getByRole("slider", { name: "Seek ruler" }).boundingBox())!;
    await page.mouse.click(ruler.x + ruler.width / 2, ruler.y + ruler.height / 2);
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.seeking && Math.abs(v.currentTime - 12) < 0.1)).toBe(true);
    await probe.evaluate(p => p.mark("full-nonzero-play"));
    await button(page, "Play").click();
    await expect.poll(async () => (await probe.evaluate(p => p.read())).frames
      .filter(f => f.phase === "full-nonzero-play" && !f.paused && !f.seeking).length).toBeGreaterThan(35);
    const fullFrames = (await probe.evaluate(p => p.read())).frames
      .filter(f => f.phase === "full-nonzero-play" && !f.paused && !f.seeking);
    expect(Math.min(...fullFrames.map(f => f.mediaMs))).toBeGreaterThanOrEqual(11_966);
    expect(Math.max(...fullFrames.map(f => f.mediaMs))).toBeGreaterThan(13_000);
    for (const [mode, phase, startMs, endMs] of [
      ["Edited interval", "edited-playing", 5600, 7300],
      ["Original proposal", "proposal-playing", 6300, 7800],
    ] as const) {
      await button(page, mode).click();
      await expect(button(page, "Pause")).toBeVisible();
      // Wait for a decoded frame at the new scope before marking the measured
      // phase. currentTime can be optimistically assigned before a frame from
      // the old scope has been replaced.
      await probe.evaluate(p => p.mark("mode-transition"));
      await expect.poll(async () => (await probe.evaluate(p => p.read())).frames.some(f =>
        f.phase === "mode-transition" && !f.seeking && Math.abs(f.mediaMs - startMs) < 34)).toBe(true);
      await probe.evaluate((p, phase) => p.mark(phase), phase);
      await expect.poll(async () => (await probe.evaluate(p => p.read())).frames
        .filter(f => f.phase === phase && !f.paused && !f.seeking).length).toBeGreaterThan(20);
      const frames = (await probe.evaluate(p => p.read())).frames.filter(f => f.phase === phase && !f.paused && !f.seeking);
      expect(frames.every(f => f.mediaMs >= startMs - 34 && f.mediaMs <= endMs + 34)).toBe(true);
      expect(Math.max(...frames.map(f => f.mediaMs)) - Math.min(...frames.map(f => f.mediaMs))).toBeGreaterThan(500);
    }
    const prior = await video.evaluate((v: HTMLVideoElement) => v.currentTime);
    await button(page, "Full source").click();
    await probe.evaluate(p => p.mark("full-playing"));
    await expect(button(page, "Pause")).toBeVisible();
    await expect.poll(async () => (await probe.evaluate(p => p.read())).frames
      .filter(f => f.phase === "full-playing" && !f.paused && !f.seeking).length).toBeGreaterThan(20);
    const result = await probe.evaluate(p => p.read());
    const continued = result.frames.filter(f => f.phase === "full-playing" && !f.paused && !f.seeking);
    expect(continued[0].mediaMs).toBeGreaterThanOrEqual(prior * 1000 - 34);
    expect(continued.at(-1)!.mediaMs - continued[0].mediaMs).toBeGreaterThan(500);
    expect(result.sameNode).toBe(true);
    expect(result.events.filter(e => e.type === "stalled" || e.type === "error")).toEqual([]);
    expect(await read()).toEqual(saved);
  } finally {
    const path = testInfo.outputPath("mode-switch-native-frame-trace.json");
    await Bun.write(path, JSON.stringify(await probe.evaluate(p => p.stop()), null, 2));
    await testInfo.attach("mode-switch-native-frame-trace", { path, contentType: "application/json" });
    await probe.dispose();
  }
});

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
  // Rapid screenshot resizing can leave the player mid-seek; start the
  // clickability check from a freshly loaded editor.
  await page.reload();
  await page.getByLabel("Filter by sample type").selectOption("positive");
  await expect(list(page)).toHaveCount(4);
  await expect.poll(() => page.locator("video").evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(0);
  await expect(button(page, "⟵ Start")).toBeEnabled();
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height });
    await expect(button(page, "⟵ Start")).toBeEnabled();
    await button(page, "⟵ Start").click({ trial: true });
  }
  for (const [trigger, region, name] of [
    ["Bulk trim…", "Bulk trim", "bulk"],
    ["+ Negative", "Negative annotation", "negative"],
    ["Process…", "Process approved samples", "processing"],
  ]) {
    await button(page, trigger).click();
    const panel = page.getByRole("region", { name: region });
    await expect(panel).toBeVisible();
    await capture(page, name);
    await panel.getByRole("button", { name: "Close" }).click();
  }
  await button(page, /Activity/).click();
  await expect(page.getByRole("img", { name: "Movement activity" }).locator("path")).not.toHaveCount(0);
  await capture(page, "activity");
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

test("editor playback modes, seek, play/pause, loop and draft keyboard shortcuts", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  await button(page, "Trim").click();
  const samples = (await server.api(`/samples?sessionId=${id}`)).samples.filter((s: any) => s.labelOrdinal > 0).sort((a: any, b: any) => a.endMs - b.endMs);
  const second = samples[1];
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await list(page).nth(1).click();
  await expect(start).toHaveValue(String(second.startMs));
  const video = page.locator("video");
  const position = () => video.evaluate((el: HTMLVideoElement) => Math.round(el.currentTime * 1000));
  await expect.poll(async () => Math.abs(await position() - second.startMs)).toBeLessThan(100);
  for (const mode of ["Original proposal", "Full source", "Edited interval"]) {
    await button(page, mode).click();
    await expect(button(page, mode)).toHaveClass(/\bprimary\b/);
  }
  await button(page, "Full source").click();
  await page.locator(".timeline-body").click({ position: { x: 1, y: 4 } });
  await expect.poll(position).toBeLessThan(100);
  for (const [key, target] of [
    ["Shift+ArrowRight", 1000], ["ArrowRight", 1033], ["ArrowLeft", 1000], ["Shift+ArrowLeft", 0],
  ] as const) {
    await page.keyboard.press(key);
    await expect.poll(async () => Math.abs(await position() - target)).toBeLessThan(25);
  }
  await page.keyboard.press("Space");
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(false);
  await page.keyboard.press("Space");
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);
  const loop = page.getByRole("checkbox", { name: "Loop" });
  await expect(loop).toBeChecked();
  await page.keyboard.press("l");
  await expect(loop).not.toBeChecked();
  await page.keyboard.press("i");
  await expect(start).not.toHaveValue(String(second.startMs));
  await page.keyboard.press("o");
  await expect(end).not.toHaveValue(String(second.endMs));
  await page.keyboard.press("Escape");
  await expect(start).toHaveValue(String(second.startMs));
  await expect(end).toHaveValue(String(second.endMs));
  await page.keyboard.press("j");
  await expect(end).toHaveValue(String(samples[2].endMs));
  await page.keyboard.press("k");
  await expect(end).toHaveValue(String(second.endMs));
});

test("playback controls recover when the initial metadata event is missed", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await page.addInitScript(() => {
    document.addEventListener("loadedmetadata", (event) => event.stopImmediatePropagation(), { capture: true });
  });
  await openEditor(page, id);
  await expect(button(page, "⟵ Start")).toBeEnabled();
  await expect(button(page, "Play")).toBeEnabled();
  await expect(page.getByText("Loading source recording…")).toBeHidden();
  await button(page, "Play").click();
  await expect.poll(() => page.locator("video").evaluate((video: HTMLVideoElement) => video.paused)).toBe(false);
});

for (const [durationMs, cycles] of [[1_200, 20], [450, 5], [2_400, 5]] as const) {
  test(`real 1× interval loop at ${durationMs} ms: stable controls over ${cycles} cycles`, async ({ page }, testInfo) => {
    const id = await reviewFixture(server, box.dir, importId);
    const samples = (await server.api(`/samples?sessionId=${id}`)).samples;
    const first = samples.find((sample: any) => sample.labelOrdinal > 0 && sample.startMs === 0);
    const persisted = await server.api(`/samples/${first.id}`, json("PATCH", {
      expectedVersion: first.version, startMs: 0, endMs: durationMs,
    }));
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await openEditor(page, id);
    const playback = page.getByRole("toolbar", { name: "Playback" });
    const video = page.locator("video");
    await expect(playback).toHaveCount(1);
    await expect(video).toHaveCount(1);
    const loop = playback.getByRole("checkbox", { name: "Loop" });
    await expect(loop).toBeChecked();
    await expect(playback.getByLabel("Playback speed")).toHaveValue("1");
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => ({
      ready: el.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !el.seeking,
      atStart: el.currentTime === 0, rate: el.playbackRate,
    }))).toEqual({ ready: true, atStart: true, rate: 1 });

    const probe = await page.evaluateHandle(() => {
      const video = document.querySelector("video")!;
      const toolbar = document.querySelector('[role="toolbar"][aria-label="Playback"]')!;
      const events: Array<{ name: string; at: number; mediaMs: number; paused: boolean; phase: string }> = [];
      const seeks: Array<{ at: number; destinationMs: number; priorPeakMs: number }> = [];
      const geometry: Record<string, { firstMs: number; lastMs: number; count: number; controls: Record<string, number[]> }> = {};
      const invalidLabels: Array<{ at: number; label: string; mediaMs: number }> = [];
      const renderedFrames: Array<{ at: number; mediaMs: number; phase: string }> = [];
      const rejections: string[] = [];
      let phase = "before";
      let cycleWaiter: { count: number; resolve: () => void } | undefined;
      let outstanding = false;
      let overlappingSeeks = 0;
      let remounted = false;
      let peak = 0;
      let raf = 0;
      let videoFrame = 0;
      const started = performance.now();
      const clock = () => Math.round(performance.now() - started);
      const time = () => Math.round(video.currentTime * 1000);
      const playbackToggle = () => [...toolbar.querySelectorAll("button")].find(el => /^(Play|Pause)$/.test(el.textContent?.trim() ?? ""));
      function sample() {
        remounted ||= document.querySelectorAll("video").length !== 1
          || document.querySelector("video") !== video
          || document.querySelectorAll('[role="toolbar"][aria-label="Playback"]').length !== 1
          || document.querySelector('[role="toolbar"][aria-label="Playback"]') !== toolbar;
        if (!video.seeking && phase === "running") peak = Math.max(peak, time());
        const toggle = playbackToggle();
        const label = toggle?.textContent?.trim() ?? "";
        if (phase === "running" && (video.paused || label !== "Pause")) {
          if (invalidLabels.length < 20) invalidLabels.push({ at: clock(), label, mediaMs: time() });
        }
        const buttons = [...toolbar.querySelectorAll("button")];
        const nodes = {
          toggle,
          start: buttons.find(el => el.textContent?.includes("Start")),
          end: buttons.find(el => el.textContent?.includes("End")),
          loop: toolbar.querySelector('input[type="checkbox"]')?.closest("label"),
          speed: toolbar.querySelector('[aria-label="Playback speed"]'),
          time: toolbar.querySelector('[aria-label="Playback position"]'),
        };
        const controls = Object.fromEntries(Object.entries(nodes).map(([key, element]) => {
          const rect = element?.getBoundingClientRect();
          return [key, rect ? [rect.x, rect.y, rect.width, rect.height] : []];
        }));
        const key = JSON.stringify(controls);
        const at = clock();
        const entry = geometry[key] ??= { firstMs: at, lastMs: at, count: 0, controls };
        entry.count++;
        entry.lastMs = at;
      }
      const listener = (event: Event) => {
        const at = clock();
        events.push({ name: event.type, at, mediaMs: time(), paused: video.paused, phase });
        if (event.type === "seeking") {
          if (outstanding) overlappingSeeks++;
          outstanding = true;
        }
        if (event.type === "seeked") {
          outstanding = false;
          if (phase === "running") seeks.push({ at, destinationMs: time(), priorPeakMs: peak });
          if (cycleWaiter && seeks.length >= cycleWaiter.count) {
            cycleWaiter.resolve();
            cycleWaiter = undefined;
          }
          peak = 0;
        }
      };
      const eventNames = ["play", "playing", "pause", "waiting", "seeking", "seeked", "ended", "ratechange", "error"];
      for (const event of eventNames) video.addEventListener(event, listener);
      const loop = toolbar.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      const loopChanged = () => { if (!loop.checked) phase = "stopping"; };
      loop.addEventListener("change", loopChanged);
      const reject = (event: PromiseRejectionEvent) => rejections.push(String(event.reason));
      window.addEventListener("unhandledrejection", reject);
      const frame = () => { sample(); raf = requestAnimationFrame(frame); };
      frame();
      const onVideoFrame: VideoFrameRequestCallback = (_now, metadata) => {
        renderedFrames.push({ at: clock(), mediaMs: Math.round(metadata.mediaTime * 1000), phase });
        videoFrame = video.requestVideoFrameCallback(onVideoFrame);
      };
      videoFrame = video.requestVideoFrameCallback(onVideoFrame);
      return {
        seeks,
        async waitForCycles(count: number) {
          // A 20-cycle 1.2 s run takes at least ~24 s of real media time.
          // Use the test's existing deadline rather than the 8 s action timeout.
          if (seeks.length < count) await new Promise<void>((resolve) => { cycleWaiter = { count, resolve }; });
        },
        setPhase: (next: string) => { phase = next; },
        stop: () => {
          cancelAnimationFrame(raf);
          video.cancelVideoFrameCallback(videoFrame);
          sample();
          loop.removeEventListener("change", loopChanged);
          for (const event of eventNames) video.removeEventListener(event, listener);
          window.removeEventListener("unhandledrejection", reject);
          return { events, seeks, renderedFrames, geometry: Object.values(geometry), invalidLabels, rejections, remounted, overlappingSeeks, outstanding };
        },
      };
    });

    let capturedLoopCount = 0;
    let trace: Awaited<ReturnType<typeof traceResult>>;
    function traceResult() {
      return probe.evaluate((measurement) => measurement.stop());
    }
    try {
      await playback.getByRole("button", { name: "Play", exact: true }).click();
      await expect(playback.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
      await probe.evaluate((measurement) => measurement.setPhase("running"));
      await probe.evaluate((measurement, count) => measurement.waitForCycles(count), cycles);
      capturedLoopCount = await probe.evaluate((measurement) => measurement.seeks.length);
      await loop.uncheck();
      await expect.poll(() => video.evaluate((el: HTMLVideoElement) => ({
        paused: el.paused, seeking: el.seeking, mediaMs: Math.round(el.currentTime * 1000),
      }))).toEqual({ paused: true, seeking: false, mediaMs: durationMs });
      await expect(playback.getByRole("button", { name: "Play", exact: true })).toBeVisible();
    } finally {
      trace = await traceResult();
      const path = testInfo.outputPath(`playback-${durationMs}ms-native-trace.json`);
      await Bun.write(path, JSON.stringify({ durationMs, cycles, capturedLoopCount, pageErrors, ...trace }, null, 2));
      await testInfo.attach(`playback-${durationMs}ms-native-trace`, {
        path, contentType: "application/json",
      });
      await probe.dispose();
    }
    expect(capturedLoopCount).toBeGreaterThanOrEqual(cycles);
    for (const jump of trace.seeks) {
      expect(jump.destinationMs).toBeLessThanOrEqual(85); // one 12 fps fixture frame
      expect(jump.priorPeakMs).toBeGreaterThanOrEqual(durationMs - 150);
    }
    expect(trace.events.filter(event => event.name === "play")).toHaveLength(1);
    expect(trace.events.filter(event => event.name === "pause")).toHaveLength(1);
    expect(trace.events.filter(event => event.phase === "stopping" && event.name === "seeked" && event.mediaMs < durationMs - 85)).toEqual([]);
    expect(trace.events.filter(event => event.name === "ended" || event.name === "error")).toEqual([]);
    expect(trace.renderedFrames.filter(frame => frame.phase === "running" && frame.mediaMs < 100).length).toBeGreaterThanOrEqual(cycles);
    expect(trace.overlappingSeeks).toBe(0);
    expect(trace.outstanding).toBe(false);
    expect(trace.invalidLabels).toEqual([]);
    expect(trace.remounted).toBe(false);
    expect(trace.rejections).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(trace.geometry).toHaveLength(1);
    expect(Object.values(trace.geometry[0].controls).every(rect => rect[2] > 0 && rect[3] > 0)).toBe(true);
    expect(await server.api(`/samples/${first.id}`)).toEqual(persisted);
  });
}

test("Loop off reaches the edited end even when it is between the last frame and source EOF", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const sample = await server.post(`/sessions/${id}/negatives`, {
    startMs: 22_600, endMs: 23_995, negativeClass: "idle",
  });
  await openEditor(page, id);
  await page.locator(`.timeline-interval[data-sample-id="${sample.id}"]`).click();
  const toolbar = page.getByRole("toolbar", { name: "Playback" });
  const video = page.locator("video");
  const position = () => video.evaluate((el: HTMLVideoElement) => el.seeking ? null : Math.round(el.currentTime * 1000));
  await expect.poll(position).toBe(sample.startMs);
  await toolbar.getByRole("button", { name: "End ⟶" }).click();
  await expect.poll(position).toBe(sample.endMs - 40);
  await toolbar.getByRole("button", { name: "⟵ Start" }).click();
  await expect.poll(position).toBe(sample.startMs);
  await toolbar.getByRole("checkbox", { name: "Loop" }).uncheck();
  await toolbar.getByRole("button", { name: "Play", exact: true }).click();
  await expect(toolbar.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await expect(toolbar.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  await expect.poll(position).toBe(sample.endMs);
});

test("editor autosave, persisted history, reset, label correction, approval and rejection", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const samples = (await server.api(`/samples?sessionId=${id}`)).samples.filter((s: any) => s.labelOrdinal > 0).sort((a: any, b: any) => a.endMs - b.endMs);
  const second = samples[1];
  const persisted = () => server.api(`/samples/${second.id}`);
  await button(page, "Trim").click();
  const start = page.getByLabel("Start (ms)", { exact: true });
  const end = page.getByLabel("End (ms)", { exact: true });
  await list(page).nth(1).click();
  await expect(start).toHaveValue(String(second.startMs));
  await start.fill(String(second.startMs + 100));
  await start.press("Tab");
  await expect.poll(async () => (await persisted()).startMs).toBe(second.startMs + 100);
  await page.locator(".editor-inspector textarea").fill("Synthetic QA edit");
  await page.keyboard.press("Tab");
  await expect.poll(async () => (await persisted()).note).toBe("Synthetic QA edit");
  for (const modifier of ["Control", "Meta"]) {
    await page.locator("body").press(`${modifier}+z`);
    await expect.poll(async () => (await persisted()).note ?? "").toBe("");
    await page.locator("body").press(`${modifier}+Shift+z`);
    await expect.poll(async () => (await persisted()).note).toBe("Synthetic QA edit");
  }
  await button(page, "Reset bounds").click();
  await expect.poll(async () => (await persisted()).startMs).toBe(second.autoStartMs);
  expect((await persisted()).endMs).toBe(second.autoEndMs);
  await button(page, "Relabel").click();
  await page.getByLabel("Corrected label", { exact: true }).selectOption("QA2");
  await button(page, "Apply").click();
  await expect.poll(async () => (await persisted()).effectiveSignId).toBe("QA2");
  await expect(button(page, "Approve & next")).toBeEnabled();
  await page.locator("body").press("a");
  await expect.poll(async () => (await persisted()).state).toBe("reviewed");
  await button(page, "Trim").click();
  await expect(end).toHaveValue(String(samples[2].endMs));
  await expect(button(page, "Reject")).toBeEnabled();
  await page.locator("body").press("r");
  await expect.poll(async () => (await server.api(`/samples/${samples[2].id}`)).state).toBe("invalid");
});

test("Review navigation opens a session queue with split progress and keeps deep links", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await visit(page, "recordings");
  await button(page, "Review").click();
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

test("review progress separates positive signs from negative samples and ignores filters", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const positive = page.getByRole("group", { name: /Positive signs reviewed 0 of 4/ });
  const negative = page.getByRole("group", { name: /Negative samples reviewed 0 of/ });
  await expect(positive).toBeVisible();
  await expect(negative).toBeVisible();
  const negativeBefore = await negative.getAttribute("aria-label");

  // A positive review updates only the positive indicator.
  await button(page, "Approve & next").click();
  await expect(page.getByRole("group", { name: /Positive signs reviewed 1 of 4/ })).toBeVisible();
  await expect(page.getByRole("group", { name: negativeBefore! })).toBeVisible();

  // Filtering does not change either denominator.
  await page.getByLabel("Filter by status").selectOption("invalid");
  await expect(page.getByRole("group", { name: /Positive signs reviewed 1 of 4/ })).toBeVisible();
  await expect(page.getByRole("group", { name: negativeBefore! })).toBeVisible();

  // A negative approval updates only the negative indicator.
  await page.getByLabel("Filter by sample type").selectOption("negative");
  await page.getByLabel("Filter by status").selectOption("proposed");
  await expect(list(page).first()).toBeVisible();
  await list(page).first().click();
  await button(page, "Approve & next").click();
  const positiveAfter = await page.getByRole("group", { name: /Positive signs reviewed/ }).getAttribute("aria-label");
  expect(positiveAfter).toContain("reviewed 1 of 4");
  await expect(page.getByRole("group", { name: /Negative samples reviewed 1 of/ })).toBeVisible();
});

test("Use proposal persists immediately, is a no-op when unchanged, and invalidates a prior approval", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const samples = (await server.api(`/samples?sessionId=${id}`)).samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.endMs - b.endMs);
  const target = samples[1];
  const read = () => server.api(`/samples/${target.id}`);
  await list(page).nth(1).click();
  await button(page, "Trim").click();
  const start = page.getByLabel("Start (ms)", { exact: true });
  await start.fill(String(target.startMs + 600));
  await start.press("Tab");
  await expect.poll(async () => (await read()).startMs).toBe(target.startMs + 600);
  const moved = await read();

  // Explicit action: no unrelated blur is needed before the bounds persist.
  const saved = page.waitForResponse((response) =>
    response.url().endsWith(`/samples/${target.id}`) && response.request().method() === "PATCH");
  await button(page, "Use proposal").click();
  expect((await saved).ok()).toBe(true);
  await expect.poll(read).toMatchObject({ startMs: target.autoStartMs, endMs: target.autoEndMs });
  const applied = await read();
  expect(applied.version).toBe(moved.version + 1);
  expect(applied.startMs).toBe(target.autoStartMs);

  // Reapplying identical bounds must not create another revision.
  await button(page, "Use proposal").click();
  await expect.poll(read).toMatchObject({ startMs: target.autoStartMs, endMs: target.autoEndMs });
  expect((await read()).version).toBe(applied.version);

  // The commit participates in the existing undo/redo history.
  await button(page, "Undo").click();
  await expect.poll(read).toMatchObject({ startMs: moved.startMs, endMs: moved.endMs });
  await button(page, "Redo").click();
  await expect.poll(read).toMatchObject({ startMs: target.autoStartMs, endMs: target.autoEndMs });

  // A reviewed sample returns to proposed when its bounds change.
  const current = await read();
  await server.api(`/samples/${target.id}`, json("PATCH", {
    expectedVersion: current.version, startMs: target.autoStartMs + 300,
  }));
  const edited = await server.api(`/samples/${target.id}`);
  await server.api(`/samples/${target.id}`, json("PATCH", { expectedVersion: edited.version, state: "reviewed" }));
  await page.reload();
  await page.getByLabel("Filter by status").selectOption("reviewed");
  await page.locator(".editor-sample-row").filter({ hasText: "Rep 2" }).locator("button.editor-item").first().click();
  await button(page, "Use proposal").click();
  await expect.poll(read).toMatchObject({
    startMs: target.autoStartMs, endMs: target.autoEndMs, state: "proposed",
  });
});

test("Use proposal from a focused dirty field applies the proposal in one revision", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const samples = (await server.api(`/samples?sessionId=${id}`)).samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.endMs - b.endMs);
  const target = samples[1];
  const read = () => server.api(`/samples/${target.id}`);
  await list(page).nth(1).click();
  await button(page, "Trim").click();
  const start = page.getByLabel("Start (ms)", { exact: true });
  await start.fill(String(target.startMs + 600));
  const bodies: any[] = [];
  const record = (request: any) => {
    if (request.method() === "PATCH" && request.url().endsWith(`/samples/${target.id}`)) {
      bodies.push(JSON.parse(request.postData() ?? "{}"));
    }
  };
  page.on("request", record);
  try {
    // No Tab/blur: the click itself must commit the proposal, not the dirty field.
    await button(page, "Use proposal").click();
    await expect.poll(async () => (await read()).startMs).toBe(target.autoStartMs);
  } finally {
    page.off("request", record);
  }
  await expect.poll(read).toMatchObject({
    startMs: target.autoStartMs,
    endMs: target.autoEndMs,
  });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toMatchObject({ startMs: target.autoStartMs, endMs: target.autoEndMs });
  expect(bodies[0].startMs).not.toBe(target.startMs + 600);
  expect(bodies[0].note).toBeUndefined();
  await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue(String(target.autoStartMs));

  // A dirty note is committed with the same explicit action, not by a blur.
  const noteBodies: any[] = [];
  const recordNote = (request: any) => {
    if (request.method() === "PATCH" && request.url().endsWith(`/samples/${target.id}`)) {
      noteBodies.push(JSON.parse(request.postData() ?? "{}"));
    }
  };
  page.on("request", recordNote);
  try {
    await page.locator(".editor-inspector textarea").fill("Synthetic note with proposal");
    await button(page, "Use proposal").click();
    await expect.poll(async () => (await read()).note).toBe("Synthetic note with proposal");
  } finally {
    page.off("request", recordNote);
  }
  expect(noteBodies).toHaveLength(1);
  expect(noteBodies[0]).toMatchObject({
    note: "Synthetic note with proposal",
    startMs: target.autoStartMs,
    endMs: target.autoEndMs,
  });
});

for (const [name, selector, delta] of [
  ["start handle", ".tl-handle-start", 18], ["end handle", ".tl-handle-end", -30], ["whole interval", ".tl-move", 8],
] as const) {
  test(`timeline drag: ${name} should persist new bounds`, async ({ page }) => {
    const id = await reviewFixture(server, box.dir, importId);
    await openEditor(page, id);
    const samples = (await server.api(`/samples?sessionId=${id}`)).samples.filter((s: any) => s.labelOrdinal > 0).sort((a: any, b: any) => a.endMs - b.endMs);
    const sample = samples[1];
    await list(page).nth(1).click();
    const persisted = () => server.api(`/samples/${sample.id}`);
    if (name === "whole interval") {
      await server.api(`/samples/${sample.id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedVersion: sample.version, startMs: sample.startMs + 500, endMs: sample.endMs - 500 }),
      });
      await page.reload();
      await page.getByLabel("Filter by sample type").selectOption("positive");
      await list(page).nth(1).click();
    }
    const before = await persisted();
    const revisions = await versionsOf(sample.id);
    const activeClip = page.locator(`.timeline-interval[data-sample-id="${sample.id}"]`);
    await expect(activeClip).toHaveClass(/\bactive\b/);
    const originalBox = await activeClip.boundingBox();
    if (!originalBox) throw new Error("Missing active interval geometry");
    const handle = await page.locator(selector).boundingBox();
    if (!handle) throw new Error(`Missing drag target ${selector}`);
    const lane = await page.locator(".timeline-body").boundingBox();
    if (!lane) throw new Error("Missing timeline");
    const x = handle.x + handle.width / 2;
    const y = handle.y + handle.height / 2;
    const toMs = (clientX: number) => Math.round((clientX - lane.x) / lane.width * 24_000);
    const displacement = toMs(x + delta) - toMs(x);
    const expectedStart = before.startMs + (name !== "end handle" ? displacement : 0);
    const expectedEnd = before.endMs + (name !== "start handle" ? displacement : 0);

    // Escape must return to the saved interval without making an edit.
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + delta, y, { steps: 5 });
    await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue(String(expectedStart));
    await expect(page.getByLabel("End (ms)", { exact: true })).toHaveValue(String(expectedEnd));
    await expect.poll(async () => {
      const live = (await activeClip.boundingBox())!;
      const left = originalBox.x + (name === "end handle" ? 0 : delta);
      const right = originalBox.x + originalBox.width + (name === "start handle" ? 0 : delta);
      return Math.max(Math.abs(live.x - left), Math.abs(live.x + live.width - right));
    }).toBeLessThanOrEqual(1);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    expect(await persisted()).toMatchObject({ version: before.version, startMs: before.startMs, endMs: before.endMs });
    expect(await versionsOf(sample.id)).toBe(revisions);
    const saved = page.waitForResponse((r) => r.url().endsWith(`/samples/${sample.id}`) && r.request().method() === "PATCH");
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + delta, y, { steps: 5 });
    await page.mouse.up();
    expect((await saved).ok()).toBe(true);
    const after = await persisted();
    expect(after.version).toBe(before.version + 1);
    expect(after).toMatchObject({ startMs: expectedStart, endMs: expectedEnd });
    expect(await versionsOf(sample.id)).toBe(revisions + 1);
    expect(after.startMs !== before.startMs).toBe(name !== "end handle");
    expect(after.endMs !== before.endMs).toBe(name !== "start handle");
    if (name === "whole interval") expect(after.startMs - before.startMs).toBe(after.endMs - before.endMs);
    await button(page, "Undo").click();
    await expect.poll(persisted).toMatchObject({ startMs: before.startMs, endMs: before.endMs });
    const undone = await persisted();
    expect(undone.version).toBeGreaterThan(after.version);
    expect(undone.versions).toHaveLength(revisions + 2);
    expect(undone.versions[0]).toMatchObject({
      source: "undo", version: undone.version, startMs: before.startMs, endMs: before.endMs,
    });
    await button(page, "Redo").click();
    await expect.poll(persisted).toMatchObject({ startMs: expectedStart, endMs: expectedEnd });
    const redone = await persisted();
    expect(redone.version).toBeGreaterThan(undone.version);
    expect(redone.versions).toHaveLength(revisions + 3);
    expect(redone.versions[0]).toMatchObject({
      source: "redo", version: redone.version, startMs: expectedStart, endMs: expectedEnd,
    });
    await page.reload();
    await openEditor(page, id);
    await list(page).nth(1).click();
    await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue(String(expectedStart));
    await expect(page.getByLabel("End (ms)", { exact: true })).toHaveValue(String(expectedEnd));
  });
}

test("multi-selection and two absolute bulk operations with persisted undo/redo", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const samples = (await server.api(`/samples?sessionId=${id}`)).samples.filter((s: any) => s.labelOrdinal > 0).sort((a: any, b: any) => a.endMs - b.endMs);
  await list(page).nth(1).click();
  await list(page).nth(2).click({ modifiers: ["Shift"] });
  await button(page, "Trim").click();
  await expect(page.locator(".editor-sample-row.is-selected")).toHaveCount(2);
  const verify = async (offsets?: [number, number]) => {
    await expect.poll(async () => {
      const result = await Promise.all(samples.map((sample: any) => server.api(`/samples/${sample.id}`)));
      return result.map((sample, i) => [sample.startMs - samples[i].autoStartMs, samples[i].autoEndMs - sample.endMs]);
    }).toEqual(samples.map((sample: any, index: number) =>
      offsets && (index === 1 || index === 2) ? offsets
        : [sample.startMs - sample.autoStartMs, sample.autoEndMs - sample.endMs]));
  };
  for (const [begin, end, previousBegin, previousEnd] of [[200, 300, 0, 0], [100, 150, 200, 300]]) {
    await button(page, "Bulk trim…").click();
    const panel = page.getByRole("region", { name: "Bulk trim" });
    await panel.getByLabel("Bulk scope").selectOption({ label: "Selected samples" });
    await panel.getByRole("spinbutton", { name: /Beginning/ }).fill(String(begin));
    await panel.getByRole("spinbutton", { name: /Ending/ }).fill(String(end));
    await expect(panel.getByText(new RegExp(`Affected 2 .* remove ${begin + end} ms each`))).toBeVisible();
    await verify(previousBegin || previousEnd ? [previousBegin, previousEnd] : undefined);
    await panel.getByRole("button", { name: "Apply to 2 samples" }).click();
    await expect(panel).toHaveCount(0);
    await verify([begin, end]);
    await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue(String(samples[2].autoStartMs + begin));
    await expect(page.getByLabel("End (ms)", { exact: true })).toHaveValue(String(samples[2].autoEndMs - end));
  }
  await page.reload();
  await page.getByLabel("Filter by sample type").selectOption("positive");
  await expect(list(page)).toHaveCount(4);
  await button(page, "Undo").click();
  await verify([200, 300]);
  await button(page, "Redo").click();
  await verify([100, 150]);
});

test("manual negative marks follow the playhead and persist a proposed class", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const first = (await server.api(`/samples?sessionId=${id}`)).samples.find((sample: any) => sample.startMs === 0);
  await server.api(`/samples/${first.id}`, json("PATCH", { expectedVersion: first.version, startMs: 2500 }));
  await openEditor(page, id);
  await button(page, "Full source").click();
  const lane = page.locator(".timeline-body");
  const video = page.locator("video");
  const rect = await lane.boundingBox();
  if (!rect) throw new Error("Missing timeline");
  const seek = (target: number) => lane.click({ position: { x: rect.width * target / 24_000, y: 4 } });
  const near = (target: number) => expect.poll(
    () => video.evaluate((el: HTMLVideoElement, at) => Math.abs(el.currentTime * 1000 - at), target),
  ).toBeLessThan(150);
  await seek(500);
  await near(500);
  await button(page, "+ Negative").click();
  await button(page, /Mark in/).click();
  await seek(2000);
  await near(2000);
  await button(page, "Mark out").click();
  await page.getByLabel("Negative class").selectOption("transition");
  await button(page, /Create negative/).click();
  await expect.poll(async () => {
    const { samples } = await server.api(`/samples?sessionId=${id}`);
    return samples.find((sample: any) => sample.negativeClass === "transition");
  }).toMatchObject({ state: "proposed", editSource: "manual", labelOrdinal: 0 });
  const created = (await server.api(`/samples?sessionId=${id}`)).samples.find((sample: any) => sample.labelOrdinal === 0 && sample.negativeClass === "transition" && sample.editSource === "manual");
  expect(Math.abs(created.startMs - 500)).toBeLessThan(50);
  expect(Math.abs(created.endMs - 2000)).toBeLessThan(50);
});

async function approveFirst(page: Page, id: string) {
  await openEditor(page, id);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const first = samples.find((sample: any) => sample.startMs === 0);
  await expect(page.getByLabel("End (ms)", { exact: true })).toHaveValue(String(first.endMs));
  await button(page, "Approve & next").click();
  const read = () => server.api(`/samples/${first.id}`);
  await expect.poll(async () => (await read()).state).toBe("reviewed");
  expect((await read()).processingState).not.toBe("ready");
  return { first, read };
}

test("processing panel enables work for a newly approved sample", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { read } = await approveFirst(page, id);
  await button(page, "Process…").click();
  const panel = page.getByRole("region", { name: "Process approved samples" });
  await expect(panel.getByText(/approved 1/)).toBeVisible();
  await capture(page, "processing-approved");
  await expect(panel.getByRole("button", { name: /Process 1 requiring processing/ })).toBeEnabled();
  await panel.getByRole("button", { name: /Process \d+ requiring processing/ }).click();
  await expect.poll(async () => (await read()).processingState, { timeout: 30_000 }).toBe("ready");
});

test("explicit API processing followed by browser export, validation and Explorer snapshot previews", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { first, read } = await approveFirst(page, id);
  // Independent of the disabled button in QA-14; the panel has its own test.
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

async function dragBy(page: Page, handle: ReturnType<Page["locator"]>, dx: number) {
  const box = await handle.boundingBox();
  if (!box) throw new Error("Missing drag handle");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 8 });
  await page.mouse.up();
}

test("bulk trim: both handles drag, numeric fields sync, exact offsets persist with undo/redo", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const positive = (await server.api(`/samples?sessionId=${id}`)).samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.endMs - b.endMs);
  const target = positive[0];
  await list(page).nth(0).click();
  await button(page, "Bulk trim…").click();
  const panel = page.getByRole("region", { name: "Bulk trim" });
  const beginHandle = panel.getByRole("slider", { name: "Beginning removal handle" });
  const endHandle = panel.getByRole("slider", { name: "Ending removal handle" });
  const beginInput = panel.getByLabel("Beginning removal (ms)");
  const endInput = panel.getByLabel("Ending removal (ms)");

  await dragBy(page, beginHandle, 70);
  await expect.poll(async () => Number(await beginInput.inputValue())).toBeGreaterThan(0);
  expect(Number(await beginInput.inputValue())).toBe(Number(await beginHandle.getAttribute("aria-valuenow")));

  await dragBy(page, endHandle, -60);
  await expect.poll(async () => Number(await endInput.inputValue())).toBeGreaterThan(0);
  expect(Number(await endInput.inputValue())).toBe(
    Number(await endHandle.getAttribute("aria-valuemax")) - Number(await endHandle.getAttribute("aria-valuenow")),
  );

  const beginMs = Number(await beginInput.inputValue());
  const endMs = Number(await endInput.inputValue());
  await panel.getByRole("button", { name: /Apply to/ }).click();
  await expect(panel).toHaveCount(0);
  const read = () => server.api(`/samples/${target.id}`);
  await expect.poll(read).toMatchObject({
    startMs: target.autoStartMs + beginMs,
    endMs: target.autoEndMs - endMs,
    state: "proposed",
  });
  await button(page, "Undo").click();
  await expect.poll(read).toMatchObject({ startMs: target.startMs, endMs: target.endMs });
  await button(page, "Redo").click();
  await expect.poll(read).toMatchObject({ startMs: target.autoStartMs + beginMs, endMs: target.autoEndMs - endMs });
});

test("sign repetitions group with expected, available and missing counts without renumbering", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const positive = (await server.api(`/samples?sessionId=${id}`)).samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.endMs - b.endMs);
  const groupOf = (sign: string) => page.locator(".ui-accordion-item").filter({ hasText: sign });
  await expect(groupOf("QA1").getByLabel("2 of 2 expected repetitions captured")).toBeVisible();
  await expect(groupOf("QA1").getByLabel("2 samples awaiting review")).toBeVisible();
  await expect(groupOf("QA2").getByLabel("2 of 2 expected repetitions captured")).toBeVisible();
  const groupSelect = page.getByLabel("Select all QA2 repetitions");
  // The group checkbox sits beside the accordion trigger, never inside it.
  expect(await groupSelect.evaluate((el) => el.closest("button") === null)).toBe(true);
  await groupSelect.check();
  const qa2 = groupOf("QA2");
  await expect(qa2.locator(".editor-sample-row.is-selected")).toHaveCount(2);
  await server.api(`/samples/${positive[1].id}`, json("PATCH", { state: "invalid", expectedVersion: positive[1].version }));
  await page.reload();
  await page.getByLabel("Filter by sample type").selectOption("positive");
  await expect(list(page)).toHaveCount(3);
  // A rejected repetition remains captured and counts as rejected, never missing.
  await expect(groupOf("QA1").getByLabel("2 of 2 expected repetitions captured")).toBeVisible();
  await expect(groupOf("QA1").getByLabel("1 sample awaiting review")).toBeVisible();
  await expect(groupOf("QA1").getByLabel("1 rejected")).toBeVisible();
  await expect(page.locator(".sample-groups").getByText(/missing/)).toHaveCount(0);
  await expect(groupOf("QA2").getByLabel("2 of 2 expected repetitions captured")).toBeVisible();
  // The surviving first repetition keeps its original number.
  await expect(list(page).first()).toContainText("Rep 1");
});

test("timeline resizes, panels collapse and the layout never scrolls horizontally", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const timeline = page.locator(".timeline");
  const before = (await timeline.boundingBox())?.height ?? 0;
  await dragBy(page, page.getByRole("separator", { name: "Resize timeline" }), 0);
  const separator = page.getByRole("separator", { name: "Resize timeline" });
  const separatorBox = await separator.boundingBox();
  if (!separatorBox) throw new Error("Missing timeline separator");
  await page.mouse.move(separatorBox.x + separatorBox.width / 2, separatorBox.y + separatorBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(separatorBox.x + separatorBox.width / 2, separatorBox.y - 70, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await timeline.boundingBox())?.height ?? 0).toBeGreaterThan(before + 30);
  const resized = (await timeline.boundingBox())?.height ?? 0;

  const centre = page.locator(".editor-center");
  const wide = (await centre.boundingBox())?.width ?? 0;
  await page.getByRole("button", { name: "Toggle samples panel" }).click();
  await expect(page.locator(".editor-sidebar")).toBeHidden();
  await expect.poll(async () => (await centre.boundingBox())?.width ?? 0).toBeGreaterThan(wide + 100);
  await page.getByRole("button", { name: "Toggle samples panel" }).click();
  await expect(page.locator(".editor-sidebar")).toBeVisible();
  await page.getByRole("button", { name: "Toggle annotation inspector" }).click();
  await expect(page.locator(".editor-inspector")).toBeHidden();
  await page.getByRole("button", { name: "Toggle annotation inspector" }).click();
  await expect(page.locator(".editor-inspector")).toBeVisible();

  const overflow = await page.evaluate(() => {
    const doc = document.scrollingElement!;
    return doc.scrollWidth - doc.clientWidth;
  });
  expect(overflow).toBeLessThanOrEqual(1);
  await page.reload();
  await page.getByLabel("Filter by sample type").selectOption("positive");
  await expect.poll(async () => (await page.locator(".timeline").boundingBox())?.height ?? 0).toBeGreaterThan(resized - 3);
});

test("playback controls reflect the real video element and stay clickable at every viewport", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const video = page.locator("video");
  await expect(video).toHaveCount(1);
  await expect(video).toHaveCSS("object-fit", "contain");
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThanOrEqual(2);
  const play = page.getByRole("button", { name: "Play", exact: true });
  const geometry = [];
  for (const [width, height] of allViewports) {
    await page.setViewportSize({ width, height });
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
    if (width <= 960) {
      await expect(page.locator(".editor-sidebar")).toHaveCount(0);
    } else {
      await expect(page.locator(".editor-sidebar")).toBeVisible();
    }
    const toolbar = page.getByRole("toolbar", { name: "Playback" });
    const box = await toolbar.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y + box!.height).toBeLessThanOrEqual(height + 1);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    const timeline = await page.locator(".timeline").boundingBox();
    const frame = await video.boundingBox();
    const actions = await page.locator(".editor-actions").boundingBox();
    if (!timeline || !frame || !actions) throw new Error(`Missing review workspace geometry at ${width}×${height}`);
    expect(frame.height).toBeGreaterThanOrEqual(120);
    expect(frame.x).toBeGreaterThanOrEqual(0);
    expect(frame.x + frame.width).toBeLessThanOrEqual(width + 1);
    expect(frame.y + frame.height).toBeLessThanOrEqual(box!.y + 1);
    expect(box!.y + box!.height).toBeLessThanOrEqual(timeline.y + 1);
    expect(timeline.y + timeline.height).toBeLessThanOrEqual(actions.y + 1);
    expect(actions.y + actions.height).toBeLessThanOrEqual(height + 1);
    const playBox = await page.getByRole("button", { name: /Play|Pause/, exact: true }).boundingBox();
    expect(playBox).not.toBeNull();
    const probe = await page.evaluate(({ x, y }) => {
      const element = document.elementFromPoint(x, y);
      return {
        hit: Boolean(element?.closest('[role="toolbar"][aria-label="Playback"]')),
        tag: element?.tagName ?? null,
        cls: element?.className ?? null,
      };
    }, { x: playBox!.x + playBox!.width / 2, y: playBox!.y + playBox!.height / 2 });
    expect(probe.hit, `${width}x${height} ${JSON.stringify(probe)}`).toBe(true);
    geometry.push({ width, height, frame, toolbar: box, timeline, actions, play: playBox });
  }
  await Bun.write(join(artifacts, "review-timeline-geometry.json"), JSON.stringify(geometry, null, 2));
  await page.setViewportSize({ width: 1440, height: 900 });
  await play.click();
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(false);
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);
  await page.locator("body").click();
  await page.keyboard.press("Space");
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(false);
  await page.keyboard.press("Space");
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);
  await page.getByLabel("Playback speed").selectOption("1.5");
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.playbackRate)).toBe(1.5);
  await page.getByLabel("Playback speed").selectOption("1");
  await page.getByRole("checkbox", { name: "Loop" }).uncheck();
  await page.getByRole("button", { name: "⟵ Start" }).click();
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.paused), { timeout: 15_000 }).toBe(true);
  // The first synthetic interval ends at 4.5 s, not at the 24 s source end.
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) =>
    el.seeking ? null : Math.round(el.currentTime * 1000))).toBe(4_500);
});

test("narrow and mobile layouts use sheets, keep the action bar and avoid overflow", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  for (const [width, height] of [[900, 900], [480, 844]] as const) {
    await page.setViewportSize({ width, height });
    await visit(page, `review/${id}`);
    await expect(page.getByRole("button", { name: "Approve & next" })).toBeVisible();
    await expect(page.locator(".editor-sidebar")).toHaveCount(0);
    await page.getByRole("button", { name: "Toggle samples panel" }).click();
    const sheet = page.getByRole("dialog", { name: "Samples" });
    await expect(sheet).toBeVisible();
    await sheet.getByLabel("Filter by sample type").selectOption("positive");
    await expect(sheet.getByRole("list", { name: "Samples" }).first()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await page.getByRole("button", { name: "Toggle annotation inspector" }).click();
    await expect(page.getByRole("dialog", { name: "Annotation inspector" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Approve & next" })).toBeVisible();
    await expect(page.getByRole("toolbar", { name: "Playback" })).toBeVisible();
    const overflow = await page.evaluate(() => {
      const doc = document.scrollingElement!;
      return doc.scrollWidth - doc.clientWidth;
    });
    expect(overflow).toBeLessThanOrEqual(1);
    const dir = join(artifacts, "screenshots");
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: join(dir, `responsive-${width}x${height}.png`), animations: "disabled" });
  }
});

test("automatic UNKNOWN coverage reconciles with a trim and restores through undo/redo", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const positive = (await server.api(`/samples?sessionId=${id}`)).samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.endMs - b.endMs);
  const target = positive[1];
  const coverage = async () => {
    const { samples } = await server.api(`/samples?sessionId=${id}`);
    return samples
      .filter((sample: any) => sample.labelOrdinal === 0 && sample.state !== "invalid" && sample.state !== "skipped")
      .reduce((sum: number, sample: any) => sum + Math.max(0, (sample.endMs ?? 0) - (sample.startMs ?? 0)), 0);
  };
  const before = await coverage();
  await server.api(`/samples/${target.id}`, json("PATCH", {
    expectedVersion: target.version, startMs: target.startMs + 600, endMs: target.endMs - 600,
  }));
  await page.reload();
  await page.getByLabel("Filter by sample type").selectOption("positive");
  await expect.poll(coverage).toBeGreaterThan(before);
  await button(page, "Undo").click();
  await expect.poll(coverage).toBe(before);
  await button(page, "Redo").click();
  await expect.poll(coverage).toBeGreaterThan(before);
});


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

async function versionsOf(id: string): Promise<number> {
  const detail = await server.api(`/samples/${id}`);
  return Array.isArray(detail.versions) ? detail.versions.length : 0;
}

test("timeline drags move the interval live, then persist exactly once", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const samples = (await server.api(`/samples?sessionId=${id}`)).samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.startMs - b.startMs);
  const target = samples[1];
  await list(page).nth(1).click();
  await expect(page.locator(".timeline-interval.active")).toHaveCount(1);
  const interval = page.locator(".timeline-interval.active");
  const before = await interval.boundingBox();
  const versions = await versionsOf(target.id);
  const handle = await page.locator(".tl-handle-start").boundingBox();
  if (!before || !handle) throw new Error("missing timeline geometry");

  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 24, handle.y + handle.height / 2, { steps: 6 });
  // The interval itself must follow the pointer, not just the inspector draft.
  await expect.poll(async () => (await interval.boundingBox())?.x ?? 0).toBeGreaterThan(before.x + 5);
  await expect.poll(async () => (await interval.boundingBox())?.width ?? 0).toBeLessThan(before.width - 5);
  const startDuring = Number(await page.getByLabel("Start (ms)", { exact: true }).inputValue());
  const feedback = page.getByLabel("Draft interval feedback");
  await expect(feedback).toContainText(`+${startDuring - target.startMs} ms`);
  await expect(feedback).toContainText(`${target.endMs - startDuring} ms retained`);
  await expect.poll(() => page.locator("video").evaluate(
    (video: HTMLVideoElement, start: number) => Math.abs(video.currentTime * 1000 - start), startDuring,
  )).toBeLessThan(85);
  await page.mouse.up();

  const read = () => server.api(`/samples/${target.id}`);
  await expect.poll(read).toMatchObject({ startMs: startDuring, endMs: target.endMs });
  expect(await versionsOf(target.id)).toBe(versions + 1);
  const afterDrag = await read();
  await expect.poll(async () => (await interval.boundingBox())?.x ?? 0).toBeGreaterThan(before.x + 5);

  // Escape must cancel without a revision.
  const handle2 = await page.locator(".tl-handle-start").boundingBox();
  await page.mouse.move(handle2!.x + handle2!.width / 2, handle2!.y + handle2!.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle2!.x + handle2!.width / 2 + 30, handle2!.y + handle2!.height / 2, { steps: 5 });
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(read).toMatchObject({ startMs: afterDrag.startMs, endMs: afterDrag.endMs });
  expect(await versionsOf(target.id)).toBe(versions + 1);

  // Releasing outside the track must not leave a drag "stuck".
  const handle3 = await page.locator(".tl-handle-start").boundingBox();
  await page.mouse.move(handle3!.x + handle3!.width / 2, handle3!.y + handle3!.height / 2);
  await page.mouse.down();
  await page.mouse.move(200, 200, { steps: 5 });
  await page.mouse.up();
  await expect.poll(read).toMatchObject({ startMs: target.attemptStartMs, version: afterDrag.version + 1 });
  await expect(page.locator(".tl-handle-start")).toHaveAttribute("aria-valuenow", String(target.attemptStartMs));
  const handle4 = await page.locator(".tl-handle-start").boundingBox();
  const beforeSecond = await read();
  await page.mouse.move(handle4!.x + handle4!.width / 2, handle4!.y + handle4!.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle4!.x + handle4!.width / 2 + 20, handle4!.y + handle4!.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(read).not.toMatchObject({ startMs: beforeSecond.startMs });
  expect(await versionsOf(target.id)).toBe(versions + 3);

  await page.reload();
  await page.getByLabel("Filter by sample type").selectOption("positive");
  await list(page).nth(1).click();
  await expect(page.getByLabel("Start (ms)", { exact: true })).toHaveValue(String((await read()).startMs));
});

test("a cancelled touch trim restores the interval and leaves the next gesture usable", async ({ page, context }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const sample = samples.find((candidate: any) => candidate.signId === "QA1" && candidate.repetitionIndex === 2);
  const read = () => server.api(`/samples/${sample.id}`);
  const before = await read();
  const revisions = await versionsOf(sample.id);
  await page.setViewportSize({ width: 480, height: 844 });
  await visit(page, `review/${id}`);
  const clip = page.locator(`.timeline-interval[data-sample-id="${sample.id}"]`);
  await clip.click();
  await expect(clip).toHaveClass(/\bactive\b/);
  const handle = clip.getByRole("slider", { name: "Drag start" });
  await expect(handle).toHaveAttribute("aria-valuenow", String(sample.startMs));
  const bounds = (await handle.boundingBox())!;
  const x = Math.round(bounds.x + bounds.width / 2);
  const y = Math.round(bounds.y + bounds.height / 2);
  const cdp = await context.newCDPSession(page);
  try {
    // Chromium dispatches a trusted touch stream (including pointercancel), not a DOM event shim.
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + 26, y }] });
    await expect.poll(async () => Number(await handle.getAttribute("aria-valuenow"))).toBeGreaterThan(sample.startMs);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    await expect(handle).toHaveAttribute("aria-valuenow", String(sample.startMs));
    expect(await read()).toEqual(before);
    expect(await versionsOf(sample.id)).toBe(revisions);
  } finally {
    await cdp.detach();
  }
  await dragBy(page, handle, 26);
  await expect.poll(read).toMatchObject({ version: sample.version + 1, endMs: sample.endMs });
  expect((await read()).startMs).toBeGreaterThan(sample.startMs);
  expect(await versionsOf(sample.id)).toBe(revisions + 1);
});

test("whole-interval movement works within the attempt window and reports clamping", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const samples = (await server.api(`/samples?sessionId=${id}`)).samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.startMs - b.startMs);
  const target = samples[1];
  // Trim inward to leave attempt-window slack, then move the whole interval.
  await server.api(`/samples/${target.id}`, json("PATCH", {
    expectedVersion: target.version, startMs: target.startMs + 500, endMs: target.endMs - 500,
  }));
  await openEditor(page, id);
  await list(page).nth(1).click();
  const interval = page.locator(`.timeline-interval[data-sample-id="${target.id}"]`);
  await expect(interval).toHaveClass(/active/);
  const before = await interval.boundingBox();
  const versions = await versionsOf(target.id);
  const move = await page.locator(".tl-move").boundingBox();
  await page.mouse.move(move!.x + move!.width / 2, move!.y + move!.height / 2);
  await page.mouse.down();
  await page.mouse.move(move!.x + move!.width / 2 + 14, move!.y + move!.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await server.api(`/samples/${target.id}`)).startMs)
    .toBeGreaterThan(target.startMs + 500);
  const moved = await server.api(`/samples/${target.id}`);
  expect(moved.endMs - moved.startMs).toBe(target.endMs - target.startMs - 1000);
  await expect.poll(() => versionsOf(target.id)).toBe(versions + 1);
  const intervalX = async () => (await interval.boundingBox())?.x ?? -Infinity;
  await expect.poll(intervalX).toBeCloseTo(before!.x + 14, -1);

  // Dragging past the recorded attempt window clamps and explains why.
  const movePastAttempt = async () => {
    const box = await page.locator(".tl-move").boundingBox();
    const x = box!.x + box!.width / 2;
    const y = box!.y + box!.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 200, y, { steps: 8 });
    await expect(page.locator(".timeline-message")).toContainText(/attempt window/);
    await page.mouse.up();
  };
  const clamped = {
    startMs: target.attemptEndMs - (moved.endMs - moved.startMs),
    endMs: target.attemptEndMs,
    version: moved.version + 1,
  };
  await movePastAttempt();
  await expect.poll(() => server.api(`/samples/${target.id}`)).toMatchObject(clamped);
  await expect(page.locator(".tl-handle-start")).toHaveAttribute("aria-valuenow", String(clamped.startMs));
  await expect.poll(() => versionsOf(target.id)).toBe(versions + 2);

  // The same gesture from the limit has no available movement and adds no revision.
  const clampedX = await intervalX();
  await movePastAttempt();
  await expect.poll(intervalX).toBeCloseTo(clampedX, -1);
  expect(await server.api(`/samples/${target.id}`)).toMatchObject(clamped);
  expect(await versionsOf(target.id)).toBe(versions + 2);
});

test("automatic UNKNOWN coverage reconciles when a positive expands, and undo restores it", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const samples = (await server.api(`/samples?sessionId=${id}`)).samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.startMs - b.startMs);
  const target = samples[1];
  await server.api(`/samples/${target.id}`, json("PATCH", {
    expectedVersion: target.version, startMs: target.startMs + 600, endMs: target.endMs - 600,
  }));
  const negatives = async () => (await server.api(`/samples?sessionId=${id}`)).samples
    .filter((sample: any) => sample.labelOrdinal === 0 && sample.startMs === target.startMs && sample.state === "proposed");
  await expect.poll(async () => (await negatives()).length).toBeGreaterThan(0);
  const coverageId = (await negatives())[0].id;

  await openEditor(page, id);
  await list(page).nth(1).click();
  await expect(page.locator(`.timeline-interval[data-sample-id="${target.id}"]`)).toHaveClass(/active/);
  const handle = await page.locator(".tl-handle-start").boundingBox();
  await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + handle!.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle!.x + handle!.width / 2 - 20, handle!.y + handle!.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await server.api(`/samples/${target.id}`)).startMs).toBeLessThan(target.startMs + 400);
  await expect.poll(async () => (await server.api(`/samples/${coverageId}`)).state).toBe("invalid");

  await button(page, "Undo").click();
  await expect.poll(async () => (await server.api(`/samples/${target.id}`)).startMs).toBe(target.startMs + 600);
  await expect.poll(async () => (await server.api(`/samples/${coverageId}`)).state).toBe("proposed");
});

test("a saved trim moves the adjacent automatic UNKNOWN edge in the timeline without reload", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const readSamples = () => server.api(`/samples?sessionId=${id}`);
  const { samples } = await readSamples();
  const target = samples.find((sample: any) => sample.signId === "QA1" && sample.repetitionIndex === 2);
  expect(target.startMs).toBe(4_500);
  await server.api(`/samples/${target.id}`, json("PATCH", { expectedVersion: target.version, startMs: 5_500 }));
  const unknown = (await readSamples()).samples.find((sample: any) =>
    sample.negativeClass === "unknown" && sample.state === "proposed" && sample.startMs === 4_500);
  expect(unknown).toMatchObject({ startMs: 4_500, endMs: 5_500 });

  await openEditor(page, id);
  await list(page).nth(1).click();
  const positiveClip = page.locator(`.timeline-interval[data-sample-id="${target.id}"]`);
  const unknownClip = page.locator(`.timeline-interval[data-sample-id="${unknown.id}"][data-lane="negative"]`);
  const edgeGap = () => page.evaluate(({ positive, negative }) => {
    const left = document.querySelector(`.timeline-interval[data-sample-id="${positive}"]`)!.getBoundingClientRect().left;
    const right = document.querySelector(`.timeline-interval[data-sample-id="${negative}"]`)!.getBoundingClientRect().right;
    return Math.abs(left - right);
  }, { positive: target.id, negative: unknown.id });
  await expect(positiveClip).toHaveClass(/\bactive\b/);
  await expect(unknownClip).toBeVisible();
  await expect.poll(edgeGap).toBeLessThanOrEqual(1);
  const previousWidth = (await unknownClip.boundingBox())!.width;
  await button(page, "Trim").click();
  const start = page.getByLabel("Start (ms)", { exact: true });
  await start.fill("5100");
  await start.press("Tab");

  await expect.poll(() => server.api(`/samples/${target.id}`)).toMatchObject({
    startMs: 5_100, endMs: target.endMs, version: target.version + 2,
  });
  await expect.poll(() => server.api(`/samples/${unknown.id}`)).toMatchObject({
    startMs: 4_500, endMs: 5_100, state: "proposed", version: unknown.version + 1,
  });
  await expect(unknownClip).toBeVisible();
  // The gap went from 1000 ms to 600 ms in the same view, not just "somewhat smaller".
  await expect.poll(async () => Math.abs((await unknownClip.boundingBox())!.width - previousWidth * 0.6)).toBeLessThanOrEqual(1);
  await expect.poll(edgeGap).toBeLessThanOrEqual(1);
});

test("negative annotations drag in their own lane without touching positives", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const created = await server.post(`/sessions/${id}/negatives`, { startMs: 20_000, endMs: 22_000, negativeClass: "idle" });
  const readPositives = async () => (await server.api(`/samples?sessionId=${id}`)).samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .map(({ id, startMs, endMs, version, state }: any) => ({ id, startMs, endMs, version, state }))
    .sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id));
  const positiveBefore = await readPositives();
  await openEditor(page, id);
  await page.getByLabel("Filter by sample type").selectOption("all");
  const lane = page.locator('[data-lane="negative"]');
  await expect(lane.locator(`[data-sample-id="${created.id}"]`)).toBeVisible();
  await page.locator(`[data-sample-id="${created.id}"]`).click();
  await expect(page.locator(`.timeline-interval[data-sample-id="${created.id}"]`)).toHaveClass(/active/);
  const handle = await page.locator(".tl-handle-end").boundingBox();
  await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + handle!.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle!.x + handle!.width / 2 + 20, handle!.y + handle!.height / 2, { steps: 6 });
  await page.mouse.up();
  const read = () => server.api(`/samples/${created.id}`);
  await expect.poll(read).not.toMatchObject({ endMs: 22_000 });
  const negative = await read();
  expect(negative.startMs).toBe(20_000);
  expect(negative.endMs).toBeGreaterThan(22_000);
  expect(negative.version).toBe(created.version + 1);
  // Positive annotations are unaffected by the negative lane drag.
  const positives = await readPositives();
  expect(positives.every((sample: any) => sample.state !== "invalid")).toBe(true);
  expect(positives).toEqual(positiveBefore);
});

test("a rejected attempt is marked in source time and blocks an adjacent negative trim", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId, "rejected-tail.webm", true, { rejectedTail: true });
  const { events } = await server.api(`/sessions/${id}/timeline`);
  expect(events.find((event: any) => event.type === "error")).toMatchObject({ seq: 5, mediaMs: 20_000 });
  const negative = await server.post(`/sessions/${id}/negatives`, {
    startMs: 20_000, endMs: 21_500, negativeClass: "idle",
  });
  const read = () => server.api(`/samples/${negative.id}`);
  const before = await read();
  const revisions = await versionsOf(negative.id);
  await openEditor(page, id);
  const clip = page.locator(`.timeline-interval[data-sample-id="${negative.id}"]`);
  const mark = page.locator(".timeline").getByLabel(/rejected attempt/i);
  await expect(mark).toBeVisible();
  const ruler = page.getByRole("slider", { name: "Seek ruler" });
  const tickGeometry = (await ruler.boundingBox())!;
  const region = (await mark.boundingBox())!;
  expect(Math.abs(region.x - (tickGeometry.x + tickGeometry.width * 18 / 24))).toBeLessThanOrEqual(1);
  expect(Math.abs(region.width - tickGeometry.width * 2 / 24)).toBeLessThanOrEqual(1);
  await expect(mark.getByRole("slider")).toHaveCount(0);

  await clip.click();
  await expect(clip).toHaveClass(/\bactive\b/);
  const handle = clip.getByRole("slider", { name: "Drag start" });
  await expect(handle).toHaveAttribute("aria-valuenow", "20000");
  const bounds = (await handle.boundingBox())!;
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 60, y, { steps: 6 });
  await expect(page.locator(".timeline-message")).toContainText(/protected|rejected/i);
  await expect(handle).toHaveAttribute("aria-valuenow", "20000");
  await page.mouse.up();
  expect(await read()).toEqual(before);
  expect(await versionsOf(negative.id)).toBe(revisions);
});

test("zoomed and replayed timelines stay draggable at every viewport", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const samples = (await server.api(`/samples?sessionId=${id}`)).samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.startMs - b.startMs);
  const target = samples[1];
  await list(page).nth(1).click();
  await expect(page.locator(`.timeline-interval[data-sample-id="${target.id}"]`)).toHaveClass(/active/);
  await button(page, "Zoom sample").click();
  for (const [width, height] of allViewports) {
    await page.setViewportSize({ width, height });
    const before = await server.api(`/samples/${target.id}`);
    const handle = await page.locator(".tl-handle-start").boundingBox();
    if (!handle) throw new Error(`missing handle at ${width}`);
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2 + 12, handle.y + handle.height / 2, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => (await server.api(`/samples/${target.id}`)).startMs).toBeGreaterThan(before.startMs);
    expect(await server.api(`/samples/${target.id}`)).toMatchObject({
      endMs: before.endMs, version: before.version + 1,
    });
    await expect(page.getByRole("toolbar", { name: "Playback" })).toBeVisible();
  }
});

test("timeline snapping commits the exact ruler tick instead of the nearby pointer time", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const sample = samples.find((candidate: any) => candidate.signId === "QA1" && candidate.repetitionIndex === 2);
  expect(sample).toMatchObject({ startMs: 4_500, endMs: 9_000 });
  await openEditor(page, id);
  await list(page).nth(1).click();
  const snap = button(page, "Snap");
  await expect(snap).toHaveAttribute("aria-pressed", "true");
  const clip = page.locator(`.timeline-interval[data-sample-id="${sample.id}"]`);
  const handle = clip.getByRole("slider", { name: "Drag start" });
  const ruler = (await page.getByRole("slider", { name: "Seek ruler" }).boundingBox())!;
  const revisions = await versionsOf(sample.id);
  const read = () => server.api(`/samples/${sample.id}`);
  const bounds = (await handle.boundingBox())!;
  const x = Math.round(bounds.x + bounds.width / 2);
  const y = Math.round(bounds.y + bounds.height / 2);
  // End three screen pixels past the 6 s tick; it is inside the snap radius
  // but plainly a different time from the anchor on the 24-second fit view.
  const move = Math.round(ruler.width * 1_500 / 24_000) + 3;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + move, y, { steps: 8 });
  await expect(handle).toHaveAttribute("aria-valuenow", "6000");
  const preview = page.getByRole("img", { name: /^UNKNOWN draft: coverage opened/ });
  await expect(preview).toBeVisible();
  expect(await read()).toMatchObject({ startMs: 4_500, endMs: 9_000, version: sample.version });
  await page.mouse.up();
  await expect.poll(read).toMatchObject({ startMs: 6_000, endMs: 9_000, version: sample.version + 1 });
  await expect(preview).toHaveCount(0);
  expect(await versionsOf(sample.id)).toBe(revisions + 1);

  await button(page, "Undo").click();
  await expect(handle).toHaveAttribute("aria-valuenow", "4500");
  await snap.click();
  await expect(snap).toHaveAttribute("aria-pressed", "false");
  const undone = await read();
  await dragBy(page, handle, move);
  await expect.poll(read).toMatchObject({
    startMs: 4_500 + Math.round(24_000 * move / ruler.width), endMs: 9_000, version: undone.version + 1,
  });
  expect(await versionsOf(sample.id)).toBe(revisions + 3);
  await expect(handle).not.toHaveAttribute("aria-disabled", "true");
  await handle.press("Home");
  await expect.poll(read).toMatchObject({ startMs: 4_500, endMs: 9_000, version: undone.version + 2 });
  expect(await versionsOf(sample.id)).toBe(revisions + 4);
});

test("wheel zoom anchors source time, horizontal wheel pans, and Fit restores geometry without editing", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const read = () => server.api(`/samples?sessionId=${id}`);
  const before = await read();
  const sample = before.samples.find((candidate: any) => candidate.signId === "QA2" && candidate.repetitionIndex === 1);
  const clip = page.locator(`.timeline-interval[data-sample-id="${sample.id}"]`);
  await expect(clip).toBeVisible();
  const initialClip = (await clip.boundingBox())!;
  const centre = initialClip.x + initialClip.width / 2;
  const ruler = (await page.getByRole("slider", { name: "Seek ruler" }).boundingBox())!;
  const playhead = page.getByRole("slider", { name: "Playhead" });
  const timeBefore = await playhead.getAttribute("aria-valuenow");
  await page.mouse.move(centre, ruler.y + ruler.height / 2);
  await page.keyboard.down("Control");
  try {
    await page.mouse.wheel(0, -180);
  } finally {
    await page.keyboard.up("Control");
  }
  await expect.poll(async () => (await clip.boundingBox())?.width ?? 0).toBeGreaterThan(initialClip.width);
  const zoomed = (await clip.boundingBox())!;
  expect(Math.abs(zoomed.x + zoomed.width / 2 - centre)).toBeLessThanOrEqual(1);
  await page.mouse.wheel(80, 0);
  await expect.poll(async () => (await clip.boundingBox())?.x ?? Infinity).toBeLessThan(zoomed.x - 5);
  expect(Math.abs((await clip.boundingBox())!.width - zoomed.width)).toBeLessThanOrEqual(1);
  await button(page, "Fit").click();
  await expect.poll(() => clip.boundingBox()).toEqual(initialClip);
  await expect(playhead).toHaveAttribute("aria-valuenow", timeBefore!);
  expect(await read()).toEqual(before);
});

test("Follow playhead pans during real playback and manual pan turns it off without edits", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const read = () => server.api(`/samples?sessionId=${id}`);
  const before = await read();
  const next = before.samples.find((candidate: any) => candidate.signId === "QA1" && candidate.repetitionIndex === 2);
  await button(page, "Full source").click();
  await button(page, "Zoom sample").click();
  const ruler = page.getByRole("slider", { name: "Seek ruler" });
  const bounds = (await ruler.boundingBox())!;
  const clip = page.locator(`.timeline-interval[data-sample-id="${next.id}"]`);
  const originalX = (await clip.boundingBox())!.x;
  const follow = button(page, "Follow playhead");
  await expect(follow).toHaveAttribute("aria-pressed", "false");
  await follow.click();
  await page.mouse.click(Math.round(bounds.x + bounds.width * 0.91), Math.round(bounds.y + bounds.height / 2));
  const video = page.locator("video");
  const time = () => video.evaluate((el: HTMLVideoElement) => el.currentTime);
  await expect.poll(time).toBeGreaterThan(8);
  const pausedAt = await time();
  expect((await clip.boundingBox())!.x).toBe(originalX); // paused seeks do not pan
  await button(page, "Play").click();
  await expect.poll(time).toBeGreaterThan(pausedAt);
  await expect.poll(async () => (await clip.boundingBox())?.x ?? Infinity).toBeLessThan(originalX - 30);
  await expect(follow).toHaveAttribute("aria-pressed", "true");
  await button(page, "Pause").click();
  await button(page, "Pan right").click();
  await expect(follow).toHaveAttribute("aria-pressed", "false");
  expect(await read()).toEqual(before);
});

test("ruler scrubbing and the playhead grip seek without creating revisions", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const samples = () => server.api(`/samples?sessionId=${id}`);
  const original = await samples();
  const sampleWrites: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH" && new URL(request.url()).pathname.startsWith("/api/v1/samples/")) {
      sampleWrites.push(request.url());
    }
  });
  const ruler = page.getByRole("slider", { name: "Seek ruler" });
  const rb = await ruler.boundingBox();
  const playhead = page.getByRole("slider", { name: "Playhead" });
  const before = Number(await playhead.getAttribute("aria-valuenow"));
  await page.mouse.move(rb!.x + rb!.width * 0.6, rb!.y + rb!.height / 2);
  await page.mouse.down();
  await page.mouse.move(rb!.x + rb!.width * 0.7, rb!.y + rb!.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => Number(await playhead.getAttribute("aria-valuenow"))).toBeGreaterThan(before + 500);
  const grip = await page.locator(".timeline-playhead-grip").boundingBox();
  await page.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
  await page.mouse.down();
  // Pull the grip itself back near the first frame; a short left move from
  // the 70% ruler point cannot reach the sub-500 ms expectation.
  await page.mouse.move(rb!.x + rb!.width * 0.01, grip!.y + grip!.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => Number(await playhead.getAttribute("aria-valuenow"))).toBeLessThan(before + 500);

  // Full-source scrubbing must seek the actual decoder, not just move the ARIA value.
  await button(page, "Full source").click();
  await button(page, "Fit").click();
  const video = page.locator("video");
  await expect(video).toHaveCount(1);
  const node = await video.elementHandle();
  const state = () => video.evaluate((el: HTMLVideoElement) => ({
    ms: Math.round(el.currentTime * 1000),
    ready: el.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !el.seeking,
    path: new URL(el.currentSrc).pathname,
  }));
  const fit = (await ruler.boundingBox())!;
  const errorMs = Math.ceil(24_000 / fit.width); // at most one CSS pixel of input rounding
  const decodedAt = async (targetMs: number) => {
    await expect.poll(async () => {
      const { ms, ready, path } = await state();
      return { ready, path, accurate: Math.abs(ms - targetMs) <= errorMs };
    }).toEqual({ ready: true, path: `/api/v1/sessions/${id}/source`, accurate: true });
  };
  for (const [fraction, targetMs] of [[0.25, 6_000], [0.75, 18_000]]) {
    await page.mouse.click(Math.round(fit.x + fit.width * fraction), Math.round(fit.y + fit.height / 2));
    await decodedAt(targetMs);
  }
  await dragBy(page, page.locator(".timeline-playhead-grip"), -fit.width / 10);
  await decodedAt(15_600);
  expect(await video.evaluate((el, first) => el === first, node)).toBe(true);
  await node?.dispose();
  expect(await samples()).toEqual(original);
  expect(sampleWrites).toEqual([]);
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

test("annotation overview follows the active sample and shows relabeling and UNKNOWN context", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const inspector = page.getByRole("complementary", { name: "Annotation inspector" });
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const target = samples.find((sample: any) => sample.signId === "QA1" && sample.repetitionIndex === 2);
  const read = () => server.api(`/samples/${target.id}`);
  await list(page).nth(1).click();
  await expect(inspector.getByRole("heading", { name: longNepali })).toHaveAttribute("lang", "ne");
  await expect(inspector.getByText("Positive", { exact: true })).toBeVisible();
  await expect(inspector.getByText("Proposed", { exact: true })).toBeVisible();

  const details = button(page, "Details");
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(inspector.getByText(target.id, { exact: true })).toBeHidden();
  await details.press("Space");
  await expect(inspector.getByText(target.id, { exact: true })).toBeVisible();
  await expect(inspector.getByText("Revision", { exact: true })).toBeVisible();
  await expect(inspector.getByText("Attempt window", { exact: true })).toBeVisible();
  await details.press("Escape");
  await expect(details).toBeFocused();
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(inspector.getByText(target.id, { exact: true })).toBeHidden();

  await button(page, "Trim").click();
  const start = inspector.getByLabel("Start (ms)", { exact: true });
  await start.fill(String(target.startMs + 600));
  await start.press("Tab");
  await expect.poll(read).toMatchObject({ startMs: target.startMs + 600 });
  await expect(inspector.getByText("Proposal duration", { exact: true })).toBeVisible();
  await expect(inspector.getByText("Edited duration", { exact: true })).toBeVisible();

  await button(page, "Relabel").click();
  await inspector.getByLabel("Corrected label", { exact: true }).selectOption("QA2");
  await button(page, "Apply").click();
  await expect(inspector.getByRole("heading", { name: "पानी" })).toBeVisible();
  await expect(inspector.getByText("Water", { exact: true })).toBeVisible();
  await expect(inspector.getByText("Expected label", { exact: true })).toBeVisible();
  await expect(inspector.getByText(longNepali, { exact: true })).toBeVisible();
  await page.reload();
  await page.getByPlaceholder("Search labels…").fill("wAtEr");
  await expect(list(page)).toHaveCount(3);
  await expect(page.getByText(/from QA[12], QA[12]/)).toBeVisible();
  await page.locator(".editor-sample-row")
    .filter({ has: page.getByRole("button", { name: /Corrected label/ }) })
    .locator("button.editor-item").click();
  await expect(inspector.getByRole("heading", { name: "पानी" })).toBeVisible();
  await button(page, "Relabel").click();
  await button(page, "Restore expected label").click();
  await expect.poll(read).toMatchObject({ effectiveSignId: "QA1" });
  await page.getByPlaceholder("Search labels…").clear();
  await list(page).nth(1).click();
  await expect(inspector.getByRole("heading", { name: longNepali })).toBeVisible();

  await page.getByLabel("Filter by sample type").selectOption("negative");
  await expect(inspector.getByRole("heading", { name: "UNKNOWN" })).toBeVisible();
  await expect(inspector.getByText("Negative", { exact: true })).toBeVisible();
  await expect(inspector.getByText("Repetition", { exact: true })).toHaveCount(0);
  await expect(inspector.getByLabel("Negative class")).toHaveValue("unknown");
});

test("review filters show their native values and preserve bulk selection across filters", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const approved = samples.find((sample: any) => sample.signId === "QA1" && sample.repetitionIndex === 2);
  await server.api(`/samples/${approved.id}`, json("PATCH", { state: "reviewed", expectedVersion: approved.version }));

  await visit(page, `review/${id}`);
  const sidebar = page.getByRole("complementary", { name: "Samples" });
  const status = sidebar.getByRole("combobox", { name: "Filter by status" });
  const type = sidebar.getByRole("combobox", { name: "Filter by sample type" });
  const search = sidebar.getByPlaceholder("Search labels…");
  const count = sidebar.getByRole("status");
  const rows = list(page);

  await expect(status.locator("option:checked")).toHaveText("Status: Proposed");
  await expect(type.locator("option:checked")).toHaveText("Type: All");
  await type.selectOption("positive");
  await expect(type.locator("option:checked")).toHaveText("Type: Positive");
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText("Rep 1");
  await expect(page.locator(".editor-sample-row").first()).toContainText(/\d+\.\d s/);
  expect(await rows.first().locator(".sr-only").textContent()).toBe("Proposed");
  const selectAll = sidebar.getByRole("checkbox", { name: "Select all 3 selectable samples" });
  await selectAll.check();
  await expect(selectAll).toBeChecked();
  await expect(count).toHaveText("3 selected");
  await selectAll.uncheck();
  await expect(count).toHaveCount(0);

  const first = rows.first();
  await first.press("Space");
  await expect(first).toHaveAttribute("aria-current", "true");
  // The duration line is part of the row's click target, not dead space.
  await page.locator(".editor-sample-row").first().locator(".editor-item-sub span").first().click();
  await expect(first).toHaveAttribute("aria-current", "true");
  await expect(count).toHaveText("1 selected");
  const water = sidebar.getByRole("checkbox", { name: /Bulk selection: .*repetition 2/ });
  await water.press("Space");
  await expect(water).toBeChecked();
  await expect(first).toHaveAttribute("aria-current", "true");
  await expect(count).toHaveText("2 selected");
  const group = sidebar.getByRole("checkbox", { name: "Select all QA2 repetitions" });
  await expect(group).toHaveJSProperty("indeterminate", true);
  await group.check();
  await expect(count).toHaveText("3 selected");

  await search.fill("पानी");
  await expect(rows).toHaveCount(2);
  await expect(sidebar.locator(".editor-sample-row.is-selected")).toHaveCount(2);
  await expect(sidebar.locator('.editor-item[aria-current="true"]')).toHaveCount(1);
  await expect(count).toHaveText("3 selected (1 outside filter)");
  await expect(sidebar.locator(".ui-accordion-item").filter({ hasText: "QA2" })
    .getByLabel("2 of 2 expected repetitions captured")).toBeVisible();
  // Group statistics explain themselves on keyboard focus, not only on hover.
  await sidebar.getByLabel("2 of 2 expected repetitions captured").first().focus();
  await expect(page.getByRole("tooltip")).toContainText("2 of 2 expected repetitions captured");
  // Clicking (or tapping) an icon writes the same explanation to a live region.
  await sidebar.getByLabel("2 of 2 expected repetitions captured").first().click();
  await expect(page.getByRole("status").filter({ hasText: "2 of 2 expected repetitions captured" })).toBeVisible();
  await sidebar.getByLabel("2 of 2 expected repetitions captured").first().click();
  await expect(page.getByRole("status").filter({ hasText: "2 of 2 expected repetitions captured" })).toHaveCount(0);
  // A group whose rows are all filtered out cannot silently select hidden rows.
  await expect(sidebar.getByRole("checkbox", { name: "Select all QA1 repetitions" })).toBeDisabled();

  await button(page, "Bulk trim…").click();
  const bulk = page.getByRole("region", { name: "Bulk trim" });
  await bulk.getByLabel("Bulk scope").selectOption({ label: "Selected samples" });
  await expect(bulk.getByText(/3 candidates/)).toBeVisible();
  await bulk.getByRole("button", { name: "Close", exact: true }).click();

  await status.selectOption("reviewed");
  await expect(status.locator("option:checked")).toHaveText("Status: Approved");
  await expect(rows).toHaveCount(0);
  await expect(count).toHaveText("3 selected (3 outside filter)");
  await search.clear();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Rep 2");
  await expect(rows).toHaveAttribute("aria-current", "true");
  await expect(sidebar.locator(".editor-sample-row.is-selected")).toHaveCount(0);

  await status.selectOption("");
  await expect(status.locator("option:checked")).toHaveText("Status: All");
  await expect(rows).toHaveCount(4);
  await type.selectOption("negative");
  await expect(type.locator("option:checked")).toHaveText("Type: Negative");
  await expect(rows.first()).toBeVisible();
  await expect(sidebar.getByRole("checkbox", { name: /negative at/ }).first()).toBeVisible();
  await expect(rows.filter({ hasText: /Rep \d/ })).toHaveCount(0);
  await expect(count).toHaveText("3 selected (3 outside filter)");

  // Rejected rows are not selectable; the header control disables itself.
  await status.selectOption("invalid");
  const rejectedAll = sidebar.getByRole("checkbox", { name: "Select all 0 selectable samples" });
  await expect(rejectedAll).toBeDisabled();
  await expect(count).toHaveText("3 selected (3 outside filter)");

  // A negative-only selection yields no eligible IDs, never an unrestricted
  // bulk request. The same is true when the current filter is negative-only.
  await rows.first().click();
  await button(page, "Bulk trim…").click();
  const bulkRequests: string[] = [];
  await page.route("**/bulk-trim", (route) => {
    bulkRequests.push(route.request().method());
    return route.continue();
  });
  await bulk.getByRole("spinbutton", { name: /Beginning/ }).fill("200");
  for (const scope of ["Selected samples", "Current filter (unreviewed)"]) {
    await bulk.getByLabel("Bulk scope").selectOption({ label: scope });
    await expect(bulk.getByText(/0 candidates/)).toBeVisible();
    await expect(bulk.getByRole("button", { name: "Apply to 0 samples" })).toBeDisabled();
    await expect(bulk.getByText("No affected samples")).toBeVisible();
  }
  expect(bulkRequests).toEqual([]);
});

test("the timeline can keep an approved clip active while the sidebar shows Proposed", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const candidate = samples.find((sample: any) => sample.signId === "QA2" && sample.repetitionIndex === 2);
  const approved = await server.api(`/samples/${candidate.id}`, json("PATCH", {
    state: "reviewed", expectedVersion: candidate.version,
  }));
  await visit(page, `review/${id}`);
  const status = page.getByRole("combobox", { name: "Filter by status" });
  await expect(status).toHaveValue("proposed");
  await page.getByLabel("Filter by sample type").selectOption("positive");
  await expect(list(page)).toHaveCount(3);
  const inspector = page.getByRole("complementary", { name: "Annotation inspector" });
  await expect(inspector.getByRole("heading", { name: longNepali })).toBeVisible();
  const clip = page.locator(`.timeline-interval[data-sample-id="${approved.id}"]`);
  await clip.click();
  await expect(clip).toHaveClass(/\bactive\b/);
  await expect(inspector.getByRole("heading", { name: "पानी" })).toBeVisible();
  await expect(status).toHaveValue("proposed");
  await expect(list(page)).toHaveCount(3);
  await expect.poll(() => page.locator("video").evaluate((el: HTMLVideoElement) =>
    el.seeking || el.readyState < 2 ? null : Math.round(el.currentTime * 1000))).toBe(approved.startMs);
  expect(await server.api(`/samples/${approved.id}`)).toEqual(approved);
});

test("the annotation context menu is reachable at phone width and Escape creates no revision", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const read = () => server.api(`/samples?sessionId=${id}`);
  const before = await read();
  const target = before.samples.find((sample: any) => sample.signId === "QA2" && sample.repetitionIndex === 2);
  await page.setViewportSize({ width: 480, height: 844 });
  await visit(page, `review/${id}`);
  const clip = page.locator(`.timeline-interval[data-sample-id="${target.id}"]`);
  await clip.click({ button: "right" });
  const menu = page.getByRole("dialog", { name: /^Annotation actions:/ });
  await expect(menu.getByRole("menu", { name: "Annotation actions" })).toBeVisible();
  const bounds = await menu.boundingBox();
  if (!bounds) throw new Error("Missing annotation menu geometry");
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(480);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(844);
  const items = menu.getByRole("menuitem");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem", { name: "Close" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await button(page, "Annotation actions").press("Enter");
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "Close" }).press("Enter");
  await expect(menu).toBeHidden();
  expect(await read()).toEqual(before);
});

test("approval and rejection cannot target a previous annotation while a new one loads", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const { samples } = await server.api(`/samples?sessionId=${id}`);
  const positives = samples.filter((sample: any) => sample.signId === "QA1");
  const [first, second] = positives;
  await expect(button(page, "Approve & next")).toBeEnabled();
  let release: () => void = () => {};
  const hold = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/samples/${second.id}`, async (route) => {
    if (route.request().method() === "GET") await hold;
    await route.continue();
  });
  try {
    await list(page).nth(1).click();
    await expect(page.getByText("Loading annotation…")).toBeVisible();
    await expect(button(page, "Approve & next")).toBeDisabled();
    await expect(button(page, "Reject")).toBeDisabled();
    await page.locator("body").press("a");
    await page.locator("body").press("r");
    await expect.poll(() => server.api(`/samples/${first.id}`)).toMatchObject({ state: "proposed", version: first.version });
  } finally {
    release();
  }
  await expect(button(page, "Approve & next")).toBeEnabled();
  await expect(page.locator(".sample-facts")).toContainText("Repetition2");
});

test("switching review sessions removes the previous session's editable intervals", async ({ page }) => {
  const first = await reviewFixture(server, box.dir, importId);
  const second = await reviewFixture(server, box.dir, importId, "second-review.webm");
  await openEditor(page, first);
  await expect(page.locator(".timeline-interval.active")).toHaveCount(1);
  let release: () => void = () => {};
  const hold = new Promise<void>((resolve) => { release = resolve; });
  await page.route((url) => url.pathname.endsWith("/samples") && url.searchParams.get("sessionId") === second, async (route) => {
    await hold;
    await route.continue();
  });
  try {
    await page.evaluate((id) => { location.hash = `#/review/${id}`; }, second);
    await expect(page.locator("video")).toHaveAttribute("src", `/api/v1/sessions/${second}/source`);
    await expect(page.locator(".timeline-interval")).toHaveCount(0);
    await expect(button(page, "Approve & next")).toBeDisabled();
  } finally {
    release();
  }
  await expect(page.locator(".timeline-interval.active")).toHaveCount(1);
});

test("annotation inspector actions stay reachable and keep the workspace stable at all six widths", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const dir = join(artifacts, "screenshots");
  mkdirSync(dir, { recursive: true });
  for (const [width, height] of allViewports) {
    await page.setViewportSize({ width, height });
    await visit(page, `review/${id}`);
    const narrow = width <= 960;
    const inspector = narrow
      ? page.getByRole("dialog", { name: "Annotation inspector" })
      : page.getByRole("complementary", { name: "Annotation inspector" });
    if (narrow) await button(page, "Toggle annotation inspector").click();
    const heading = inspector.getByRole("heading", { name: longNepali });
    await expect(heading).toBeVisible();
    const playback = page.getByRole("toolbar", { name: "Playback", includeHidden: narrow });
    const before = await playback.boundingBox();
    expect(before).not.toBeNull();
    const headingBox = await heading.boundingBox();
    expect(headingBox!.height).toBeGreaterThan(28);
    const tools = inspector.locator(".editor-inspector-buttons");
    const controls = tools.getByRole("button");
    await expect(controls).toHaveCount(3);
    const closed = await tools.boundingBox();
    expect(closed!.y + closed!.height).toBeLessThanOrEqual(height);
    await page.screenshot({ path: join(dir, `review-inspector-${width}x${height}.png`), animations: "disabled" });
    for (const action of ["Trim", "Relabel", "Details"]) {
      const control = tools.getByRole("button", { name: action });
      await control.click({ trial: true });
      await control.press("Enter");
      await expect(control).toHaveAttribute("aria-expanded", "true");
      const targetId = await control.getAttribute("aria-controls");
      await expect(page.locator(`#${targetId}`)).toBeVisible();
      expect(await control.evaluate((el) => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none")).toBe(true);
      expect(await playback.boundingBox()).toEqual(before);
      await control.press("Enter");
      await expect(control).toHaveAttribute("aria-expanded", "false");
    }
    const documentMetrics = await page.evaluate(() => ({
      horizontal: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      vertical: document.documentElement.scrollHeight - document.documentElement.clientHeight,
    }));
    expect(documentMetrics.horizontal).toBeLessThanOrEqual(1);
    expect(documentMetrics.vertical).toBeLessThanOrEqual(1);
    if (narrow) {
      await page.keyboard.press("Escape");
      await expect(inspector).toBeHidden();
    }
    await button(page, "Approve & next").click({ trial: true });
  }
});
