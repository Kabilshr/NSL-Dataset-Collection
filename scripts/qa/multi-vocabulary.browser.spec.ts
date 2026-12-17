import { expect, test, type Page } from "@playwright/test";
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

test("multi-vocabulary browser: multi-file selection imports valid CSV and XLSX sequentially with a partial invalid result", async ({ page }) => {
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
  await visit(page, "vocabulary");
  await expect(page.getByRole("heading", { name: "Import vocabulary files" })).toBeVisible();
  await page.getByRole("button", { name: "Vocabulary files" }).setInputFiles([
    { name: "partial-good-a.csv", mimeType: "text/csv", buffer: Buffer.from(validCsv) },
    { name: "partial-bad.csv", mimeType: "text/csv", buffer: Buffer.from(invalidCsv) },
    {
      name: "partial-good-b.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: Buffer.from(validXlsx),
    },
  ]);
  await expect(page.getByRole("status").filter({ hasText: /2 of 3 files succeeded/ })).toBeVisible();
  expect(await page.getByRole("status").filter({ hasText: /2 of 3 files succeeded/ }).textContent())
    .toContain("2 of 3 files succeeded · 2 imported · 1 invalid");
  const queue = page.getByRole("list", { name: "Import queue" });
  const badItem = queue.getByRole("listitem").filter({ hasText: "partial-bad.csv" });
  await expect(badItem).toContainText("Invalid file");
  await expect(badItem).toContainText("Row 2");
  await expect(badItem).toContainText("labelNe");
  await expect(badItem).toContainText(/Nepali label is required|signId is required/);
  expect(maxActive).toBe(1);

  const { imports } = await server.api("/vocabulary/imports");
  expect(imports.map((entry: any) => entry.sourceName).sort()).toEqual([
    "partial-good-a.csv", "partial-good-b.xlsx",
  ]);
  const { sets } = await server.api("/vocabulary/sets");
  expect(sets).toHaveLength(2);
  const setBySource = new Map(sets.map((entry: any) => [entry.sourceName, entry]));
  expect(setBySource.get("partial-good-a.csv")).toMatchObject({ format: "csv", signCount: 2, selectedSignCount: 2 });
  expect(setBySource.get("partial-good-b.xlsx")).toMatchObject({ format: "xlsx", signCount: 1, selectedSignCount: 1 });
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
  await expect(page.getByRole("table", { name: "Vocabulary sets" })).toContainText("partial-good-a");
  await expect(page.getByRole("table", { name: "Vocabulary sets" })).toContainText("partial-good-b");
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
  await expect(library.getByRole("button", { name: "Signs set", exact: true })).toBeVisible();
  const input = page.getByRole("button", { name: "Vocabulary files" });

  await input.setInputFiles([{ name: "repeat.csv", mimeType: "text/csv", buffer: Buffer.from(contentA) }]);
  const choiceA = page.getByRole("group", { name: "Choose how to import repeat.csv" });
  await expect(choiceA).toBeVisible();
  await expect(choiceA).toContainText("Signs set");
  await expect(choiceA.getByRole("button", { name: "Reuse existing set", exact: true })).toBeVisible();
  await expect(choiceA.getByRole("button", { name: "Create separate set", exact: true })).toBeVisible();
  expect((await server.api("/vocabulary/sets")).sets).toHaveLength(1);
  await choiceA.getByRole("button", { name: "Reuse existing set", exact: true }).click();
  await expect(page.getByRole("list", { name: "Import queue" }).getByRole("listitem").filter({ hasText: "repeat.csv" }))
    .toContainText(/Reused|existing set/);
  expect((await server.api("/vocabulary/sets")).sets).toHaveLength(1);
  expect((await server.api("/vocabulary/imports")).imports).toHaveLength(1);
  await expect(input).toBeEnabled();

  await input.setInputFiles([{ name: "repeat.csv", mimeType: "text/csv", buffer: Buffer.from(contentA) }]);
  const activeChoice = () => page.getByRole("group", { name: "Choose how to import repeat.csv" })
    .filter({ has: page.getByRole("button", { name: "Create separate set", exact: true }) });
  await expect(activeChoice()).toHaveCount(1);
  await expect(activeChoice()).toContainText("Signs set");
  await activeChoice().getByRole("button", { name: "Create separate set", exact: true }).click();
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
  await expect(library.getByRole("row")).toHaveCount(3);

  await input.setInputFiles([{ name: "repeat.csv", mimeType: "text/csv", buffer: Buffer.from(contentB) }]);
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
  await expect(library).toContainText("Signs set");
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
  await page.getByRole("button", { name: "Vocabulary files" }).setInputFiles([
    { name: "conflicting-identity.csv", mimeType: "text/csv", buffer: Buffer.from(conflictCsv) },
  ]);
  const item = page.getByRole("list", { name: "Import queue" }).getByRole("listitem")
    .filter({ hasText: "conflicting-identity.csv" });
  await expect(item).toContainText("Invalid file");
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

test("multi-vocabulary browser: synthetic 1440 and 390 screenshots of Vocabulary and Collect stay readable without document overflow", async ({ page }) => {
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

  await page.setViewportSize({ width: 1440, height: 900 });
  await visit(page, "vocabulary");
  await expect(page.getByRole("heading", { name: "Vocabulary", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Vocabulary files" }).setInputFiles([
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
  await expect(page.getByRole("status").filter({ hasText: /1 of 2 files succeeded/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Vocabulary files" })).toBeEnabled();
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
      const visibleButtons = Array.from(document.querySelectorAll("button, a"))
        .filter((element) => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0;
        })
        .map((element) => {
          const rect = element.getBoundingClientRect();
          return {
            text: (element.textContent ?? "").trim().slice(0, 60),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            left: Math.round(rect.left),
            right: Math.round(rect.right),
          };
        });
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
        tinyTargets: visibleButtons.filter((item) => item.height < 24 || item.width < 24),
        offDocumentButtons: visibleButtons.filter((item) => item.right > window.innerWidth + 1 || item.left < -1),
      };
    });
    metrics[`${flow}-${width}`] = result;
    expect(result.document.overflow, JSON.stringify(result.document)).toBeLessThanOrEqual(1);
    return result;
  };
  const settleLayout = async (width: number) => {
    if (width <= 720) {
      await expect.poll(() => page.locator(".app-sidebar").evaluate((element) =>
        Math.round(element.getBoundingClientRect().right))).toBeLessThanOrEqual(0);
    }
  };
  for (const [width, height, suffix] of [[1440, 900, "1440"], [390, 844, "390"]] as const) {
    await page.setViewportSize({ width, height });
    await expect(page.getByRole("heading", { name: "Vocabulary", exact: true })).toBeVisible();
    await settleLayout(width);
    await page.screenshot({ path: join(screenshots, `multi-vocab-vocabulary-${suffix}.png`), fullPage: true });
    const result = await measure("vocabulary", width);
    if (width === 390) {
      expect(result.offDocumentButtons, "narrow Vocabulary controls must remain reachable").toEqual([]);
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await visit(page, "collect");
  const selector = page.getByRole("region", { name: "Vocabulary set" }).getByRole("combobox");
  await selector.selectOption(setB.set.id);
  await expect(page.getByText(/Collection set B · 2 signs · 13 attempts/)).toBeVisible();
  await page.getByPlaceholder("Full name (local only)").fill("Screenshot New Volunteer");
  await expect(page.locator(".participant-id")).not.toHaveText("—");
  for (const [width, height, suffix] of [[1440, 900, "1440"], [390, 844, "390"]] as const) {
    await page.setViewportSize({ width, height });
    await expect(page.getByRole("heading", { name: "Collect", exact: true })).toBeVisible();
    await settleLayout(width);
    await page.screenshot({ path: join(screenshots, `multi-vocab-collect-${suffix}.png`), fullPage: true });
    await measure("collect", width);
  }
  await Bun.write(join(screenshots, "multi-vocab-metrics.json"), JSON.stringify(metrics, null, 2));
});
