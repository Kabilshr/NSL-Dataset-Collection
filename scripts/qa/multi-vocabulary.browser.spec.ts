import { expect, test, type Page, type Route } from "@playwright/test";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { buildXlsx } from "./xlsx";
import {
  approveAndProcessFirstSample,
  artifacts,
  createVocabularySet,
  createVocabularySetVersion,
  finishSetSession,
  importVocabularyFile,
  json,
  sandbox,
  seedLegacyV9Database,
  startCollectionForSet,
  until,
  type Server,
} from "./fixture";

let box: Awaited<ReturnType<typeof sandbox>>;
let activeServer: Server | undefined;

test.beforeEach(async () => {
  activeServer = undefined;
  box = await sandbox();
});

test.afterEach(async () => {
  try {
    await activeServer?.stop();
  } finally {
    box?.clean();
  }
});

async function startServer(page?: Page) {
  activeServer = await box.start();
  if (page) {
    await page.route((url) => url.origin !== activeServer!.address, (route) => route.abort());
  }
  return activeServer;
}

async function visit(page: Page, route: string) {
  await page.goto(`${activeServer!.address}/#/${route}`);
}

const button = (page: Page, name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" });

function sha256(content: string | Uint8Array) {
  return new Bun.CryptoHasher("sha256").update(content).digest("hex");
}

function sqlValue<T>(query: string, ...params: any[]): T {
  const db = new Database(box.db, { readwrite: true, create: false });
  try {
    db.exec("PRAGMA busy_timeout=3000");
    const row = db.query(query).get(...params) as any;
    return row ? (Object.values(row)[0] as T) : (undefined as T);
  } finally {
    db.close();
  }
}

async function openRowActions(page: Page, name: string) {
  const trigger = page.getByRole("button", { name: `Actions for ${name}`, exact: true });
  await expect(trigger).toBeVisible();
  await trigger.click();
  const menu = page.getByRole("menu", { name: `Actions for ${name}`, exact: true });
  await expect(menu).toBeVisible();
  return menu;
}

async function openVocabularySet(page: Page, name: string) {
  const row = page.getByRole("row").filter({ has: page.getByText(name, { exact: true }) }).first();
  await expect(row).toBeVisible();
  const edit = row.getByRole("link", { name: `Edit vocabulary ${name}`, exact: true });
  if (await edit.count()) {
    await edit.click();
  } else {
    await row.getByText(name, { exact: true }).click();
  }
  await expect.poll(() => new URL(page.url()).hash).toMatch(/^#\/vocabulary\/.+/);
}

async function openSetActions(page: Page) {
  await page.getByRole("button", { name: "Set actions", exact: true }).click();
  const menu = page.getByRole("menu", { name: "Set actions", exact: true });
  await expect(menu).toBeVisible();
  return menu;
}

async function seedCollectionSets(server: Server) {
  const importA = await importVocabularyFile(server, "collection-a.csv", [
    "sign_id,label_ne,label_en,kind,repetitions",
    "CA1,नमस्ते,Hello,static,2",
    "CA2,पानी,Water,dynamic,1",
    "CA3,घर,House,static,4",
    "",
  ].join("\n"));
  const importB = await importVocabularyFile(server, "collection-b.xlsx", buildXlsx([
    ["Sign ID", "Nepali", "English", "Type", "Reps"],
    ["CB1", "विद्यालय", "School", "static", 3],
    ["CB2", "जानु", "To go", "dynamic", ""],
  ]));
  const importC = await importVocabularyFile(server, "collection-c.csv", [
    "sign_id,label_ne,label_en,repetitions",
    "CC1,धन्यवाद,Thank you,2",
    "CC2,साथी,Friend,3",
    "",
  ].join("\n"));
  const setA = await createVocabularySet(server, {
    name: "Collection set A",
    sourceImportId: importA.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }, { ordinal: 2, repetitionOverride: 3 }],
  });
  const setB = await createVocabularySet(server, {
    name: "Collection set B",
    sourceImportId: importB.id,
    defaultRepetitions: 5,
    selections: [{ ordinal: 1 }, { ordinal: 2, repetitionOverride: 10 }],
  });
  const setC = await createVocabularySet(server, {
    name: "Collection set C",
    sourceImportId: importC.id,
    defaultRepetitions: 4,
    selections: [{ ordinal: 1 }, { ordinal: 2, repetitionOverride: 6 }],
  });
  return { importA, importB, importC, setA, setB, setC };
}

test("multi-vocabulary browser: Collect select, switch, refresh creates no session and starts the chosen set version", async ({ page }) => {
  const server = await startServer(page);
  const { importA, setA, setB, setC } = await seedCollectionSets(server);
  await server.api("/collection/config", json("PUT", { importId: importA.id }));
  const legacyConfig = await server.api("/collection/config");
  expect(legacyConfig.config).toMatchObject({ importId: importA.id });

  await visit(page, "collect");
  const selector = page.getByRole("region", { name: "Vocabulary set" }).getByRole("combobox");
  await expect(selector).toBeVisible();
  await expect(selector.locator("option")).toHaveCount(3);

  await selector.selectOption(setA.set.id);
  await expect(page.getByText(/Collection set A · 2 of 3 signs · 5 attempts · ~1 min/)).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("nsl.collect.vocabularySetId"))).toBe(setA.set.id);

  await selector.selectOption(setB.set.id);
  await expect(page.getByText(/Collection set B · 2 signs · 13 attempts · ~3 min/)).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("nsl.collect.vocabularySetId"))).toBe(setB.set.id);
  expect((await server.api("/sessions")).total).toBe(0);
  expect(sqlValue<number>("SELECT COUNT(*) AS n FROM sessions")).toBe(0);

  await page.reload();
  await expect(selector).toHaveValue(setB.set.id);
  await expect(page.getByText(/Collection set B · 2 signs · 13 attempts · ~3 min/)).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("nsl.collect.vocabularySetId"))).toBe(setB.set.id);
  expect((await server.api("/settings")).activeConfig).toMatchObject({ importId: importA.id });
  expect((await server.api("/collection/config")).config).toMatchObject({ importId: importA.id });
  expect((await server.api("/sessions")).total).toBe(0);
  expect(sqlValue<number>("SELECT COUNT(*) AS n FROM sessions")).toBe(0);

  // A third switch is also inert; selecting sets never creates sessions.
  await selector.selectOption(setC.set.id);
  await expect(page.getByText(/Collection set C · 2 signs · 8 attempts · ~2 min/)).toBeVisible();
  expect((await server.api("/sessions")).total).toBe(0);

  await selector.selectOption(setB.set.id);
  await expect(page.getByText(/Collection set B · 2 signs · 13 attempts · ~3 min/)).toBeVisible();
  await page.getByPlaceholder("Full name (local only)").fill("Browser Set Volunteer");
  const started = page.waitForResponse((response) =>
    response.url().endsWith("/api/v1/collection/start") && response.request().method() === "POST");
  await button(page, "Start session").click();
  const response = await started;
  const requestBody = response.request().postDataJSON();
  expect(requestBody.vocabularySetVersionId).toBe(setB.versions[0].id);
  expect(response.status()).toBe(201);
  const created = await response.json();
  const sessionId = created.session.id as string;
  expect(created.session.vocabularyOrigin).toMatchObject({
    kind: "set", vocabularySetId: setB.set.id, vocabularySetVersionId: setB.versions[0].id,
    vocabularySetVersion: 1, vocabularySetName: "Collection set B", snapshotLabelCount: 2,
  });
  const persisted = await server.api(`/sessions/${sessionId}`);
  expect(persisted.labels.map((label: any) => ({
    ordinal: label.ordinal, signId: label.signId, repetitions: label.repetitions,
  }))).toEqual([
    { ordinal: 1, signId: "CB1", repetitions: 3 },
    { ordinal: 2, signId: "CB2", repetitions: 10 },
  ]);
  expect((await server.api("/sessions")).total).toBe(1);
  expect(sqlValue<number>("SELECT COUNT(*) AS n FROM sessions")).toBe(1);
  expect((await server.api("/collection/config")).config).toMatchObject({ importId: importA.id });
});

test("multi-vocabulary browser: returning participant history lists recorded sessions across sets", async ({ page }) => {
  const server = await startServer(page);
  const { setA, setB } = await seedCollectionSets(server);
  const first = await startCollectionForSet(server, {
    versionId: setA.versions[0].id,
    participantName: "Shared Browser Volunteer",
  });
  const second = await startCollectionForSet(server, {
    versionId: setB.versions[0].id,
    participantId: first.participant.id,
  });
  expect(second.participant.id).toBe(first.participant.id);
  const historyBefore = await server.api(`/participants/${first.participant.id}/collection-history`);
  expect(historyBefore.sets).toHaveLength(2);

  await visit(page, "collect");
  await button(page, "Returning volunteer").click();
  const search = page.getByLabel("Search existing participants");
  await search.fill("Shared Browser Volunteer");
  const matches = page.getByRole("listbox", { name: "Existing participants" });
  await expect(matches.getByRole("button", { name: new RegExp(first.participant.code) })).toBeVisible();
  await matches.getByRole("button", { name: new RegExp(first.participant.code) }).click();
  await expect(page.getByText(`Using existing participant ${first.participant.code}`)).toBeVisible();
  const recorded = page.getByRole("region", { name: "Recorded sessions" });
  await expect(recorded.getByRole("heading", { name: `Recorded sessions for ${first.participant.code}` })).toBeVisible();
  await expect(recorded).toContainText("Collection set A");
  await expect(recorded).toContainText("Collection set B");
  await expect(recorded.locator("li").filter({ hasText: "Collection set A" })).toContainText("1 recorded session");
  await expect(recorded.locator("li").filter({ hasText: "Collection set B" })).toContainText("1 recorded session");
  await expect(recorded).toContainText("Recorded sessions only");
  // History display never creates sessions.
  expect((await server.api("/sessions")).total).toBe(2);
});

