import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  Participant,
  ParticipantCollectionHistory,
  Session,
  VocabularyImportDetail,
  VocabularyIssue,
  VocabularyPreview,
  VocabularyRow,
  VocabularySet,
  VocabularySetDetail,
} from "@nsl/contracts";
import {
  ImportQueueView,
  VocabularyLibraryView,
  VocabularySetDetailView,
  type VocabularySetDetailViewProps,
} from "../vocabulary/views";
import type { ImportQueueItem } from "../vocabulary/import-queue";
import { initializeSignDrafts } from "../lib/vocabulary";

const noop = () => undefined;

const set = (overrides: Partial<VocabularySet> = {}): VocabularySet => ({
  id: "set_1",
  name: "Everyday signs",
  createdAtMs: 1_700_000_000_000,
  updatedAtMs: 1_700_000_100_000,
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
  ...overrides,
});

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
  createdAtMs: 1_700_000_000_000,
  rows,
};

const detail = (overrides: Partial<VocabularySet> = {}, versions?: VocabularySetDetail["versions"]): VocabularySetDetail => ({
  set: set(overrides),
  versions: versions ?? [
    {
      id: "ver_1",
      setId: "set_1",
      versionNo: 1,
      sourceImportId: "imp_1",
      sourceName: "signs.csv",
      sha256: "a".repeat(64),
      format: "csv",
      signCount: 3,
      selectedSignCount: 3,
      defaultRepetitions: 2,
      totalAttempts: 8,
      createdAtMs: 1_700_000_000_000,
      selections: [{ ordinal: 1 }, { ordinal: 2 }, { ordinal: 3 }],
    },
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
      createdAtMs: 1_700_000_100_000,
      selections: [{ ordinal: 1 }, { ordinal: 2, repetitionOverride: 3 }],
    },
  ],
});

function detailProps(overrides: Partial<VocabularySetDetailViewProps> = {}): VocabularySetDetailViewProps {
  const baseDetail = detail();
  return {
    detail: baseDetail,
    importDetail,
    importError: null,
    editor: {
      drafts: initializeSignDrafts(rows, baseDetail.versions[1]!.selections),
      defaultRepetitions: "2",
      search: "",
      kind: "all",
    },
    rename: baseDetail.set.name,
    duplicateName: "Everyday signs copy",
    duplicateVersionId: "ver_2",
    selectedForCollection: false,
    activeAction: null,
    error: null,
    notice: null,
    updateFile: null,
    updatePreview: null,
    updateError: null,
    onRenameChange: noop,
    onRename: noop,
    onUse: noop,
    onDuplicateNameChange: noop,
    onDuplicateVersionChange: noop,
    onDuplicate: noop,
    onArchive: noop,
    onDefaultRepetitionsChange: noop,
    onSignSearchChange: noop,
    onSignKindChange: noop,
    onDraftChange: noop,
    onSaveVersion: noop,
    onUpdateFile: noop,
    onUpdateImport: noop,
    ...overrides,
  };
}

describe("Vocabulary library list", () => {
  it("renders a compact searchable table with a quiet selected row and archived state", () => {
    const sets = [
      set(),
      set({ id: "set_2", name: "Kitchen signs", sourceName: "kitchen.xlsx", format: "xlsx", versionNo: 1 }),
      set({ id: "set_3", name: "Archived set", archivedAtMs: 10 }),
    ];
    const html = renderToStaticMarkup(
      <VocabularyLibraryView
        sets={sets}
        search=""
        includeArchived={false}
        selectedId="set_1"
        selectedForCollectionId="set_1"
        onSearch={noop}
        onIncludeArchived={noop}
        onOpen={noop}
        onUse={noop}
      />,
    );
    expect(html).toContain('aria-label="Search vocabulary sets"');
    expect(html).toContain("Everyday signs");
    expect(html).toContain("Kitchen signs");
    expect(html).toContain("2 of 3 signs");
    expect(html).toContain("5 attempts");
    expect(html).toContain("v2");
    expect(html).toContain("vocab-set-row selected");
    expect(html).not.toContain("Archived set");
    expect((html.match(/Use for collection/g) ?? []).length).toBe(2);

    const archived = renderToStaticMarkup(
      <VocabularyLibraryView
        sets={sets}
        search=""
        includeArchived
        selectedId={null}
        selectedForCollectionId=""
        onSearch={noop}
        onIncludeArchived={noop}
        onOpen={noop}
        onUse={noop}
      />,
    );
    expect(archived).toContain("Archived set");
    expect(archived).toContain("archived");
    // The archived set's Use action is disabled.
    const archivedRow = archived.split("<tr").find((row) => row.includes("Archived set")) ?? "";
    expect(archivedRow).toContain("disabled");

    const empty = renderToStaticMarkup(
      <VocabularyLibraryView
        sets={[]}
        search=""
        includeArchived={false}
        selectedId={null}
        selectedForCollectionId=""
        onSearch={noop}
        onIncludeArchived={noop}
        onOpen={noop}
        onUse={noop}
      />,
    );
    expect(empty).toContain("No vocabulary sets yet");
  });
});

