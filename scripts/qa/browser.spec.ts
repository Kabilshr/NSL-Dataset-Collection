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
  const play = page.getByRole("button", { name: "Play", exact: true });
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
  }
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

test("negative annotations drag in their own lane without touching positives", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  const created = await server.post(`/sessions/${id}/negatives`, { startMs: 20_000, endMs: 22_000, negativeClass: "idle" });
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
  // Positive annotations are unaffected by the negative lane drag.
  const positives = (await server.api(`/samples?sessionId=${id}`)).samples.filter((sample: any) => sample.labelOrdinal > 0);
  expect(positives.every((sample: any) => sample.state !== "invalid")).toBe(true);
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
    await expect(page.getByRole("toolbar", { name: "Playback" })).toBeVisible();
  }
});

test("ruler scrubbing and the playhead grip seek without creating revisions", async ({ page }) => {
  const id = await reviewFixture(server, box.dir, importId);
  await openEditor(page, id);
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
  await page.mouse.move(grip!.x + grip!.width / 2 - 40, grip!.y + grip!.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => Number(await playhead.getAttribute("aria-valuenow"))).toBeLessThan(before + 500);
});

test("Settings reports the running frontend and backend build identifiers", async ({ page }) => {
  await visit(page, "settings");
  await expect(page.getByTestId("build-frontend")).toContainText(/Frontend [0-9a-z]+/);
  await expect(page.getByTestId("build-backend")).toContainText(/Backend [0-9a-z]+/);
  await expect(page.getByTestId("build-served-ui")).toContainText(/Served UI assets\/index-/);
  // Both identifiers come from the same build in the acceptance environment.
  await expect(page.getByTestId("build-mismatch")).toHaveCount(0);
  const meta = await page.locator('meta[name="nsl-build"]').getAttribute("content");
  expect(meta).toMatch(/^[0-9a-f]{7,}$/);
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