test("multi-vocabulary browser: rapid selection pins the final set and a stale version fails without creating a session", async ({ page }) => {
  const server = await startServer(page);
  const { setA, setB } = await seedCollectionSets(server);
  await page.route("**/api/v1/stream", (route) => route.abort());

  await visit(page, "collect");
  const selector = page.getByRole("region", { name: "Vocabulary set" }).getByRole("combobox");
  await expect(selector).toBeVisible();

  // Rapid switch A -> B before starting; the accepted request must pin B v1.
  await selector.selectOption(setA.set.id);
  await selector.selectOption(setB.set.id);
  await expect(page.getByText(/Collection set B ·/)).toBeVisible();
  await page.getByPlaceholder("Full name (local only)").fill("Rapid Browser Volunteer");
  const rapid = page.waitForResponse((response) =>
    response.url().endsWith("/api/v1/collection/start") && response.request().method() === "POST");
  await button(page, "Start session").click();
  const rapidResponse = await rapid;
  expect(rapidResponse.status()).toBe(201);
  expect(rapidResponse.request().postDataJSON().vocabularySetVersionId).toBe(setB.versions[0].id);
  const rapidSession = await rapidResponse.json();
  expect(rapidSession.session.vocabularyOrigin).toMatchObject({
    kind: "set", vocabularySetId: setB.set.id, vocabularySetVersionId: setB.versions[0].id,
  });
  expect((await server.api("/sessions")).total).toBe(1);

  // Fresh page with SSE blocked: UI holds set A v1 while another client
  // publishes v2. Starting must fail explicitly and must not create a session.
  await page.goto(`${server.address}/#/collect`);
  await selector.selectOption(setA.set.id);
  await expect(page.getByText(/Collection set A ·/)).toBeVisible();
  const v2 = await createVocabularySetVersion(server, setA.set.id, {
    expectedCurrentVersionId: setA.versions[0].id,
    sourceImportId: setA.set.sourceImportId,
    defaultRepetitions: 7,
    selections: [{ ordinal: 1, repetitionOverride: 6 }],
    clientRequestId: `browser-v2-${crypto.randomUUID()}`,
  });
  await page.getByPlaceholder("Full name (local only)").fill("Stale Browser Volunteer");
  const stale = page.waitForResponse((response) =>
    response.url().endsWith("/api/v1/collection/start") && response.request().method() === "POST");
  await button(page, "Start session").click();
  const staleResponse = await stale;
  expect(staleResponse.status()).toBe(409);
  expect(staleResponse.request().postDataJSON().vocabularySetVersionId).toBe(setA.versions[0].id);
  expect((await staleResponse.json()).error.code).toBe("vocabulary_set_version_not_current");
  await expect(page.getByRole("alert").filter({ hasText: /no longer current|not current|refresh/i })).toBeVisible();
  expect(await selector.inputValue()).toBe(setA.set.id);
  expect(await page.evaluate(() => localStorage.getItem("nsl.collect.vocabularySetId"))).toBe(setA.set.id);
  expect((await server.api("/sessions")).total).toBe(1);
  expect((await server.api(`/sessions/${rapidSession.session.id}`)).vocabularyOrigin.vocabularySetVersionId)
    .toBe(setB.versions[0].id);

  // Reloading loads v2; the explicit retry pins v2, never the stale v1.
  await page.reload();
  await expect(selector).toHaveValue(setA.set.id);
  await expect(page.getByText(/Collection set A · 1 of 3 signs · 6 attempts/)).toBeVisible();
  await page.getByPlaceholder("Full name (local only)").fill("Fresh Version Volunteer");
  const retried = page.waitForResponse((response) =>
    response.url().endsWith("/api/v1/collection/start") && response.request().method() === "POST");
  await button(page, "Start session").click();
  const retryResponse = await retried;
  expect(retryResponse.status()).toBe(201);
  expect(retryResponse.request().postDataJSON().vocabularySetVersionId).toBe(v2.versions[1].id);
  const retryBody = await retryResponse.json();
  expect(retryBody.session.vocabularyOrigin).toMatchObject({
    kind: "set", vocabularySetId: setA.set.id, vocabularySetVersionId: v2.versions[1].id, vocabularySetVersion: 2,
  });
  expect(retryBody.session.labels.map((label: any) => ({
    ordinal: label.ordinal, signId: label.signId, repetitions: label.repetitions,
  }))).toEqual([{ ordinal: 1, signId: "CA1", repetitions: 6 }]);
  expect((await server.api("/sessions")).total).toBe(2);
});

test("multi-vocabulary browser: multi-file selection previews valid CSV and XLSX then imports on confirmation with a partial invalid result", async ({ page }) => {
  const server = await startServer(page);
  const active = new Set<object>();
  let maxActive = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "POST" && /^\/api\/v1\/vocabulary\/(preview|imports|sets)$/.test(url.pathname)) {
      active.add(request);
      maxActive = Math.max(maxActive, active.size);
    }
  });
  const done = (request: object) => active.delete(request);
  page.on("requestfinished", done);
  page.on("requestfailed", done);

  const validCsv = [
    "sign_id,label_ne,label_en,repetitions",
    "MF1,नमस्ते,Hello,2",
    "MF2,पानी,Water,1",
    "",
  ].join("\n");
  const invalidCsv = "sign_id,label_ne\nBROKEN,\n";
  const validXlsx = buildXlsx([
    ["Sign ID", "Nepali", "English", "Type", "Reps"],
    ["MF3", "विद्यालय", "School", "static", 2],
  ]);
  const removableCsv = [
    "sign_id,label_ne,label_en,repetitions",
    "MF9,घर,House,2",
    "",
  ].join("\n");

  await visit(page, "vocabulary");
  await expect(page.getByRole("heading", { name: "Vocabulary", exact: true })).toBeVisible();
  // The import surface is dialog-only: no permanent heading or raw file input.
  await expect(page.getByRole("heading", { name: "Import vocabulary files" })).toHaveCount(0);
  await expect(page.locator('input[type="file"]')).toHaveCount(0);

  await button(page, "Import files").click();
  const dialog = page.getByRole("dialog", { name: "Import vocabulary files" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(/CSV or XLSX/);
  await expect(dialog).toContainText(/8 MiB/);

  // The template download links to content accepted by the real importer.
  const templateDownloadPromise = page.waitForEvent("download");
  await dialog.getByRole("link", { name: "Download CSV template" }).click();
  const templateDownload = await templateDownloadPromise;
  expect(templateDownload.suggestedFilename()).toBe("vocabulary-template.csv");
  const templatePath = await templateDownload.path();
  expect(templatePath).toBeTruthy();
  const templateContent = await Bun.file(templatePath!).text();
  const templateLines = templateContent.trim().split(/\r?\n/);
  expect(templateLines[0]).toBe("sign_id,label_ne,label_en,kind,repetitions");
  const templateColumns = templateLines[1]!.split(",");
  expect(templateColumns[0]).toBeTruthy();
  expect(templateColumns[1]).toBeTruthy();

  await dialog.getByLabel("Vocabulary files", { exact: true }).setInputFiles([
    { name: "partial-good-a.csv", mimeType: "text/csv", buffer: Buffer.from(validCsv) },
    { name: "partial-bad.csv", mimeType: "text/csv", buffer: Buffer.from(invalidCsv) },
    {
      name: "partial-good-b.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: Buffer.from(validXlsx),
    },
    { name: "partial-remove-me.csv", mimeType: "text/csv", buffer: Buffer.from(removableCsv) },
  ]);
  const status = dialog.getByRole("status");
  await expect(status).toContainText(/3 ready/);
  await expect(status).toContainText(/1 invalid/);
  // Previewing is staged: nothing is imported before explicit confirmation.
  expect((await server.api("/vocabulary/imports")).imports).toHaveLength(0);
  expect((await server.api("/vocabulary/sets")).sets).toHaveLength(0);

  const queue = dialog.getByRole("list", { name: "Import queue" });
  const goodA = queue.getByRole("listitem").filter({ hasText: "partial-good-a.csv" });
  const badItem = queue.getByRole("listitem").filter({ hasText: "partial-bad.csv" });
  const goodB = queue.getByRole("listitem").filter({ hasText: "partial-good-b.xlsx" });
  const removable = queue.getByRole("listitem").filter({ hasText: "partial-remove-me.csv" });
  await expect(goodA).toContainText("Ready · 2 signs");
  await expect(badItem).toContainText("Invalid file");
  await expect(goodB).toContainText("Ready · 1 sign");
  // Row issues are expandable and hidden by default.
  const issueLine = badItem.getByText(/Row 2 · labelNe:/);
  await expect(issueLine).toBeHidden();
  await badItem.locator("summary").click();
  await expect(issueLine).toBeVisible();
  await expect(badItem).toContainText("Row 2");
  await expect(badItem).toContainText("labelNe");
  await expect(badItem).toContainText(/Nepali label is required|signId is required/);

  // Per-file removal updates the queue before confirmation.
  await removable.getByRole("button", { name: "Remove partial-remove-me.csv" }).click();
  await expect(removable).toHaveCount(0);
  await expect(status).toContainText(/2 ready/);

  // Display names are editable before confirmation.
  await goodA.getByLabel("Set name for partial-good-a.csv").fill("Partial renamed A");
  await expect(goodA.getByLabel("Set name for partial-good-a.csv")).toHaveValue("Partial renamed A");

  const importButton = dialog.getByRole("button", { name: "Import 2 sets" });
  await expect(importButton).toBeEnabled();
  await importButton.click();
  await expect(dialog.getByRole("status").filter({ hasText: /2 of 3 files succeeded/ })).toBeVisible();
  const resultText = await dialog.getByRole("status").textContent();
  expect(resultText).toContain("2 of 3 files succeeded · 2 imported · 1 invalid");
  // Results stay visible rather than auto-closing the dialog.
  await expect(dialog).toBeVisible();
  await expect(goodA).toContainText("Created set “Partial renamed A”");
  await expect(goodB).toContainText("Created set “partial-good-b”");
  await expect(badItem).toContainText("Invalid file");
  expect(maxActive).toBe(1);

  const { imports } = await server.api("/vocabulary/imports");
  expect(imports.map((entry: any) => entry.sourceName).sort()).toEqual([
    "partial-good-a.csv", "partial-good-b.xlsx",
  ]);
  const { sets } = await server.api("/vocabulary/sets");
  expect(sets).toHaveLength(2);
  const setBySource = new Map(sets.map((entry: any) => [entry.sourceName, entry]));
  expect(setBySource.get("partial-good-a.csv")).toMatchObject({
    name: "Partial renamed A", format: "csv", signCount: 2, selectedSignCount: 2,
  });
  expect(setBySource.get("partial-good-b.xlsx")).toMatchObject({
    name: "partial-good-b", format: "xlsx", signCount: 1, selectedSignCount: 1,
  });
  const importA = imports.find((entry: any) => entry.sourceName === "partial-good-a.csv");
  const importB = imports.find((entry: any) => entry.sourceName === "partial-good-b.xlsx");
  expect((await server.api(`/vocabulary/imports/${importA.id}`)).rows)
    .toEqual(expect.arrayContaining([
      expect.objectContaining({ signId: "MF1", labelNe: "नमस्ते" }),
      expect.objectContaining({ signId: "MF2", labelNe: "पानी" }),
    ]));
  expect((await server.api(`/vocabulary/imports/${importB.id}`)).rows)
    .toEqual([expect.objectContaining({ signId: "MF3", labelNe: "विद्यालय" })]);
  expect(sqlValue<number>("SELECT COUNT(*) AS n FROM vocabulary_imports")).toBe(2);
  expect(sqlValue<number>("SELECT COUNT(*) AS n FROM vocabulary_sets")).toBe(2);
  expect(sqlValue<number>("SELECT COUNT(*) AS n FROM vocabulary_set_versions")).toBe(2);

  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  const library = page.getByRole("table", { name: "Vocabulary sets" });
  await expect(library).toContainText("Partial renamed A");
  await expect(library).toContainText("Partial Good B");

  // Regression: the exact downloaded template imports through the existing importer API.
  const templateImport = await importVocabularyFile(server, "vocabulary-template.csv", templateContent);
  const templateDetail = await server.api(`/vocabulary/imports/${templateImport.id}`);
  expect(templateDetail).toMatchObject({ format: "csv", rowCount: 1 });
  expect(templateDetail.rows).toEqual([
    expect.objectContaining({
      ordinal: 1,
      signId: templateColumns[0],
      labelNe: templateColumns[1],
    }),
  ]);
  expect(sqlValue<number>("SELECT COUNT(*) AS n FROM vocabulary_imports")).toBe(3);
});