describe("Import queue view", () => {
  const sha = "b".repeat(64);
  const issue: VocabularyIssue = { row: 2, field: "signId", message: "duplicate signId S1", severity: "error" };
  const preview: VocabularyPreview = {
    format: "csv",
    sha256: sha,
    rows: rows.slice(0, 1),
    issues: [issue],
    valid: false,
  };
  const item = (overrides: Partial<ImportQueueItem>): ImportQueueItem => ({
    id: "item_1",
    file: new File(["x"], "signs.csv", { type: "text/csv" }),
    fileName: "signs.csv",
    name: "signs",
    status: "pending",
    issues: [],
    ...overrides,
  });
  const items: ImportQueueItem[] = [
    item({ id: "item_1", fileName: "good.csv", name: "good", status: "imported", setId: "set_good", message: "Created set “good”" }),
    item({ id: "item_2", fileName: "bad.csv", status: "invalid", preview, issues: [issue] }),
    item({
      id: "item_3",
      fileName: "same-sha.csv",
      status: "needs-choice",
      duplicate: { existingSetId: "set_1", existingSetName: "Everyday signs", existingImportId: "imp_1" },
    }),
    item({ id: "item_4", fileName: "broken.xlsx", status: "error", error: "disk full" }),
  ];

  it("shows multiple-file input, drag/drop hint, per-file names, row issues and partial summary", () => {
    const html = renderToStaticMarkup(
      <ImportQueueView items={items} busy={false} onFiles={noop} onResolve={noop} />,
    );
    expect(html).toContain('type="file"');
    expect(html).toContain("multiple");
    expect(html).toContain("accept=\".csv,.xlsx");
    expect(html).toContain("Drop CSV or XLSX files here");
    expect(html).toContain("good.csv");
    expect(html).toContain("good");
    expect(html).toContain("bad.csv");
    expect(html).toContain("Row 2");
    expect(html).toContain("signId");
    expect(html).toContain("duplicate signId S1");
    expect(html).toContain("broken.xlsx");
    expect(html).toContain("disk full");
    expect(html).toContain("1 of 4 files succeeded · 1 imported · 1 invalid · 1 failed · 1 needs a choice");
    expect(html).toContain("Reuse existing set");
    expect(html).toContain("Create separate set");
    expect(html).toContain("Everyday signs");
    expect(html).toContain("SHA-256");
  });

  it("keeps resolved same-SHA decisions as a record while a later duplicate waits for choice", () => {
    const html = renderToStaticMarkup(
      <ImportQueueView
        items={[
          item({
            id: "item_1",
            fileName: "repeat.csv",
            status: "reused",
            hadChoice: true,
            setId: "set_1",
            name: "Signs set",
            message: "Reused existing set “Signs set”",
          }),
          item({
            id: "item_2",
            fileName: "repeat.csv",
            status: "needs-choice",
            hadChoice: true,
            duplicate: { existingSetId: "set_1", existingSetName: "Signs set", existingImportId: "imp_1" },
          }),
        ]}
        busy={false}
        onFiles={noop}
        onResolve={noop}
      />,
    );
    expect(
      (html.match(/role="group" aria-label="Choose how to import repeat\.csv"/g) ?? []).length,
    ).toBe(2);
    expect(html).toContain("Reused existing set “Signs set”");
    expect((html.match(/Create separate set/g) ?? []).length).toBe(1);
  });

  it("offers import-only duplicate choices when no set exists yet", () => {
    const html = renderToStaticMarkup(
      <ImportQueueView
        items={[
          item({
            id: "item_1",
            status: "needs-choice",
            duplicate: { existingImportId: "imp_only" },
          }),
        ]}
        busy={false}
        onFiles={noop}
        onResolve={noop}
      />,
    );
    expect(html).toContain("Reuse existing import");
    expect(html).toContain("Import separately");
  });
});

