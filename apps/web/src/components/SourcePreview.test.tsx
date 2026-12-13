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
