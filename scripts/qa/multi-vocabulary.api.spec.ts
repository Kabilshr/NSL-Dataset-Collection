import { expect, test } from "@playwright/test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { buildXlsx } from "./xlsx";
import {
  approveAndProcessFirstSample,
  chunk,
  createVocabularySet,
  createVocabularySetVersion,
  finishSetSession,
  generateVideo,
  importVocabularyFile,
  json,
  previewVocabularyFile,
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

async function startServer() {
  activeServer = await box.start();
  return activeServer;
}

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

async function apiError(responsePromise: Promise<Response>, status: number, code: string) {
  const response = await responsePromise;
  const text = await response.text();
  expect(response.status, text).toBe(status);
  const body = JSON.parse(text);
  expect(body.error?.code, text).toBe(code);
  expect(typeof body.error?.message).toBe("string");
  return body;
}

function expectSetShape(value: any, expected: Record<string, unknown>) {
  expect(typeof value.id).toBe("string");
  expect(typeof value.name).toBe("string");
  expect(typeof value.createdAtMs).toBe("number");
  expect(typeof value.updatedAtMs).toBe("number");
  expect(typeof value.currentVersionId).toBe("string");
  expect(typeof value.versionNo).toBe("number");
  expect(typeof value.sourceImportId).toBe("string");
  expect(typeof value.sourceName).toBe("string");
  expect(typeof value.sha256).toBe("string");
  expect(["csv", "xlsx"]).toContain(value.format);
  expect(typeof value.signCount).toBe("number");
  expect(typeof value.selectedSignCount).toBe("number");
  expect(typeof value.defaultRepetitions).toBe("number");
  expect(typeof value.totalAttempts).toBe("number");
  expect(value).toMatchObject(expected);
}

function expectVersionShape(value: any, expected: Record<string, unknown>) {
  expect(typeof value.id).toBe("string");
  expect(typeof value.setId).toBe("string");
  expect(typeof value.versionNo).toBe("number");
  expect(typeof value.sourceImportId).toBe("string");
  expect(typeof value.sourceName).toBe("string");
  expect(typeof value.sha256).toBe("string");
  expect(["csv", "xlsx"]).toContain(value.format);
  expect(typeof value.signCount).toBe("number");
  expect(typeof value.selectedSignCount).toBe("number");
  expect(typeof value.defaultRepetitions).toBe("number");
  expect(typeof value.totalAttempts).toBe("number");
  expect(typeof value.createdAtMs).toBe("number");
  expect(Array.isArray(value.selections)).toBe(true);
  for (const selection of value.selections) {
    expect(Number.isInteger(selection.ordinal)).toBe(true);
    if (selection.repetitionOverride !== undefined) {
      expect(Number.isInteger(selection.repetitionOverride)).toBe(true);
      expect(selection.repetitionOverride).toBeGreaterThanOrEqual(1);
      expect(selection.repetitionOverride).toBeLessThanOrEqual(20);
    }
  }
  expect(value).toMatchObject(expected);
}

const csvA = [
  "sign_id,label_ne,label_en,kind,repetitions",
  "A1,नमस्ते,Hello,static,2",
  "A2,पानी,Water,dynamic,1",
  "A3,घर,House,static,4",
  "",
].join("\n");
const csvB = [
  "sign_id,label_ne,label_en,kind,repetitions",
  "B1,विद्यालय,School,static,3",
  "B2,जानु,To go,dynamic,",
  "",
].join("\n");
const csvC = [
  "sign_id,label_ne,label_en,kind,repetitions",
  "C1,धन्यवाद,Thank you,static,2",
  "C2,साथी,Friend,dynamic,3",
  "",
].join("\n");
const xlsxB = buildXlsx([
  ["Sign ID", "Nepali", "English", "Type", "Reps"],
  ["B1", "विद्यालय", "School", "static", 3],
  ["B2", "जानु", "To go", "dynamic", ""],
]);

async function seedThreeSets(server: Server) {
  const importA = await importVocabularyFile(server, "synthetic-a.csv", csvA);
  const importB = await importVocabularyFile(server, "synthetic-b.xlsx", xlsxB);
  const importC = await importVocabularyFile(server, "synthetic-c.csv", csvC);
  const detailA = await createVocabularySet(server, {
    name: "Set A CSVs",
    sourceImportId: importA.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }, { ordinal: 2, repetitionOverride: 3 }],
    clientRequestId: `set-a-${crypto.randomUUID()}`,
  });
  const detailB = await createVocabularySet(server, {
    name: "Set B XLSX",
    sourceImportId: importB.id,
    defaultRepetitions: 4,
    selections: [{ ordinal: 2 }, { ordinal: 1, repetitionOverride: 1 }],
    clientRequestId: `set-b-${crypto.randomUUID()}`,
  });
  const detailC = await createVocabularySet(server, {
    name: "Set C independent",
    sourceImportId: importC.id,
    defaultRepetitions: 3,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
    clientRequestId: `set-c-${crypto.randomUUID()}`,
  });
  return { importA, importB, importC, detailA, detailB, detailC };
}