test("multi-vocabulary browser: duplicate content needs an explicit reuse/separate choice and same filename different bytes never overwrites", async ({ page }) => {
  const server = await startServer(page);
  const contentA = [
    "sign_id,label_ne,label_en,repetitions",
    "DUP1,नमस्ते,Hello,2",
    "DUP2,पानी,Water,1",
    "",
  ].join("\n");
  const existingImport = await importVocabularyFile(server, "repeat.csv", contentA);
  const existingSet = await createVocabularySet(server, {
    name: "Signs set",
    sourceImportId: existingImport.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
  });
  const contentB = [
    "sign_id,label_ne,label_en,repetitions",
    "DUP1,नमस्ते,Hello,4",
    "DUP2,पानी,Water,1",
    "DUP3,घर,House,2",
    "",
  ].join("\n");

  await visit(page, "vocabulary");
  const library = page.getByRole("table", { name: "Vocabulary sets" });
  await expect(library.getByRole("row").filter({ hasText: "Signs set" })).toBeVisible();
  await button(page, "Import files").click();
  const dialog = page.getByRole("dialog", { name: "Import vocabulary files" });
  const input = dialog.getByLabel("Vocabulary files", { exact: true });
  const queue = dialog.getByRole("list", { name: "Import queue" });

  // First same-SHA upload: reuse the existing set without any upload/import.
  await input.setInputFiles([{ name: "repeat.csv", mimeType: "text/csv", buffer: Buffer.from(contentA) }]);
  const choiceA = dialog.getByRole("group", { name: "Choose how to import repeat.csv" });
  await expect(choiceA).toBeVisible();
  await expect(choiceA).toContainText("Signs set");
  await expect(choiceA.getByRole("button", { name: "Reuse existing set", exact: true })).toBeVisible();
  await expect(choiceA.getByRole("button", { name: "Create separate set", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Import 0 sets" })).toBeDisabled();
  expect((await server.api("/vocabulary/sets")).sets).toHaveLength(1);
  await choiceA.getByRole("button", { name: "Reuse existing set", exact: true }).click();
  const reusedItem = queue.getByRole("listitem").filter({ hasText: "repeat.csv" }).first();
  await expect(reusedItem).toContainText(/Reused existing set “Signs set”/);
  expect((await server.api("/vocabulary/sets")).sets).toHaveLength(1);
  expect((await server.api("/vocabulary/imports")).imports).toHaveLength(1);
  await expect(input).toBeEnabled();

  // Second same-SHA upload: choose a separate set, which waits for confirmation.
  await input.setInputFiles([{ name: "repeat.csv", mimeType: "text/csv", buffer: Buffer.from(contentA) }]);
  const activeChoice = () => dialog.getByRole("group", { name: "Choose how to import repeat.csv" })
    .filter({ hasText: "Create separate set" });
  await expect(activeChoice()).toHaveCount(1);
  await expect(activeChoice()).toContainText("Signs set");
  await activeChoice().getByRole("button", { name: "Create separate set", exact: true }).click();
  await expect(activeChoice()).toContainText(/Separate set selected/);
  await expect(dialog.getByRole("button", { name: "Import 1 set", exact: true })).toBeEnabled();
  // Recording the duplicate decision does not import before confirmation.
  expect((await server.api("/vocabulary/sets")).sets).toHaveLength(1);
  await dialog.getByRole("button", { name: "Import 1 set", exact: true }).click();
  await expect.poll(async () => (await server.api("/vocabulary/sets")).sets.length).toBe(2);
  const afterSeparate = (await server.api("/vocabulary/sets")).sets;
  const separate = afterSeparate.find((entry: any) => entry.id !== existingSet.set.id);
  expect(separate).toMatchObject({
    sourceImportId: existingImport.id, sourceName: "repeat.csv", sha256: sha256(contentA),
  });
  expect((await server.api("/vocabulary/imports")).imports).toHaveLength(1);
  const originalAfterReuse = await server.api(`/vocabulary/sets/${existingSet.set.id}`);
  expect(originalAfterReuse.set.name).toBe("Signs set");
  await expect(input).toBeEnabled();
  await expect(page.locator('table[aria-label="Vocabulary sets"] tbody tr')).toHaveCount(2);

  // Third upload: same filename with different bytes gets a unique new set.
  await input.setInputFiles([{ name: "repeat.csv", mimeType: "text/csv", buffer: Buffer.from(contentB) }]);
  const newContentItem = queue.getByRole("listitem").filter({ hasText: "repeat.csv" }).last();
  await expect(newContentItem).toContainText("Ready · 3 signs");
  await expect(newContentItem.getByLabel("Set name for repeat.csv")).toHaveValue("repeat (2)");
  await expect(dialog.getByRole("button", { name: "Import 1 set", exact: true })).toBeEnabled();
  await dialog.getByRole("button", { name: "Import 1 set", exact: true }).click();
  await expect.poll(async () => (await server.api("/vocabulary/sets")).sets.length).toBe(3);
  const finalSets = (await server.api("/vocabulary/sets")).sets;
  const differing = finalSets.find((entry: any) => entry.sha256 === sha256(contentB));
  expect(differing).toMatchObject({
    sourceName: "repeat.csv", format: "csv", signCount: 3,
  });
  expect(differing.id).not.toBe(existingSet.set.id);
  expect(differing.sourceImportId).not.toBe(existingImport.id);
  const originalFinal = await server.api(`/vocabulary/sets/${existingSet.set.id}`);
  expect(originalFinal.set).toMatchObject({
    name: "Signs set", sourceName: "repeat.csv", sha256: sha256(contentA),
    sourceImportId: existingImport.id, signCount: 2,
  });
  expect(originalFinal.versions).toHaveLength(1);
  const imports = (await server.api("/vocabulary/imports")).imports;
  expect(imports).toHaveLength(2);
  expect(imports.filter((entry: any) => entry.sourceName === "repeat.csv")).toHaveLength(2);
  expect((await server.api(`/vocabulary/imports/${existingImport.id}`)).rows).toEqual([
    { ordinal: 1, signId: "DUP1", labelNe: "नमस्ते", labelEn: "Hello", repetitions: 2 },
    { ordinal: 2, signId: "DUP2", labelNe: "पानी", labelEn: "Water", repetitions: 1 },
  ]);
  expect(sqlValue<number>("SELECT COUNT(*) AS n FROM vocabulary_sets")).toBe(3);
  expect(sqlValue<number>("SELECT COUNT(*) AS n FROM vocabulary_imports")).toBe(2);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(library).toContainText("Signs set");
  await expect(library).toContainText("repeat (2)");
});

test("multi-vocabulary browser: library-hosted dialogs keep #/vocabulary and focus while Open set keeps the route editor and dirty guards", async ({ page }) => {
  const server = await startServer(page);
  const importAlpha = await importVocabularyFile(server, "managed-alpha.csv", [
    "sign_id,label_ne,label_en,kind,repetitions",
    "MS1,नमस्ते,Hello,static,2",
    "MS2,विद्यालय,School,dynamic,1",
    "MS3,घर,House,static,3",
    "",
  ].join("\n"));
  const alpha = await createVocabularySet(server, {
    name: "Managed history set",
    sourceImportId: importAlpha.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }, { ordinal: 2 }, { ordinal: 3 }],
  });
  const importBeta = await importVocabularyFile(server, "managed-beta.csv", [
    "sign_id,label_ne,label_en,kind",
    "MB1,पानी,Water,static",
    "MB2,साथी,Friend,dynamic",
    "",
  ].join("\n"));
  const beta = await createVocabularySet(server, {
    name: "Managed active set",
    sourceImportId: importBeta.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
  });
  const historical = await startCollectionForSet(server, {
    versionId: alpha.versions[0].id,
    participantName: "Managed history volunteer",
  });
  await finishSetSession(server, box.dir, historical, {
    videoName: "managed-history.webm",
    seconds: 8,
    events: [
      { labelOrdinal: 1, repetitionIndex: 1, mediaMs: 2000 },
      { labelOrdinal: 2, repetitionIndex: 1, mediaMs: 6000 },
    ],
  });

  await visit(page, "vocabulary");
  const library = page.getByRole("table", { name: "Vocabulary sets" });
  const hash = () => new URL(page.url()).hash;
  const historyLength = () => page.evaluate(() => history.length);
  const expectLibraryHash = async (expectedHistory?: number) => {
    expect(hash()).toBe("#/vocabulary");
    if (expectedHistory !== undefined) expect(await historyLength()).toBe(expectedHistory);
  };
  await expect(library.getByRole("row").filter({ has: page.getByText("Managed history set", { exact: true }) })).toBeVisible();
  await expect(library.getByRole("row").filter({ has: page.getByText("Managed active set", { exact: true }) })).toBeVisible();
  await expectLibraryHash();
  const libraryHistory = await historyLength();

  // Library menus expose the full management action set and dismiss with Escape.
  const alphaMenu = await openRowActions(page, "Managed history set");
  expect(await alphaMenu.getByRole("menuitem").allTextContents()).toEqual([
    "Open set",
    "Use for collection",
    "Rename",
    "Duplicate",
    "Update from file",
    "Version history",
    "Details",
    "Archive",
  ]);
  await expect(alphaMenu.getByRole("menuitem", { name: "Use for collection", exact: true })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(alphaMenu).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Actions for Managed history set", exact: true })).toBeFocused();
  await expectLibraryHash(libraryHistory);

  // No-match search offers Clear search and restores the library; In use markers
  // stay singular and disable Use/Archive in that row's menu.
  const search = page.getByLabel("Search vocabulary sets", { exact: true });
  await search.fill("no-such-vocabulary-set");
  await expect(page.getByText("No matching vocabulary sets", { exact: true })).toBeVisible();
  await expect(library).toHaveCount(0);
  await page.getByRole("button", { name: "Clear search", exact: true }).click();
  await expect(search).toHaveValue("");
  await expect(library).toBeVisible();
  await search.fill("Managed active");
  await expect(library.getByRole("row").filter({ has: page.getByText("Managed active set", { exact: true }) })).toBeVisible();
  await expect(library.getByRole("row").filter({ has: page.getByText("Managed history set", { exact: true }) })).toHaveCount(0);
  await search.fill("");

  await (await openRowActions(page, "Managed history set"))
    .getByRole("menuitem", { name: "Use for collection", exact: true }).click();
  await expectLibraryHash(libraryHistory);
  await expect(library.getByRole("row").filter({ has: page.getByText("Managed history set", { exact: true }) })).toContainText("In use");
  await expect(library.locator(".vocab-in-use")).toHaveCount(1);
  expect(await page.evaluate(() => localStorage.getItem("nsl.collect.vocabularySetId"))).toBe(alpha.set.id);
  await expect(page.getByRole("button", { name: "Actions for Managed history set", exact: true })).toBeFocused();
  const inUseMenu = await openRowActions(page, "Managed history set");
  await expect(inUseMenu.getByRole("menuitem", { name: /Use for collection/ })).toHaveAttribute("aria-disabled", "true");
  await expect(inUseMenu.getByRole("menuitem", { name: /Archive/ })).toHaveAttribute("aria-disabled", "true");
  await expect(inUseMenu.getByRole("menuitem", { name: /Archive/ })).toContainText("In use for collection");
  await page.keyboard.press("Escape");
  await expect(inUseMenu).toHaveCount(0);

  // Every library dialog action opens without changing hash/history; cancel/Done
  // closes in place, restores trigger focus and leaves the library intact.
  const cancelCases = [
    { action: "Rename", dialog: "Rename set", close: "Cancel", role: "dialog" },
    { action: "Duplicate", dialog: "Duplicate set", close: "Cancel", role: "dialog" },
    { action: "Update from file", dialog: "Update import", close: "Cancel", role: "dialog" },
    { action: "Version history", dialog: "Version history", close: "Done", role: "dialog" },
    { action: "Details", dialog: "Set details", close: "Done", role: "dialog" },
  ] as const;
  for (const entry of cancelCases) {
    await (await openRowActions(page, "Managed history set"))
      .getByRole("menuitem", { name: entry.action, exact: true }).click();
    const dialog = page.getByRole(entry.role, { name: entry.dialog, exact: true });
    await expect(dialog).toBeVisible();
    await expectLibraryHash(libraryHistory);
    expect((await server.api(`/vocabulary/sets/${alpha.set.id}`)).set.archivedAtMs).toBeUndefined();
    await dialog.getByRole("button", { name: entry.close, exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expectLibraryHash(libraryHistory);
    await expect(library).toBeVisible();
    await expect(page.getByRole("button", { name: "Actions for Managed history set", exact: true })).toBeFocused();
  }
  // Archive cancel is exercised on the eligible (not in-use) set.
  await (await openRowActions(page, "Managed active set"))
    .getByRole("menuitem", { name: "Archive", exact: true }).click();
  const archiveCancelDialog = page.getByRole("alertdialog", { name: "Archive this vocabulary set?" });
  await expect(archiveCancelDialog).toBeVisible();
  await expectLibraryHash(libraryHistory);
  await archiveCancelDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(archiveCancelDialog).toHaveCount(0);
  await expectLibraryHash(libraryHistory);
  await expect(library).toBeVisible();
  expect((await server.api(`/vocabulary/sets/${beta.set.id}`)).set.archivedAtMs).toBeUndefined();
  await expect(page.getByRole("button", { name: "Actions for Managed active set", exact: true })).toBeFocused();

  // Rename failure stays in the library dialog with an explicit error, no route/history change.
  const renameFailureHandler = async (route: Route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === "PATCH" && /^\/api\/v1\/vocabulary\/sets\/[^/]+$/.test(url.pathname)) {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "conflict", message: "synthetic rename failure" } }),
      });
      return;
    }
    await route.continue();
  };
  await page.route("**/api/v1/vocabulary/sets/*", renameFailureHandler);
  try {
    await (await openRowActions(page, "Managed history set"))
      .getByRole("menuitem", { name: "Rename", exact: true }).click();
    const failedRename = page.getByRole("dialog", { name: "Rename set" });
    await expect(failedRename).toBeVisible();
    await expectLibraryHash(libraryHistory);
    await failedRename.getByLabel("Set name", { exact: true }).fill("Should not persist");
    await failedRename.getByRole("button", { name: "Rename", exact: true }).click();
    await expect(failedRename.getByRole("alert")).toContainText("synthetic rename failure");
    await expect(failedRename).toBeVisible();
    await expectLibraryHash(libraryHistory);
    expect((await server.api(`/vocabulary/sets/${alpha.set.id}`)).set.name).toBe("Managed history set");
    await failedRename.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(failedRename).toHaveCount(0);
    await expectLibraryHash(libraryHistory);
    await expect(library.getByRole("row").filter({ has: page.getByText("Managed history set", { exact: true }) })).toBeVisible();
    await expect(page.getByRole("button", { name: "Actions for Managed history set", exact: true })).toBeFocused();
  } finally {
    await page.unroute("**/api/v1/vocabulary/sets/*", renameFailureHandler);
  }

  // Rename success keeps the library hash and active search/filter continuity.
  await search.fill("managed-alpha");
  await expect(library.getByRole("row").filter({ has: page.getByText("Managed history set", { exact: true }) })).toBeVisible();
  await (await openRowActions(page, "Managed history set"))
    .getByRole("menuitem", { name: "Rename", exact: true }).click();
  const renameDialog = page.getByRole("dialog", { name: "Rename set" });
  await expect(renameDialog).toBeVisible();
  await expectLibraryHash(libraryHistory);
  await renameDialog.getByLabel("Set name", { exact: true }).fill("Managed history renamed");
  await renameDialog.getByRole("button", { name: "Rename", exact: true }).click();
  await expect(renameDialog).toHaveCount(0);
  await expectLibraryHash(libraryHistory);
  await expect(page.getByRole("heading", { name: "Vocabulary", exact: true })).toBeVisible();
  await expect(search).toHaveValue("managed-alpha");
  await expect(library.getByRole("row").filter({ has: page.getByText("Managed history renamed", { exact: true }) })).toBeVisible();
  expect((await server.api(`/vocabulary/sets/${alpha.set.id}`)).set.name).toBe("Managed history renamed");
  await expect(page.getByRole("button", { name: "Actions for Managed history renamed", exact: true })).toBeFocused();
  await search.fill("");

  // Duplicate success stays in the library and keeps selection/history unchanged.
  await (await openRowActions(page, "Managed history renamed"))
    .getByRole("menuitem", { name: "Duplicate", exact: true }).click();
  const duplicateDialog = page.getByRole("dialog", { name: "Duplicate set" });
  await expect(duplicateDialog).toBeVisible();
  await expectLibraryHash(libraryHistory);
  await duplicateDialog.getByLabel("New set name", { exact: true }).fill("Managed history copy");
  await duplicateDialog.getByRole("button", { name: "Duplicate", exact: true }).click();
  await expect(duplicateDialog).toHaveCount(0);
  await expectLibraryHash(libraryHistory);
  await expect(page.getByRole("heading", { name: "Vocabulary", exact: true })).toBeVisible();
  await expect(library.getByRole("row").filter({ has: page.getByText("Managed history copy", { exact: true }) })).toBeVisible();
  const setsAfterDuplicate = (await server.api("/vocabulary/sets")).sets;
  expect(setsAfterDuplicate).toHaveLength(3);
  const copy = setsAfterDuplicate.find((entry: any) => entry.name === "Managed history copy");
  expect(copy).toMatchObject({ sourceImportId: importAlpha.id, sha256: importAlpha.sha256 });
  expect(await page.evaluate(() => localStorage.getItem("nsl.collect.vocabularySetId"))).toBe(alpha.set.id);
  await expect(page.getByRole("button", { name: "Actions for Managed history renamed", exact: true })).toBeFocused();

  // Update from file failure stays inside the library dialog with issues and no version change.
  await (await openRowActions(page, "Managed history copy"))
    .getByRole("menuitem", { name: "Update from file", exact: true }).click();
  const failedUpdate = page.getByRole("dialog", { name: "Update import" });
  await expect(failedUpdate).toBeVisible();
  await expectLibraryHash(libraryHistory);
  await failedUpdate.getByLabel("Update import file", { exact: true }).setInputFiles([
    { name: "invalid-update.csv", mimeType: "text/csv", buffer: Buffer.from("sign_id,label_ne\nMS1,\n") },
  ]);
  await failedUpdate.getByRole("button", { name: "Update import", exact: true }).click();
  await expect(failedUpdate.getByText("The file has validation errors; the set was not changed.")).toBeVisible();
  await expect(failedUpdate).toContainText("Row 2");
  await expect(failedUpdate).toBeVisible();
  await expectLibraryHash(libraryHistory);
  expect((await server.api(`/vocabulary/sets/${copy.id}`)).set.versionNo).toBe(1);
  await failedUpdate.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(failedUpdate).toHaveCount(0);
  await expectLibraryHash(libraryHistory);
  await expect(library).toBeVisible();
  await expect(page.getByRole("button", { name: "Actions for Managed history copy", exact: true })).toBeFocused();

  // Update from file success applies the immutable version while staying on the library route.
  await (await openRowActions(page, "Managed history copy"))
    .getByRole("menuitem", { name: "Update from file", exact: true }).click();
  const updateDialog = page.getByRole("dialog", { name: "Update import" });
  await expect(updateDialog).toBeVisible();
  await expectLibraryHash(libraryHistory);
  const updatedCsv = [
    "sign_id,label_ne,label_en,kind,repetitions",
    "MS1,नमस्ते,Hello,static,4",
    "MS2,विद्यालय,School,dynamic,1",
    "MS3,घर,House,static,3",
    "",
  ].join("\n");
  await updateDialog.getByLabel("Update import file", { exact: true }).setInputFiles([
    { name: "managed-copy-update.csv", mimeType: "text/csv", buffer: Buffer.from(updatedCsv) },
  ]);
  await updateDialog.getByRole("button", { name: "Update import", exact: true }).click();
  await expect(updateDialog).toHaveCount(0);
  await expectLibraryHash(libraryHistory);
  await expect(page.getByRole("heading", { name: "Vocabulary", exact: true })).toBeVisible();
  await expect(library.getByRole("row").filter({ has: page.getByText("Managed history copy", { exact: true }) })).toBeVisible();
  const updatedCopy = await server.api(`/vocabulary/sets/${copy.id}`);
  expect(updatedCopy.set.versionNo).toBe(2);
  expect(updatedCopy.versions).toHaveLength(2);
  const copyV2 = updatedCopy.versions.find((version: any) => version.versionNo === 2);
  expect(copyV2.sourceName).toBe("managed-copy-update.csv");
  const copyImportRows = (await server.api(`/vocabulary/imports/${copyV2.sourceImportId}`)).rows;
  expect(copyImportRows[0]).toMatchObject({ signId: "MS1", repetitions: 4 });
  expect(await page.evaluate(() => localStorage.getItem("nsl.collect.vocabularySetId"))).toBe(alpha.set.id);
  await expect(page.getByRole("button", { name: "Actions for Managed history copy", exact: true })).toBeFocused();

  // Normal Open set still routes to the hash editor and survives refresh.
  await (await openRowActions(page, "Managed history renamed"))
    .getByRole("menuitem", { name: "Open set", exact: true }).click();
  const editorHash = `#/vocabulary/${encodeURIComponent(alpha.set.id)}`;
  await expect.poll(() => new URL(page.url()).hash).toBe(editorHash);
  await expect(page.getByRole("region", { name: "Configure Managed history renamed" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /Managed history renamed/ })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: /Managed history renamed/ })).toBeVisible();
  await expect(page.getByLabel("Search signs", { exact: true })).toBeVisible();

  // Editor search filters by Nepali, English and sign ID without mutating selections.
  const signsTable = () => page.getByRole("table", { name: "Signs in this version" });
  const signSearch = page.getByLabel("Search signs", { exact: true });
  await signSearch.fill("घर");
  await expect(signsTable().getByText("घर", { exact: true })).toBeVisible();
  await expect(signsTable().getByText("नमस्ते", { exact: true })).toHaveCount(0);
  await expect(signsTable().getByText("विद्यालय", { exact: true })).toHaveCount(0);
  await signSearch.fill("school");
  await expect(signsTable().getByText("विद्यालय", { exact: true })).toBeVisible();
  await expect(signsTable().getByText("घर", { exact: true })).toHaveCount(0);
  await signSearch.fill("MS1");
  await expect(signsTable().getByText("नमस्ते", { exact: true })).toBeVisible();
  await expect(signsTable().getByText("विद्यालय", { exact: true })).toHaveCount(0);
  await signSearch.fill("");

  // Dirty edits are guarded on browser history, sidebar navigation and Back.
  const houseReps = () => signsTable().getByLabel("Repetitions for घर", { exact: true });
  const dirtyDialog = page.getByRole("alertdialog", { name: "Discard unsaved changes?" });
  await houseReps().fill("5");
  await expect(page.getByRole("region", { name: "Unsaved changes" })).toBeVisible();
  await page.goBack();
  await expect(dirtyDialog).toBeVisible();
  expect(new URL(page.url()).hash).toBe(editorHash);
  await dirtyDialog.getByRole("button", { name: "Stay", exact: true }).click();
  await expect(dirtyDialog).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe(editorHash);
  await expect(houseReps()).toHaveValue("5");
  await expect(page.getByRole("region", { name: "Unsaved changes" })).toBeVisible();
  await button(page, "Collect").click();
  await expect(dirtyDialog).toBeVisible();
  expect(new URL(page.url()).hash).toBe(editorHash);
  await dirtyDialog.getByRole("button", { name: "Stay", exact: true }).click();
  await expect(dirtyDialog).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe(editorHash);
  await expect(houseReps()).toHaveValue("5");
  expect((await server.api(`/vocabulary/sets/${alpha.set.id}`)).set.versionNo).toBe(1);
  await page.getByRole("button", { name: "Back to vocabulary", exact: true }).click();
  await expect(dirtyDialog).toBeVisible();
  await dirtyDialog.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect(dirtyDialog).toHaveCount(0);
  await expect.poll(() => new URL(page.url()).hash).toBe("#/vocabulary");
  await expect(library).toBeVisible();
  expect((await server.api(`/vocabulary/sets/${alpha.set.id}`)).set.versionNo).toBe(1);

  // Reopening via library menu and saving creates immutable v2.
  await (await openRowActions(page, "Managed history renamed"))
    .getByRole("menuitem", { name: "Open set", exact: true }).click();
  await expect.poll(() => new URL(page.url()).hash).toBe(editorHash);
  await expect(page.getByRole("heading", { name: /Managed history renamed/ })).toBeVisible();
  await expect(houseReps()).toHaveValue("");
  await houseReps().fill("5");
  const dirtyRegion = page.getByRole("region", { name: "Unsaved changes" });
  await expect(dirtyRegion).toBeVisible();
  await dirtyRegion.getByRole("button", { name: "Save as new version", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved as immutable version v2." })).toBeVisible();
  await expect(dirtyRegion).toHaveCount(0);
  const savedAlpha = await server.api(`/vocabulary/sets/${alpha.set.id}`);
  expect(savedAlpha.set.versionNo).toBe(2);
  expect(savedAlpha.versions).toHaveLength(2);
  expect(savedAlpha.versions.find((version: any) => version.versionNo === 2).selections)
    .toContainEqual({ ordinal: 3, repetitionOverride: 5 });
  await page.reload();
  await expect(page.getByRole("heading", { name: /Managed history renamed/ })).toBeVisible();
  await expect(houseReps()).toHaveValue("5");
  await expect(page.getByRole("region", { name: "Unsaved changes" })).toHaveCount(0);

  // Editor Set actions stay in the editor and reach version history/details for the saved version.
  await (await openSetActions(page)).getByRole("menuitem", { name: "Version history", exact: true }).click();
  const historyDialog = page.getByRole("dialog", { name: "Version history" });
  await expect(historyDialog).toBeVisible();
  await expect(historyDialog.getByRole("table", { name: "Immutable versions" })).toContainText("v2");
  await expect(historyDialog.getByRole("table", { name: "Immutable versions" })).toContainText("Current");
  await expect(historyDialog.getByRole("table", { name: "Immutable versions" })).toContainText("v1");
  await historyDialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(historyDialog).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Configure Managed history renamed" })).toBeVisible();
  expect(new URL(page.url()).hash).toBe(editorHash);
  await (await openSetActions(page)).getByRole("menuitem", { name: "Details", exact: true }).click();
  const detailsDialog = page.getByRole("dialog", { name: "Set details" });
  await expect(detailsDialog).toBeVisible();
  await expect(detailsDialog).toContainText("managed-alpha.csv");
  await expect(detailsDialog).toContainText(alpha.set.id);
  await expect(detailsDialog).toContainText("v2");
  await detailsDialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(detailsDialog).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Configure Managed history renamed" })).toBeVisible();
  expect(new URL(page.url()).hash).toBe(editorHash);

  // Browser forward is also guarded while dirty and discards nothing until confirmed.
  await page.getByRole("button", { name: "Back to vocabulary", exact: true }).click();
  await expect.poll(() => new URL(page.url()).hash).toBe("#/vocabulary");
  await expect(library).toBeVisible();
  await page.goBack();
  await expect.poll(() => new URL(page.url()).hash).toBe(editorHash);
  await expect(page.getByRole("heading", { name: /Managed history renamed/ })).toBeVisible();
  await expect(houseReps()).toHaveValue("5");
  await houseReps().fill("6");
  await expect(page.getByRole("region", { name: "Unsaved changes" })).toBeVisible();
  await page.goForward();
  await expect(dirtyDialog).toBeVisible();
  expect(new URL(page.url()).hash).toBe(editorHash);
  await dirtyDialog.getByRole("button", { name: "Stay", exact: true }).click();
  await expect(dirtyDialog).toHaveCount(0);
  await expect(houseReps()).toHaveValue("6");
  await expect(page.getByRole("region", { name: "Unsaved changes" })).toBeVisible();
  await page.getByRole("button", { name: "Back to vocabulary", exact: true }).click();
  await expect(dirtyDialog).toBeVisible();
  await dirtyDialog.getByRole("button", { name: "Discard changes", exact: true }).click();
  await expect.poll(() => new URL(page.url()).hash).toBe("#/vocabulary");
  await expect(library).toBeVisible();
  expect((await server.api(`/vocabulary/sets/${alpha.set.id}`)).set.versionNo).toBe(2);

  // Activation from the library menu stays on the library route; Collect uses it.
  const beforeActivationHistory = await historyLength();
  const betaMenu = await openRowActions(page, "Managed active set");
  await betaMenu.getByRole("menuitem", { name: "Use for collection", exact: true }).click();
  await expectLibraryHash(beforeActivationHistory);
  await expect(library.getByRole("row").filter({ has: page.getByText("Managed active set", { exact: true }) })).toContainText("In use");
  await expect(library.locator(".vocab-in-use")).toHaveCount(1);
  expect(await page.evaluate(() => localStorage.getItem("nsl.collect.vocabularySetId"))).toBe(beta.set.id);
  const activeMenu = await openRowActions(page, "Managed active set");
  await expect(activeMenu.getByRole("menuitem", { name: /Use for collection/ })).toHaveAttribute("aria-disabled", "true");
  await expect(activeMenu.getByRole("menuitem", { name: /Archive/ })).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");
  await expect(activeMenu).toHaveCount(0);
  await button(page, "Collect").click();
  await expect(page.getByRole("heading", { name: "Collect", exact: true })).toBeVisible();
  const selector = page.getByRole("region", { name: "Vocabulary set" }).getByRole("combobox");
  await expect(selector).toHaveValue(beta.set.id);
  await expect(page.getByText(/Managed active set · 2 signs · 4 attempts · ~1 min/)).toBeVisible();

  // Returning from Collect to the library menu keeps hash/history for archive actions.
  await button(page, "Vocabulary").click();
  await expect(page.getByRole("heading", { name: "Vocabulary", exact: true })).toBeVisible();
  await expectLibraryHash();
  const beforeArchiveHistory = await historyLength();
  // Archive failure stays on the library route with an explicit alert and no state change.
  let failArchiveOnce = true;
  const archiveFailureHandler = async (route: Route) => {
    const url = new URL(route.request().url());
    if (
      failArchiveOnce &&
      route.request().method() === "POST" &&
      /^\/api\/v1\/vocabulary\/sets\/[^/]+\/archive$/.test(url.pathname)
    ) {
      failArchiveOnce = false;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "internal", message: "synthetic archive failure" } }),
      });
      return;
    }
    await route.continue();
  };
  await page.route("**/api/v1/vocabulary/sets/*/archive", archiveFailureHandler);
  try {
    await (await openRowActions(page, "Managed history renamed"))
      .getByRole("menuitem", { name: "Archive", exact: true }).click();
    const failedArchiveDialog = page.getByRole("alertdialog", { name: "Archive this vocabulary set?" });
    await expect(failedArchiveDialog).toBeVisible();
    await expectLibraryHash(beforeArchiveHistory);
    await failedArchiveDialog.getByRole("button", { name: "Archive set", exact: true }).click();
    await expect(failedArchiveDialog).toHaveCount(0);
    await expect(page.getByRole("alert").filter({ hasText: "synthetic archive failure" })).toBeVisible();
    await expectLibraryHash(beforeArchiveHistory);
    expect((await server.api(`/vocabulary/sets/${alpha.set.id}`)).set.archivedAtMs).toBeUndefined();
    await expect(library.getByRole("row").filter({ has: page.getByText("Managed history renamed", { exact: true }) })).toBeVisible();
    await expect(page.getByRole("button", { name: "Actions for Managed history renamed", exact: true })).toBeFocused();
  } finally {
    await page.unroute("**/api/v1/vocabulary/sets/*/archive", archiveFailureHandler);
  }

  // Archive success keeps the library hash/history, then history stays pinned to v1.
  await (await openRowActions(page, "Managed history renamed"))
    .getByRole("menuitem", { name: "Archive", exact: true }).click();
  const archiveDialog = page.getByRole("alertdialog", { name: "Archive this vocabulary set?" });
  await expect(archiveDialog).toBeVisible();
  await expectLibraryHash(beforeArchiveHistory);
  await archiveDialog.getByRole("button", { name: "Archive set", exact: true }).click();
  await expect(archiveDialog).toHaveCount(0);
  await expect.poll(async () => (await server.api(`/vocabulary/sets/${alpha.set.id}`)).set.archivedAtMs).toBeTruthy();
  await expectLibraryHash(beforeArchiveHistory);
  await expect(page.getByRole("heading", { name: "Vocabulary", exact: true })).toBeVisible();
  await expect(library.getByRole("row").filter({ has: page.getByText("Managed history renamed", { exact: true }) })).toHaveCount(0);
  await page.getByLabel("Show archived", { exact: true }).check();
  const archivedRow = library.getByRole("row").filter({ has: page.getByText("Managed history renamed", { exact: true }) });
  await expect(archivedRow).toBeVisible();
  await expect(archivedRow).toContainText("Archived");
  const archivedMenu = await openRowActions(page, "Managed history renamed");
  expect(await archivedMenu.getByRole("menuitem").allTextContents()).toEqual([
    "Open set",
    "Rename",
    "Duplicate",
    "Version history",
    "Details",
  ]);
  await page.keyboard.press("Escape");
  await expect(archivedMenu).toHaveCount(0);

  await button(page, "Recordings").click();
  await expect(page.getByRole("heading", { name: "Recordings", exact: true })).toBeVisible();
  const historyRow = page.getByRole("table").filter({ hasText: historical.participant.code });
  await expect(historyRow).toBeVisible();
  await expect(historyRow).toContainText("Managed history renamed v1");
  const historicalDetail = await server.api(`/sessions/${historical.id}`);
  expect(historicalDetail.vocabularyOrigin).toMatchObject({
    kind: "set",
    vocabularySetId: alpha.set.id,
    vocabularySetVersionId: alpha.versions[0].id,
    vocabularySetName: "Managed history renamed",
  });
  await page.reload();
  await expect(page.getByRole("table").filter({ hasText: historical.participant.code })).toContainText("Managed history renamed v1");
});

