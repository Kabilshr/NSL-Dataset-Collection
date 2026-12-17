import { describe, expect, it } from "bun:test";
import type { VocabularyImportDetail, VocabularyRow, VocabularySetDetail } from "@nsl/contracts";
import { initializeSignDrafts } from "../lib/vocabulary";
import {
  archiveBlockReason,
  availableSignKinds,
  displaySetName,
  editorActionAvailability,
  editorIsDirty,
  editorPlanLine,
  filterSignDrafts,
  libraryRowActions,
  resetEditorToVersion,
  selectAllVisibleState,
  type SignEditorState,
} from "./presentation";

const rows: VocabularyRow[] = [
  { ordinal: 1, signId: "S1", labelNe: "घर", labelEn: "House", kind: "static" },
  { ordinal: 2, signId: "S2", labelNe: "खाना", labelEn: "Food", kind: "static", repetitions: 4 },
  { ordinal: 3, signId: "S3", labelNe: "स्कुल", labelEn: "School", kind: "dynamic" },
];

const importDetail: VocabularyImportDetail = {
  id: "imp_1",
  sourceName: "signs.csv",
  sha256: "a".repeat(64),
  format: "csv",
  rowCount: 3,
  createdAtMs: 1,
  rows,
};

const detail: VocabularySetDetail = {
  set: {
    id: "set_1",
    name: "signs",
    createdAtMs: 1,
    updatedAtMs: 2,
    currentVersionId: "ver_2",
    versionNo: 2,
    sourceImportId: "imp_1",
    sourceName: "signs.csv",
    sha256: "a".repeat(64),
    format: "csv",
    signCount: 3,
    selectedSignCount: 2,
    defaultRepetitions: 2,
    totalAttempts: 5,
  },
  versions: [
    {
      id: "ver_2",
      setId: "set_1",
      versionNo: 2,
      sourceImportId: "imp_1",
      sourceName: "signs.csv",
      sha256: "a".repeat(64),
      format: "csv",
      signCount: 3,
      selectedSignCount: 2,
      defaultRepetitions: 2,
      totalAttempts: 5,
      createdAtMs: 2,
      selections: [{ ordinal: 1 }, { ordinal: 2, repetitionOverride: 3 }],
    },
  ],
};

function editor(overrides: Partial<SignEditorState> = {}): SignEditorState {
  return {
    drafts: initializeSignDrafts(rows, detail.versions[0]!.selections),
    defaultRepetitions: "2",
    search: "",
    kind: "all",
    ...overrides,
  };
}