test("multi-vocabulary API: legacy v9 migration keeps imports and origin-less sessions and backfills sets", async () => {
  const legacyImportAlpha = {
    id: "imp_legacy_alpha",
    sourceName: "legacy-alpha.csv",
    sha256: sha256("legacy-alpha"),
    format: "csv" as const,
    createdAtMs: 1111,
    rows: [
      { ordinal: 1, signId: "LEG1", labelNe: "नमस्ते", labelEn: "Hello", kind: "static", repetitions: 2 },
      { ordinal: 2, signId: "LEG2", labelNe: "पानी", labelEn: "Water", kind: "dynamic", repetitions: 4 },
      { ordinal: 3, signId: "LEG3", labelNe: "घर", labelEn: "House", kind: "static" },
    ],
  };
  const legacyImportBeta = {
    id: "imp_legacy_beta",
    sourceName: "legacy-beta.xlsx",
    sha256: sha256("legacy-beta"),
    format: "xlsx" as const,
    createdAtMs: 2222,
    rows: [
      { ordinal: 1, signId: "X1", labelNe: "विद्यालय", labelEn: "School", kind: "static", repetitions: 2 },
      { ordinal: 2, signId: "X2", labelNe: "जानु", labelEn: "To go", kind: "dynamic" },
    ],
  };
  const spec = {
    imports: [legacyImportAlpha, legacyImportBeta],
    activeConfig: { importId: legacyImportAlpha.id, ordinals: [1, 3], perLabelReps: { "3": 5 } },
    targetRepetitions: 3,
    sessions: [{
      id: "ses_legacy_alpha",
      participantId: "par_legacy_alpha",
      importId: legacyImportAlpha.id,
      state: "completed",
      targetRepetitions: 3,
      createdAtMs: 3333,
      labels: [
        { ordinal: 1, signId: "LEG1", labelNe: "नमस्ते", labelEn: "Hello", kind: "static", repetitions: 2 },
        { ordinal: 3, signId: "LEG3", labelNe: "घर", labelEn: "House", kind: "static", repetitions: 3 },
      ],
    }],
  };
  seedLegacyV9Database(box, spec);
  const server = await startServer();

  const { imports } = await server.api("/vocabulary/imports");
  expect(imports).toHaveLength(2);
  const alphaImport = imports.find((entry: any) => entry.id === legacyImportAlpha.id);
  const betaImport = imports.find((entry: any) => entry.id === legacyImportBeta.id);
  expect(alphaImport).toMatchObject({
    id: legacyImportAlpha.id, sourceName: "legacy-alpha.csv", sha256: legacyImportAlpha.sha256,
    format: "csv", rowCount: 3, createdAtMs: 1111,
  });
  expect(betaImport).toMatchObject({
    id: legacyImportBeta.id, sourceName: "legacy-beta.xlsx", sha256: legacyImportBeta.sha256,
    format: "xlsx", rowCount: 2, createdAtMs: 2222,
  });

  const { sets } = await server.api("/vocabulary/sets");
  expect(sets).toHaveLength(2);
  const alphaSet = sets.find((entry: any) => entry.sourceImportId === legacyImportAlpha.id);
  const betaSet = sets.find((entry: any) => entry.sourceImportId === legacyImportBeta.id);
  expectSetShape(alphaSet, {
    name: expect.any(String), versionNo: 1, sourceName: "legacy-alpha.csv",
    sha256: legacyImportAlpha.sha256, format: "csv", signCount: 3, selectedSignCount: 2,
    defaultRepetitions: 3, totalAttempts: 7,
  });
  expectSetShape(betaSet, {
    name: expect.any(String), versionNo: 1, sourceName: "legacy-beta.xlsx",
    sha256: legacyImportBeta.sha256, format: "xlsx", signCount: 2, selectedSignCount: 2,
    defaultRepetitions: 3, totalAttempts: 5,
  });
  const alphaDetail = await server.api(`/vocabulary/sets/${alphaSet.id}`);
  expect(alphaDetail.set).toEqual(alphaSet);
  expect(alphaDetail.versions).toHaveLength(1);
  expectVersionShape(alphaDetail.versions[0], {
    setId: alphaSet.id, versionNo: 1, sourceImportId: legacyImportAlpha.id,
    sourceName: "legacy-alpha.csv", sha256: legacyImportAlpha.sha256, format: "csv",
    signCount: 3, selectedSignCount: 2, defaultRepetitions: 3, totalAttempts: 7,
  });
  expect([...alphaDetail.versions[0].selections].sort((a: any, b: any) => a.ordinal - b.ordinal)).toEqual([
    { ordinal: 1 }, { ordinal: 3, repetitionOverride: 5 },
  ]);
  const betaDetail = await server.api(`/vocabulary/sets/${betaSet.id}`);
  expect(betaDetail.versions).toHaveLength(1);
  expectVersionShape(betaDetail.versions[0], {
    setId: betaSet.id, versionNo: 1, sourceImportId: legacyImportBeta.id,
    sourceName: "legacy-beta.xlsx", sha256: legacyImportBeta.sha256, format: "xlsx",
    signCount: 2, selectedSignCount: 2, defaultRepetitions: 3, totalAttempts: 5,
  });
  expect([...betaDetail.versions[0].selections].sort((a: any, b: any) => a.ordinal - b.ordinal)).toEqual([
    { ordinal: 1 }, { ordinal: 2 },
  ]);

  const oldSession = await server.api("/sessions/ses_legacy_alpha");
  expect(oldSession.vocabularyImportId).toBe(legacyImportAlpha.id);
  expect(oldSession.vocabularyOrigin).toMatchObject({
    kind: "legacy",
    vocabularyImportId: legacyImportAlpha.id,
    vocabularySourceName: "legacy-alpha.csv",
    importCreatedAtMs: 1111,
    snapshotLabelCount: 2,
  });
  expect(oldSession.vocabularyOrigin.vocabularySetId).toBeUndefined();
  expect(oldSession.vocabularyOrigin.vocabularySetVersionId).toBeUndefined();
  expect(oldSession.labels).toEqual([
    { ordinal: 1, signId: "LEG1", labelNe: "नमस्ते", labelEn: "Hello", kind: "static", repetitions: 2, completedRepetitions: 0 },
    { ordinal: 3, signId: "LEG3", labelNe: "घर", labelEn: "House", kind: "static", repetitions: 3, completedRepetitions: 0 },
  ]);

  const filtered = await server.api(`/sessions?vocabularySetId=${alphaSet.id}`);
  expect(filtered).toMatchObject({ sessions: [], total: 0, limit: 50, offset: 0 });
  const unfiltered = await server.api("/sessions");
  expect(unfiltered.sessions.map((entry: any) => entry.id)).toContain("ses_legacy_alpha");
  expect(unfiltered.sessions.find((entry: any) => entry.id === "ses_legacy_alpha").vocabularyOrigin.kind).toBe("legacy");
  expect(unfiltered).toMatchObject({ total: 1, limit: 50, offset: 0 });

  const history = await server.api("/participants/par_legacy_alpha/collection-history");
  expect(history).toEqual({ sets: [], legacyImports: [expect.objectContaining({
    importId: legacyImportAlpha.id, sourceName: "legacy-alpha.csv", sessionCount: 1,
  })] });
  expect(typeof history.legacyImports[0].lastSessionAtMs).toBe("number");

  const direct = new Database(box.db, { readwrite: true, create: false });
  try {
    const settings = JSON.parse((direct.query("SELECT value_json FROM settings WHERE key='settings'").get() as any).value_json);
    expect(settings.activeConfig).toEqual({ importId: legacyImportAlpha.id, ordinals: [1, 3], perLabelReps: { "3": 5 } });
    expect((direct.query("SELECT COUNT(*) AS n FROM vocabulary_imports").get() as any).n).toBe(2);
    expect((direct.query("SELECT COUNT(*) AS n FROM vocabulary_items").get() as any).n).toBe(5);
    expect(direct.query("SELECT ordinal, sign_id, label_ne, repetitions FROM session_labels WHERE session_id='ses_legacy_alpha' ORDER BY ordinal").all())
      .toEqual([
        { ordinal: 1, sign_id: "LEG1", label_ne: "नमस्ते", repetitions: 2 },
        { ordinal: 3, sign_id: "LEG3", label_ne: "घर", repetitions: 3 },
      ]);
  } finally {
    direct.close();
  }

  const legacyStart = await server.post("/collection/start", {
    clientRequestId: `legacy-${crypto.randomUUID()}`,
    participantName: "Legacy flow volunteer",
    permissions: { version: "external-v1", scopeTraining: true, scopeRetention: true, scopeSharing: false },
  });
  expect(legacyStart.session.vocabularyOrigin).toMatchObject({
    kind: "legacy", vocabularyImportId: legacyImportAlpha.id, vocabularySourceName: "legacy-alpha.csv",
    snapshotLabelCount: 2,
  });
  expect(legacyStart.session.vocabularyOrigin.vocabularySetId).toBeUndefined();
  expect(legacyStart.session.labels.map((label: any) => ({
    ordinal: label.ordinal, signId: label.signId, labelNe: label.labelNe, repetitions: label.repetitions,
  }))).toEqual([
    { ordinal: 1, signId: "LEG1", labelNe: "नमस्ते", repetitions: 2 },
    { ordinal: 3, signId: "LEG3", labelNe: "घर", repetitions: 5 },
  ]);
  const settingsAfter = await server.api("/settings");
  expect(settingsAfter.activeConfig ?? undefined).toMatchObject({
    importId: legacyImportAlpha.id, ordinals: [1, 3], perLabelReps: { "3": 5 },
  });

  // Restart over the migrated database keeps the same sets and legacy records.
  await server.stop();
  const restarted = await startServer();
  const afterRestart = await restarted.api("/vocabulary/sets");
  expect(afterRestart.sets.map((entry: any) => entry.id).sort()).toEqual([alphaSet.id, betaSet.id].sort());
  expect((await restarted.api("/sessions/ses_legacy_alpha")).labels).toEqual(oldSession.labels);

  // A fresh database seeded with the same immutable import IDs backfills the
  // same deterministic set IDs without inventing origin rows for old sessions.
  const twin = await sandbox();
  let twinServer: Server | undefined;
  try {
    seedLegacyV9Database(twin, spec);
    twinServer = await twin.start();
    const twinSets = (await twinServer.api("/vocabulary/sets")).sets;
    expect(twinSets.map((entry: any) => entry.id).sort()).toEqual([alphaSet.id, betaSet.id].sort());
    const twinHistory = await twinServer.api("/participants/par_legacy_alpha/collection-history");
    expect(twinHistory.sets).toEqual([]);
  } finally {
    await twinServer?.stop();
    twin.clean();
  }
});

