import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chromium, expect as pwExpect, type Browser, type Page } from "@playwright/test";
import { closeSync, openSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VocabularyIssue, VocabularyPreview } from "@nsl/contracts";
import type { ImportQueueItem } from "./import-queue";
import { VOCABULARY_CSV_TEMPLATE } from "./ImportDialog";


async function withBundleLock<T>(action: () => Promise<T>): Promise<T> {
  const lockPath = join(tmpdir(), "nsl-web-test-bundle.lock");
  const deadline = Date.now() + 30_000;
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = openSync(lockPath, "wx");
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await Bun.sleep(10);
    }
  }
  try {
    return await action();
  } finally {
    closeSync(fd);
    try {
      unlinkSync(lockPath);
    } catch {
      /* best effort cleanup */
    }
  }
}
let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let page: Page;

const fixtureSource = `
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ImportDialog } from ${JSON.stringify(join(import.meta.dir, "ImportDialog"))};

const calls = [];
let externalSetOpen = () => undefined;
let externalSetBusy = () => undefined;
let externalSetItems = () => undefined;

function Harness() {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [items, setItems] = useState([]);
  externalSetOpen = setOpen;
  externalSetBusy = setBusy;
  externalSetItems = setItems;
  return (
    <div>
      <h1>Vocabulary screen</h1>
      <ImportDialog
        open={open}
        onOpenChange={(next) => {
          calls.push(["openChange", next]);
          setOpen(next);
        }}
        items={items}
        busy={busy}
        onFiles={(files) => calls.push(["files", files.map((file) => file.name)])}
        onRemove={(itemId) => {
          calls.push(["remove", itemId]);
          setItems((current) => current.filter((item) => item.id !== itemId));
        }}
        onNameChange={(itemId, name) => {
          calls.push(["nameChange", itemId, name]);
          setItems((current) =>
            current.map((item) => (item.id === itemId ? { ...item, name } : item)),
          );
        }}
        onResolve={(itemId, choice) => calls.push(["resolve", itemId, choice])}
        onImport={() => {
          calls.push(["import"]);
        }}
      />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
(window as any).importDialogTest = {
  setOpen(next) {
    externalSetOpen(next);
  },
  setBusy(next) {
    externalSetBusy(next);
  },
  setItems(next) {
    externalSetItems(next);
  },
  calls() {
    return calls.slice();
  },
  resetCalls() {
    calls.length = 0;
  },
};
`;

