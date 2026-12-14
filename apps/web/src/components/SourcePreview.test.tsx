import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "@playwright/test";
import { join } from "node:path";

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let page: Page;

// A real Chromium DOM runs React; only the media boundary is deterministic.
// Actual decoded synthetic-video coverage belongs to the served QA suite.
beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "SourcePreview.fixture.tsx")],
    target: "browser",
    define: { "process.env.NODE_ENV": '"development"' },
  });
  if (!build.success) throw new AggregateError(build.logs, "Component fixture build failed");
  const script = await build.outputs[0]!.text();
  server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/fixture.js") return new Response(script, { headers: { "content-type": "text/javascript" } });
      if (path === "/styles.css") return new Response(Bun.file(join(import.meta.dir, "../styles.css")));
      if (path !== "/") return new Response(null, { status: 404 });
      return new Response('<!doctype html><link rel="stylesheet" href="/styles.css"><div id="root" class="editor-preview" style="height:100vh"></div><script type="module" src="/fixture.js"></script>', {
        headers: { "content-type": "text/html" },
      });
    },
  });
  browser = await chromium.launch({ headless: true });
});
beforeEach(async () => {
  page = await browser.newPage();
  await page.goto(server.url.toString());
  await page.waitForFunction(() => Boolean((window as any).previewTest));
  await run("frame");
  await run("settleSeek");
  await run("resetWrites");
});
afterEach(async () => { await page?.close(); });
afterAll(async () => { await browser?.close(); server?.stop(true); });

async function run(method: string, ...args: unknown[]) {
  return page.evaluate(({ method, args }) => (window as any).previewTest[method](...args), { method, args });
}
async function state(): Promise<{ time: number; paused: boolean; seeking: boolean; writes: number[]; playCalls: number; playingEvents: boolean[]; positions: number[] }> {
  return run("state");
}
async function command(name: string, value?: unknown) { await run("command", name, value); }
async function exportDiagnostics(): Promise<any> {
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export diagnostics" }).click();
  const download = await downloadPromise;
  const path = await download.path();
  if (!path) throw new Error("diagnostics download had no path");
  return JSON.parse(await Bun.file(path).text());
}