test("multi-vocabulary API: three independent sets preserve Nepali CSV and XLSX configs", async () => {
  const server = await startServer();
  const beforeSettings = await server.api("/settings");
  const { importA, importB, importC, detailA, detailB, detailC } = await seedThreeSets(server);
  expect(importA).toMatchObject({
    sourceName: "synthetic-a.csv", format: "csv", rowCount: 3, sha256: sha256(csvA),
  });
  expect(importB).toMatchObject({
    sourceName: "synthetic-b.xlsx", format: "xlsx", rowCount: 2, sha256: sha256(xlsxB),
  });
  expect(importC).toMatchObject({
    sourceName: "synthetic-c.csv", format: "csv", rowCount: 2, sha256: sha256(csvC),
  });
  expect((await server.api(`/vocabulary/imports/${importB.id}`)).rows).toEqual([
    { ordinal: 1, signId: "B1", labelNe: "विद्यालय", labelEn: "School", kind: "static", repetitions: 3 },
    { ordinal: 2, signId: "B2", labelNe: "जानु", labelEn: "To go", kind: "dynamic" },
  ]);

  const expected = [
    { detail: detailA, importRef: importA, name: "Set A CSVs", defaultRepetitions: 2, signCount: 3, selectedSignCount: 2, totalAttempts: 5, selections: [{ ordinal: 1 }, { ordinal: 2, repetitionOverride: 3 }] },
    { detail: detailB, importRef: importB, name: "Set B XLSX", defaultRepetitions: 4, signCount: 2, selectedSignCount: 2, totalAttempts: 5, selections: [{ ordinal: 1, repetitionOverride: 1 }, { ordinal: 2 }] },
    { detail: detailC, importRef: importC, name: "Set C independent", defaultRepetitions: 3, signCount: 2, selectedSignCount: 2, totalAttempts: 5, selections: [{ ordinal: 1 }, { ordinal: 2 }] },
  ];
  for (const entry of expected) {
    expectSetShape(entry.detail.set, {
      name: entry.name, versionNo: 1, sourceImportId: entry.importRef.id,
      sourceName: entry.importRef.sourceName, sha256: entry.importRef.sha256,
      format: entry.importRef.format, signCount: entry.signCount, selectedSignCount: entry.selectedSignCount,
      defaultRepetitions: entry.defaultRepetitions, totalAttempts: entry.totalAttempts,
    });
    expect(entry.detail.versions).toHaveLength(1);
    expect(entry.detail.set.currentVersionId).toBe(entry.detail.versions[0].id);
    expectVersionShape(entry.detail.versions[0], {
      setId: entry.detail.set.id, versionNo: 1, sourceImportId: entry.importRef.id,
      defaultRepetitions: entry.defaultRepetitions, totalAttempts: entry.totalAttempts,
    });
    expect([...entry.detail.versions[0].selections].sort((a: any, b: any) => a.ordinal - b.ordinal))
      .toEqual(entry.selections);
  }
  const ids = [detailA.set.id, detailB.set.id, detailC.set.id];
  expect(new Set(ids).size).toBe(3);
  expect(new Set([detailA.versions[0].id, detailB.versions[0].id, detailC.versions[0].id]).size).toBe(3);

  const listed = await server.api("/vocabulary/sets");
  expect(listed.sets.map((entry: any) => entry.id).sort()).toEqual([...ids].sort());
  for (const id of ids) {
    const detail = await server.api(`/vocabulary/sets/${id}`);
    expect(detail.versions).toHaveLength(1);
  }
  expect(await server.api("/settings")).toEqual(beforeSettings);
});

test("multi-vocabulary API: duplicate content has explicit reuse/new paths and same filename never overwrites", async () => {
  const server = await startServer();
  const contentA = [
    "sign_id,label_ne,label_en,repetitions",
    "DUP1,नमस्ते,Hello,2",
    "DUP2,पानी,Water,1",
    "",
  ].join("\n");
  const first = await importVocabularyFile(server, "repeat.csv", contentA);
  expect(first).toMatchObject({ sourceName: "repeat.csv", sha256: sha256(contentA), format: "csv", rowCount: 2 });
  const setReuse = await createVocabularySet(server, {
    name: "Reuse immutable import",
    sourceImportId: first.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
  });
  const reused = await createVocabularySet(server, {
    name: "Second set same import",
    sourceImportId: first.id,
    defaultRepetitions: 3,
    selections: [{ ordinal: 2, repetitionOverride: 4 }],
  });
  expect(reused.set.id).not.toBe(setReuse.set.id);
  expect(reused.versions[0].selections).toEqual([{ ordinal: 2, repetitionOverride: 4 }]);
  expect(reused.set).toMatchObject({ sourceImportId: first.id, sha256: sha256(contentA), sourceName: "repeat.csv" });

  const explicitNewImport = await importVocabularyFile(server, "repeat.csv", contentA);
  expect(explicitNewImport).toMatchObject({ sourceName: "repeat.csv", sha256: sha256(contentA), format: "csv", rowCount: 2 });
  expect(explicitNewImport.id).not.toBe(first.id);
  expect((await server.api(`/vocabulary/imports/${first.id}`)).rows)
    .toEqual((await server.api(`/vocabulary/imports/${explicitNewImport.id}`)).rows);
  const newSet = await createVocabularySet(server, {
    name: "Explicit new import set",
    sourceImportId: explicitNewImport.id,
    defaultRepetitions: 1,
    selections: [{ ordinal: 1 }],
  });
  expect(newSet.set.sourceImportId).toBe(explicitNewImport.id);

  const contentB = [
    "sign_id,label_ne,label_en,repetitions",
    "DUP1,नमस्ते,Hello,4",
    "DUP2,पानी,Water,1",
    "DUP3,घर,House,2",
    "",
  ].join("\n");
  const sameNameDifferentBytes = await importVocabularyFile(server, "repeat.csv", contentB);
  expect(sameNameDifferentBytes).toMatchObject({
    sourceName: "repeat.csv", sha256: sha256(contentB), format: "csv", rowCount: 3,
  });
  expect(sameNameDifferentBytes.id).not.toBe(first.id);
  expect(sameNameDifferentBytes.sha256).not.toBe(first.sha256);
  const original = await server.api(`/vocabulary/imports/${first.id}`);
  expect(original).toMatchObject({ sourceName: "repeat.csv", sha256: sha256(contentA), rowCount: 2 });
  expect(original.rows).toEqual([
    { ordinal: 1, signId: "DUP1", labelNe: "नमस्ते", labelEn: "Hello", repetitions: 2 },
    { ordinal: 2, signId: "DUP2", labelNe: "पानी", labelEn: "Water", repetitions: 1 },
  ]);
  const differingSet = await createVocabularySet(server, {
    name: "Same filename different bytes",
    sourceImportId: sameNameDifferentBytes.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }, { ordinal: 3 }],
  });
  expect(differingSet.set).toMatchObject({
    sourceImportId: sameNameDifferentBytes.id, sourceName: "repeat.csv", sha256: sha256(contentB),
  });
  expect((await server.api(`/vocabulary/sets/${setReuse.set.id}`)).set).toMatchObject({
    sourceImportId: first.id, sha256: sha256(contentA), sourceName: "repeat.csv",
  });
  expect((await server.api("/vocabulary/sets")).sets).toHaveLength(4);
});

