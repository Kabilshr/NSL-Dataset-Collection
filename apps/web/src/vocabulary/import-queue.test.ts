import { describe, expect, it } from "bun:test";
import type {
  VocabularyImport,
  VocabularyPreview,
  VocabularySet,
  VocabularySetCreate,
  VocabularySetDetail,
} from "@nsl/contracts";
import {
  ImportQueueController,
  countNewSetOutcomes,
  createImportQueue,
  findDuplicateImport,
  summarizeImportQueue,
  type ImportQueueApi,
} from "./import-queue";

function preview(sha: string, rows: number, issues: VocabularyPreview["issues"] = []): VocabularyPreview {
  return {
    format: "csv",
    sha256: sha,
    rows: Array.from({ length: rows }, (_, index) => ({
      ordinal: index + 1,
      signId: `S${index + 1}`,
      labelNe: `शब्द ${index + 1}`,
      labelEn: `Word ${index + 1}`,
    })),
    issues,
    valid: !issues.some((issue) => issue.severity === "error"),
  };
}

function makeSet(id: string, name: string, sha: string, sourceImportId = `imp_${id}`): VocabularySet {
  return {
    id,
    name,
    createdAtMs: 1,
    updatedAtMs: 1,
    currentVersionId: `ver_${id}`,
    versionNo: 1,
    sourceImportId,
    sourceName: `${name}.csv`,
    sha256: sha,
    format: "csv",
    signCount: 2,
    selectedSignCount: 2,
    defaultRepetitions: 2,
    totalAttempts: 4,
  };
}

function makeImport(id: string, sha: string, sourceName = "signs.csv"): VocabularyImport {
  return { id, sourceName, sha256: sha, format: "csv", rowCount: 2, createdAtMs: 1 };
}

function detailFromCreate(id: string, input: VocabularySetCreate, sha = "f".repeat(64)): VocabularySetDetail {
  const created: VocabularySet = {
    ...makeSet(id, input.name, sha, input.sourceImportId),
    defaultRepetitions: input.defaultRepetitions,
    selectedSignCount: input.selections.length,
    totalAttempts: input.selections.length * input.defaultRepetitions,
  };
  return {
    set: created,
    versions: [
      {
        id: `ver_${id}`,
        setId: id,
        versionNo: 1,
        sourceImportId: input.sourceImportId,
        sourceName: "signs.csv",
        sha256: sha,
        format: "csv",
        signCount: input.selections.length,
        selectedSignCount: input.selections.length,
        defaultRepetitions: input.defaultRepetitions,
        totalAttempts: input.selections.length * input.defaultRepetitions,
        createdAtMs: 1,
        selections: input.selections,
      },
    ],
  };
}

interface FakeApi extends ImportQueueApi {
  calls: string[];
  createInputs: VocabularySetCreate[];
  readonly maxActive: number;
}

function fakeApi(options: {
  previews?: Record<string, VocabularyPreview>;
  imports?: Record<string, VocabularyImport>;
  importError?: Record<string, string>;
  previewError?: Record<string, string>;
  createError?: Record<string, string>;
  onCall?: () => void;
  delayMs?: number;
}): FakeApi {
  let active = 0;
  let maxActive = 0;
  const calls: string[] = [];
  const createInputs: VocabularySetCreate[] = [];
  async function track<T>(label: string, action: () => T | Promise<T>): Promise<T> {
    calls.push(label);
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      else await Promise.resolve();
      options.onCall?.();
      return await action();
    } finally {
      active -= 1;
    }
  }
  return {
    calls,
    createInputs,
    get maxActive() {
      return maxActive;
    },
    previewVocabulary: (file) =>
      track(`preview:${file.name}`, () => {
        const err = options.previewError?.[file.name];
        if (err) throw new Error(err);
        const result = options.previews?.[file.name];
        if (!result) throw new Error(`unexpected preview ${file.name}`);
        return result;
      }),
    importVocabulary: (file) =>
      track(`import:${file.name}`, () => {
        const err = options.importError?.[file.name];
        if (err) throw new Error(err);
        const result = options.imports?.[file.name];
        if (!result) throw new Error(`unexpected import ${file.name}`);
        return result;
      }),
    createVocabularySet: (input) =>
      track(`create:${input.name}`, () => {
        const err = options.createError?.[input.name];
        if (err) throw new Error(err);
        const source = Object.values(options.imports ?? {}).find(
          (entry) => entry.id === input.sourceImportId,
        );
        createInputs.push(input);
        return detailFromCreate(`set_${createInputs.length}`, input, source?.sha256 ?? "f".repeat(64));
      }),
  };
}

