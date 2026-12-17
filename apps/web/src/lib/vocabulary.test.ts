import { describe, expect, it } from "bun:test";
import type { ParticipantCollectionHistory, Session, VocabularyImport, VocabularyRow, VocabularyRow as Row, VocabularySet } from "@nsl/contracts";
import {
  buildSetSelections,
  buildCollectionStartRequest,
  editorValidationError,
  estimatedMinutes,
  filterVocabularySets,
  findSetBySha,
  initializeSignDrafts,
  planAttempts,
  readSelectedSetId,
  resolveSelectedSet,
  selectableSetOptions,
  sessionVocabularyOriginLabel,
  setNameFromFile,
  setPlanLine,
  uniqueSetName,
  writeSelectedSetId,
} from "./vocabulary";

const set = (overrides: Partial<VocabularySet> = {}): VocabularySet => ({
  id: "set_1",
  name: "Everyday signs",
  createdAtMs: 1,
  updatedAtMs: 2,
  currentVersionId: "ver_1",
  versionNo: 1,
  sourceImportId: "imp_1",
  sourceName: "signs.csv",
  sha256: "a".repeat(64),
  format: "csv",
  signCount: 10,
  selectedSignCount: 8,
  defaultRepetitions: 2,
  totalAttempts: 18,
  ...overrides,
});

const row = (ordinal: number, overrides: Partial<VocabularyRow> = {}): VocabularyRow => ({
  ordinal,
  signId: `S${ordinal}`,
  labelNe: `शब्द ${ordinal}`,
  labelEn: `Word ${ordinal}`,
  kind: "static",
  ...overrides,
});

describe("selected vocabulary preference", () => {
  it("persists and reads the selected set id", () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
    };
    writeSelectedSetId("set_42", storage);
    expect(readSelectedSetId(storage)).toBe("set_42");
    expect(data.size).toBe(1);
  });

  it("treats blocked storage as an empty preference without throwing", () => {
    const blocked = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readSelectedSetId(blocked)).toBe("");
    expect(() => writeSelectedSetId("set_1", blocked)).not.toThrow();
    expect(readSelectedSetId(null)).toBe("");
  });
});

describe("collect set resolution", () => {
  it("resolves a usable active set", () => {
    const result = resolveSelectedSet([set()], "set_1");
    expect(result.status).toBe("ready");
    expect(result.valid).toBe(true);
    expect(result.set?.id).toBe("set_1");
    expect(result.reason).toBeNull();
  });

  it("distinguishes an empty first-run state from a stored unavailable id", () => {
    expect(resolveSelectedSet([set()], "").status).toBe("empty");
    const missing = resolveSelectedSet([set()], "set_missing");
    expect(missing.status).toBe("unavailable");
    expect(missing.valid).toBe(false);
    expect(missing.set).toBeNull();
    expect(missing.reason).toContain("unavailable");
  });

  it("never auto-switches a stored archived choice", () => {
    const archived = set({ id: "set_old", name: "Old set", archivedAtMs: 10 });
    const result = resolveSelectedSet([set(), archived], "set_old");
    expect(result.status).toBe("archived");
    expect(result.valid).toBe(false);
    expect(result.set?.id).toBe("set_old");
    expect(result.reason).toContain("archived");
  });

  it("rejects a set with no selected signs or attempts", () => {
    expect(resolveSelectedSet([set({ selectedSignCount: 0 })], "set_1").status).toBe("invalid");
    expect(resolveSelectedSet([set({ totalAttempts: 0 })], "set_1").status).toBe("invalid");
    expect(resolveSelectedSet([set({ currentVersionId: "" })], "set_1").status).toBe("invalid");
  });

  it("shows a loading state while a stored choice waits for the set list", () => {
    const result = resolveSelectedSet([], "set_1", true);
    expect(result.status).toBe("loading");
    expect(result.valid).toBe(false);
  });
});

describe("searchable set selection options", () => {
  it("filters active sets by name or source and includes the stored choice", () => {
    const active = set();
    const archived = set({ id: "set_old", name: "Archived set", archivedAtMs: 5, sourceName: "old.csv" });
    const other = set({ id: "set_2", name: "Kitchen signs", sourceName: "kitchen.xlsx" });
    expect(selectableSetOptions([active, archived, other], "set_1", "kitch").map((o) => o.id)).toEqual([
      "set_1",
      "set_2",
    ]);
    expect(selectableSetOptions([active, archived, other], "set_2", "kitch").map((o) => o.id)).toEqual([
      "set_2",
    ]);
    expect(selectableSetOptions([active, archived, other], "set_1", "")).toEqual([
      { id: "set_1", label: "Everyday signs", archived: false },
      { id: "set_2", label: "Kitchen signs", archived: false },
    ]);

    const archivedSelected = selectableSetOptions([active, archived], "set_old", "");
    expect(archivedSelected[0]).toEqual({ id: "set_old", label: "Archived set (archived)", archived: true });
    expect(archivedSelected.some((option) => option.id === "set_1")).toBe(true);

    const missingSelected = selectableSetOptions([active], "set_missing", "");
    expect(missingSelected[0]).toMatchObject({ id: "set_missing", unavailable: true });
  });
});