test("multi-vocabulary browser: conflicting sign ID labels are surfaced before a set is accepted", async ({ page }) => {
  const server = await startServer(page);
  const existingImport = await importVocabularyFile(server, "identity-seed.csv", [
    "sign_id,label_ne,label_en,repetitions",
    "QA1,नमस्ते,Hello,2",
    "QA2,पानी,Water,1",
    "",
  ].join("\n"));
  await createVocabularySet(server, {
    name: "Identity base set",
    sourceImportId: existingImport.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
  });
  const conflictCsv = [
    "sign_id,label_ne,label_en,repetitions",
    "QA1,घर,House,2",
    "QA3,विद्यालय,School,1",
    "",
  ].join("\n");

  await visit(page, "vocabulary");
  await expect(page.getByRole("table", { name: "Vocabulary sets" })).toContainText("Identity base set");
  await button(page, "Import files").click();
  const dialog = page.getByRole("dialog", { name: "Import vocabulary files" });
  await dialog.getByLabel("Vocabulary files", { exact: true }).setInputFiles([
    { name: "conflicting-identity.csv", mimeType: "text/csv", buffer: Buffer.from(conflictCsv) },
  ]);
  const item = dialog.getByRole("list", { name: "Import queue" }).getByRole("listitem")
    .filter({ hasText: "conflicting-identity.csv" });
  await expect(item).toContainText("Invalid file");
  await expect(dialog.getByRole("button", { name: "Import 0 sets" })).toBeDisabled();
  const conflictDetail = item.getByText(/QA1/);
  await expect(conflictDetail).toBeHidden();
  await item.locator("summary").click();
  await expect(conflictDetail).toBeVisible();
  await expect(item).toContainText(/QA1/);
  await expect(item).toContainText(/conflict/i);
  await expect(item).toContainText(/Identity base set/);
  expect((await server.api("/vocabulary/imports")).imports).toHaveLength(1);
  expect((await server.api("/vocabulary/sets")).sets).toHaveLength(1);
  expect(sqlValue<number>("SELECT COUNT(*) AS n FROM vocabulary_imports")).toBe(1);
  expect(sqlValue<number>("SELECT COUNT(*) AS n FROM vocabulary_sets")).toBe(1);
});