describe("Vocabulary set detail/config view", () => {
  it("renders provenance, rename/use/duplicate/update/archive actions, immutable versions and sign table", () => {
    const html = renderToStaticMarkup(<VocabularySetDetailView {...detailProps()} />);
    expect(html).toContain("Everyday signs");
    expect(html).toContain("signs.csv");
    expect(html).toContain("aaaaaaaaaaaa");
    expect(html).toContain("Rename");
    expect(html).toContain("Use for collection");
    expect(html).toContain("Duplicate");
    expect(html).toContain("Update import");
    expect(html).toContain("Archive");
    expect(html).toContain("Save as new version");
    expect(html).toContain("Version history");
    expect(html).toContain("v1");
    expect(html).toContain("v2");
    expect(html).toContain("Current");
    // Prior version selection counts remain visible as immutable history.
    expect(html).toContain("3/3 signs");
    expect(html).toContain("2/3 signs");
    // Default repetitions and existing sign table editing.
    expect(html).toContain("Default repetitions");
    expect(html).toContain("Search signs");
    expect(html).toContain("All types");
    expect(html).toContain("Static");
    expect(html).toContain("Dynamic");
    expect(html).toContain("घर");
    expect(html).toContain("House");
    expect(html).toContain("S3");
    expect(html).toContain("Include घर");
    expect(html).toContain('lang="ne"');
    // Current version override prefilled; unselected row unchecked.
    expect(html).toContain('value="3"');
    expect(html).toContain("Saving creates immutable version v3");
  });

  it("disables collection and version mutations for an archived set while keeping rename and duplicate", () => {
    const archivedDetail = detail({ archivedAtMs: 50 });
    const html = renderToStaticMarkup(
      <VocabularySetDetailView
        {...detailProps({
          detail: archivedDetail,
          updateFile: new File(["x"], "next.csv", { type: "text/csv" }),
        })}
      />,
    );
    expect(html).toContain("Archived");
    const sections = html.split(">");
    const useButton = html.match(/<button[^>]*>Use for collection<\/button>/)?.[0] ?? "";
    expect(useButton).toContain("disabled");
    const archiveButton = html.match(/<button[^>]*>Archive<\/button>/)?.[0] ?? "";
    expect(archiveButton).toContain("disabled");
    const updateButton = html.match(/<button[^>]*>Update import<\/button>/)?.[0] ?? "";
    expect(updateButton).toContain("disabled");
    const saveButton = html.match(/<button[^>]*>Save as new version<\/button>/)?.[0] ?? "";
    expect(saveButton).toContain("disabled");
    const renameButton = html.match(/<button[^>]*>Rename<\/button>/)?.[0] ?? "";
    expect(renameButton).not.toContain("disabled");
    const duplicateButton = html.match(/<button[^>]*>Duplicate<\/button>/)?.[0] ?? "";
    expect(duplicateButton).not.toContain("disabled");
    expect(sections.length).toBeGreaterThan(0);
  });

  it("shows editable rows filtered by search/type and blocks saving when no sign is selected", () => {
    const base = detailProps();
    const drafts = initializeSignDrafts(rows, []);
    const html = renderToStaticMarkup(
      <VocabularySetDetailView
        {...base}
        editor={{ ...base.editor, drafts, search: "घर", kind: "static" }}
      />,
    );
    expect(html).toContain("घर");
    expect(html).not.toContain("स्कुल");
    expect(html).toContain("Select at least one sign.");
    const saveButton = html.match(/<button[^>]*>Save as new version<\/button>/)?.[0] ?? "";
    expect(saveButton).toContain("disabled");
    expect(html).toContain("0/3 selected");
  });

  it("surfaces update-import validation row issues and notices", () => {
    const preview: VocabularyPreview = {
      format: "csv",
      sha256: "c".repeat(64),
      rows: [],
      issues: [{ row: 4, field: "labelNe", message: "Nepali label is required", severity: "error" }],
      valid: false,
    };
    const html = renderToStaticMarkup(
      <VocabularySetDetailView
        {...detailProps({
          updateFile: new File(["x"], "next.csv", { type: "text/csv" }),
          updatePreview: preview,
          updateError: "The file has validation errors; the set was not changed.",
          notice: "Saved as immutable version v2",
          error: "The set changed since it was loaded.",
        })}
      />,
    );
    expect(html).toContain("Row 4");
    expect(html).toContain("Nepali label is required");
    expect(html).toContain("The file has validation errors");
    expect(html).toContain("Saved as immutable version v2");
    expect(html).toContain("The set changed since it was loaded.");
  });
});

// Keep contract types referenced for shape drift.
const _unused: [Participant?, ParticipantCollectionHistory?, Session?] = [];
void _unused;