function file(name: string, body = "content"): File {
  return new File([body], name, { type: "text/csv" });
}

function requestIds(): () => string {
  let n = 0;
  return () => `req-${String(++n).padStart(8, "0")}`;
}

async function createQueue(api: FakeApi, sets: VocabularySet[] = [], imports: VocabularyImport[] = []) {
  const queue = createImportQueue({
    api,
    catalog: { sets, imports },
    defaultRepetitions: 2,
    nextId: (() => {
      let n = 0;
      return () => `item_${++n}`;
    })(),
    nextRequestId: requestIds(),
  });
  return queue;
}

describe("vocabulary import queue", () => {
  it("stages multiple valid files sequentially with bounded concurrency and imports only after confirmation", async () => {
    const api = fakeApi({
      delayMs: 1,
      previews: {
        "a.csv": preview("a".repeat(64), 2),
        "b.xlsx": preview("b".repeat(64), 1),
      },
      imports: {
        "a.csv": makeImport("imp_a", "a".repeat(64), "a.csv"),
        "b.xlsx": makeImport("imp_b", "b".repeat(64), "b.xlsx"),
      },
    });
    const queue = await createQueue(api);
    const states: string[][] = [];
    queue.subscribe((state) => states.push(state.items.map((item) => item.status)));
    const files = [file("a.csv"), file("b.xlsx")];

    await queue.stage(files);
    expect(api.calls).toEqual(["preview:a.csv", "preview:b.xlsx"]);
    expect(api.maxActive).toBe(1);
    let state = queue.getState();
    expect(state.busy).toBe(false);
    expect(state.items.map((item) => item.status)).toEqual(["ready", "ready"]);
    expect(state.items.map((item) => item.name)).toEqual(["a", "b"]);
    expect(state.items.every((item) => item.setId === undefined)).toBe(true);
    expect(state.catalog.sets).toHaveLength(0);
    expect(state.catalog.imports).toHaveLength(0);
    let summary = summarizeImportQueue(state.items);
    expect(summary).toMatchObject({
      total: 2,
      imported: 0,
      reused: 0,
      invalid: 0,
      failed: 0,
      ready: 2,
      newSets: 2,
      successes: 0,
    });
    expect(summary.text).toBe("0 of 2 files succeeded · 2 ready");
    expect(countNewSetOutcomes(state.items)).toBe(2);

    await queue.importReady();
    expect(api.calls).toEqual([
      "preview:a.csv",
      "preview:b.xlsx",
      "import:a.csv",
      "create:a",
      "import:b.xlsx",
      "create:b",
    ]);
    expect(api.maxActive).toBe(1);
    expect(api.createInputs[0]).toMatchObject({
      name: "a",
      sourceImportId: "imp_a",
      defaultRepetitions: 2,
      selections: [{ ordinal: 1 }, { ordinal: 2 }],
    });
    expect(api.createInputs[0]?.clientRequestId).toMatch(/.{8,}/);
    state = queue.getState();
    expect(state.items.map((item) => item.status)).toEqual(["imported", "imported"]);
    expect(state.items.map((item) => item.name)).toEqual(["a", "b"]);
    expect(state.items.every((item) => item.setId?.startsWith("set_"))).toBe(true);
    expect(state.catalog.sets.map((entry) => entry.name)).toEqual(["a", "b"]);
    summary = summarizeImportQueue(state.items);
    expect(summary.text).toBe("2 of 2 files succeeded · 2 imported");
    expect(summary.newSets).toBe(0);
    expect(states.length).toBeGreaterThan(2);
  });

  it("reports per-file row issues and keeps partial valid success", async () => {
    const api = fakeApi({
      previews: {
        "bad.csv": preview("c".repeat(64), 1, [
          { row: 2, field: "signId", message: "duplicate signId S1", severity: "error" },
          { row: 3, field: "labelNe", message: "short label", severity: "warning" },
        ]),
        "good.csv": preview("d".repeat(64), 1),
      },
      imports: { "good.csv": makeImport("imp_good", "d".repeat(64), "good.csv") },
    });
    const queue = await createQueue(api);
    await queue.stage([file("bad.csv"), file("good.csv")]);
    let items = queue.getState().items;
    expect(items[0]).toMatchObject({ fileName: "bad.csv", status: "invalid" });
    expect(items[0]?.issues).toHaveLength(2);
    expect(items[0]?.issues[0]).toMatchObject({ row: 2, field: "signId", severity: "error" });
    expect(items[1]).toMatchObject({ fileName: "good.csv", status: "ready" });
    expect(api.calls).toEqual(["preview:bad.csv", "preview:good.csv"]);
    expect(summarizeImportQueue(items)).toMatchObject({
      total: 2,
      imported: 0,
      invalid: 1,
      failed: 0,
      ready: 1,
      newSets: 1,
      successes: 0,
    });
    expect(summarizeImportQueue(items).text).toBe("0 of 2 files succeeded · 1 invalid · 1 ready");

    await queue.importReady();
    items = queue.getState().items;
    expect(items[1]).toMatchObject({ fileName: "good.csv", status: "imported" });
    expect(api.calls).toEqual(["preview:bad.csv", "preview:good.csv", "import:good.csv", "create:good"]);
    expect(api.calls).not.toContain("import:bad.csv");
    expect(summarizeImportQueue(items)).toMatchObject({
      total: 2,
      imported: 1,
      invalid: 1,
      failed: 0,
      successes: 1,
    });
    expect(summarizeImportQueue(items).text).toBe(
      "1 of 2 files succeeded · 1 imported · 1 invalid",
    );
  });

  it("continues after preview or import errors and reports partial failure", async () => {
    const api = fakeApi({
      previewError: { "boom.csv": "cannot parse workbook" },
      previews: {
        "next.csv": preview("e".repeat(64), 1),
        "good.csv": preview("f".repeat(64), 1),
      },
      importError: { "next.csv": "disk full" },
      imports: { "good.csv": makeImport("imp_good", "f".repeat(64), "good.csv") },
    });
    const queue = await createQueue(api);
    await queue.stage([file("boom.csv"), file("next.csv"), file("good.csv")]);
    let items = queue.getState().items;
    expect(items[0]).toMatchObject({ status: "error", error: "cannot parse workbook" });
    expect(items[1]).toMatchObject({ status: "ready" });
    expect(items[2]).toMatchObject({ status: "ready" });
    expect(api.calls).toEqual(["preview:boom.csv", "preview:next.csv", "preview:good.csv"]);

    await queue.importReady();
    items = queue.getState().items;
    expect(items[0]).toMatchObject({ status: "error", error: "cannot parse workbook" });
    expect(items[1]).toMatchObject({ status: "error", error: "disk full" });
    expect(items[2]).toMatchObject({ status: "imported" });
    expect(summarizeImportQueue(items).text).toBe(
      "1 of 3 files succeeded · 1 imported · 2 failed",
    );
  });

  it("reports 0 succeeded when all imports fail", async () => {
    const api = fakeApi({
      previewError: { "boom.csv": "cannot parse workbook" },
      previews: { "next.csv": preview("e".repeat(64), 1) },
      importError: { "next.csv": "disk full" },
    });
    const queue = await createQueue(api);
    await queue.stage([file("boom.csv"), file("next.csv")]);
    await queue.importReady();
    const items = queue.getState().items;
    expect(items[0]).toMatchObject({ status: "error", error: "cannot parse workbook" });
    expect(items[1]).toMatchObject({ status: "error", error: "disk full" });
    expect(summarizeImportQueue(items).text).toBe("0 of 2 files succeeded · 2 failed");
  });

  it("requires an explicit choice for same-SHA content and reuses the existing set without upload", async () => {
    const sha = "1".repeat(64);
    const existing = makeSet("set_existing", "Signs set", sha);
    const api = fakeApi({ previews: { "again.csv": preview(sha, 2) } });
    const queue = await createQueue(api, [existing]);
    await queue.stage([file("again.csv")]);
    let item = queue.getState().items[0]!;
    expect(item.status).toBe("needs-choice");
    expect(item.hadChoice).toBe(true);
    expect(item.duplicate).toMatchObject({
      existingSetId: "set_existing",
      existingSetName: "Signs set",
      existingImportId: "imp_set_existing",
    });
    expect(api.calls).toEqual(["preview:again.csv"]);
    expect(summarizeImportQueue(queue.getState().items).newSets).toBe(0);

    expect(queue.resolve("item_1", "reuse")).toBe(true);
    item = queue.getState().items[0]!;
    expect(item.status).toBe("reused");
    expect(item.setId).toBe("set_existing");
    expect(item.message).toContain("Signs set");
    expect(item.decision).toBe("reuse");
    expect(api.calls).toEqual(["preview:again.csv"]);
    expect(summarizeImportQueue(queue.getState().items).text).toBe(
      "1 of 1 file succeeded · 1 reused",
    );
    await queue.importReady();
    expect(api.calls).toEqual(["preview:again.csv"]);
    expect(queue.getState().items[0]?.status).toBe("reused");
  });

  it("records a separate-set decision without importing until confirmation", async () => {
    const sha = "2".repeat(64);
    const existing = makeSet("set_existing", "Signs set", sha);
    const api = fakeApi({ previews: { "signs.csv": preview(sha, 1) } });
    const queue = await createQueue(api, [existing]);
    await queue.stage([file("signs.csv")]);
    expect(queue.getState().items[0]?.status).toBe("needs-choice");

    expect(queue.resolve("item_1", "separate")).toBe(true);
    let state = queue.getState();
    expect(state.items[0]).toMatchObject({
      status: "ready",
      decision: "separate",
      hadChoice: true,
    });
    expect(api.calls).toEqual(["preview:signs.csv"]);
    expect(summarizeImportQueue(state.items).newSets).toBe(1);
    expect(summarizeImportQueue(state.items).text).toBe("0 of 1 file succeeded · 1 ready");

    await queue.importReady();
    state = queue.getState();
    expect(state.items[0]?.status).toBe("imported");
    expect(state.items[0]?.setId).toBe("set_1");
    expect(state.items[0]?.message).toContain("separate");
    expect(api.calls).toEqual(["preview:signs.csv", "create:signs"]);
    expect(api.createInputs[0]).toMatchObject({
      name: "signs",
      sourceImportId: "imp_set_existing",
      selections: [{ ordinal: 1 }],
    });
    expect(state.catalog.sets.map((entry) => entry.name)).toEqual(["Signs set", "signs"]);
    // The existing set remains untouched and independent.
    expect(state.catalog.sets[0]).toEqual(existing);
  });

  it("detects same-SHA files within one staged batch before a second set is created", async () => {
    const sha = "3".repeat(64);
    const api = fakeApi({
      previews: {
        "one.csv": preview(sha, 1),
        "two.csv": preview(sha, 1),
      },
      imports: { "one.csv": makeImport("imp_one", sha, "one.csv") },
    });
    const queue = await createQueue(api);
    await queue.stage([file("one.csv"), file("two.csv")]);
    expect(queue.getState().items.map((item) => item.status)).toEqual(["ready", "ready"]);
    expect(api.calls).toEqual(["preview:one.csv", "preview:two.csv"]);
    expect(summarizeImportQueue(queue.getState().items).newSets).toBe(2);

    await queue.importReady();
    const items = queue.getState().items;
    expect(items[0]?.status).toBe("imported");
    expect(items[1]?.status).toBe("needs-choice");
    expect(items[1]?.duplicate?.existingSetId).toBe(items[0]?.setId);
    expect(api.calls).toEqual([
      "preview:one.csv",
      "preview:two.csv",
      "import:one.csv",
      "create:one",
    ]);
    expect(summarizeImportQueue(items).text).toBe(
      "1 of 2 files succeeded · 1 imported · 1 needs a choice",
    );

    expect(queue.resolve("item_2", "reuse")).toBe(true);
    expect(queue.getState().items[1]).toMatchObject({
      status: "reused",
      setId: "set_1",
    });
    expect(summarizeImportQueue(queue.getState().items).text).toBe(
      "2 of 2 files succeeded · 1 imported · 1 reused",
    );
  });

  it("asks before reusing an import that has no set yet and waits for confirmation", async () => {
    const sha = "4".repeat(64);
    const api = fakeApi({
      previews: { "import-only.csv": preview(sha, 2) },
      imports: { "import-only.csv": makeImport("imp_new", sha, "import-only.csv") },
    });
    const queue = await createQueue(api, [], [makeImport("imp_existing", sha, "old.csv")]);
    await queue.stage([file("import-only.csv")]);
    expect(queue.getState().items[0]?.status).toBe("needs-choice");
    expect(queue.getState().items[0]?.duplicate).toMatchObject({ existingImportId: "imp_existing" });
    expect(queue.resolve("item_1", "reuse")).toBe(true);
    expect(queue.getState().items[0]).toMatchObject({ status: "ready", decision: "reuse" });
    expect(api.calls).toEqual(["preview:import-only.csv"]);
    // Reusing an import without a set creates a new set outcome.
    expect(summarizeImportQueue(queue.getState().items).newSets).toBe(1);
    await queue.importReady();
    expect(queue.getState().items[0]?.status).toBe("imported");
    expect(api.calls).toEqual(["preview:import-only.csv", "create:import-only"]);
    expect(api.createInputs[0]?.sourceImportId).toBe("imp_existing");

    const api2 = fakeApi({
      previews: { "import-only.csv": preview(sha, 2) },
      imports: { "import-only.csv": makeImport("imp_new", sha, "import-only.csv") },
    });
    const queue2 = await createQueue(api2, [], [makeImport("imp_existing", sha, "old.csv")]);
    await queue2.stage([file("import-only.csv")]);
    expect(queue2.resolve("item_1", "separate")).toBe(true);
    expect(api2.calls).toEqual(["preview:import-only.csv"]);
    await queue2.importReady();
    expect(api2.calls).toEqual([
      "preview:import-only.csv",
      "import:import-only.csv",
      "create:import-only",
    ]);
    expect(api2.createInputs[0]?.sourceImportId).toBe("imp_new");
  });

  it("allows changing a recorded duplicate choice before confirmation", async () => {
    const sha = "6".repeat(64);
    const existing = makeSet("set_existing", "Signs set", sha);
    const api = fakeApi({ previews: { "again.csv": preview(sha, 1) } });
    const queue = await createQueue(api, [existing]);
    await queue.stage([file("again.csv")]);
    expect(queue.getState().items[0]?.status).toBe("needs-choice");
    expect(queue.resolve("item_1", "separate")).toBe(true);
    expect(queue.resolve("item_1", "reuse")).toBe(true);
    expect(queue.getState().items[0]).toMatchObject({
      status: "reused",
      setId: "set_existing",
      decision: "reuse",
    });
    expect(api.calls).toEqual(["preview:again.csv"]);
  });

  it("keeps rename and remove available only while idle and clamps names to 120 characters", async () => {
    const api = fakeApi({
      delayMs: 5,
      previews: {
        "a.csv": preview("a".repeat(64), 1),
        "b.csv": preview("b".repeat(64), 1),
      },
      imports: {
        "a.csv": makeImport("imp_a", "a".repeat(64), "a.csv"),
        "b.csv": makeImport("imp_b", "b".repeat(64), "b.csv"),
      },
    });
    const queue = await createQueue(api);
    const pending = queue.stage([file("a.csv"), file("b.csv")]);
    expect(queue.getState().busy).toBe(true);
    expect(queue.rename("item_1", "Blocked")).toBe(false);
    expect(queue.remove("item_1")).toBe(false);
    expect(queue.resolve("item_1", "separate")).toBe(false);
    expect(queue.getState().items[0]?.name).toBe("a");
    await pending;
    expect(queue.getState().busy).toBe(false);

    expect(queue.rename("item_1", "  Editable display name  ")).toBe(true);
    expect(queue.rename("item_1", "x".repeat(140))).toBe(true);
    expect(queue.getState().items[0]?.name).toHaveLength(120);
    expect(queue.rename("item_1", "  Editable  ")).toBe(true);
    expect(queue.getState().items[0]?.name).toBe("  Editable  ");
    expect(queue.remove("item_2")).toBe(true);
    expect(queue.getState().items.map((item) => item.id)).toEqual(["item_1"]);

    await queue.importReady();
    expect(api.calls).toEqual(["preview:a.csv", "preview:b.csv", "import:a.csv", "create:Editable"]);
    expect(api.createInputs[0]?.name).toBe("Editable");
  });

  it("requires a non-empty name before creating a set", async () => {
    const api = fakeApi({
      previews: {
        "a.csv": preview("a".repeat(64), 1),
        "b.csv": preview("b".repeat(64), 1),
      },
      imports: { "b.csv": makeImport("imp_b", "b".repeat(64), "b.csv") },
    });
    const queue = await createQueue(api);
    await queue.stage([file("a.csv"), file("b.csv")]);
    expect(queue.rename("item_1", "   ")).toBe(true);
    const summary = summarizeImportQueue(queue.getState().items);
    expect(summary.newSets).toBe(1);
    await queue.importReady();
    const items = queue.getState().items;
    expect(items[0]).toMatchObject({ status: "error", error: "Set name is required." });
    expect(items[1]).toMatchObject({ status: "imported" });
    expect(api.calls).toEqual(["preview:a.csv", "preview:b.csv", "import:b.csv", "create:b"]);
  });

  it("cannot rename or remove items while importReady is running", async () => {
    const api = fakeApi({
      delayMs: 5,
      previews: { "a.csv": preview("a".repeat(64), 1) },
      imports: { "a.csv": makeImport("imp_a", "a".repeat(64), "a.csv") },
    });
    const queue = await createQueue(api);
    await queue.stage([file("a.csv")]);
    const pending = queue.importReady();
    expect(queue.getState().busy).toBe(true);
    expect(queue.rename("item_1", "Blocked")).toBe(false);
    expect(queue.remove("item_1")).toBe(false);
    await pending;
    expect(queue.getState().items[0]).toMatchObject({ status: "imported", name: "a" });
    expect(queue.getState().busy).toBe(false);
  });

  it("never overwrites a same-filename set when content differs", async () => {
    const existing = makeSet("set_old", "signs", "9".repeat(64));
    const api = fakeApi({
      previews: { "signs.csv": preview("8".repeat(64), 1) },
      imports: { "signs.csv": makeImport("imp_newer", "8".repeat(64), "signs.csv") },
    });
    const queue = await createQueue(api, [existing]);
    await queue.stage([file("signs.csv", "different bytes")]);
    expect(queue.getState().items[0]).toMatchObject({ status: "ready", name: "signs (2)" });
    // Even if the operator renames the staged set to an existing name, the
    // commit path de-duplicates it again instead of overwriting.
    expect(queue.rename("item_1", "signs")).toBe(true);
    await queue.importReady();
    const state = queue.getState();
    expect(state.items[0]?.status).toBe("imported");
    expect(api.createInputs[0]?.name).toBe("signs (2)");
    expect(state.catalog.sets[0]).toEqual(existing);
    expect(state.catalog.sets).toHaveLength(2);
  });

  it("finds duplicate imports by SHA and reports a per-file name", async () => {
    const sha = "5".repeat(64);
    expect(
      findDuplicateImport([makeSet("set_1", "A", sha)], [makeImport("imp_other", "6".repeat(64))], sha),
    ).toEqual({ existingSetId: "set_1", existingSetName: "A", existingImportId: "imp_set_1" });
    expect(findDuplicateImport([], [makeImport("imp_only", sha)], sha)).toEqual({
      existingImportId: "imp_only",
    });
    expect(findDuplicateImport([], [], sha)).toBeNull();
  });

  it("keeps the controller class constructor available for typed wiring", () => {
    expect(typeof ImportQueueController).toBe("function");
  });
});