describe("vocabulary presentation helpers", () => {
  it("formats default filename stems as readable titles without mutating explicit names", () => {
    expect(
      displaySetName({
        name: "nsl_test_vocabulary_fixed",
        sourceName: "nsl_test_vocabulary_fixed.csv",
      }),
    ).toBe("NSL Test Vocabulary Fixed");
    expect(displaySetName({ name: "NSL_daily_signs", sourceName: "NSL_daily_signs.xlsx" })).toBe(
      "NSL Daily Signs",
    );
    expect(displaySetName({ name: "ISL_basic", sourceName: "ISL_basic.csv" })).toBe("ISL Basic");
    expect(displaySetName({ name: "signs", sourceName: "signs.csv" })).toBe("Signs");
    expect(displaySetName({ name: "संकेत सेट", sourceName: "signs.csv" })).toBe("संकेत सेट");
    expect(displaySetName({ name: "Kitchen signs", sourceName: "kitchen.xlsx" })).toBe(
      "Kitchen signs",
    );
    // Legacy/migrated explicit names and source filenames stay untouched.
    expect(
      displaySetName({ name: "legacy-signs.csv", sourceName: "legacy-signs.csv" }),
    ).toBe("legacy-signs.csv");
    const input = {
      name: "nsl_test_vocabulary_fixed",
      sourceName: "nsl_test_vocabulary_fixed.csv",
    };
    displaySetName(input);
    expect(input.name).toBe("nsl_test_vocabulary_fixed");
  });

  it("exposes complete library row actions with active and archived restrictions", () => {
    const activeInUse = libraryRowActions({ archived: false, inUse: true });
    expect(activeInUse.map((item) => item.label)).toEqual([
      "Open set",
      "Use for collection",
      "Rename",
      "Duplicate",
      "Update from file",
      "Version history",
      "Details",
      "Archive",
    ]);
    const use = activeInUse.find((item) => item.action === "use");
    expect(use?.disabled).toBe(true);
    expect(use?.hint).toContain("In use for collection");
    const archive = activeInUse.at(-1);
    expect(archive?.action).toBe("archive");
    expect(archive?.separated).toBe(true);
    expect(archive?.disabled).toBe(true);
    expect(archive?.danger).toBe(true);

    const available = libraryRowActions({ archived: false, inUse: false });
    expect(available.find((item) => item.action === "use")?.disabled).toBeFalsy();
    expect(available.find((item) => item.action === "archive")?.disabled).toBeFalsy();
    expect(available.find((item) => item.action === "update")?.label).toBe("Update from file");

    const archived = libraryRowActions({ archived: true, inUse: false });
    expect(archived.map((item) => item.label)).toEqual([
      "Open set",
      "Rename",
      "Duplicate",
      "Version history",
      "Details",
    ]);
    expect(archived.some((item) => ["use", "update", "archive"].includes(item.action))).toBe(false);
  });

  it("detects dirty edits and resets drafts to the immutable version baseline", () => {
    const clean = editor();
    expect(editorIsDirty(clean, detail, importDetail)).toBe(false);

    const changedReps = {
      ...clean,
      drafts: clean.drafts.map((draft) =>
        draft.row.ordinal === 1 ? { ...draft, repetitions: "5" } : draft,
      ),
    };
    expect(editorIsDirty(changedReps, detail, importDetail)).toBe(true);
    const reset = resetEditorToVersion(changedReps, detail, importDetail);
    expect(reset.drafts[0]!.repetitions).toBe("");
    expect(editorIsDirty(reset, detail, importDetail)).toBe(false);

    expect(
      editorIsDirty({ ...clean, defaultRepetitions: "3" }, detail, importDetail),
    ).toBe(true);
  });

  it("filters signs across Nepali, English and ID while retaining draft order", () => {
    const drafts = editor().drafts;
    expect(filterSignDrafts(drafts, "घर", "all").map((d) => d.row.signId)).toEqual(["S1"]);
    expect(filterSignDrafts(drafts, "school", "all").map((d) => d.row.signId)).toEqual(["S3"]);
    expect(filterSignDrafts(drafts, "S2", "all").map((d) => d.row.signId)).toEqual(["S2"]);
    expect(filterSignDrafts(drafts, "", "dynamic").map((d) => d.row.signId)).toEqual(["S3"]);
    expect(filterSignDrafts(drafts, "", "all").map((d) => d.row.signId)).toEqual([
      "S1",
      "S2",
      "S3",
    ]);
  });

  it("reports tri-state select-all for visible rows", () => {
    const drafts = editor().drafts;
    expect(selectAllVisibleState(drafts)).toBe("some");
    expect(selectAllVisibleState(drafts.map((d) => ({ ...d, include: true })))).toBe("all");
    expect(selectAllVisibleState(drafts.map((d) => ({ ...d, include: false })))).toBe("none");
    expect(selectAllVisibleState([])).toBe("none");
  });

  it("shows the type filter only when multiple kinds exist", () => {
    expect(availableSignKinds(rows)).toEqual(["static", "dynamic"]);
    expect(availableSignKinds(rows.map((row) => ({ ...row, kind: "static" })))).toEqual(["static"]);
  });

  it("builds the editor plan line with existing helpers", () => {
    expect(editorPlanLine(detail, editor())).toBe("2 of 3 signs · 5 attempts · ~1 min");
  });

  it("keeps rename/duplicate available for archived sets and blocks archiving the selected set", () => {
    expect(archiveBlockReason({ archived: false, selectedForCollection: true })).toContain(
      "In use for collection",
    );
    expect(archiveBlockReason({ archived: true, selectedForCollection: false })).not.toBeNull();
    expect(archiveBlockReason({ archived: false, selectedForCollection: false })).toBeNull();

    const archived = editorActionAvailability({
      archived: true,
      selectedForCollection: false,
      busy: false,
    });
    expect(archived.rename.disabled).toBe(false);
    expect(archived.duplicate.disabled).toBe(false);
    expect(archived.updateImport.disabled).toBe(true);
    expect(archived.archive.disabled).toBe(true);

    const selected = editorActionAvailability({
      archived: false,
      selectedForCollection: true,
      busy: false,
    });
    expect(selected.archive.disabled).toBe(true);
    expect(selected.archive.hint).toContain("In use for collection");
  });
});