test("multi-vocabulary browser: migrated legacy import and origin-less session remain visible without set membership", async ({ page }) => {
  seedLegacyV9Database(box, {
    imports: [{
      id: "imp_legacy_browser",
      sourceName: "legacy-signs.csv",
      sha256: sha256("legacy-browser"),
      format: "csv",
      createdAtMs: 1234,
      rows: [
        { ordinal: 1, signId: "LB1", labelNe: "नमस्ते", labelEn: "Hello", kind: "static", repetitions: 2 },
        { ordinal: 2, signId: "LB2", labelNe: "पानी", labelEn: "Water", kind: "dynamic", repetitions: 1 },
      ],
    }],
    targetRepetitions: 3,
    sessions: [{
      id: "ses_legacy_browser",
      participantId: "par_legacy_browser",
      importId: "imp_legacy_browser",
      state: "completed",
      targetRepetitions: 3,
      createdAtMs: 2345,
      labels: [
        { ordinal: 1, signId: "LB1", labelNe: "नमस्ते", labelEn: "Hello", kind: "static", repetitions: 2 },
        { ordinal: 2, signId: "LB2", labelNe: "पानी", labelEn: "Water", kind: "dynamic", repetitions: 1 },
      ],
    }],
  });
  const server = await startServer(page);
  const oldSession = await server.api("/sessions/ses_legacy_browser");
  expect(oldSession.vocabularyOrigin).toMatchObject({
    kind: "legacy", vocabularyImportId: "imp_legacy_browser", vocabularySourceName: "legacy-signs.csv",
  });
  const participantCode = oldSession.participantCode as string;

  await visit(page, "vocabulary");
  const library = page.getByRole("table", { name: "Vocabulary sets" });
  await expect(library).toContainText("legacy-signs.csv");
  await expect(library).toContainText("2 signs");

  await visit(page, "recordings");
  await expect(page.getByRole("heading", { name: "Recordings", exact: true })).toBeVisible();
  await expect(page.getByRole("table").filter({ hasText: participantCode })).toContainText("legacy-signs.csv · legacy import");
  const setFilter = page.getByLabel("Filter recordings by vocabulary set");
  await expect(setFilter).toBeVisible();
  const setOption = setFilter.locator("option").filter({ hasText: "legacy-signs.csv" });
  await expect(setOption).toHaveCount(1);
  const backfilledSetId = await setOption.getAttribute("value");
  expect(backfilledSetId).toBeTruthy();
  const filteredResponse = page.waitForResponse((response) =>
    response.url().includes("/api/v1/sessions?") &&
    new URL(response.url()).searchParams.get("vocabularySetId") === backfilledSetId);
  await setFilter.selectOption(backfilledSetId!);
  await filteredResponse;
  await expect(page.getByText("Explicit set origin only")).toBeVisible();
  await expect(page.getByText(/legacy recordings are not assigned to a set/i)).toBeVisible();
  await expect(page.getByRole("table").filter({ hasText: participantCode })).toHaveCount(0);
  await expect.poll(async () => (
    await server.api(`/sessions?vocabularySetId=${backfilledSetId}`)
  ).total).toBe(0);
});