test("multi-vocabulary API: same participant across sets has exact session_labels snapshots and history", async () => {
  const server = await startServer();
  const { importA, importB, importC, detailA, detailB, detailC } = await seedThreeSets(server);

  const first = await startCollectionForSet(server, {
    versionId: detailA.versions[0].id,
    participantName: "Shared participant",
  });
  const participantId = first.participant.id as string;
  expect(typeof first.participant.code).toBe("string");
  const second = await startCollectionForSet(server, {
    versionId: detailB.versions[0].id,
    participantId,
  });
  const third = await startCollectionForSet(server, {
    versionId: detailC.versions[0].id,
    participantId,
  });

  const cases = [
    { started: first, detail: detailA, importRef: importA, setOrdinal: 1, labels: [
      { ordinal: 1, signId: "A1", labelNe: "नमस्ते", labelEn: "Hello", kind: "static", repetitions: 2, completedRepetitions: 0 },
      { ordinal: 2, signId: "A2", labelNe: "पानी", labelEn: "Water", kind: "dynamic", repetitions: 3, completedRepetitions: 0 },
    ] },
    { started: second, detail: detailB, importRef: importB, setOrdinal: 1, labels: [
      { ordinal: 1, signId: "B1", labelNe: "विद्यालय", labelEn: "School", kind: "static", repetitions: 1, completedRepetitions: 0 },
      { ordinal: 2, signId: "B2", labelNe: "जानु", labelEn: "To go", kind: "dynamic", repetitions: 4, completedRepetitions: 0 },
    ] },
    { started: third, detail: detailC, importRef: importC, setOrdinal: 1, labels: [
      { ordinal: 1, signId: "C1", labelNe: "धन्यवाद", labelEn: "Thank you", kind: "static", repetitions: 2, completedRepetitions: 0 },
      { ordinal: 2, signId: "C2", labelNe: "साथी", labelEn: "Friend", kind: "dynamic", repetitions: 3, completedRepetitions: 0 },
    ] },
  ];
  for (const entry of cases) {
    expect(entry.started.participant.id).toBe(participantId);
    const session = await server.api(`/sessions/${entry.started.id}`);
    expect(session.participantId).toBe(participantId);
    expect(session.vocabularyImportId).toBe(entry.importRef.id);
    expect(session.vocabularyOrigin).toMatchObject({
      kind: "set",
      vocabularySetId: entry.detail.set.id,
      vocabularySetName: entry.detail.set.name,
      vocabularySetVersionId: entry.detail.versions[0].id,
      vocabularySetVersion: entry.setOrdinal,
      vocabularyImportId: entry.importRef.id,
      vocabularySourceName: entry.importRef.sourceName,
      importCreatedAtMs: entry.importRef.createdAtMs,
      snapshotLabelCount: 2,
    });
    expect(session.labels).toEqual(entry.labels);
    const direct = new Database(box.db, { readwrite: true, create: false });
    try {
      const rows = direct.query(
        "SELECT ordinal, sign_id, label_ne, label_en, kind, repetitions FROM session_labels WHERE session_id=? ORDER BY ordinal",
      ).all(entry.started.id);
      expect(rows).toEqual(entry.labels.map(({ completedRepetitions: _completed, ...row }) => ({
        ordinal: row.ordinal, sign_id: row.signId, label_ne: row.labelNe, label_en: row.labelEn,
        kind: row.kind, repetitions: row.repetitions,
      })));
    } finally {
      direct.close();
    }
  }

  const history = await server.api(`/participants/${participantId}/collection-history`);
  expect(history.legacyImports).toEqual([]);
  expect(history.sets).toHaveLength(3);
  const historyBySet = new Map(history.sets.map((entry: any) => [entry.setId, entry]));
  for (const entry of cases) {
    expect(historyBySet.get(entry.detail.set.id)).toMatchObject({
      setId: entry.detail.set.id,
      setName: entry.detail.set.name,
      sessionCount: 1,
    });
    expect(typeof (historyBySet.get(entry.detail.set.id) as any).lastSessionAtMs).toBe("number");
  }

  const byParticipant = await server.api(`/sessions?participantId=${participantId}`);
  expect(byParticipant).toMatchObject({ total: 3, limit: 50, offset: 0 });
  expect(byParticipant.sessions.map((entry: any) => entry.id).sort()).toEqual(
    [first.id, second.id, third.id].sort(),
  );

  for (const entry of cases) {
    const filtered = await server.api(`/sessions?vocabularySetId=${entry.detail.set.id}`);
    expect(filtered).toMatchObject({ total: 1, limit: 50, offset: 0 });
    expect(filtered.sessions.map((session: any) => session.id)).toEqual([entry.started.id]);
  }
  const page = await server.api(`/sessions?participantId=${participantId}&limit=1&offset=1`);
  expect(page).toMatchObject({ total: 3, limit: 1, offset: 1 });
  expect(page.sessions).toHaveLength(1);
  expect([first.id, second.id, third.id]).toContain(page.sessions[0].id);
});