describe("set plan formatting", () => {
  it("uses actual total attempts for duration estimates", () => {
    expect(estimatedMinutes(0)).toBe(0);
    expect(estimatedMinutes(5)).toBe(1);
    expect(estimatedMinutes(10)).toBe(2);
    expect(estimatedMinutes(30)).toBe(6);
    expect(setPlanLine(set())).toBe("8 of 10 signs · 18 attempts · ~4 min");
    expect(setPlanLine(set({ selectedSignCount: 10 }))).toBe("10 signs · 18 attempts · ~4 min");
  });

  it("filters the library by name, source name or sha and optionally shows archived sets", () => {
    const sets = [
      set(),
      set({ id: "set_2", name: "Kitchen signs", sourceName: "kitchen.xlsx", sha256: "b".repeat(64) }),
      set({ id: "set_3", name: "Old signs", sourceName: "old.csv", archivedAtMs: 5 }),
    ];
    expect(filterVocabularySets(sets, "kitchen", false).map((entry) => entry.id)).toEqual(["set_2"]);
    expect(filterVocabularySets(sets, "", false).map((entry) => entry.id)).toEqual(["set_1", "set_2"]);
    expect(filterVocabularySets(sets, "", true).map((entry) => entry.id)).toEqual(["set_1", "set_2", "set_3"]);
    expect(filterVocabularySets(sets, "bbbb", true).map((entry) => entry.id)).toEqual(["set_2"]);
  });

  it("finds a set by immutable content hash", () => {
    const sets = [set(), set({ id: "set_2", sha256: "b".repeat(64) })];
    expect(findSetBySha(sets, "b".repeat(64))?.id).toBe("set_2");
    expect(findSetBySha(sets, "c".repeat(64))).toBeUndefined();
  });
});

describe("session vocabulary origin labels", () => {
  const imports: VocabularyImport[] = [
    {
      id: "imp_legacy",
      sourceName: "legacy-signs.csv",
      sha256: "d".repeat(64),
      format: "csv",
      rowCount: 4,
      createdAtMs: 55,
    },
  ];
  const session = (overrides: Partial<Session>): Session => ({
    id: "ses_1",
    participantId: "par_1",
    state: "completed",
    targetRepetitions: 2,
    createdAtMs: 1,
    lastSeq: 0,
    lastEventSeq: 0,
    ...overrides,
  });

  it("renders a pinned set origin snapshot", () => {
    expect(
      sessionVocabularyOriginLabel(
        session({
          vocabularyOrigin: {
            kind: "set",
            vocabularySetId: "set_1",
            vocabularySetName: "Everyday signs",
            vocabularySetVersion: 2,
            vocabularySetVersionId: "ver_2",
            snapshotLabelCount: 8,
          },
        }),
        imports,
      ),
    ).toBe("Everyday signs v2");
  });

  it("renders legacy provenance from the immutable import, never a mutable set name", () => {
    expect(
      sessionVocabularyOriginLabel(
        session({
          vocabularyOrigin: {
            kind: "legacy",
            vocabularyImportId: "imp_legacy",
            snapshotLabelCount: 4,
          },
        }),
        imports,
      ),
    ).toBe("legacy-signs.csv · legacy import");

    // Historical sessions without an origin record resolve their import id only.
    expect(sessionVocabularyOriginLabel(session({ vocabularyImportId: "imp_legacy" }), imports)).toBe(
      "legacy-signs.csv · legacy import",
    );
  });

  it("states when the vocabulary was not recorded", () => {
    expect(
      sessionVocabularyOriginLabel(session({ vocabularyOrigin: { kind: "missing", snapshotLabelCount: 0 } }), imports),
    ).toBe("Vocabulary not recorded");
    expect(sessionVocabularyOriginLabel(session({}), imports)).toBe("Vocabulary not recorded");
  });
});

