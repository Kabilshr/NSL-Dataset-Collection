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
  it("previews and imports multiple valid files sequentially with bounded concurrency", async () => {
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
    await queue.enqueue(files);

    expect(api.calls).toEqual([
      "preview:a.csv",
      "import:a.csv",
      "create:a",
      "preview:b.xlsx",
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
    const state = queue.getState();
    expect(state.items.map((item) => item.status)).toEqual(["imported", "imported"]);
    expect(state.items.map((item) => item.name)).toEqual(["a", "b"]);
    expect(state.items.every((item) => item.setId?.startsWith("set_"))).toBe(true);
    expect(state.catalog.sets.map((entry) => entry.name)).toEqual(["a", "b"]);
    expect(summarizeImportQueue(state.items).text).toBe("2 of 2 files succeeded · 2 imported");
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
    await queue.enqueue([file("bad.csv"), file("good.csv")]);
    const items = queue.getState().items;
    expect(items[0]).toMatchObject({ fileName: "bad.csv", status: "invalid" });
    expect(items[0]?.issues).toHaveLength(2);
    expect(items[0]?.issues[0]).toMatchObject({ row: 2, field: "signId", severity: "error" });
    expect(items[1]).toMatchObject({ fileName: "good.csv", status: "imported" });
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

  it("continues after a preview or import error", async () => {
    const api = fakeApi({
      previewError: { "boom.csv": "cannot parse workbook" },
      previews: { "next.csv": preview("e".repeat(64), 1) },
      importError: { "next.csv": "disk full" },
    });
    const queue = await createQueue(api);
    await queue.enqueue([file("boom.csv"), file("next.csv")]);
    const items = queue.getState().items;
    expect(items[0]).toMatchObject({ status: "error", error: "cannot parse workbook" });
    expect(items[1]).toMatchObject({ status: "error", error: "disk full" });
    expect(summarizeImportQueue(items).text).toBe("0 of 2 files succeeded · 2 failed");
  });

  it("requires an explicit choice for same-SHA content and can reuse the existing set", async () => {
    const sha = "1".repeat(64);
    const existing = makeSet("set_existing", "Signs set", sha);
    const api = fakeApi({ previews: { "again.csv": preview(sha, 2) } });
    const queue = await createQueue(api, [existing]);
    await queue.enqueue([file("again.csv")]);
    let item = queue.getState().items[0]!;
    expect(item.status).toBe("needs-choice");
    expect(item.hadChoice).toBe(true);
    expect(item.duplicate).toMatchObject({
      existingSetId: "set_existing",
      existingSetName: "Signs set",
      existingImportId: "imp_set_existing",
    });
    expect(api.calls).toEqual(["preview:again.csv"]);

    await queue.resolve("item_1", "reuse");
    item = queue.getState().items[0]!;
    expect(item.status).toBe("reused");
    expect(item.setId).toBe("set_existing");
    expect(item.message).toContain("Signs set");
    expect(api.calls).toEqual(["preview:again.csv"]);
    expect(summarizeImportQueue(queue.getState().items).text).toBe(
      "1 of 1 file succeeded · 1 reused",
    );
  });

  it("creates a separate independent set from the immutable import on explicit same-SHA choice", async () => {
    const sha = "2".repeat(64);
    const existing = makeSet("set_existing", "Signs set", sha);
    const api = fakeApi({ previews: { "signs.csv": preview(sha, 1) } });
    const queue = await createQueue(api, [existing]);
    await queue.enqueue([file("signs.csv")]);
    expect(queue.getState().items[0]?.status).toBe("needs-choice");

    await queue.resolve("item_1", "separate");
    const state = queue.getState();
    expect(state.items[0]?.status).toBe("imported");
    expect(state.items[0]?.setId).toBe("set_1");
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

  it("treats same-SHA files within one batch as an explicit choice after the first import", async () => {
    const sha = "3".repeat(64);
    const api = fakeApi({
      previews: {
        "one.csv": preview(sha, 1),
        "two.csv": preview(sha, 1),
      },
      imports: { "one.csv": makeImport("imp_one", sha, "one.csv") },
    });
    const queue = await createQueue(api);
    await queue.enqueue([file("one.csv"), file("two.csv")]);
    const items = queue.getState().items;
    expect(items[0]?.status).toBe("imported");
    expect(items[1]?.status).toBe("needs-choice");
    expect(items[1]?.duplicate?.existingSetId).toBe(items[0]?.setId);
    expect(api.calls).toEqual(["preview:one.csv", "import:one.csv", "create:one", "preview:two.csv"]);
  });

  it("asks before reusing an import that has no set yet", async () => {
    const sha = "4".repeat(64);
    const api = fakeApi({
      previews: { "import-only.csv": preview(sha, 2) },
      imports: { "import-only.csv": makeImport("imp_new", sha, "import-only.csv") },
    });
    const queue = await createQueue(api, [], [makeImport("imp_existing", sha, "old.csv")]);
    await queue.enqueue([file("import-only.csv")]);
    expect(queue.getState().items[0]?.status).toBe("needs-choice");
    expect(queue.getState().items[0]?.duplicate).toMatchObject({ existingImportId: "imp_existing" });
    await queue.resolve("item_1", "reuse");
    expect(api.calls).toEqual(["preview:import-only.csv", "create:import-only"]);
    expect(api.createInputs[0]?.sourceImportId).toBe("imp_existing");

    const api2 = fakeApi({
      previews: { "import-only.csv": preview(sha, 2) },
      imports: { "import-only.csv": makeImport("imp_new", sha, "import-only.csv") },
    });
    const queue2 = await createQueue(api2, [], [makeImport("imp_existing", sha, "old.csv")]);
    await queue2.enqueue([file("import-only.csv")]);
    await queue2.resolve("item_1", "separate");
    expect(api2.calls).toEqual([
      "preview:import-only.csv",
      "import:import-only.csv",
      "create:import-only",
    ]);
    expect(api2.createInputs[0]?.sourceImportId).toBe("imp_new");
  });

  it("never overwrites a same-filename set when content differs", async () => {
    const existing = makeSet("set_old", "signs", "9".repeat(64));
    const api = fakeApi({
      previews: { "signs.csv": preview("8".repeat(64), 1) },
      imports: { "signs.csv": makeImport("imp_newer", "8".repeat(64), "signs.csv") },
    });
    const queue = await createQueue(api, [existing]);
    await queue.enqueue([file("signs.csv", "different bytes")]);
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