test("multi-vocabulary browser: Recordings and Explorer filters use explicit set membership", async ({ page }) => {
  const server = await startServer(page);
  const importA = await importVocabularyFile(server, "filter-a.csv", [
    "sign_id,label_ne,label_en,repetitions",
    "SA1,नमस्ते,Hello,1",
    "SA2,पानी,Water,1",
    "",
  ].join("\n"));
  const importB = await importVocabularyFile(server, "filter-b.csv", [
    "sign_id,label_ne,label_en,repetitions",
    "SB1,घर,House,1",
    "SB2,विद्यालय,School,1",
    "",
  ].join("\n"));
  const setA = await createVocabularySet(server, {
    name: "Filter set A",
    sourceImportId: importA.id,
    defaultRepetitions: 1,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
  });
  const setB = await createVocabularySet(server, {
    name: "Filter set B",
    sourceImportId: importB.id,
    defaultRepetitions: 1,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
  });
  const first = await startCollectionForSet(server, {
    versionId: setA.versions[0].id,
    participantName: "Filter participant one",
  });
  const second = await startCollectionForSet(server, {
    versionId: setB.versions[0].id,
    participantName: "Filter participant two",
  });
  await finishSetSession(server, box.dir, first, {
    videoName: "browser-filter-a.webm",
    seconds: 8,
    events: [
      { labelOrdinal: 1, repetitionIndex: 1, mediaMs: 2000 },
      { labelOrdinal: 2, repetitionIndex: 1, mediaMs: 6000 },
    ],
  });
  await finishSetSession(server, box.dir, second, {
    videoName: "browser-filter-b.webm",
    seconds: 8,
    events: [
      { labelOrdinal: 1, repetitionIndex: 1, mediaMs: 2000 },
      { labelOrdinal: 2, repetitionIndex: 1, mediaMs: 6000 },
    ],
  });

  await visit(page, "recordings");
  await expect(page.getByRole("heading", { name: "Recordings", exact: true })).toBeVisible();
  const firstRow = () => page.getByRole("table").filter({ hasText: first.participant.code });
  const secondRow = () => page.getByRole("table").filter({ hasText: second.participant.code });
  await expect(firstRow()).toContainText("Filter set A v1");
  await expect(secondRow()).toContainText("Filter set B v1");
  const recordingFilter = page.getByLabel("Filter recordings by vocabulary set");
  const filteredRecordings = page.waitForResponse((response) =>
    response.url().includes("/api/v1/sessions?") &&
    new URL(response.url()).searchParams.get("vocabularySetId") === setA.set.id);
  await recordingFilter.selectOption(setA.set.id);
  await filteredRecordings;
  await expect(page.getByText("Explicit set origin only")).toBeVisible();
  await expect(page.getByText(/legacy recordings are not assigned to a set/i)).toBeVisible();
  await expect(firstRow()).toContainText("Filter set A v1");
  await expect(secondRow()).toHaveCount(0);
  await expect(firstRow()).not.toContainText("Filter set B");
  await recordingFilter.selectOption("");
  await expect(firstRow()).toBeVisible();
  await expect(secondRow()).toBeVisible();
  await expect(page.getByText("Explicit set origin only")).toHaveCount(0);

  await visit(page, "explorer");
  await page.getByRole("navigation", { name: "Dataset category" }).getByRole("button", { name: "Signs", exact: true }).click();
  const table = page.getByRole("table", { name: "Dataset files" });
  await expect(table).toContainText("नमस्ते · r1");
  await expect(table).toContainText("विद्यालय · r1");
  const filters = page.getByRole("group", { name: "Filters" });
  const setFilter = filters.locator("label").filter({ hasText: "Vocabulary set" }).locator("select");
  const explorerOptions = await setFilter.locator("option").allTextContents();
  expect(explorerOptions[0]).toBe("Any set");
  expect(explorerOptions.slice(1).sort()).toEqual(["Filter set A", "Filter set B"]);
  const filteredExplorer = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/v1/explorer" && url.searchParams.get("vocabularySetId") === setA.set.id;
  });
  await setFilter.selectOption(setA.set.id);
  const explorerResponse = await filteredExplorer;
  expect(explorerResponse.ok()).toBe(true);
  expect(new URL(page.url()).hash).toContain(`vocabularySetId=${setA.set.id}`);
  await expect(table).toContainText("नमस्ते · r1");
  await expect(table).toContainText("पानी · r1");
  await expect(table).not.toContainText("घर · r1");
  await expect(table).not.toContainText("विद्यालय · r1");
  const clearedExplorer = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/v1/explorer" && url.searchParams.get("category") === "positive" &&
      !url.searchParams.has("vocabularySetId");
  });
  await setFilter.selectOption("");
  await clearedExplorer;
  await expect(table).toContainText("नमस्ते · r1");
  await expect(table).toContainText("घर · r1");
  await expect(table).toContainText("विद्यालय · r1");
});