test("multi-vocabulary API: later version and archive preserve the old session, block stale starts and keep it resumable", async () => {
  const server = await startServer();
  const content = [
    "sign_id,label_ne,label_en,repetitions",
    "VER1,नमस्ते,Hello,2",
    "VER2,पानी,Water,",
    "",
  ].join("\n");
  const imported = await importVocabularyFile(server, "versions.csv", content);
  const created = await createVocabularySet(server, {
    name: "Versioned set",
    sourceImportId: imported.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
  });
  const setId = created.set.id as string;
  const v1 = created.versions[0];
  const old = await startCollectionForSet(server, {
    versionId: v1.id,
    participantName: "Version one volunteer",
  });
  const videoPath = join(box.dir, "old-session-before-mutation.webm");
  generateVideo(videoPath, 8);
  const videoBytes = new Uint8Array(await Bun.file(videoPath).arrayBuffer());
  const uploaded = await chunk(server, old, 1, videoBytes, undefined, 8000);
  expect(uploaded.status).toBe(201);
  expect(await uploaded.json()).toMatchObject({ seq: 1, durable: true });
  const oldBefore = await server.api(`/sessions/${old.id}`);
  expect(oldBefore.vocabularyOrigin).toMatchObject({
    kind: "set", vocabularySetId: setId, vocabularySetVersionId: v1.id, vocabularySetVersion: 1,
  });
  expect(oldBefore.labels.map((label: any) => ({ ordinal: label.ordinal, signId: label.signId, repetitions: label.repetitions })))
    .toEqual([
      { ordinal: 1, signId: "VER1", repetitions: 2 },
      { ordinal: 2, signId: "VER2", repetitions: 2 },
    ]);

  const next = await createVocabularySetVersion(server, setId, {
    expectedCurrentVersionId: v1.id,
    sourceImportId: imported.id,
    defaultRepetitions: 5,
    selections: [{ ordinal: 1, repetitionOverride: 4 }],
    clientRequestId: `version-2-${crypto.randomUUID()}`,
  });
  expectSetShape(next.set, {
    id: setId, name: "Versioned set", versionNo: 2, currentVersionId: expect.any(String),
    sourceImportId: imported.id, signCount: 2, selectedSignCount: 1,
    defaultRepetitions: 5, totalAttempts: 4,
  });
  expect(next.set.currentVersionId).not.toBe(v1.id);
  expect(next.versions).toHaveLength(2);
  expect(next.versions[0]).toEqual(v1);
  expectVersionShape(next.versions[1], {
    setId, versionNo: 2, sourceImportId: imported.id, selectedSignCount: 1,
    defaultRepetitions: 5, totalAttempts: 4,
  });
  expect(next.versions[1].selections).toEqual([{ ordinal: 1, repetitionOverride: 4 }]);
  const v2 = next.versions[1];

  const oldAfterVersion = await server.api(`/sessions/${old.id}`);
  expect(oldAfterVersion.labels).toEqual(oldBefore.labels);
  expect(oldAfterVersion.vocabularyOrigin).toEqual(oldBefore.vocabularyOrigin);

  const sessionsBeforeStale = (await server.api("/sessions")).total;
  await apiError(server.request("/collection/start", json("POST", {
    clientRequestId: `stale-${crypto.randomUUID()}`,
    participantName: "Stale version volunteer",
    vocabularySetVersionId: v1.id,
    permissions: { version: "synthetic-qa", scopeTraining: true, scopeRetention: true, scopeSharing: false },
  })), 409, "vocabulary_set_version_not_current");
  expect((await server.api("/sessions")).total).toBe(sessionsBeforeStale);

  const currentStart = await startCollectionForSet(server, {
    versionId: v2.id,
    participantName: "Version two volunteer",
  });
  const currentSession = await server.api(`/sessions/${currentStart.id}`);
  expect(currentSession.vocabularyOrigin).toMatchObject({
    kind: "set", vocabularySetId: setId, vocabularySetVersionId: v2.id, vocabularySetVersion: 2,
  });
  expect(currentSession.labels.map((label: any) => ({ ordinal: label.ordinal, repetitions: label.repetitions })))
    .toEqual([{ ordinal: 1, repetitions: 4 }]);

  const archived = await server.post(`/vocabulary/sets/${setId}/archive`);
  expect(typeof archived.archivedAtMs).toBe("number");
  expect(archived).toMatchObject({ id: setId, name: "Versioned set", versionNo: 2 });
  const archivedDetail = await server.api(`/vocabulary/sets/${setId}`);
  expect(archivedDetail.set.archivedAtMs).toBe(archived.archivedAtMs);
  expect(archivedDetail.versions).toEqual(next.versions);
  expect((await server.api("/vocabulary/sets")).sets.some((entry: any) => entry.id === setId)).toBe(false);
  expect((await server.api("/vocabulary/sets?includeArchived=true")).sets.some((entry: any) => entry.id === setId)).toBe(true);

  const oldAfterArchive = await server.api(`/sessions/${old.id}`);
  expect(oldAfterArchive.labels).toEqual(oldBefore.labels);
  expect(oldAfterArchive.vocabularyOrigin).toEqual(oldBefore.vocabularyOrigin);
  expect((await server.api(`/sessions/${currentStart.id}`)).labels).toEqual(currentSession.labels);

  const sessionsBeforeArchiveStart = (await server.api("/sessions")).total;
  await apiError(server.request("/collection/start", json("POST", {
    clientRequestId: `archived-${crypto.randomUUID()}`,
    participantName: "Archived start volunteer",
    vocabularySetVersionId: v2.id,
    permissions: { version: "synthetic-qa", scopeTraining: true, scopeRetention: true, scopeSharing: false },
  })), 409, "vocabulary_set_archived");
  expect((await server.api("/sessions")).total).toBe(sessionsBeforeArchiveStart);

  await apiError(server.request(`/vocabulary/sets/${setId}/versions`, json("POST", {
    expectedCurrentVersionId: v2.id,
    sourceImportId: imported.id,
    defaultRepetitions: 3,
    selections: [{ ordinal: 2 }],
    clientRequestId: `archived-version-${crypto.randomUUID()}`,
  })), 409, "vocabulary_set_archived");
  expect((await server.api(`/vocabulary/sets/${setId}`)).versions).toHaveLength(2);

  // Archive and immutable history survive a server restart; the old session
  // remains resumable with its original v1 labels and origin.
  await server.stop();
  const restarted = await startServer();
  const persistedSet = await restarted.api(`/vocabulary/sets/${setId}`);
  expect(persistedSet.set.archivedAtMs).toBe(archived.archivedAtMs);
  expect(persistedSet.versions).toEqual(next.versions);
  const oldAfterRestart = await restarted.api(`/sessions/${old.id}`);
  expect(oldAfterRestart.state).toBe("interrupted");
  expect(oldAfterRestart.labels).toEqual(oldBefore.labels);
  expect(oldAfterRestart.vocabularyOrigin).toEqual(oldBefore.vocabularyOrigin);
  const restartedHistory = await restarted.api(`/participants/${old.participant.id}/collection-history`);
  expect(restartedHistory.sets).toContainEqual(expect.objectContaining({
    setId, setName: "Versioned set", archived: true, sessionCount: 1,
  }));

  const resumed = await restarted.post(`/sessions/${old.id}/start`);
  expect(resumed.state).toBe("recording");
  await restarted.post(`/sessions/${old.id}/events`, {
    seq: 1, clientEventId: "post-archive-event", type: "next",
    labelOrdinal: 1, repetitionIndex: 1, mediaMs: 2000, wallMs: 1,
  }, { "X-NSL-Ingest": old.token });
  await restarted.post(`/sessions/${old.id}/finish`);
  await until(async () => {
    const seam = await restarted.api(`/sessions/${old.id}`);
    return seam.state === "completed" ? seam : undefined;
  }, "old session resumed and completed after archive");
  const source = await restarted.request(`/sessions/${old.id}/source`);
  expect(source.status).toBe(200);
  await source.body?.cancel();
  const oldFinal = await restarted.api(`/sessions/${old.id}`);
  const snapshotFields = (labels: any[]) => labels.map(({
    ordinal, signId, labelNe, labelEn, kind, repetitions,
  }) => ({ ordinal, signId, labelNe, labelEn, kind, repetitions }));
  expect(snapshotFields(oldFinal.labels)).toEqual(snapshotFields(oldBefore.labels));
  expect(oldFinal.labels.find((label: any) => label.ordinal === 1).completedRepetitions).toBe(1);
  expect(oldFinal.vocabularyOrigin).toEqual(oldBefore.vocabularyOrigin);
  const direct = new Database(box.db, { readwrite: true, create: false });
  try {
    expect(direct.query(
      "SELECT ordinal, sign_id, repetitions FROM session_labels WHERE session_id=? ORDER BY ordinal",
    ).all(old.id)).toEqual([
      { ordinal: 1, sign_id: "VER1", repetitions: 2 },
      { ordinal: 2, sign_id: "VER2", repetitions: 2 },
    ]);
  } finally {
    direct.close();
  }
});

