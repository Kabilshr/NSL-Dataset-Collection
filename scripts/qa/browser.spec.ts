import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { artifacts, csv, json, longNepali, reviewFixture, sandbox, vocabulary, type Server } from "./fixture";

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
const list = (page: Page) => page.getByRole("listbox", { name: "Samples" }).getByRole("button");

async function visit(page: Page, route: string) {
  await page.goto(`${server.address}/#/${route}`);
}

async function openEditor(page: Page, id: string) {
  await visit(page, `review/${id}`);
  await page.getByLabel("Filter class").selectOption("positive");
  await expect(list(page)).toHaveCount(4);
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
  for (const [width, height] of viewports) {
    await page.setViewportSize({ width, height });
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

test("editor autosave, persisted history, reset, label correction, approval and rejection", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
  const samples = (await server.api(`/samples?sessionId=${id}`)).samples.filter((s: any) => s.labelOrdinal > 0).sort((a: any, b: any) => a.endMs - b.endMs);
  const second = samples[1];
  const persisted = () => server.api(`/samples/${second.id}`);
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
  await page.getByLabel("Corrected label", { exact: true }).selectOption("QA2");
  await button(page, "Apply").click();
  await expect.poll(async () => (await persisted()).effectiveSignId).toBe("QA2");
  await page.locator("body").press("a");
  await expect.poll(async () => (await persisted()).state).toBe("reviewed");
  await expect(end).toHaveValue(String(samples[2].endMs));
  await page.locator("body").press("r");
  await expect.poll(async () => (await server.api(`/samples/${samples[2].id}`)).state).toBe("invalid");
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
      await page.getByLabel("Filter class").selectOption("positive");
      await list(page).nth(1).click();
    }
    const before = await persisted();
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
    await page.keyboard.press("Escape");
    await page.mouse.up();
    expect(await persisted()).toMatchObject({ version: before.version, startMs: before.startMs, endMs: before.endMs });
    const saved = page.waitForResponse((r) => r.url().endsWith(`/samples/${sample.id}`) && r.request().method() === "PATCH");
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + delta, y, { steps: 5 });
    await page.mouse.up();
    expect((await saved).ok()).toBe(true);
    const after = await persisted();
    expect(after.version).toBe(before.version + 1);
    expect(after).toMatchObject({ startMs: expectedStart, endMs: expectedEnd });
    expect(after.startMs !== before.startMs).toBe(name !== "end handle");
    expect(after.endMs !== before.endMs).toBe(name !== "start handle");
    if (name === "whole interval") expect(after.startMs - before.startMs).toBe(after.endMs - before.endMs);
    await button(page, "Undo").click();
    await expect.poll(persisted).toMatchObject({ startMs: before.startMs, endMs: before.endMs });
    await button(page, "Redo").click();
    await expect.poll(persisted).toMatchObject({ startMs: expectedStart, endMs: expectedEnd });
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
  await expect(page.locator(".editor-item.selected")).toHaveCount(2);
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
  }
  await page.reload();
  await page.getByLabel("Filter class").selectOption("positive");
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