test("multi-vocabulary browser: Exports defaults to combined and scopes selected set with consent/privacy", async ({ page }) => {
  const server = await startServer(page);
  const importA = await importVocabularyFile(server, "export-a.csv", [
    "sign_id,label_ne,label_en,repetitions",
    "EA1,नमस्ते,Hello,1",
    "EA2,पानी,Water,1",
    "",
  ].join("\n"));
  const importB = await importVocabularyFile(server, "export-b.csv", [
    "sign_id,label_ne,label_en,repetitions",
    "EB1,घर,House,1",
    "EB2,विद्यालय,School,1",
    "",
  ].join("\n"));
  const setA = await createVocabularySet(server, {
    name: "Export set A",
    sourceImportId: importA.id,
    defaultRepetitions: 1,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
  });
  const setB = await createVocabularySet(server, {
    name: "Export set B",
    sourceImportId: importB.id,
    defaultRepetitions: 1,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
  });
  const grantedA = await startCollectionForSet(server, {
    versionId: setA.versions[0].id,
    participantName: "Browser Granted Participant",
  });
  await finishSetSession(server, box.dir, grantedA, {
    videoName: "browser-export-granted-a.webm",
    seconds: 8,
    events: [
      { labelOrdinal: 1, repetitionIndex: 1, mediaMs: 2000 },
      { labelOrdinal: 2, repetitionIndex: 1, mediaMs: 6000 },
    ],
  });
  const grantedAApproved = await approveAndProcessFirstSample(server, grantedA.id);
  const revokedA = await startCollectionForSet(server, {
    versionId: setA.versions[0].id,
    participantName: "Browser Revoked Participant",
  });
  await finishSetSession(server, box.dir, revokedA, {
    videoName: "browser-export-revoked-a.webm",
    seconds: 8,
    events: [
      { labelOrdinal: 1, repetitionIndex: 1, mediaMs: 2000 },
      { labelOrdinal: 2, repetitionIndex: 1, mediaMs: 6000 },
    ],
  });
  const revokedAApproved = await approveAndProcessFirstSample(server, revokedA.id);
  const grantedB = await startCollectionForSet(server, {
    versionId: setB.versions[0].id,
    participantName: "Browser B Participant",
  });
  await finishSetSession(server, box.dir, grantedB, {
    videoName: "browser-export-granted-b.webm",
    seconds: 8,
    events: [{ labelOrdinal: 1, repetitionIndex: 1, mediaMs: 2000 }],
  });
  const grantedBApproved = await approveAndProcessFirstSample(server, grantedB.id);
  const { consents } = await server.api(`/participants/${revokedA.participant.id}/consents`);
  const consent = consents.find((entry: any) => entry.revokedAtMs === undefined);
  expect(consent).toBeTruthy();
  await server.post(`/consents/${consent.id}/revoke`, { reason: "synthetic browser privacy revocation" });

  await visit(page, "exports");
  await expect(page.getByRole("heading", { name: "Exports", exact: true })).toBeVisible();
  const setFilter = page.getByLabel("Vocabulary set filter");
  await expect(setFilter).toHaveValue("");
  const exportOptions = await setFilter.locator("option").allTextContents();
  expect(exportOptions[0]).toBe("All sets (combined)");
  expect(exportOptions.slice(1).sort()).toEqual(["Export set A", "Export set B"]);

  await page.getByLabel("Dataset name").fill("Browser combined export");
  const combinedCreated = page.waitForResponse((response) =>
    response.url().endsWith("/api/v1/exports") && response.request().method() === "POST");
  await button(page, "Create export").click();
  const combinedResponse = await combinedCreated;
  expect(combinedResponse.status()).toBe(202);
  expect(combinedResponse.request().postDataJSON().filters.vocabularySetIds).toBeUndefined();
  const combined = await combinedResponse.json();
  await until(async () => {
    const entry = await server.api(`/exports/${combined.id}`);
    if (entry.state === "failed") throw new Error(entry.lastError);
    return entry.state === "succeeded" ? entry : undefined;
  }, "browser combined export");
  const combinedManifest = await server.api(`/exports/${combined.id}/manifest`);
  expect(combinedManifest.clips.map((clip: any) => clip.sampleId).sort()).toEqual(
    [grantedAApproved.sample.id, grantedBApproved.sample.id].sort(),
  );
  expect(combinedManifest.excluded).toEqual([
    expect.objectContaining({ sampleId: revokedAApproved.sample.id, reason: expect.stringMatching(/consent/i) }),
  ]);
  await expect(page.getByRole("table").filter({ hasText: "Browser combined export" })).toBeVisible();

  await setFilter.selectOption(setA.set.id);
  await expect(page.getByText(/Scoped to explicitly versioned sessions/)).toBeVisible();
  await page.getByLabel("Dataset name").fill("Browser scoped export");
  const scopedCreated = page.waitForResponse((response) =>
    response.url().endsWith("/api/v1/exports") && response.request().method() === "POST");
  await button(page, "Create export").click();
  const scopedResponse = await scopedCreated;
  expect(scopedResponse.status()).toBe(202);
  expect(scopedResponse.request().postDataJSON().filters.vocabularySetIds).toEqual([setA.set.id]);
  const scoped = await scopedResponse.json();
  await until(async () => {
    const entry = await server.api(`/exports/${scoped.id}`);
    if (entry.state === "failed") throw new Error(entry.lastError);
    return entry.state === "succeeded" ? entry : undefined;
  }, "browser scoped export");
  const scopedManifest = await server.api(`/exports/${scoped.id}/manifest`);
  expect(scopedManifest.filters.vocabularySetIds).toBeUndefined();
  expect(scopedManifest.clips).toHaveLength(1);
  expect(scopedManifest.clips[0]).toMatchObject({
    sampleId: grantedAApproved.sample.id,
    participantCode: grantedA.participant.code,
    signId: "EA1",
    labelNe: "नमस्ते",
  });
  expect(scopedManifest.clips[0].relpath).not.toContain(setA.set.id);
  expect(scopedManifest.clips[0].relpath).not.toContain(setA.versions[0].id);
  expect(scopedManifest.excluded).toEqual([
    expect.objectContaining({ sampleId: revokedAApproved.sample.id, reason: expect.stringMatching(/consent/i) }),
  ]);
  const scopedRaw = await (await server.request(`/exports/${scoped.id}/manifest`)).text();
  for (const secret of [
    grantedA.participant.id, revokedA.participant.id, grantedB.participant.id,
    "Browser Granted Participant", "Browser Revoked Participant", "Browser B Participant",
    setA.set.id, setB.set.id, setA.versions[0].id, setB.versions[0].id,
  ]) {
    expect(scopedRaw).not.toContain(secret);
  }
  expect(await server.post(`/exports/${scoped.id}/validate`)).toMatchObject({ valid: true, clips: 1 });
  await expect(page.getByRole("table").filter({ hasText: "Browser scoped export" })).toBeVisible();
});