test("multi-vocabulary API: rename and duplicate copy immutable version rows independently", async () => {
  const server = await startServer();
  const imported = await importVocabularyFile(server, "rename-duplicate.csv", [
    "sign_id,label_ne,label_en,repetitions",
    "RD1,नमस्ते,Hello,2",
    "RD2,पानी,Water,1",
    "",
  ].join("\n"));
  const created = await createVocabularySet(server, {
    name: "Original name",
    sourceImportId: imported.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
  });
  const setId = created.set.id as string;
  const v1 = created.versions[0];

  const renamed = await server.api(`/vocabulary/sets/${setId}`, json("PATCH", { name: "  Renamed library  " }));
  expect(renamed).toMatchObject({
    id: setId, name: "Renamed library", currentVersionId: v1.id, versionNo: 1,
    sourceImportId: imported.id, sha256: sha256([
      "sign_id,label_ne,label_en,repetitions",
      "RD1,नमस्ते,Hello,2",
      "RD2,पानी,Water,1",
      "",
    ].join("\n")),
  });
  const renamedDetail = await server.api(`/vocabulary/sets/${setId}`);
  expect(renamedDetail.versions).toEqual(created.versions);

  const duplicate = await server.post(`/vocabulary/sets/${setId}/duplicate`, {
    name: "Independent copy",
    sourceVersionId: v1.id,
    clientRequestId: `duplicate-${crypto.randomUUID()}`,
  });
  expectSetShape(duplicate.set, {
    name: "Independent copy", versionNo: 1, sourceImportId: imported.id,
    sourceName: "rename-duplicate.csv", sha256: renamed.sha256, format: "csv",
    signCount: 2, selectedSignCount: 2, defaultRepetitions: 2, totalAttempts: 3,
  });
  expect(duplicate.set.id).not.toBe(setId);
  expect(duplicate.versions).toHaveLength(1);
  expectVersionShape(duplicate.versions[0], {
    setId: duplicate.set.id, versionNo: 1, sourceImportId: imported.id,
    selectedSignCount: 2, defaultRepetitions: 2, totalAttempts: 3,
  });
  expect(duplicate.versions[0].id).not.toBe(v1.id);
  expect(duplicate.versions[0].selections).toEqual([{ ordinal: 1 }, { ordinal: 2 }]);

  const sourceV2 = await createVocabularySetVersion(server, setId, {
    expectedCurrentVersionId: v1.id,
    sourceImportId: imported.id,
    defaultRepetitions: 4,
    selections: [{ ordinal: 1, repetitionOverride: 5 }],
    clientRequestId: `rename-v2-${crypto.randomUUID()}`,
  });
  expect(sourceV2.set.versionNo).toBe(2);
  expect(sourceV2.versions).toHaveLength(2);
  expect((await server.api(`/vocabulary/sets/${duplicate.set.id}`))).toEqual(duplicate);

  const copiedSession = await startCollectionForSet(server, {
    versionId: duplicate.versions[0].id,
    participantName: "Duplicate copy volunteer",
  });
  const copiedDetail = await server.api(`/sessions/${copiedSession.id}`);
  expect(copiedDetail.vocabularyOrigin).toMatchObject({
    kind: "set",
    vocabularySetId: duplicate.set.id,
    vocabularySetName: "Independent copy",
    vocabularySetVersionId: duplicate.versions[0].id,
    vocabularySetVersion: 1,
  });
  expect(copiedDetail.labels.map((label: any) => ({
    ordinal: label.ordinal, signId: label.signId, labelNe: label.labelNe, repetitions: label.repetitions,
  }))).toEqual([
    { ordinal: 1, signId: "RD1", labelNe: "नमस्ते", repetitions: 2 },
    { ordinal: 2, signId: "RD2", labelNe: "पानी", repetitions: 1 },
  ]);

  const archived = await server.post(`/vocabulary/sets/${setId}/archive`);
  expect(typeof archived.archivedAtMs).toBe("number");
  const copyOfArchived = await server.post(`/vocabulary/sets/${setId}/duplicate`, {
    name: "Copy of archived",
    sourceVersionId: sourceV2.versions[1].id,
    clientRequestId: `duplicate-archived-${crypto.randomUUID()}`,
  });
  expect(copyOfArchived.set.archivedAtMs).toBeUndefined();
  expect(copyOfArchived.set).toMatchObject({
    name: "Copy of archived", sourceImportId: imported.id, versionNo: 1,
    selectedSignCount: 1, defaultRepetitions: 4, totalAttempts: 5,
  });
  expect(copyOfArchived.versions[0].selections).toEqual([{ ordinal: 1, repetitionOverride: 5 }]);
  expect((await server.api(`/vocabulary/sets/${setId}`)).set.archivedAtMs).toBe(archived.archivedAtMs);
});

test("multi-vocabulary API: conflicting sign ID labels are rejected while matching IDs are allowed", async () => {
  const server = await startServer();
  const content = [
    "sign_id,label_ne,label_en,repetitions",
    "QA1,नमस्ते,Hello,2",
    "QA2,पानी,Water,1",
    "",
  ].join("\n");
  const imported = await importVocabularyFile(server, "identity-a.csv", content);
  const setA = await createVocabularySet(server, {
    name: "Identity set A",
    sourceImportId: imported.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
  });

  const conflictContent = [
    "sign_id,label_ne,label_en,repetitions",
    "QA1,घर,House,2",
    "QA3,विद्यालय,School,1",
    "",
  ].join("\n");
  const conflictPreview = await previewVocabularyFile(server, "identity-conflict.csv", conflictContent);
  expect(conflictPreview.format).toBe("csv");
  expect(conflictPreview.valid).toBe(false);
  expect(conflictPreview.issues.some((issue: any) =>
    issue.severity === "error" && JSON.stringify(issue).includes("QA1"))).toBe(true);
  const targetOwnPreview = await previewVocabularyFile(
    server, "identity-conflict.csv", conflictContent, setA.set.id,
  );
  expect(targetOwnPreview.valid).toBe(true);
  const conflictImport = await importVocabularyFile(server, "identity-conflict.csv", conflictContent);
  expect(conflictImport.id).toBeTruthy();

  await apiError(server.request("/vocabulary/sets", json("POST", {
    name: "Conflicting set",
    sourceImportId: conflictImport.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }],
  })), 409, "vocabulary_identity_conflict");
  expect((await server.api("/vocabulary/sets")).sets).toHaveLength(1);

  const matchingContent = [
    "sign_id,label_ne,label_en,repetitions",
    "QA1,नमस्ते,Hello,2",
    "QA4,साथी,Friend,2",
    "",
  ].join("\n");
  const matchingImport = await importVocabularyFile(server, "identity-matching.csv", matchingContent);
  const setB = await createVocabularySet(server, {
    name: "Identity set B",
    sourceImportId: matchingImport.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
  });
  expect(setB.set.name).toBe("Identity set B");
  expect((await server.api("/vocabulary/sets")).sets).toHaveLength(2);

  const conflictAgainstOther = await previewVocabularyFile(
    server, "identity-conflict.csv", conflictContent, setB.set.id,
  );
  expect(conflictAgainstOther.valid).toBe(false);
  await apiError(server.request(`/vocabulary/sets/${setB.set.id}/versions`, json("POST", {
    expectedCurrentVersionId: setB.versions[0].id,
    sourceImportId: conflictImport.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }],
    clientRequestId: `conflict-version-${crypto.randomUUID()}`,
  })), 409, "vocabulary_identity_conflict");
  const intact = await server.api(`/vocabulary/sets/${setB.set.id}`);
  expect(intact.versions).toHaveLength(1);
  expect(intact.set.currentVersionId).toBe(setB.versions[0].id);
});