describe("SourcePreview seek ownership", () => {
  test("an older in-flight seek cannot publish behind the latest scrub target", async () => {
    await command("beginScrub", "playhead");
    await command("seekTo", 2000);
    await run("frame");
    await command("seekTo", 2500);
    await run("resetPositions");
    await run("settleSeek");
    expect((await state()).positions).toEqual([]);
    await run("frame");
    expect((await state()).positions).toEqual([]);
    await run("settleSeek");
    expect((await state()).positions).toEqual([2500]);
  });

  test("coalesces rapid targets and drains only the latest target after native seeked", async () => {
    await command("seekTo", 4000);
    await command("seekTo", 5000);
    await command("seekTo", 6000);
    expect((await state()).writes).toEqual([]);
    await run("frame");
    expect((await state()).writes).toEqual([6]);
    await command("seekTo", 7000);
    await command("seekTo", 8000);
    await run("frame");
    expect((await state()).writes).toEqual([6]);
    await run("settleSeek");
    await run("frame");
    expect((await state()).writes).toEqual([6, 8]);
  });

  test("ignores nonfinite targets and clamps finite targets to source duration", async () => {
    await command("seekTo", NaN);
    await command("seekTo", Infinity);
    await run("frame");
    expect((await state()).writes).toEqual([]);
    await command("seekTo", 20000);
    await run("frame");
    expect((await state()).writes).toEqual([10]);
  });

  test("draft boundary changes do not reposition the native source", async () => {
    await run("render", { startMs: 1500, endMs: 3500 });
    await run("frame");
    expect((await state()).writes).toEqual([]);
  });

  test("obsolete native completion cannot publish or resume the latest requested target", async () => {
    await command("seekTo", 2000);
    await run("frame");
    await command("seekTo", 2500);
    await command("togglePlay");
    await run("resetPositions");
    await run("obsoleteSeek", 2000);
    await run("frame");
    expect((await state()).positions).toEqual([]);
    await run("obsoleteSeek", 2000); // seeking=false is insufficient evidence
    expect((await state()).playCalls).toBe(0);
    expect((await state()).positions).toEqual([]);
    await run("frame");
    await run("settleSeek");
    expect((await state()).positions).toEqual([2500]);
    expect((await state()).playCalls).toBe(1);
  });

  test("native loop settlement permits clock precision and playing advancement", async () => {
    await command("togglePlay");
    await run("nativePlay");
    for (const offset of [2, 50, 90]) {
      await run("nativePosition", 2990);
      await run("enforce");
      await run("resetPositions");
      await run("obsoleteSeek", 1000 + offset);
      expect((await state()).positions).toEqual([1000 + offset]);
      await run("frame");
    }
    expect((await state()).writes).toEqual([1, 1, 1]);
  });

  test("a nearby queued but unissued target cannot settle from an older completion", async () => {
    await command("seekTo", 2000);
    await run("frame");
    await command("seekTo", 2050);
    await run("resetPositions");
    await run("obsoleteSeek", 2002);
    expect((await state()).positions).toEqual([]);
    await run("frame");
    expect((await state()).writes).toEqual([2, 2.05]);
  });

  test("development StrictMode rehearsal preserves the declarative source", async () => {
    await page.goto(`${server.url}?strict`);
    await page.waitForFunction(() => Boolean((window as any).previewTest));
    expect(await page.locator("video").getAttribute("src")).toBe("/synthetic.mp4");
  });

  test("bounded monitoring settles a verified target if native seeked was missed", async () => {
    await command("seekTo", 2300);
    await command("togglePlay");
    await run("frame");
    await run("nativePosition", 2300);
    await run("monitor", 100);
    expect((await state()).positions.at(-1)).toBe(2300);
    expect((await state()).playCalls).toBe(1);
  });

  test("unsettled seek monitoring terminates without retries or fabricated progress", async () => {
    await command("seekTo", 2300);
    await command("togglePlay");
    await run("frame");
    await run("resetPositions");
    await run("monitor", 5001);
    expect((await state()).positions).toEqual([]);
    expect((await state()).playCalls).toBe(0);
    expect((await state()).writes).toEqual([2.3]);
    expect(await page.getByRole("alert").count()).toBe(1);
    expect(await page.getByRole("button", { name: "Play", exact: true }).isEnabled()).toBe(true);
    await run("monitor", 10000);
    expect((await state()).writes).toEqual([2.3]);
    await command("togglePlay");
    await run("settleSeek");
    expect((await state()).playCalls).toBe(1);
  });

  test("replacing a target while native seeking stays bounded even without seeked", async () => {
    await command("seekTo", 2000);
    await run("frame");
    await command("seekTo", 2500);
    await run("frame");
    await run("monitor", 5001);
    expect(await page.getByRole("alert").count()).toBe(1);
    expect((await state()).writes).toEqual([2]);
  });

  test("same-start sample switches explicitly reposition the existing video", async () => {
    await page.locator("video").evaluate((video) => video.setAttribute("data-original", "yes"));
    await command("seekTo", 2500);
    await run("frame");
    await run("settleSeek");
    await run("resetWrites");
    await run("render", { sampleId: "b" });
    await run("frame");
    expect((await state()).writes).toEqual([1]);
    expect(await page.locator("video").count()).toBe(1);
    expect(await page.locator("video").getAttribute("data-original")).toBe("yes");
  });

  test("selection caused by an inactive-clip trim preserves its imperative boundary target", async () => {
    await command("beginScrub", "trim");
    await command("seekTo", 2500);
    await run("render", { sampleId: "b", startMs: 2000, endMs: 4000 });
    await run("frame");
    expect((await state()).writes).toEqual([2.5]);
    await run("settleSeek");
    await command("endScrub");
    expect((await state()).playCalls).toBe(0);
  });

  test("explicit sample navigation owns the preview after an older trim fails", async () => {
    await command("seekTo", 1700);
    await run("frame"); await run("settleSeek");
    await command("beginScrub", "trim");
    await command("seekTo", 2400);
    await run("frame"); await run("settleSeek");
    // The editor selects B and requests its start while A's PATCH is delayed.
    await run("render", { sampleId: "b", startMs: 4000, endMs: 6000, seekRequestMs: 4000 });
    await run("frame"); await run("settleSeek");
    expect((await state()).time).toBe(4);
    await run("resetWrites");
    await command("endScrub", true); // late failed A PATCH
    await run("frame"); await run("settleSeek");
    expect((await state()).time).toBe(4);
    expect((await state()).writes).toEqual([]);
  });

  test("explicit navigation to the same sample supersedes an older trim restoration", async () => {
    await command("seekTo", 1700);
    await run("frame"); await run("settleSeek");
    await command("beginScrub", "trim");
    await command("seekTo", 2400);
    await run("frame"); await run("settleSeek");
    await run("render", { seekRequestMs: 1000 });
    await run("frame"); await run("settleSeek");
    await command("endScrub", true);
    await run("frame"); await run("settleSeek");
    expect((await state()).time).toBe(1);
  });

  test("an old sample completion cannot end a newer sample's trim", async () => {
    await run("beginOwned", "a");
    await command("seekTo", 2400);
    await run("frame"); await run("settleSeek");
    await run("render", { sampleId: "b", startMs: 4000, endMs: 6000, seekRequestMs: 4000 });
    await run("frame"); await run("settleSeek");
    await run("beginOwned", "b");
    await command("seekTo", 4500);
    await run("frame"); await run("settleSeek");
    await run("endOwned", "a");
    await run("frame"); await run("settleSeek");
    expect((await state()).time).toBe(4.5);
    await run("endOwned", "b");
    await run("frame"); await run("settleSeek");
    expect((await state()).time).toBe(4);
  });

  test("source replacement invalidates an older scheduled seek", async () => {
    await command("seekTo", 8000);
    await run("render", { src: "/replacement.mp4", sampleId: "b", startMs: 2000, endMs: 4000 });
    await run("frame");
    expect((await state()).writes).not.toContain(8);
  });

  test("seek requested while loading is replayed when metadata arrives", async () => {
    await run("setLoading");
    await run("render", { src: "/replacement.mp4", seekRequestMs: 6000 });
    await run("frame");
    expect((await state()).writes).toEqual([]);
    await run("metadata");
    await run("frame");
    expect((await state()).writes).toEqual([6]);
  });
});