beforeAll(async () => {
  const outPath = join(
    tmpdir(),
    `nsl-web-fixture-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.js`,
  );
  const buildScript = `
import { writeFileSync } from "node:fs";
const build = await Bun.build({
  entrypoints: ["fixture"],
  plugins: [{
    name: "fixture",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^fixture$/ }, () => ({ path: "fixture", namespace: "fixture" }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
        contents: ${JSON.stringify(fixtureSource)},
        loader: "tsx",
        resolveDir: ${JSON.stringify(import.meta.dir)},
      }));
    },
  }],
  target: "browser",
  define: { "process.env.NODE_ENV": '"development"' },
});
if (!build.success) {
  console.error(build.logs.map(String).join("\\n"));
  process.exit(1);
}
writeFileSync(${JSON.stringify(outPath)}, await build.outputs[0].text());
`;
  const build = await withBundleLock(async () =>
    Bun.spawnSync([process.execPath, "-e", buildScript], {
      cwd: join(import.meta.dir, "../.."),
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  if (build.exitCode !== 0) {
    throw new Error(`Fixture build failed: ${build.stderr.toString()}`);
  }
  const script = await Bun.file(outPath).text();
  unlinkSync(outPath);
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/fixture.js") {
        return new Response(script, { headers: { "content-type": "text/javascript" } });
      }
      if (path === "/styles.css") {
        return new Response(Bun.file(join(import.meta.dir, "../styles.css")));
      }
      if (path !== "/") return new Response(null, { status: 404 });
      return new Response(
        '<!doctype html><link rel="stylesheet" href="/styles.css"><div id="root"></div><script type="module" src="/fixture.js"></script>',
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  browser = await chromium.launch({ headless: true });
});

beforeEach(async () => {
  page = await browser.newPage();
  await page.goto(server.url.toString());
  await page.waitForFunction(() => Boolean((window as any).importDialogTest));
});

afterEach(async () => {
  await page?.close();
});

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

async function setOpen(open: boolean) {
  await page.evaluate((value) => (window as any).importDialogTest.setOpen(value), open);
}

async function setBusy(busy: boolean) {
  await page.evaluate((value) => (window as any).importDialogTest.setBusy(value), busy);
}

async function setItems(items: Array<Record<string, unknown>>) {
  await page.evaluate((value) => (window as any).importDialogTest.setItems(value), items);
}

async function calls(): Promise<unknown[][]> {
  return page.evaluate(() => (window as any).importDialogTest.calls());
}

async function resetCalls() {
  await page.evaluate(() => (window as any).importDialogTest.resetCalls());
}

function preview(overrides: Partial<VocabularyPreview> = {}): VocabularyPreview {
  return {
    format: "csv",
    sha256: "a".repeat(64),
    rows: [
      { ordinal: 1, signId: "S1", labelNe: "घर", labelEn: "House" },
      { ordinal: 2, signId: "S2", labelNe: "पानी", labelEn: "Water" },
    ],
    issues: [],
    valid: true,
    ...overrides,
  };
}

type QueueItemLike = Omit<ImportQueueItem, "file"> & {
  issues: VocabularyIssue[];
};

function item(overrides: Partial<QueueItemLike> & { id: string; fileName: string }): QueueItemLike {
  return {
    name: "Set name",
    status: "ready",
    issues: [],
    preview: preview(),
    ...overrides,
  };
}

async function openDialog() {
  await setOpen(true);
  await pwExpect(page.getByRole("dialog", { name: "Import vocabulary files" })).toBeVisible();
}

describe("ImportDialog", () => {
  test("has no raw file input while closed and renders shared modal guidance, template link and native multi-file input", async () => {
    await pwExpect(page.locator('input[type="file"]')).toHaveCount(0);
    await openDialog();

    const dialog = page.getByRole("dialog", { name: "Import vocabulary files" });
    await pwExpect(dialog).toHaveClass(/ui-modal/);
    await pwExpect(page.locator(".ui-modal-overlay")).toHaveCount(1);
    await pwExpect(dialog).toContainText(/CSV or XLSX/);
    await pwExpect(dialog).toContainText(/8 MiB/);
    await pwExpect(dialog).toHaveAccessibleDescription(/CSV or XLSX/);

    const template = dialog.getByRole("link", { name: "Download CSV template" });
    await pwExpect(template).toBeVisible();
    expect(await template.getAttribute("download")).toBe("vocabulary-template.csv");
    const href = await template.getAttribute("href");
    expect(href?.startsWith("data:text/csv;charset=utf-8,")).toBe(true);
    const decoded = decodeURIComponent(href!.slice("data:text/csv;charset=utf-8,".length));
    expect(decoded).toBe(VOCABULARY_CSV_TEMPLATE);
    const [header, firstRow] = decoded.trim().split(/\r?\n/);
    expect(header).toBe("sign_id,label_ne,label_en,kind,repetitions");
    const columns = firstRow!.split(",");
    expect(columns[0]).toBeTruthy();
    expect(columns[1]).toBeTruthy();
    expect(VOCABULARY_CSV_TEMPLATE).toContain("sign_id");
    expect(VOCABULARY_CSV_TEMPLATE).not.toContain("undefined");

    const input = dialog.getByLabel("Vocabulary files", { exact: true });
    await pwExpect(input).toHaveAttribute("type", "file");
    await pwExpect(input).toHaveAttribute("multiple", "");
    await pwExpect(input).toHaveAttribute("accept", /\.csv/);
    await pwExpect(input).toHaveAttribute("accept", /\.xlsx/);

    // The native input is visually hidden but remains the real accessible control.
    const inputBox = await input.boundingBox();
    expect(inputBox).not.toBeNull();
    expect(inputBox!.width).toBeLessThanOrEqual(2);
    expect(inputBox!.height).toBeLessThanOrEqual(2);
    const inputId = await input.getAttribute("id");
    expect(inputId).toBeTruthy();
    expect(await page.evaluate((id) => {
      const label = document.querySelector(`label[for="${id}"]`);
      return label?.textContent?.trim() ?? null;
    }, inputId)).toBe("Vocabulary files");
    const browse = dialog.getByRole("button", { name: "Browse files", exact: true });
    await pwExpect(browse).toBeVisible();
    await pwExpect(browse).toBeEnabled();
    await pwExpect(browse).toHaveAttribute("aria-controls", inputId!);

    await input.setInputFiles([
      { name: "one.csv", mimeType: "text/csv", buffer: Buffer.from("sign_id,label_ne\nS1,घर\n") },
      { name: "two.xlsx", mimeType: "application/octet-stream", buffer: Buffer.from("xlsx") },
    ]);
    expect(await calls()).toEqual([["files", ["one.csv", "two.xlsx"]]]);

    // The hidden native input remains keyboard reachable, and the styled Browse
    // button opens the native chooser from the keyboard.
    await resetCalls();
    await browse.focus();
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe("Vocabulary files");
    await browse.focus();
    const chooserPromise = page.waitForEvent("filechooser");
    await page.keyboard.press("Enter");
    const chooser = await chooserPromise;
    await chooser.setFiles({
      name: "browse.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("sign_id,label_ne\nS1,घर\n"),
    });
    let browseRecorded = false;
    for (let attempt = 0; attempt < 50 && !browseRecorded; attempt += 1) {
      browseRecorded = (await calls()).some(
        (call) => call[0] === "files" && JSON.stringify(call[1]) === JSON.stringify(["browse.csv"]),
      );
      if (!browseRecorded) await Bun.sleep(20);
    }
    expect(browseRecorded).toBe(true);

    await setOpen(false);
    await pwExpect(page.getByRole("dialog")).toHaveCount(0);
    await pwExpect(page.locator('input[type="file"]')).toHaveCount(0);
  });

  test("shows per-file editable names, statuses, removal, preview counts and expandable issues/errors", async () => {
    await openDialog();
    const issue: VocabularyIssue = {
      row: 2,
      field: "labelNe",
      message: "Nepali label is required",
      severity: "error",
    };
    await setItems([
      item({
        id: "good",
        fileName: "good.csv",
        name: "Good set",
        status: "ready",
        preview: preview({ rows: [{ ordinal: 1, signId: "S1", labelNe: "घर" }] }),
      }),
      item({
        id: "bad",
        fileName: "bad.csv",
        name: "Bad set",
        status: "invalid",
        preview: preview({ rows: [], issues: [issue], valid: false }),
        issues: [issue],
        message: "Validation failed",
      }),
      item({
        id: "broken",
        fileName: "broken.xlsx",
        name: "Broken set",
        status: "error",
        issues: [],
        error: "EACCES /private/technical/path",
      }),
      item({
        id: "blank",
        fileName: "blank.csv",
        name: "   ",
        status: "ready",
      }),
    ]);

    const queue = page.getByRole("list", { name: "Import queue" });
    const good = queue.getByRole("listitem").filter({ hasText: "good.csv" });
    const bad = queue.getByRole("listitem").filter({ hasText: "bad.csv" });
    const broken = queue.getByRole("listitem").filter({ hasText: "broken.xlsx" });
    const blank = queue.getByRole("listitem").filter({ hasText: "blank.csv" });

    await pwExpect(good).toContainText("Ready · 1 sign");
    const goodName = good.getByLabel("Set name for good.csv");
    await pwExpect(goodName).toHaveValue("Good set");
    await pwExpect(goodName).toHaveAttribute("maxLength", "120");
    await resetCalls();
    await goodName.fill("Renamed set");
    await pwExpect(goodName).toHaveValue("Renamed set");
    expect(await calls()).toEqual([["nameChange", "good", "Renamed set"]]);

    // Issues and technical errors are collapsed behind an explicit disclosure.
    await pwExpect(bad).toContainText("Invalid file");
    const issueText = bad.getByText(/Row 2 · labelNe: Nepali label is required/);
    await pwExpect(issueText).toBeHidden();
    await bad.locator("summary").click();
    await pwExpect(issueText).toBeVisible();
    await pwExpect(broken).toContainText("Import failed");
    const rawError = broken.getByText("EACCES /private/technical/path");
    await pwExpect(rawError).toBeHidden();
    await broken.locator("summary").click();
    await pwExpect(rawError).toBeVisible();

    await pwExpect(blank).toContainText("Set name is required.");
    await pwExpect(blank.getByLabel("Set name for blank.csv")).toHaveAttribute("aria-invalid", "true");

    await resetCalls();
    await bad.getByRole("button", { name: "Remove bad.csv" }).click();
    await pwExpect(bad).toHaveCount(0);
    expect(await calls()).toEqual([["remove", "bad"]]);
  });

  test("offers explicit duplicate reuse/separate choices and shows recorded decisions", async () => {
    await openDialog();
    await setItems([
      item({
        id: "dup-set",
        fileName: "repeat.csv",
        name: "repeat",
        status: "needs-choice",
        hadChoice: true,
        preview: preview({ sha256: "1234567890abcdef".repeat(4) }),
        duplicate: {
          existingSetId: "set_1",
          existingSetName: "Signs set",
          existingImportId: "imp_1",
        },
      }),
      item({
        id: "dup-import",
        fileName: "import-only.csv",
        name: "import-only",
        status: "needs-choice",
        hadChoice: true,
        preview: preview({ sha256: "abcdef1234567890".repeat(4) }),
        duplicate: { existingImportId: "imp_only" },
      }),
      item({
        id: "decided",
        fileName: "decided.csv",
        name: "decided",
        status: "ready",
        hadChoice: true,
        decision: "separate",
        preview: preview({ sha256: "fedcba0987654321".repeat(4) }),
        duplicate: {
          existingSetId: "set_1",
          existingSetName: "Signs set",
          existingImportId: "imp_1",
        },
      }),
    ]);

    const setGroup = page.getByRole("group", { name: "Choose how to import repeat.csv" });
    await pwExpect(setGroup).toContainText("Signs set");
    await pwExpect(setGroup).toContainText("SHA-256");
    await resetCalls();
    await setGroup.getByRole("button", { name: "Reuse existing set" }).click();
    await setGroup.getByRole("button", { name: "Create separate set" }).click();
    expect(await calls()).toEqual([
      ["resolve", "dup-set", "reuse"],
      ["resolve", "dup-set", "separate"],
    ]);

    const importGroup = page.getByRole("group", { name: "Choose how to import import-only.csv" });
    await pwExpect(importGroup.getByRole("button", { name: "Reuse existing import" })).toBeVisible();
    await pwExpect(importGroup.getByRole("button", { name: "Import separately" })).toBeVisible();

    const decidedGroup = page.getByRole("group", { name: "Choose how to import decided.csv" });
    await pwExpect(decidedGroup.getByRole("button", { name: "Create separate set" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await pwExpect(decidedGroup).toContainText(/separate set/i);
    expect(await calls()).not.toContainEqual(["import"]);
    expect(await calls()).not.toContainEqual(["openChange", false]);
  });

  test("counts actionable new-set outcomes, disables controls while busy and keeps results visible until closed", async () => {
    await openDialog();
    const duplicate = {
      existingSetId: "set_1",
      existingSetName: "Signs set",
      existingImportId: "imp_1",
    };
    await setItems([
      item({ id: "a", fileName: "a.csv", name: "A" }),
      item({
        id: "b",
        fileName: "b.csv",
        name: "B",
        hadChoice: true,
        decision: "separate",
        duplicate,
      }),
      item({
        id: "c",
        fileName: "c.csv",
        name: "C",
        hadChoice: true,
        decision: "reuse",
        duplicate: { existingImportId: "imp_only" },
      }),
      item({ id: "blank", fileName: "blank.csv", name: " " }),
      item({ id: "choice", fileName: "choice.csv", name: "Choice", status: "needs-choice", duplicate }),
      item({ id: "invalid", fileName: "invalid.csv", name: "Invalid", status: "invalid" }),
      item({ id: "failed", fileName: "failed.csv", name: "Failed", status: "error", error: "boom" }),
    ]);

    const primary = page.getByRole("button", { name: "Import 3 sets" });
    await pwExpect(primary).toBeEnabled();
    await pwExpect(page.getByRole("status")).toContainText("4 ready");
    await resetCalls();
    await primary.click();
    expect(await calls()).toEqual([["import"]]);
    // The dialog never auto-closes after the import action.
    await pwExpect(page.getByRole("dialog")).toBeVisible();

    await setItems([
      item({ id: "imported", fileName: "imported.csv", name: "Imported", status: "imported", setId: "set_a", message: "Created set “Imported”" }),
      item({ id: "reused", fileName: "reused.csv", name: "Reused", status: "reused", setId: "set_b", message: "Reused existing set “Reused”" }),
      item({ id: "invalid", fileName: "invalid.csv", name: "Invalid", status: "invalid" }),
      item({ id: "failed", fileName: "failed.csv", name: "Failed", status: "error", error: "boom" }),
    ]);
    const status = page.getByRole("status");
    await pwExpect(status).toContainText("2 of 4 files succeeded · 1 imported · 1 reused · 1 invalid · 1 failed");
    await pwExpect(page.getByRole("list", { name: "Import queue" })).toContainText("Created set “Imported”");
    await pwExpect(page.getByRole("list", { name: "Import queue" })).toContainText("Reused existing set “Reused”");
    await pwExpect(page.getByRole("button", { name: "Import 0 sets" })).toBeDisabled();
    await pwExpect(page.getByRole("dialog")).toBeVisible();

    await setItems([item({ id: "a", fileName: "a.csv", name: "A" })]);
    await setBusy(true);
    const dialog = page.getByRole("dialog");
    await pwExpect(dialog.getByLabel("Vocabulary files", { exact: true })).toBeDisabled();
    await pwExpect(dialog.getByLabel("Set name for a.csv")).toBeDisabled();
    await pwExpect(dialog.getByRole("button", { name: "Browse files", exact: true })).toBeDisabled();
    await pwExpect(dialog.getByRole("button", { name: "Remove a.csv" })).toBeDisabled();
    await pwExpect(dialog.getByRole("button", { name: /^Import 1 set/ })).toBeDisabled();
    await pwExpect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await resetCalls();
    await page.keyboard.press("Escape");
    await pwExpect(dialog).toBeVisible();
    expect(await calls()).not.toContainEqual(["openChange", false]);

    await setBusy(false);
    await pwExpect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();
    await page.keyboard.press("Escape");
    await pwExpect(page.getByRole("dialog")).toHaveCount(0);
    expect(await calls()).toContainEqual(["openChange", false]);

    await openDialog();
    await resetCalls();
    await page.getByRole("button", { name: "Cancel" }).click();
    await pwExpect(page.getByRole("dialog")).toHaveCount(0);
    expect(await calls()).toContainEqual(["openChange", false]);
  });
});