test("multi-vocabulary API: duplicate of an older version still enforces cross-set identity labels", async () => {
  const server = await startServer();
  const original = await importVocabularyFile(server, "duplicate-identity-a.csv", [
    "sign_id,label_ne,label_en,repetitions",
    "QA1,नमस्ते,Hello,2",
    "",
  ].join("\n"));
  const changed = await importVocabularyFile(server, "duplicate-identity-b.csv", [
    "sign_id,label_ne,label_en,repetitions",
    "QA1,घर,House,2",
    "QA2,पानी,Water,1",
    "",
  ].join("\n"));
  const created = await createVocabularySet(server, {
    name: "Identity duplicate source",
    sourceImportId: original.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }],
  });
  const setId = created.set.id as string;
  const v1 = created.versions[0];

  const ownTargetPreview = await previewVocabularyFile(
    server, "duplicate-identity-b.csv", [
      "sign_id,label_ne,label_en,repetitions",
      "QA1,घर,House,2",
      "QA2,पानी,Water,1",
      "",
    ].join("\n"), setId,
  );
  expect(ownTargetPreview.valid).toBe(true);
  const v2 = await createVocabularySetVersion(server, setId, {
    expectedCurrentVersionId: v1.id,
    sourceImportId: changed.id,
    defaultRepetitions: 2,
    selections: [{ ordinal: 1 }, { ordinal: 2 }],
    clientRequestId: `identity-version-${crypto.randomUUID()}`,
  });
  expect(v2.set.versionNo).toBe(2);
  expect(v2.versions[1].selections).toEqual([{ ordinal: 1 }, { ordinal: 2 }]);

  await apiError(server.request(`/vocabulary/sets/${setId}/duplicate`, json("POST", {
    name: "Old conflicting copy",
    sourceVersionId: v1.id,
    clientRequestId: `old-copy-${crypto.randomUUID()}`,
  })), 409, "vocabulary_identity_conflict");
  expect((await server.api("/vocabulary/sets")).sets).toHaveLength(1);
  expect(sqlValue("SELECT COUNT(*) FROM vocabulary_sets")).toBe(1);

  const currentCopy = await server.post(`/vocabulary/sets/${setId}/duplicate`, {
    name: "Current matching copy",
    sourceVersionId: v2.versions[1].id,
    clientRequestId: `current-copy-${crypto.randomUUID()}`,
  });
  expect(currentCopy.set).toMatchObject({
    name: "Current matching copy", sourceImportId: changed.id, versionNo: 1,
    selectedSignCount: 2, defaultRepetitions: 2, totalAttempts: 3,
  });
  expect(currentCopy.versions[0].selections).toEqual([{ ordinal: 1 }, { ordinal: 2 }]);
  expect((await server.api("/vocabulary/sets")).sets).toHaveLength(2);
  expect(sqlValue("SELECT COUNT(*) FROM vocabulary_sets")).toBe(2);
});

test("multi-vocabulary API: recording and Explorer filters use explicit session origins", async () => {
  const server = await startServer();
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
  const participantId = first.participant.id;
  const second = await startCollectionForSet(server, {
    versionId: setB.versions[0].id,
    participantId,
  });
  await finishSetSession(server, box.dir, first, {
    videoName: "filter-a.webm",
    seconds: 8,
    events: [
      { labelOrdinal: 1, repetitionIndex: 1, mediaMs: 2000 },
      { labelOrdinal: 2, repetitionIndex: 1, mediaMs: 6000 },
    ],
  });
  await finishSetSession(server, box.dir, second, {
    videoName: "filter-b.webm",
    seconds: 8,
    events: [
      { labelOrdinal: 1, repetitionIndex: 1, mediaMs: 2000 },
      { labelOrdinal: 2, repetitionIndex: 1, mediaMs: 6000 },
    ],
  });

  const filteredA = await server.api(`/sessions?vocabularySetId=${setA.set.id}`);
  expect(filteredA).toMatchObject({ total: 1, limit: 50, offset: 0 });
  expect(filteredA.sessions.map((entry: any) => entry.id)).toEqual([first.id]);
  expect(filteredA.sessions[0].vocabularyOrigin).toMatchObject({
    kind: "set", vocabularySetId: setA.set.id, vocabularySetVersionId: setA.versions[0].id,
  });
  const filteredB = await server.api(`/sessions?vocabularySetId=${setB.set.id}`);
  expect(filteredB).toMatchObject({ total: 1, limit: 50, offset: 0 });
  expect(filteredB.sessions.map((entry: any) => entry.id)).toEqual([second.id]);
  const filteredUnknown = await server.api("/sessions?vocabularySetId=set_unknown");
  expect(filteredUnknown).toMatchObject({ sessions: [], total: 0, limit: 50, offset: 0 });
  const both = await server.api(`/sessions?participantId=${participantId}`);
  expect(both).toMatchObject({ total: 2, limit: 50, offset: 0 });

  const originalsA = await server.api(`/explorer?category=originals&group=session&vocabularySetId=${setA.set.id}`);
  expect(originalsA.total).toBe(1);
  expect(originalsA.items.every((item: any) => item.sessionId === first.id)).toBe(true);
  const originalsAll = await server.api("/explorer?category=originals&group=session");
  expect(originalsAll.total).toBe(2);
  expect(new Set(originalsAll.items.map((item: any) => item.sessionId))).toEqual(new Set([first.id, second.id]));

  const positivesA = await server.api(`/explorer?category=positive&group=sign&vocabularySetId=${setA.set.id}`);
  expect(positivesA.total).toBe(2);
  expect(positivesA.items.every((item: any) => item.sessionId === first.id)).toBe(true);
  expect(positivesA.folders.map((folder: any) => folder.key).sort()).toEqual(["SA1", "SA2"]);
  const positivesAll = await server.api("/explorer?category=positive&group=sign");
  expect(positivesAll.total).toBe(4);
  expect(positivesAll.folders.map((folder: any) => folder.key).sort()).toEqual(["SA1", "SA2", "SB1", "SB2"]);

  const crossFilter = await server.api(
    `/explorer?category=positive&group=sign&sign=SB1&vocabularySetId=${setA.set.id}`,
  );
  expect(crossFilter).toMatchObject({ total: 0, items: [] });
  const rightFilter = await server.api(
    `/explorer?category=positive&group=sign&sign=SB1&vocabularySetId=${setB.set.id}`,
  );
  expect(rightFilter.total).toBe(1);
  expect(rightFilter.items[0].sessionId).toBe(second.id);

  const storageA = await server.api(`/explorer?category=storage&group=session&vocabularySetId=${setA.set.id}`);
  expect(storageA.items.length).toBeGreaterThan(0);
  expect(storageA.items.every((item: any) => item.sessionId === first.id)).toBe(true);
});