describe("SourcePreview gesture and playback authority", () => {
  test("cancelled trim restores the pre-gesture native position without playing", async () => {
    await command("seekTo", 1700);
    await run("frame"); await run("settleSeek");
    await command("beginScrub", "trim");
    await command("seekTo", 2400);
    await run("frame"); await run("settleSeek");
    await command("endScrub", true);
    await run("frame"); await run("settleSeek");
    expect((await state()).time).toBe(1.7);
    expect((await state()).playCalls).toBe(0);
  });

  test("trim completion classifies inspection against updated bounds, not pre-render scope", async () => {
    await command("beginScrub", "trim");
    await command("seekTo", 500);
    await run("render", { startMs: 500 });
    await run("frame"); await run("settleSeek");
    await command("endScrub");
    expect(await page.getByText(/Inspecting source/).count()).toBe(0);
  });

  test("scope edits rederive inspection without repositioning the source", async () => {
    await command("seekTo", 500);
    await run("frame"); await run("settleSeek");
    await run("resetWrites");
    await run("render", { startMs: 500 });
    expect(await page.getByText(/Inspecting source/).count()).toBe(0);
    expect((await state()).writes).toEqual([]);
  });

  test("shortening the interval end during playback returns to the current start", async () => {
    await run("nativePlay");
    await run("nativePosition", 3500);
    await run("render", { startMs: 1000, endMs: 2500 });
    await run("frame");
    expect((await state()).writes).toEqual([1]);
    expect((await state()).paused).toBe(false);
    expect(await page.getByText(/Inspecting source/).count()).toBe(0);
  });

  test("shortening the interval end during playback with Loop off stops at the new end", async () => {
    await page.getByRole("checkbox", { name: "Loop" }).uncheck();
    await run("nativePlay");
    await run("nativePosition", 3500);
    await run("render", { startMs: 1000, endMs: 2500 });
    await run("frame");
    expect((await state()).writes).toEqual([2.5]);
    expect((await state()).paused).toBe(true);
  });

  test("shortening the end while a playback seek is outstanding returns to the start", async () => {
    await run("render", { startMs: 4500, endMs: 7800 });
    await run("nativePlay");
    await run("nativePosition", 7600);
    await command("seekTo", 7700);
    await run("render", { startMs: 4500, endMs: 6000 });
    await run("frame");
    expect((await state()).writes).toEqual([4.5]);
    expect((await state()).paused).toBe(false);
    expect(await page.getByText(/Inspecting source/).count()).toBe(0);
  });

  test("shortening the end while a playback seek is outstanding with Loop off stops", async () => {
    await page.getByRole("checkbox", { name: "Loop" }).uncheck();
    await run("render", { startMs: 4500, endMs: 7800 });
    await run("nativePlay");
    await run("nativePosition", 7600);
    await command("seekTo", 7700);
    await run("render", { startMs: 4500, endMs: 6000 });
    await run("frame");
    expect((await state()).writes).toEqual([6]);
    expect((await state()).paused).toBe(true);
  });

  test("a scope change during pending Play does not leave stale playback intent", async () => {
    await command("seekTo", 2300);
    await command("togglePlay");
    await run("render", { startMs: 2500, endMs: 3000 });
    await run("settleSeek");
    expect((await state()).playCalls).toBe(0);
    expect(await page.getByText(/Inspecting source/).count()).toBe(1);
    await command("togglePlay");
    await run("frame");
    expect((await state()).writes).toContain(2.5);
    await run("settleSeek");
    expect((await state()).playCalls).toBe(1);
  });

  test("Play retries the exact failed seek target instead of the old native position", async () => {
    await command("seekTo", 2300);
    await command("togglePlay");
    await run("frame");
    await run("monitor", 5001);
    expect(await page.getByRole("alert").count()).toBe(1);
    await run("nativePosition", 1000);
    await command("togglePlay");
    await run("frame");
    expect((await state()).writes).toEqual([2.3, 2.3]);
    expect((await state()).time).toBe(2.3);
  });

  test("Play retries a timed-out outside inspection from the interval start in one click", async () => {
    await page.getByRole("button", { name: "Edited interval", exact: true }).click();
    await command("seekTo", 9000);
    await run("frame");
    await run("monitor", 5001);
    expect(await page.getByRole("alert").count()).toBe(1);
    await run("nativePosition", 9000);
    await command("togglePlay");
    await run("frame");
    expect((await state()).writes).toEqual([9, 1]);
    await run("settleSeek");
    expect((await state()).time).toBe(1);
    expect((await state()).playCalls).toBe(1);
    expect(await page.getByText(/Inspecting source/).count()).toBe(0);
  });

  test("Pause cancels resume even when an obsolete seeked event arrives", async () => {
    await command("seekTo", 2300);
    await command("togglePlay");
    await run("frame");
    await command("togglePlay");
    await run("obsoleteSeek", 1000);
    await run("frame"); await run("settleSeek");
    expect((await state()).playCalls).toBe(0);
    expect((await state()).paused).toBe(true);
  });

  test("late native play after explicit Pause cannot resurrect cancelled intent", async () => {
    await command("togglePlay");
    await command("togglePlay");
    await run("nativePlay");
    expect((await state()).paused).toBe(true);
    expect(await page.getByRole("button", { name: "Play", exact: true }).isVisible()).toBe(true);
  });

  test("sample selection invalidates an outstanding play rejection", async () => {
    await command("togglePlay");
    await run("render", { sampleId: "b", startMs: 2000, endMs: 4000 });
    await run("rejectRequest", 0);
    expect(await page.getByRole("alert").count()).toBe(0);
    await run("frame"); await run("settleSeek");
    expect((await state()).positions.at(-1)).toBe(2000);
  });

  test("a replaced source rejects a late native play from the old lifecycle", async () => {
    await command("togglePlay");
    await run("render", { src: "/replacement.mp4" });
    await run("nativePlay");
    expect((await state()).paused).toBe(true);
  });

  test("mode change invalidates an outstanding play rejection", async () => {
    await command("togglePlay");
    await page.getByRole("button", { name: "Full source", exact: true }).click();
    await run("rejectRequest", 0);
    expect(await page.getByRole("alert").count()).toBe(0);
  });

  test("mode change cancels pending play intent without requiring a double Play", async () => {
    await command("seekTo", 2300);
    await command("togglePlay");
    await run("frame");
    await page.getByRole("button", { name: "Full source", exact: true }).click();
    await run("settleSeek");
    expect((await state()).playCalls).toBe(0);
    await command("togglePlay");
    expect((await state()).playCalls).toBe(1);
  });

  test("Full source cancels an obsolete scope return but preserves a manual seek", async () => {
    await run("render", { autoStartMs: 2000, autoEndMs: 4000 });
    await run("nativePlay");
    await page.getByRole("button", { name: "Original proposal", exact: true }).click();
    await page.getByRole("button", { name: "Full source", exact: true }).click();
    await run("frame");
    expect((await state()).writes).toEqual([]);
    expect((await state()).paused).toBe(false);
    await command("seekTo", 2300);
    await page.getByRole("button", { name: "Full source", exact: true }).click();
    await run("frame");
    expect((await state()).writes).toEqual([2.3]);
  });

  test("Full source cancels the former interval EOF restart", async () => {
    await run("nativePlay");
    await run("nativeEnd");
    await page.getByRole("button", { name: "Full source", exact: true }).click();
    await run("frame"); await run("settleSeek");
    expect((await state()).writes).toEqual([]);
    expect((await state()).playCalls).toBe(0);
    expect((await state()).time).toBe(10);
  });

  test("sample change preserving manual inspection still invalidates an old play rejection", async () => {
    await command("togglePlay");
    await command("seekTo", 2400);
    await run("render", { sampleId: "b", startMs: 3000, endMs: 4000, seekRequestMs: null });
    await run("rejectRequest", 0);
    expect(await page.getByRole("alert").count()).toBe(0);
    await run("frame"); await run("settleSeek");
    expect((await state()).time).toBe(2.4);
  });

  test("elapsed clock is derived from absolute source position and active scope", async () => {
    await command("seekTo", 2400);
    await run("frame"); await run("settleSeek");
    expect(await page.getByLabel("Playback position", { exact: true }).textContent()).toContain("00:00:02.4");
    expect(await page.locator('[aria-label="Interval elapsed"]').count()).toBe(1);
    expect(await page.getByLabel("Interval elapsed", { exact: true }).textContent()).toContain("00:00:01.4");
    await run("render", { startMs: 2000 });
    expect(await page.getByLabel("Interval elapsed", { exact: true }).textContent()).toContain("00:00:00.4");
  });

  test("elapsed derives from raw native time at a non-tenth interval boundary", async () => {
    await run("render", { startMs: 5650, endMs: 7800 });
    await command("seekTo", 5650);
    await run("frame"); await run("settleSeek");
    expect(await page.getByLabel("Interval elapsed", { exact: true }).textContent()).toBe("elapsed 00:00:00.0");
  });
  test("keeps the full video and clickable playback controls inside desktop and phone viewports", async () => {
    for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [900, 900], [480, 844]] as const) {
      await page.setViewportSize({ width, height });
      const layout = await page.evaluate(() => {
        const toolbar = document.querySelector('[role="toolbar"]')!;
        const button = toolbar.querySelector("button")!;
        const box = toolbar.getBoundingClientRect();
        const hit = button.getBoundingClientRect();
        const video = document.querySelector("video")!;
        return {
          toolbarBottom: box.bottom, toolbarRight: box.right,
          videoHeight: video.getBoundingClientRect().height,
          fit: getComputedStyle(video).objectFit,
          clickable: button.contains(document.elementFromPoint(hit.x + hit.width / 2, hit.y + hit.height / 2)),
          overflow: document.documentElement.scrollWidth > innerWidth,
        };
      });
      expect(layout.toolbarBottom).toBeLessThanOrEqual(height);
      expect(layout.toolbarRight).toBeLessThanOrEqual(width);
      expect(layout.videoHeight).toBeGreaterThanOrEqual(120);
      expect(layout.fit).toBe("contain");
      expect(layout.clickable).toBe(true);
      expect(layout.overflow).toBe(false);
    }
  });

  test("trim pauses playback and never resumes it on release", async () => {
    await run("nativePlay");
    await command("beginScrub", "trim");
    expect((await state()).paused).toBe(true);
    await command("endScrub");
    expect((await state()).playCalls).toBe(0);
  });

  test("ordinary scrubbing resumes prior playing intent only after the last seek settles", async () => {
    await run("nativePlay");
    await command("beginScrub", "playhead");
    await command("seekTo", 2000);
    await run("frame");
    await command("endScrub");
    expect((await state()).playCalls).toBe(0);
    await run("settleSeek");
    expect((await state()).playCalls).toBe(1);
  });

  test("an explicit playback action supersedes automatic scrub resume", async () => {
    await run("nativePlay");
    await command("beginScrub", "playhead");
    await command("togglePlay");
    await command("endScrub");
    await run("frame");
    await run("settleSeek");
    expect((await state()).playCalls).toBe(1);
  });

  test("outside-scope inspection holds its target instead of looping back", async () => {
    await command("beginScrub", "playhead");
    await command("seekTo", 6000);
    await run("frame");
    await run("settleSeek");
    await command("endScrub");
    await run("enforce");
    expect((await state()).time).toBe(6);
    expect(await page.getByText(/inspecting source/i).count()).toBeGreaterThan(0);
  });

  test("Play from outside-scope inspection resumes the selected interval", async () => {
    await command("seekTo", 6000);
    await run("frame");
    await run("settleSeek");
    await command("togglePlay");
    await run("frame");
    expect((await state()).time).toBe(1);
    expect((await state()).playCalls).toBe(0);
    await run("settleSeek");
    expect((await state()).playCalls).toBe(1);
    expect(await page.getByText(/inspecting source/i).count()).toBe(0);
  });

  test("explicit full-source mode plays an inspected position without selected-interval clamping", async () => {
    await command("seekTo", 6000);
    await run("frame");
    await run("settleSeek");
    await page.getByRole("button", { name: "Full source", exact: true }).dispatchEvent("click");
    await command("togglePlay");
    await run("nativePlay");
    await run("enforce");
    expect((await state()).time).toBe(6);
    expect(await page.getByText(/inspecting source/i).count()).toBe(0);
    expect(await page.getByRole("button", { name: "Full source", exact: true }).getAttribute("aria-pressed")).toBe("true");
  });

  test("resolved play promises do not invent playing state before native play", async () => {
    await command("togglePlay");
    await run("resolvePlay");
    expect(await page.getByRole("button", { name: "Play", exact: true }).isVisible()).toBe(true);
    expect((await state()).playingEvents).not.toContain(true);
    await run("nativePlay");
    expect(await page.getByRole("button", { name: "Pause", exact: true }).isVisible()).toBe(true);
    expect((await state()).playingEvents.at(-1)).toBe(true);
    await run("nativePause");
    expect((await state()).playingEvents.at(-1)).toBe(false);
  });

  test("source-end loop restart does not flash Play or enqueue another seek", async () => {
    await page.getByRole("button", { name: "Full source", exact: true }).click();
    await run("nativePlay");
    await run("nativeEnd");
    expect(await page.getByRole("button", { name: "Pause", exact: true }).isVisible()).toBe(true);
    await run("nativeEnd");
    await run("frame");
    await run("settleSeek");
    expect((await state()).writes).toEqual([0]);
    expect((await state()).playCalls).toBe(1);
    expect((await state()).playingEvents).toEqual([true]);
  });

  test("when EOF arrives before interval enforcement, Loop off lands at the exact edited end", async () => {
    await run("render", { endMs: 9990 });
    await command("toggleLoop");
    await run("nativePlay");
    await run("nativeEnd");
    await run("frame");
    await run("settleSeek");
    expect((await state()).time).toBe(9.99);
    expect(await page.getByRole("button", { name: "Play", exact: true }).isVisible()).toBe(true);
  });

  test("late selection without a seek request preserves a newer inspection position", async () => {
    await command("seekTo", 2400);
    await run("frame");
    await run("settleSeek");
    await run("render", { sampleId: "b", startMs: 3000, endMs: 4000, seekRequestMs: null });
    await run("frame");
    expect((await state()).time).toBe(2.4);
  });

  test("disabling Loop during an EOF restart leaves playback stopped", async () => {
    await page.getByRole("button", { name: "Full source", exact: true }).click();
    await run("nativePlay");
    await run("nativeEnd");
    await command("toggleLoop");
    await run("frame");
    await run("settleSeek");
    expect((await state()).writes).toEqual([]);
    expect((await state()).playCalls).toBe(0);
    expect(await page.getByRole("button", { name: "Play", exact: true }).isVisible()).toBe(true);
  });

  test("Play preserves the latest queued in-range seek and a second toggle cancels playback", async () => {
    await command("seekTo", 2300);
    await command("togglePlay");
    await command("togglePlay");
    await run("frame");
    await run("settleSeek");
    expect((await state()).writes).toEqual([2.3]);
    expect((await state()).playCalls).toBe(0);
  });

  test("blocked native playback leaves Play available for retry", async () => {
    await command("togglePlay");
    await run("rejectPlay");
    expect(await page.getByRole("button", { name: "Play", exact: true }).isEnabled()).toBe(true);
    await command("togglePlay");
    await run("nativePlay");
    expect(await page.getByRole("alert").count()).toBe(0);
  });

  test("a stale rejected play request cannot put a replacement source in error", async () => {
    await command("togglePlay");
    await run("render", { src: "/replacement.mp4", sampleId: "b" });
    await run("rejectPlay");
    expect(await page.getByRole("alert").count()).toBe(0);
    expect(await page.getByRole("button", { name: "Pause", exact: true }).count()).toBe(0);
  });

  test("playEdited exits full-source inspection and seeks the edited start", async () => {
    await command("seekTo", 7000);
    await run("frame");
    await run("settleSeek");
    await command("playEdited");
    await run("frame");
    expect((await state()).time).toBe(1);
  });
});