test("multi-vocabulary browser: synthetic 1512, 1280, 1024 and 480 screenshots of Vocabulary, editor, import dialog and Collect stay readable without overflow or clipped controls", async ({ page }) => {
  const server = await startServer(page);
  const { setB } = await seedCollectionSets(server);
  const first = await startCollectionForSet(server, {
    versionId: setB.versions[0].id,
    participantName: "Screenshot Volunteer",
  });
  const secondSet = await createVocabularySet(server, {
    name: "Screenshot history set",
    sourceImportId: setB.set.sourceImportId,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
  });
  await startCollectionForSet(server, {
    versionId: secondSet.versions[0].id,
    participantId: first.participant.id,
  });

  const viewports = [
    [1512, 982, "1512"],
    [1280, 800, "1280"],
    [1024, 768, "1024"],
    [480, 844, "480"],
  ] as const;
  const screenshots = join(artifacts, "screenshots");
  mkdirSync(screenshots, { recursive: true });
  const metrics: Record<string, unknown> = {};
  const measure = async (flow: string, width: number) => {
    const result = await page.evaluate(() => {
      const doc = document.scrollingElement!;
      const textSizes = Array.from(document.querySelectorAll("h1, h2, .hint, label, button, td"))
        .filter((element) => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        })
        .map((element) => Number.parseFloat(getComputedStyle(element).fontSize))
        .filter((size) => Number.isFinite(size));
      const visibleControls = Array.from(
        document.querySelectorAll("button, a, input, select, summary"),
      )
        .filter((element) => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0;
        })
        .map((element) => {
          const rect = element.getBoundingClientRect();
          return {
            text: (element.getAttribute("aria-label") || element.textContent || "").trim().slice(0, 60),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            left: Math.round(rect.left),
            right: Math.round(rect.right),
            top: Math.round(rect.top),
            bottom: Math.round(rect.bottom),
          };
        });
      const modalElement = document.querySelector('[role="dialog"]');
      let modal = null;
      let clippedInsideModal: typeof visibleControls = [];
      if (modalElement) {
        const rect = modalElement.getBoundingClientRect();
        modal = {
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          top: Math.round(rect.top),
          bottom: Math.round(rect.bottom),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          overflowX: modalElement.scrollWidth - modalElement.clientWidth,
          overflowY: modalElement.scrollHeight - modalElement.clientHeight,
        };
        clippedInsideModal = visibleControls.filter((item) => {
          const element = Array.from(
            modalElement.querySelectorAll("button, a, input, select, summary"),
          ).find((candidate) => {
            const candidateRect = candidate.getBoundingClientRect();
            return (
              Math.round(candidateRect.left) === item.left &&
              Math.round(candidateRect.top) === item.top &&
              (candidate.getAttribute("aria-label") || candidate.textContent || "").trim().slice(0, 60) === item.text
            );
          });
          if (!element) return false;
          return (
            item.left < Math.round(rect.left) - 1 ||
            item.right > Math.round(rect.right) + 1 ||
            item.top < Math.round(rect.top) - 1 ||
            item.bottom > Math.round(rect.bottom) + 1
          );
        });
      }
      return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        document: {
          clientWidth: doc.clientWidth,
          scrollWidth: doc.scrollWidth,
          scrollHeight: doc.scrollHeight,
          overflow: doc.scrollWidth - doc.clientWidth,
        },
        minFontSize: textSizes.length > 0 ? Math.min(...textSizes) : null,
        maxFontSize: textSizes.length > 0 ? Math.max(...textSizes) : null,
        tinyTargets: visibleControls.filter((item) => item.height < 24 || item.width < 24),
        offDocumentButtons: visibleControls.filter((item) => item.right > window.innerWidth + 1 || item.left < -1),
        modal,
        clippedInsideModal,
      };
    });
    metrics[`${flow}-${width}`] = result;
    expect(result.document.overflow, JSON.stringify(result.document)).toBeLessThanOrEqual(1);
    expect(result.offDocumentButtons, `${flow} controls must remain reachable`).toEqual([]);
    return result;
  };
  const settleLayout = async (width: number) => {
    if (width <= 720) {
      await expect.poll(() => page.locator(".app-sidebar").evaluate((element) =>
        Math.round(element.getBoundingClientRect().right))).toBeLessThanOrEqual(0);
    }
  };

  await page.setViewportSize({ width: 1512, height: 982 });
  await visit(page, "vocabulary");
  await expect(page.getByRole("heading", { name: "Vocabulary", exact: true })).toBeVisible();
  await button(page, "Import files").click();
  const dialog = page.getByRole("dialog", { name: "Import vocabulary files" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Vocabulary files", { exact: true }).setInputFiles([
    {
      name: "screenshot-valid.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("sign_id,label_ne,label_en,repetitions\nSH1,नमस्ते,Hello,2\nSH2,पानी,Water,1\n"),
    },
    {
      name: "screenshot-invalid.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("sign_id,label_ne\nSH2,\n"),
    },
  ]);
  await expect(dialog.getByRole("status")).toContainText(/1 ready/);
  await expect(dialog.getByRole("status")).toContainText(/1 invalid/);
  await dialog.getByRole("button", { name: "Import 1 set" }).click();
  await expect(dialog.getByRole("status").filter({ hasText: /1 of 2 files succeeded/ })).toBeVisible();
  await expect(dialog.getByRole("status")).toContainText("1 of 2 files succeeded · 1 imported · 1 invalid");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Remove screenshot-valid.csv" }).click();
  await dialog.getByRole("button", { name: "Remove screenshot-invalid.csv" }).click();
  await expect(dialog.getByRole("list", { name: "Import queue" }).getByRole("listitem")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  for (const [width, height, suffix] of viewports) {
    await page.setViewportSize({ width, height });
    await visit(page, "vocabulary");
    await expect(page.getByRole("heading", { name: "Vocabulary", exact: true })).toBeVisible();
    await settleLayout(width);
    await page.screenshot({ path: join(screenshots, `multi-vocab-vocabulary-${suffix}.png`), fullPage: true });
    await measure("vocabulary", width);

    await openVocabularySet(page, "Collection set B");
    await expect(page.getByRole("region", { name: "Configure Collection set B" })).toBeVisible();
    await expect(page.getByRole("table", { name: "Signs in this version" })).toBeVisible();
    await settleLayout(width);
    await page.screenshot({ path: join(screenshots, `multi-vocab-editor-${suffix}.png`), fullPage: true });
    await measure("editor", width);
    await visit(page, "vocabulary");
    await expect(page.getByRole("heading", { name: "Vocabulary", exact: true })).toBeVisible();

    await button(page, "Import files").click();
    const modalDialog = page.getByRole("dialog", { name: "Import vocabulary files" });
    await expect(modalDialog).toBeVisible();
    await modalDialog.getByLabel("Vocabulary files", { exact: true }).setInputFiles([
      {
        name: "dialog-valid.csv",
        mimeType: "text/csv",
        buffer: Buffer.from("sign_id,label_ne,label_en,repetitions\nDLG1,घर,House,2\nDLG2,पानी,Water,1\n"),
      },
      {
        name: "dialog-invalid.csv",
        mimeType: "text/csv",
        buffer: Buffer.from("sign_id,label_ne\nDLG2,\n"),
      },
    ]);
    await expect(modalDialog.getByRole("status")).toContainText(/1 ready/);
    await expect(modalDialog.getByRole("status")).toContainText(/1 invalid/);
    await page.screenshot({ path: join(screenshots, `multi-vocab-import-dialog-${suffix}.png`), fullPage: false });
    const dialogResult = await measure("import-dialog", width);
    expect(dialogResult.modal, "import dialog bounds").toBeTruthy();
    expect(dialogResult.modal!.left).toBeGreaterThanOrEqual(-1);
    expect(dialogResult.modal!.top).toBeGreaterThanOrEqual(-1);
    expect(dialogResult.modal!.right).toBeLessThanOrEqual(width + 1);
    expect(dialogResult.modal!.bottom).toBeLessThanOrEqual(height + 1);
    expect(dialogResult.modal!.overflowX, "dialog horizontal overflow").toBeLessThanOrEqual(1);
    expect(dialogResult.clippedInsideModal, "dialog controls must remain inside the modal").toEqual([]);
    await modalDialog.getByRole("button", { name: "Remove dialog-valid.csv" }).click();
    await modalDialog.getByRole("button", { name: "Remove dialog-invalid.csv" }).click();
    await expect(modalDialog.getByRole("list", { name: "Import queue" }).getByRole("listitem")).toHaveCount(0);
    await modalDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(modalDialog).toHaveCount(0);
  }

  await page.setViewportSize({ width: 1512, height: 982 });
  await visit(page, "collect");
  const selector = page.getByRole("region", { name: "Vocabulary set" }).getByRole("combobox");
  await selector.selectOption(setB.set.id);
  await expect(page.getByText(/Collection set B · 2 signs · 13 attempts/)).toBeVisible();
  await page.getByPlaceholder("Full name (local only)").fill("Screenshot New Volunteer");
  await expect(page.locator(".participant-id")).not.toHaveText("—");
  for (const [width, height, suffix] of viewports) {
    await page.setViewportSize({ width, height });
    await expect(page.getByRole("heading", { name: "Collect", exact: true })).toBeVisible();
    await settleLayout(width);
    await page.screenshot({ path: join(screenshots, `multi-vocab-collect-${suffix}.png`), fullPage: true });
    await measure("collect", width);
  }
  await Bun.write(join(screenshots, "multi-vocab-metrics.json"), JSON.stringify(metrics, null, 2));
});