test("multi-vocabulary API: scoped export applies set origin and consent while default export stays combined", async () => {
  const server = await startServer();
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
    participantName: "Synthetic Granted Participant",
  });
  await finishSetSession(server, box.dir, grantedA, {
    videoName: "export-granted-a.webm",
    seconds: 8,
    events: [
      { labelOrdinal: 1, repetitionIndex: 1, mediaMs: 2000 },
      { labelOrdinal: 2, repetitionIndex: 1, mediaMs: 6000 },
    ],
  });
  const grantedAApproved = await approveAndProcessFirstSample(server, grantedA.id);

  const revokedA = await startCollectionForSet(server, {
    versionId: setA.versions[0].id,
    participantName: "Synthetic Revoked Participant",
  });
  await finishSetSession(server, box.dir, revokedA, {
    videoName: "export-revoked-a.webm",
    seconds: 8,
    events: [
      { labelOrdinal: 1, repetitionIndex: 1, mediaMs: 2000 },
      { labelOrdinal: 2, repetitionIndex: 1, mediaMs: 6000 },
    ],
  });
  const revokedAApproved = await approveAndProcessFirstSample(server, revokedA.id);

  const grantedB = await startCollectionForSet(server, {
    versionId: setB.versions[0].id,
    participantName: "Synthetic B Participant",
  });
  await finishSetSession(server, box.dir, grantedB, {
    videoName: "export-granted-b.webm",
    seconds: 8,
    events: [{ labelOrdinal: 1, repetitionIndex: 1, mediaMs: 2000 }],
  });
  const grantedBApproved = await approveAndProcessFirstSample(server, grantedB.id);

  // An origin-less legacy-flow session is included in combined exports but is
  // never assigned to a set or included in an explicit set-scoped export.
  const legacyParticipant = await server.post("/participants", {});
  await server.post(`/participants/${legacyParticipant.id}/consents`, {
    version: "legacy-export-qa", scopeTraining: true, scopeRetention: true, scopeSharing: false,
  });
  const legacyDraft = await server.post("/sessions", {
    participantId: legacyParticipant.id,
    vocabularyImportId: importA.id,
  });
  const legacyStarted = await server.post(`/sessions/${legacyDraft.id}/start`);
  const legacyRecording = { id: legacyDraft.id, token: legacyStarted.ingestToken as string };
  await finishSetSession(server, box.dir, legacyRecording, {
    videoName: "export-legacy.webm",
    seconds: 8,
    events: [{ labelOrdinal: 1, repetitionIndex: 1, mediaMs: 2000 }],
  });
  const legacyApproved = await approveAndProcessFirstSample(server, legacyDraft.id);
  const legacySession = await server.api(`/sessions/${legacyDraft.id}`);
  expect(legacySession.vocabularyOrigin).toMatchObject({
    kind: "legacy", vocabularyImportId: importA.id, vocabularySourceName: "export-a.csv",
  });
  expect((await server.api(`/sessions?vocabularySetId=${setA.set.id}`)).sessions
    .some((entry: any) => entry.id === legacyDraft.id)).toBe(false);

  const { consents } = await server.api(`/participants/${revokedA.participant.id}/consents`);
  const activeConsent = consents.find((entry: any) => entry.revokedAtMs === undefined);
  expect(activeConsent).toBeTruthy();
  const revoked = await server.post(`/consents/${activeConsent.id}/revoke`, { reason: "synthetic privacy revocation" });
  expect(typeof revoked.revokedAtMs).toBe("number");

  const scoped = await server.post("/exports", {
    name: "Synthetic scoped set A",
    filters: { format: "videos", vocabularySetIds: [setA.set.id] },
  });
  const scopedDone = await until(async () => {
    const entry = await server.api(`/exports/${scoped.id}`);
    if (entry.state === "failed") throw new Error(`Scoped export failed: ${entry.lastError}`);
    return entry.state === "succeeded" ? entry : undefined;
  }, "scoped set export");
  expect(scopedDone.sampleCount).toBe(1);
  expect(scopedDone.excludedCount).toBe(1);
  const scopedManifest = await server.api(`/exports/${scoped.id}/manifest`);
  expect(scopedManifest.filters).toMatchObject({ format: "videos" });
  expect(scopedManifest.filters.vocabularySetIds).toBeUndefined();
  expect(scopedManifest.clips).toHaveLength(1);
  expect(scopedManifest.clips[0]).toMatchObject({
    sampleId: grantedAApproved.sample.id,
    participantCode: grantedA.participant.code,
    signId: "EA1",
    labelNe: "नमस्ते",
    annotationVersion: grantedAApproved.processed.version,
  });
  expect(scopedManifest.clips[0].relpath).not.toContain(setA.set.id);
  expect(scopedManifest.clips[0].relpath).not.toContain(setA.versions[0].id);
  expect(scopedManifest.clips[0].relpath).not.toContain("export set");
  expect(scopedManifest.excluded).toEqual([
    expect.objectContaining({ sampleId: revokedAApproved.sample.id, reason: expect.stringMatching(/consent/i) }),
  ]);
  const scopedRaw = await (await server.request(`/exports/${scoped.id}/manifest`)).text();
  for (const secret of [
    grantedA.participant.id, revokedA.participant.id, grantedB.participant.id, legacyParticipant.id,
    "Synthetic Granted Participant", "Synthetic Revoked Participant", "Synthetic B Participant",
    setA.set.id, setB.set.id, setA.versions[0].id, setB.versions[0].id,
  ]) {
    expect(scopedRaw).not.toContain(secret);
  }
  expect(await server.post(`/exports/${scoped.id}/validate`)).toMatchObject({ valid: true, clips: 1 });

  const combined = await server.post("/exports", {
    name: "Combined default export",
    filters: { format: "videos" },
  });
  const combinedDone = await until(async () => {
    const entry = await server.api(`/exports/${combined.id}`);
    if (entry.state === "failed") throw new Error(`Combined export failed: ${entry.lastError}`);
    return entry.state === "succeeded" ? entry : undefined;
  }, "combined default export");
  expect(combinedDone.sampleCount).toBe(3);
  expect(combinedDone.excludedCount).toBe(1);
  const combinedManifest = await server.api(`/exports/${combined.id}/manifest`);
  expect(combinedManifest.filters.vocabularySetIds).toBeUndefined();
  expect(combinedManifest.clips.map((clip: any) => clip.sampleId).sort()).toEqual(
    [grantedAApproved.sample.id, grantedBApproved.sample.id, legacyApproved.sample.id].sort(),
  );
  expect(combinedManifest.clips.find((clip: any) => clip.sampleId === grantedBApproved.sample.id)).toMatchObject({
    participantCode: grantedB.participant.code, signId: "EB1", labelNe: "घर",
  });
  expect(combinedManifest.clips.find((clip: any) => clip.sampleId === legacyApproved.sample.id)).toMatchObject({
    participantCode: legacyParticipant.code, signId: "EA1", labelNe: "नमस्ते",
  });
  expect(combinedManifest.excluded).toEqual([
    expect.objectContaining({ sampleId: revokedAApproved.sample.id, reason: expect.stringMatching(/consent/i) }),
  ]);
  const combinedRaw = await (await server.request(`/exports/${combined.id}/manifest`)).text();
  for (const secret of [
    grantedA.participant.id, revokedA.participant.id, grantedB.participant.id, legacyParticipant.id,
    "Synthetic Granted Participant", "Synthetic Revoked Participant", "Synthetic B Participant",
  ]) {
    expect(combinedRaw).not.toContain(secret);
  }
  expect(await server.post(`/exports/${combined.id}/validate`)).toMatchObject({ valid: true, clips: 3 });
});
