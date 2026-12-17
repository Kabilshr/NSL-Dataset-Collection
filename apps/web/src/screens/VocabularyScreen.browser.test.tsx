import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chromium, expect as pwExpect, type Browser, type Page } from "@playwright/test";
import { closeSync, openSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function withBundleLock<T>(action: () => Promise<T>): Promise<T> {
  const lockPath = join(tmpdir(), "nsl-web-test-bundle.lock");
  const deadline = Date.now() + 30_000;
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = openSync(lockPath, "wx");
    } catch {
      if (Date.now() > deadline) throw new Error("timed out waiting for web test bundle lock");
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
import { VocabularyScreen } from ${JSON.stringify(join(import.meta.dir, "VocabularyScreen"))};

const calls = [];
const setDelays = {};
const sha = "a".repeat(64);

function makeSet(id, name, sourceName, extras = {}) {
  return {
    id,
    name,
    createdAtMs: 1,
    updatedAtMs: 2,
    currentVersionId: "ver_" + id,
    versionNo: 1,
    sourceImportId: "imp_" + id,
    sourceName,
    sha256: sha,
    format: "csv",
    signCount: 2,
    selectedSignCount: 2,
    defaultRepetitions: 2,
    totalAttempts: 4,
    ...extras,
  };
}

function makeDetail(set) {
  return {
    set,
    versions: [{
      id: set.currentVersionId,
      setId: set.id,
      versionNo: 1,
      sourceImportId: set.sourceImportId,
      sourceName: set.sourceName,
      sha256: set.sha256,
      format: set.format,
      signCount: 2,
      selectedSignCount: 2,
      defaultRepetitions: 2,
      totalAttempts: 4,
      createdAtMs: 1,
      selections: [{ ordinal: 1 }, { ordinal: 2 }],
    }],
  };
}

function makeImportDetail(id, sourceName) {
  return {
    id,
    sourceName,
    sha256: sha,
    format: "csv",
    rowCount: 2,
    createdAtMs: 1,
    rows: [
      { ordinal: 1, signId: "S1", labelNe: "घर", labelEn: "House", kind: "static" },
      { ordinal: 2, signId: "S2", labelNe: "पानी", labelEn: "Water", kind: "dynamic" },
    ],
  };
}

const setA = makeSet("set_a", "Set A", "set-a.csv");
const setB = makeSet("set_b", "Set B", "set-b.csv");
const setC = makeSet("set_c", "Archived set", "archived-set.csv", { archivedAtMs: 50 });
const setD = makeSet("set_d", "nsl_test_vocabulary_fixed", "nsl_test_vocabulary_fixed.csv");
let failNextArchive = false;
const details = {
  set_a: makeDetail(setA),
  set_b: makeDetail(setB),
  set_c: makeDetail(setC),
  set_d: makeDetail(setD),
};
const imports = {
  imp_set_a: makeImportDetail("imp_set_a", "set-a.csv"),
  imp_set_b: makeImportDetail("imp_set_b", "set-b.csv"),
  imp_set_c: makeImportDetail("imp_set_c", "archived-set.csv"),
  imp_set_d: makeImportDetail("imp_set_d", "nsl_test_vocabulary_fixed.csv"),
};

const appState = {
  api: {
    getVocabularySet: async (id) => {
      calls.push(["getSet", id]);
      await new Promise((resolve) => setTimeout(resolve, setDelays[id] ?? 15));
      if (!details[id]) throw new Error("Missing set " + id);
      return details[id];
    },
    getVocabularyImport: async (id) => {
      calls.push(["getImport", id]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (!imports[id]) throw new Error("Missing import " + id);
      return imports[id];
    },
    renameVocabularySet: async (id, name) => {
      calls.push(["renameSet", id, name]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const next = { ...details[id].set, name, updatedAtMs: 3 };
      details[id] = { ...details[id], set: next };
      return next;
    },
    duplicateVocabularySet: async (id, input) => {
      calls.push(["duplicateSet", id, input.name]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const copy = makeSet("set_copy", input.name, details[id].set.sourceName);
      details.set_copy = makeDetail(copy);
      imports.imp_set_copy = makeImportDetail("imp_set_copy", copy.sourceName);
      return details.set_copy;
    },
    archiveVocabularySet: async (id) => {
      calls.push(["archiveSet", id]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (failNextArchive) {
        failNextArchive = false;
        throw new Error("Archive rejected");
      }
      const next = { ...details[id].set, archivedAtMs: 60 };
      details[id] = { ...details[id], set: next };
      return next;
    },
    previewVocabulary: async (file, targetSetId) => {
      calls.push(["preview", targetSetId]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {
        format: "csv",
        sha256: sha,
        rows: [
          { ordinal: 1, signId: "S1", labelNe: "घर", labelEn: "House", kind: "static" },
          { ordinal: 2, signId: "S2", labelNe: "पानी", labelEn: "Water", kind: "dynamic" },
        ],
        issues: [],
        valid: true,
      };
    },
    importVocabulary: async (file) => {
      calls.push(["importFile", file.name]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {
        id: "imp_updated",
        sourceName: file.name,
        sha256: sha,
        format: "csv",
        rowCount: 2,
        createdAtMs: 2,
      };
    },
    createVocabularySetVersion: async (setId, input) => {
      calls.push(["createVersion", setId, input.sourceImportId]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const current = details[setId];
      const versionNo = current.set.versionNo + 1;
      const versionId = "ver_" + setId + "_v" + versionNo;
      const nextSet = {
        ...current.set,
        versionNo,
        currentVersionId: versionId,
        sourceImportId: input.sourceImportId,
      };
      const nextVersion = {
        ...current.versions[0],
        id: versionId,
        versionNo,
        sourceImportId: input.sourceImportId,
        selections: input.selections,
      };
      const nextDetail = { set: nextSet, versions: [...current.versions, nextVersion] };
      details[setId] = nextDetail;
      return nextDetail;
    },
  },
  sets: [setA, setB, setC, setD],
  selectedSetId: "set_b",
  setSelectedSetId: (id) => {
    calls.push(["select", id]);
    appState.selectedSetId = id;
  },
  imports: [],
  settings: {
    targetRepetitions: 2,
    autoProvisional: true,
    recordingProfile: { width: 1280, height: 720, fps: 30, videoBitsPerSecond: 2500000 },
  },
  refreshSets: async () => {
    calls.push(["refreshSets"]);
    appState.sets = Object.values(details).map((entry) => entry.set);
  },
  refreshImports: async () => calls.push(["refreshImports"]),
  notify: (message, tone) => calls.push(["notify", message, tone]),
};
window.__nslAppState = appState;

function Harness() {
  const [setId, setSetId] = useState(null);
  function navigate(hash) {
    calls.push(["navigate", hash]);
    if (hash === "#/vocabulary") setSetId(null);
    else if (hash.startsWith("#/vocabulary/")) {
      setSetId(decodeURIComponent(hash.slice("#/vocabulary/".length)));
    } else throw new Error("Unexpected navigation " + hash);
  }
  return <VocabularyScreen setId={setId} onNavigate={navigate} />;
}

createRoot(document.getElementById("root")).render(<Harness />);
window.__vocabTest = {
  calls: () => calls.slice(),
  resetCalls: () => { calls.length = 0; },
  selectedSetId: () => appState.selectedSetId,
  failNextArchive: () => { failNextArchive = true; },
  setSetDelay: (id, ms) => { setDelays[id] = ms; },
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
      pluginBuild.onResolve({ filter: /state\\/AppProvider$/ }, () => ({ path: "fake-provider", namespace: "fake" }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "fake" }, () => ({
        contents: "export function useApp() { return window.__nslAppState; }",
        loader: "js",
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
      cwd: join(import.meta.dir, ".."),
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
  await page.waitForFunction(() => Boolean((window as any).__vocabTest));
});

afterEach(async () => {
  await page?.close();
});

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

async function calls(): Promise<unknown[][]> {
  return page.evaluate(() => (window as any).__vocabTest.calls());
}

async function resetCalls() {
  await page.evaluate(() => (window as any).__vocabTest.resetCalls());
}

async function openRowMenu(name: string) {
  await page.getByRole("button", { name: `Actions for ${name}`, exact: true }).click();
  const menu = page.getByRole("menu", { name: `Actions for ${name}`, exact: true });
  await pwExpect(menu).toBeVisible();
  return menu;
}

describe("VocabularyScreen library menu and route editor", () => {
  test("renders active indicator once with icon, complete row actions, archived restrictions and no-match clear", async () => {
    const library = page.getByRole("table", { name: "Vocabulary sets" });
    await pwExpect(library).toBeVisible();
    await pwExpect(page.getByRole("heading", { level: 1, name: "Vocabulary", exact: true })).toHaveCount(1);

    const activeRow = library.getByRole("row").filter({ hasText: "Set B" });
    await pwExpect(activeRow.locator(".vocab-in-use")).toHaveCount(1);
    await pwExpect(activeRow.locator(".vocab-in-use svg")).toHaveCount(1);
    await pwExpect(activeRow.locator(".vocab-in-use")).toContainText("In use");
    await pwExpect(library.locator(".vocab-in-use")).toHaveCount(1);
    await pwExpect(
      library.getByRole("row").filter({ hasText: "NSL Test Vocabulary Fixed" }),
    ).toBeVisible();
    await pwExpect(library).not.toContainText("nsl_test_vocabulary_fixed");

    const menuA = await openRowMenu("Set A");
    expect(await menuA.getByRole("menuitem").allTextContents()).toEqual([
      "Open set",
      "Use for collection",
      "Rename",
      "Duplicate",
      "Update from file",
      "Version history",
      "Details",
      "Archive",
    ]);
    await pwExpect(menuA.getByRole("separator")).toHaveCount(1);
    await pwExpect(menuA.getByRole("menuitem", { name: "Archive", exact: true })).toBeVisible();
    expect(await calls()).toEqual([]);
    await page.keyboard.press("Escape");
    await pwExpect(menuA).toHaveCount(0);

    const menuB = await openRowMenu("Set B");
    await pwExpect(
      menuB.getByRole("menuitem", { name: /Use for collection/ }).first(),
    ).toHaveAttribute("aria-disabled", "true");
    await pwExpect(menuB.getByRole("menuitem", { name: /Archive/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await page.keyboard.press("Escape");
    await pwExpect(menuB).toHaveCount(0);

    await page.getByLabel("Show archived", { exact: true }).check();
    const archivedRow = library.getByRole("row").filter({ hasText: "Archived set" });
    await pwExpect(archivedRow).toBeVisible();
    const menuC = await openRowMenu("Archived set");
    expect(await menuC.getByRole("menuitem").allTextContents()).toEqual([
      "Open set",
      "Rename",
      "Duplicate",
      "Version history",
      "Details",
    ]);
    await pwExpect(menuC.getByRole("separator")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await pwExpect(menuC).toHaveCount(0);

    const search = page.getByLabel("Search vocabulary sets", { exact: true });
    await search.fill("no-such-set");
    await pwExpect(page.getByText("No matching vocabulary sets", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Clear search", exact: true }).click();
    await pwExpect(search).toHaveValue("");
    await pwExpect(library.getByRole("row").filter({ hasText: "Set A" })).toBeVisible();

    await resetCalls();
    const menuD = await openRowMenu("NSL Test Vocabulary Fixed");
    await menuD.getByRole("menuitem", { name: "Use for collection", exact: true }).click();
    const useCalls = await calls();
    expect(useCalls).toContainEqual(["select", "set_d"]);
    expect(useCalls).toContainEqual([
      "notify",
      "NSL Test Vocabulary Fixed selected for collection",
      "success",
    ]);
  });

  test("opens every library management dialog in place without any hash transition", async () => {
    const cases = [
      { menu: "Rename", dialog: "Rename set", close: "Cancel" },
      { menu: "Duplicate", dialog: "Duplicate set", close: "Cancel" },
      { menu: "Update from file", dialog: "Update import", close: "Cancel" },
      { menu: "Version history", dialog: "Version history", close: "Done" },
      { menu: "Details", dialog: "Set details", close: "Done" },
      {
        menu: "Archive",
        dialog: "Archive this vocabulary set?",
        close: "Cancel",
        role: "alertdialog" as const,
      },
    ];

    for (const entry of cases) {
      await resetCalls();
      const menu = await openRowMenu("Set A");
      await menu.getByRole("menuitem", { name: entry.menu, exact: true }).click();

      const dialog = page.getByRole(entry.role ?? "dialog", { name: entry.dialog, exact: true });
      await pwExpect(dialog).toBeVisible();
      await pwExpect(page.locator("h1")).toHaveCount(1);
      await pwExpect(page.locator("h1")).toHaveText("Vocabulary");
      expect(
        (await calls()).filter((call) => call[0] === "navigate"),
      ).toEqual([]);

      await dialog.getByRole("button", { name: entry.close, exact: true }).click();
      await pwExpect(dialog).toHaveCount(0);
      await pwExpect(page.getByRole("heading", { level: 1, name: "Vocabulary", exact: true })).toBeVisible();
      if (entry.menu === "Archive") {
        await pwExpect(
          page.getByRole("button", { name: "Actions for Set A", exact: true }),
        ).toBeFocused();
      }

      const currentCalls = await calls();
      expect(currentCalls.filter((call) => call[0] === "navigate")).toEqual([]);
      expect(currentCalls.some((call) => call[0] === "select")).toBe(false);
      expect(await page.evaluate(() => (window as any).__vocabTest.selectedSetId())).toBe("set_b");
    }
  }, 15_000);

  test("ignores stale library action detail responses while staying in library", async () => {
    await page.evaluate(() => (window as any).__vocabTest.setSetDelay("set_a", 120));
    await resetCalls();
    const menuA = await openRowMenu("Set A");
    await menuA.getByRole("menuitem", { name: "Rename", exact: true }).click();
    const menuB = await openRowMenu("Set B");
    await menuB.getByRole("menuitem", { name: "Details", exact: true }).click();
    const details = page.getByRole("dialog", { name: "Set details", exact: true });
    await pwExpect(details).toBeVisible();
    await pwExpect(details).toContainText("Set B");
    await page.waitForTimeout(150);
    await pwExpect(details).toBeVisible();
    await pwExpect(page.getByRole("dialog", { name: "Rename set", exact: true })).toHaveCount(0);
    await details.getByRole("button", { name: "Done", exact: true }).click();
    await pwExpect(details).toHaveCount(0);
    await pwExpect(page.getByRole("heading", { level: 1, name: "Vocabulary", exact: true })).toBeVisible();
    const currentCalls = await calls();
    expect(currentCalls.filter((call) => call[0] === "getSet")).toEqual([
      ["getSet", "set_a"],
      ["getSet", "set_b"],
    ]);
    expect(currentCalls.filter((call) => call[0] === "navigate")).toEqual([]);
  });

  test("stays in library after rename, duplicate, update and archive completion or failure", async () => {
    const library = page.getByRole("table", { name: "Vocabulary sets" });

    await openRowMenu("Set A");
    await page
      .getByRole("menu", { name: "Actions for Set A", exact: true })
      .getByRole("menuitem", { name: "Rename", exact: true })
      .click();
    const renameDialog = page.getByRole("dialog", { name: "Rename set", exact: true });
    await pwExpect(renameDialog).toBeVisible();
    await renameDialog.getByLabel("Set name", { exact: true }).fill("Renamed from library");
    await renameDialog.getByRole("button", { name: "Rename", exact: true }).click();
    await pwExpect(renameDialog).toHaveCount(0);
    await pwExpect(page.getByRole("heading", { level: 1, name: "Vocabulary", exact: true })).toBeVisible();
    await pwExpect(library.getByRole("row").filter({ hasText: "Renamed from library" })).toBeVisible();
    const renameCalls = await calls();
    expect(renameCalls).toContainEqual(["renameSet", "set_a", "Renamed from library"]);
    expect(renameCalls).toContainEqual(["refreshSets"]);
    expect(renameCalls.filter((call) => call[0] === "navigate")).toEqual([]);
    expect(await page.evaluate(() => (window as any).__vocabTest.selectedSetId())).toBe("set_b");
    expect(renameCalls.some((call) => call[0] === "select")).toBe(false);

    await resetCalls();
    await openRowMenu("Renamed from library");
    await page
      .getByRole("menu", { name: "Actions for Renamed from library", exact: true })
      .getByRole("menuitem", { name: "Duplicate", exact: true })
      .click();
    const duplicateDialog = page.getByRole("dialog", { name: "Duplicate set", exact: true });
    await pwExpect(duplicateDialog).toBeVisible();
    await duplicateDialog.getByLabel("New set name", { exact: true }).fill("Library copy");
    await duplicateDialog.getByRole("button", { name: "Duplicate", exact: true }).click();
    await pwExpect(duplicateDialog).toHaveCount(0);
    await pwExpect(page.getByRole("heading", { level: 1, name: "Vocabulary", exact: true })).toBeVisible();
    await pwExpect(library.getByRole("row").filter({ hasText: "Library copy" })).toBeVisible();
    const duplicateCalls = await calls();
    expect(duplicateCalls).toContainEqual(["duplicateSet", "set_a", "Library copy"]);
    expect(duplicateCalls.filter((call) => call[0] === "navigate")).toEqual([]);

    await resetCalls();
    await openRowMenu("Library copy");
    await page
      .getByRole("menu", { name: "Actions for Library copy", exact: true })
      .getByRole("menuitem", { name: "Update from file", exact: true })
      .click();
    const updateDialog = page.getByRole("dialog", { name: "Update import", exact: true });
    await pwExpect(updateDialog).toBeVisible();
    await updateDialog.getByLabel("Update import file", { exact: true }).setInputFiles([
      {
        name: "library-copy-update.csv",
        mimeType: "text/csv",
        buffer: Buffer.from("sign_id,label_ne,label_en\nS1,घर,House\nS2,पानी,Water\n"),
      },
    ]);
    await updateDialog.getByRole("button", { name: "Update import", exact: true }).click();
    await pwExpect(updateDialog).toHaveCount(0);
    await pwExpect(page.getByRole("heading", { level: 1, name: "Vocabulary", exact: true })).toBeVisible();
    const updateCalls = await calls();
    expect(updateCalls).toContainEqual(["preview", "set_copy"]);
    expect(updateCalls).toContainEqual(["importFile", "library-copy-update.csv"]);
    expect(updateCalls).toContainEqual(["createVersion", "set_copy", "imp_updated"]);
    expect(updateCalls.filter((call) => call[0] === "navigate")).toEqual([]);

    await resetCalls();
    await page.evaluate(() => (window as any).__vocabTest.failNextArchive());
    await openRowMenu("Renamed from library");
    await page
      .getByRole("menu", { name: "Actions for Renamed from library", exact: true })
      .getByRole("menuitem", { name: "Archive", exact: true })
      .click();
    const failedArchiveDialog = page.getByRole("alertdialog", {
      name: "Archive this vocabulary set?",
      exact: true,
    });
    await pwExpect(failedArchiveDialog).toBeVisible();
    await failedArchiveDialog.getByRole("button", { name: "Archive set", exact: true }).click();
    await pwExpect(failedArchiveDialog).toHaveCount(0);
    await pwExpect(page.getByRole("heading", { level: 1, name: "Vocabulary", exact: true })).toBeVisible();
    await pwExpect(page.getByRole("alert").filter({ hasText: "Archive rejected" })).toBeVisible();
    await pwExpect(
      page.getByRole("button", { name: "Actions for Renamed from library", exact: true }),
    ).toBeFocused();
    const failedArchiveCalls = await calls();
    expect(failedArchiveCalls).toContainEqual(["archiveSet", "set_a"]);
    expect(failedArchiveCalls.filter((call) => call[0] === "navigate")).toEqual([]);
    expect(failedArchiveCalls.some((call) => call[0] === "select")).toBe(false);

    await resetCalls();
    await openRowMenu("Renamed from library");
    await page
      .getByRole("menu", { name: "Actions for Renamed from library", exact: true })
      .getByRole("menuitem", { name: "Archive", exact: true })
      .click();
    const archiveDialog = page.getByRole("alertdialog", {
      name: "Archive this vocabulary set?",
      exact: true,
    });
    await pwExpect(archiveDialog).toBeVisible();
    await archiveDialog.getByRole("button", { name: "Archive set", exact: true }).click();
    await pwExpect(archiveDialog).toHaveCount(0);
    await pwExpect(page.getByRole("heading", { level: 1, name: "Vocabulary", exact: true })).toBeVisible();
    const archiveCalls = await calls();
    expect(archiveCalls).toContainEqual(["archiveSet", "set_a"]);
    expect(archiveCalls.filter((call) => call[0] === "navigate")).toEqual([]);
    expect(archiveCalls.some((call) => call[0] === "select")).toBe(false);
  }, 20_000);

  test("keeps editor-origin dialogs on the editor route when closed", async () => {
    const library = page.getByRole("table", { name: "Vocabulary sets" });
    await library.getByRole("row").filter({ hasText: "Set A" }).click();
    await pwExpect(page.locator("h1")).toHaveText("Set A");
    await page.getByRole("button", { name: "Set actions", exact: true }).click();
    const menu = page.getByRole("menu", { name: "Set actions", exact: true });
    await menu.getByRole("menuitem", { name: "Rename", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Rename set", exact: true });
    await pwExpect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await pwExpect(dialog).toHaveCount(0);
    await pwExpect(page.locator("h1")).toHaveText("Set A");
    await pwExpect(page.getByRole("heading", { level: 1, name: "Vocabulary", exact: true })).toHaveCount(0);

    const setActions = page.getByRole("button", { name: "Set actions", exact: true });
    await setActions.click();
    await page
      .getByRole("menu", { name: "Set actions", exact: true })
      .getByRole("menuitem", { name: "Archive", exact: true })
      .click();
    const archiveDialog = page.getByRole("alertdialog", {
      name: "Archive this vocabulary set?",
      exact: true,
    });
    await pwExpect(archiveDialog).toBeVisible();
    await archiveDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await pwExpect(archiveDialog).toHaveCount(0);
    await pwExpect(page.locator("h1")).toHaveText("Set A");
    await pwExpect(setActions).toBeFocused();
  });

  test("shows the text-and-icon In use indicator once in the editor header", async () => {
    const library = page.getByRole("table", { name: "Vocabulary sets" });
    const activeRow = library.getByRole("row").filter({ hasText: "Set B" });
    await activeRow.click();
    await pwExpect(page.getByRole("heading", { level: 1, name: /Set B/ })).toBeVisible();
    await pwExpect(page.locator(".vocab-editor-heading .vocab-in-use")).toHaveCount(1);
    await pwExpect(page.locator(".vocab-editor-heading .vocab-in-use svg")).toHaveCount(1);
    await pwExpect(page.locator(".vocab-editor-heading .vocab-in-use")).toContainText("In use");
    await pwExpect(page.getByRole("heading", { level: 1, name: "Vocabulary", exact: true })).toHaveCount(0);
  });

  test("supports keyboard focus, restores focus on Escape/selection and leaves outside focus untouched", async () => {
    const trigger = page.getByRole("button", { name: "Actions for Set A", exact: true });
    await trigger.focus();
    await page.keyboard.press("ArrowDown");
    const menu = page.getByRole("menu", { name: "Actions for Set A", exact: true });
    await pwExpect(menu).toBeVisible();
    const items = menu.getByRole("menuitem");
    await pwExpect(items.first()).toBeFocused();
    await page.keyboard.press("End");
    await pwExpect(items.last()).toBeFocused();
    await page.keyboard.press("Escape");
    await pwExpect(menu).toHaveCount(0);
    await pwExpect(trigger).toBeFocused();

    await trigger.click();
    await pwExpect(menu).toBeVisible();
    const search = page.getByLabel("Search vocabulary sets", { exact: true });
    await search.click();
    await pwExpect(menu).toHaveCount(0);
    await pwExpect(search).toBeFocused();

    await trigger.click();
    await pwExpect(menu).toBeVisible();
    await menu.getByRole("menuitem", { name: "Use for collection", exact: true }).click();
    await pwExpect(menu).toHaveCount(0);
    await pwExpect(trigger).toBeFocused();
  });
});