describe("Playback diagnostics opt-in", () => {
  test("has no diagnostic affordance without the explicit URL opt-in", async () => {
    expect(await page.getByRole("button", { name: "Export diagnostics" }).count()).toBe(0);
  });

  test("exports allowlisted local evidence, media events, seeks and presented time", async () => {
    await page.goto(`${server.url}?diag=playback`);
    await page.waitForFunction(() => Boolean((window as any).previewTest));
    expect(await page.getByRole("button", { name: "Export diagnostics" }).count()).toBe(1);
    await run("nativePlay");
    await run("enforce", 1.5);
    await run("nativePause");
    await run("enforce", 2.25);
    await run("mediaEvent", "seeking");
    await command("seekTo", 2000);
    await run("frame");
    await run("settleSeek");
    await command("toggleLoop");
    await page.getByRole("button", { name: "Full source", exact: true }).click();
    const data = await exportDiagnostics();
    expect(data.schema).toBe("nsl.playback-diagnostic.v1");
    expect(data.build).toEqual({
      frontend: { commit: "dev", builtAt: "" },
      backend: { commit: "backend-test", builtAt: "2026-01-01T00:00:00.000Z" },
      servedUi: { main: "index-test.js", builtAt: 1 },
    });
    expect(data.presentedMs).toBe(2250);
    const events = data.events as Array<Record<string, unknown>>;
    expect(events.length).toBeLessThanOrEqual(1000);
    expect(events.some((event) => event.event === "play")).toBe(true);
    expect(events.some((event) => event.event === "pause")).toBe(true);
    expect(events.some((event) => event.event === "seeking")).toBe(true);
    expect(events.some((event) => event.kind === "seek" && event.event === "queued" && event.targetMs === 2000)).toBe(true);
    expect(events.some((event) => event.kind === "seek" && event.event === "issued" && event.targetMs === 2000)).toBe(true);
    expect(events.some((event) => event.kind === "seek" && event.event === "settled" && event.targetMs === 2000)).toBe(true);
    expect(events.some((event) => event.event === "loop" && event.loop === false)).toBe(true);
    expect(events.some((event) => event.event === "mode" && event.effectiveMode === "full")).toBe(true);
    const text = JSON.stringify(data);
    for (const forbidden of [
      "synthetic.mp4", "/synthetic", "sampleId", "sessionId", "participant",
      "dataDir", "replacement.mp4", "backend-test.js", "index-test.js/css",
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });

  test("the animation-frame fallback does not report native clock time as a presented frame", async () => {
    await page.goto(`${server.url}?diag=playback&no-frame-callback`);
    await page.waitForFunction(() => Boolean((window as any).previewTest));
    await run("frame");
    await run("settleSeek");
    await run("nativePlay");
    await run("nativePosition", 1500);
    await run("frame");
    const data = await exportDiagnostics();
    expect(data.frameClock).toBe("none");
    expect(data.presentedMs).toBeNull();
    expect(data.events.at(-1)).toMatchObject({ nativeMs: 1500, presentedAtMs: null });
  });

  test("resets buffered evidence across a source switch under Strict Mode", async () => {
    await page.goto(`${server.url}?diag=playback&strict`);
    await page.waitForFunction(() => Boolean((window as any).previewTest));
    await run("nativePlay");
    await run("render", { src: "/replacement.mp4", sampleId: "b", startMs: 2000, endMs: 4000 });
    await run("frame");
    await run("mediaEvent", "waiting");
    const data = await exportDiagnostics();
    const events = data.events as Array<Record<string, unknown>>;
    expect(events[0]).toMatchObject({
      kind: "lifecycle", event: "reset", reason: "source-change", presentedMs: null,
      pendingMs: 2000, inFlightMs: null, gesture: null, wantsPlay: false,
    });
    expect(events.some((event) => event.event === "source")).toBe(true);
    expect(events.some((event) => event.event === "sample-selected")).toBe(true);
    expect(events.filter((event) => event.event === "waiting")).toHaveLength(1);
    expect(events.some((event) => event.event === "play")).toBe(false);
    expect(JSON.stringify(data)).not.toContain("replacement.mp4");
    expect(JSON.stringify(data)).not.toContain("synthetic.mp4");
  });
});