describe("set editor drafts and immutable version requests", () => {
  const rows = [
    row(1),
    row(2, { repetitions: 4 }),
    row(3, { kind: "dynamic" }),
  ];

  it("initialises include flags and overrides from the current version selections", () => {
    const drafts = initializeSignDrafts(rows, [
      { ordinal: 1, repetitionOverride: 3 },
      { ordinal: 2 },
    ]);
    expect(drafts.map((draft) => [draft.row.ordinal, draft.include, draft.repetitions])).toEqual([
      [1, true, "3"],
      [2, true, ""],
      [3, false, ""],
    ]);
  });

  it("builds selections with only explicit repetition overrides", () => {
    const drafts = initializeSignDrafts(rows, [{ ordinal: 1 }]);
    drafts[0]!.repetitions = "3";
    drafts[1]!.include = true;
    expect(buildSetSelections(drafts)).toEqual([
      { ordinal: 1, repetitionOverride: 3 },
      { ordinal: 2 },
    ]);
  });

  it("computes attempts with override, imported row override, then set default precedence", () => {
    const selections = [
      { ordinal: 1, repetitionOverride: 3 },
      { ordinal: 2 },
      { ordinal: 3 },
    ];
    expect(planAttempts(rows, selections, 2)).toBe(3 + 4 + 2);
    expect(planAttempts(rows, [{ ordinal: 2 }], 5)).toBe(4);
    expect(planAttempts(rows, [{ ordinal: 1 }], 5)).toBe(5);
  });

  it("validates default repetitions, selected rows and per-sign overrides", () => {
    const drafts = initializeSignDrafts(rows, [{ ordinal: 1 }]);
    expect(editorValidationError("2", drafts)).toBeNull();
    expect(editorValidationError("0", drafts)).toContain("Default repetitions");
    expect(editorValidationError("21", drafts)).toContain("Default repetitions");
    expect(editorValidationError("2.5", drafts)).toContain("Default repetitions");
    drafts.forEach((draft) => {
      draft.include = false;
    });
    expect(editorValidationError("2", drafts)).toContain("Select at least one sign");
    drafts[0]!.include = true;
    drafts[0]!.repetitions = "21";
    expect(editorValidationError("2", drafts)).toContain("Repetitions for शब्द 1");
    drafts[0]!.repetitions = "3.5";
    expect(editorValidationError("2", drafts)).toContain("Repetitions for शब्द 1");
  });
});

describe("set naming from files", () => {
  it("builds the collection start request with the pinned set-version id and unchanged consent attestation", () => {
    const request = buildCollectionStartRequest({
      clientRequestId: "req-start-0001",
      participantName: "Synthetic Volunteer",
      existingId: undefined,
      setVersionId: "ver_current",
    });
    expect(request).toEqual({
      clientRequestId: "req-start-0001",
      participantId: undefined,
      participantName: "Synthetic Volunteer",
      vocabularySetVersionId: "ver_current",
      permissions: {
        version: "external-v1",
        scopeTraining: true,
        scopeRetention: true,
        scopeSharing: false,
      },
    });

    const returning = buildCollectionStartRequest({
      clientRequestId: "req-start-0002",
      existingId: "par_1",
      setVersionId: "ver_2",
    });
    expect(returning.participantId).toBe("par_1");
    expect(returning.participantName).toBeUndefined();
    expect(returning.vocabularySetVersionId).toBe("ver_2");
    expect(returning.permissions).toEqual(request.permissions);
  });

  it("derives a display name from the file name", () => {
    expect(setNameFromFile("basic_signs.csv")).toBe("basic_signs");
    expect(setNameFromFile("  Kitchen Signs.XLSX ")).toBe("Kitchen Signs");
    expect(setNameFromFile(".csv")).toBe("Vocabulary set");
    expect(setNameFromFile("")).toBe("Vocabulary set");
    expect(setNameFromFile(`${"x".repeat(200)}.csv`).length).toBe(120);
  });

  it("never reuses an existing name for same-filename different-content files", () => {
    expect(uniqueSetName("signs", [])).toBe("signs");
    expect(uniqueSetName("signs", ["Signs"])).toBe("signs (2)");
    expect(uniqueSetName("signs", ["signs", "signs (2)"])).toBe("signs (3)");
    expect(uniqueSetName("Signs (2)", ["Signs (2)"])).toBe("Signs (2) (2)");
    expect(uniqueSetName("signs", ["signs"]).length).toBeLessThanOrEqual(120);
  });
});

// Keep the imported history type referenced so contract shape drift is noticed.
const historyShape: ParticipantCollectionHistory = { sets: [], legacyImports: [] };
void historyShape;
