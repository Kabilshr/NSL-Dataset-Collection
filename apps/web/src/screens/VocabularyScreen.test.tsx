import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  VocabularyImportDetail,
  VocabularyPreview,
  VocabularyRow,
  VocabularySet,
  VocabularySetDetail,
} from "@nsl/contracts";
import {
  UpdateImportPreview,
  VersionHistoryTable,
  VocabularyLibraryView,
  VocabularySetDetailView,
  VocabularyUnavailableView,
  type VocabularySetDetailViewProps,
} from "../vocabulary/views";
import { initializeSignDrafts } from "../lib/vocabulary";
import { editorActionAvailability, archiveBlockReason } from "../vocabulary/presentation";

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

const detail = (
  overrides: Partial<VocabularySet> = {},
  versions?: VocabularySetDetail["versions"],
): VocabularySetDetail => ({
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

function detailProps(
  overrides: Partial<VocabularySetDetailViewProps> = {},
): VocabularySetDetailViewProps {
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
    selectedForCollection: false,
    dirty: false,
    activeAction: null,
    error: null,
    notice: null,
    onBack: noop,
    onUse: noop,
    onDefaultRepetitionsChange: noop,
    onSignSearchChange: noop,
    onSignKindChange: noop,
    onDraftChange: noop,
    onSetVisibleInclude: noop,
    onSaveVersion: noop,
    onDiscard: noop,
    onOpenRename: noop,
    onOpenDuplicate: noop,
    onOpenUpdateImport: noop,
    onOpenVersionHistory: noop,
    onOpenDetails: noop,
    onArchive: noop,
    ...overrides,
  };
}

describe("Vocabulary library list", () => {
  it("renders name/signs/attempts/updated/menu columns, one In use marker and keyboard row targets", () => {
    const sets = [
      set(),
      set({ id: "set_2", name: "Kitchen signs", sourceName: "kitchen.xlsx", format: "xlsx", versionNo: 1 }),
      set({ id: "set_3", name: "Archived set", archivedAtMs: 10 }),
      set({
        id: "set_4",
        name: "nsl_test_vocabulary_fixed",
        sourceName: "nsl_test_vocabulary_fixed.csv",
      }),
      set({ id: "set_5", name: "संकेत सेट", sourceName: "explicit.csv" }),
    ];
    const html = renderToStaticMarkup(
      <VocabularyLibraryView
        sets={sets}
        search=""
        includeArchived={false}
        selectedForCollectionId="set_1"
        onSearch={noop}
        onIncludeArchived={noop}
        onClearSearch={noop}
        onOpen={noop}
        onUse={noop}
        onOpenAction={noop}
      />,
    );
    expect(html).toContain('aria-label="Search vocabulary sets"');
    expect(html).toContain("Everyday signs");
    expect(html).toContain("Kitchen signs");
    expect(html).toContain("2 of 3 signs");
    expect(html).toContain("5 attempts");
    expect(html).toContain("Updated");
    expect((html.match(/In use/g) ?? []).length).toBe(1);
    const inUseMarker = html.match(/<span class="vocab-in-use">.*?<\/span>/)?.[0] ?? "";
    expect(inUseMarker).toContain("<svg");
    expect(inUseMarker).toContain('aria-hidden="true"');
    expect(inUseMarker).toContain("In use");
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-label="Actions for Everyday signs"');
    // Technical metadata stays out of the default library page.
    expect(html).not.toContain("Source");
    expect(html).not.toContain("SHA-256");
    expect(html).not.toContain("v2");
    // Default stem names get a readable presentation fallback.
    expect(html).toContain("NSL Test Vocabulary Fixed");
    // Explicit names (including Unicode) are preserved.
    expect(html).toContain("संकेत सेट");
    expect(html).not.toContain("Archived set");

    const archived = renderToStaticMarkup(
      <VocabularyLibraryView
        sets={sets}
        search=""
        includeArchived
        selectedForCollectionId=""
        onSearch={noop}
        onIncludeArchived={noop}
        onClearSearch={noop}
        onOpen={noop}
        onUse={noop}
        onOpenAction={noop}
      />,
    );
    expect(archived).toContain("Archived set");
    expect(archived).toContain("Archived");
    expect(archived).not.toContain("In use");

    const empty = renderToStaticMarkup(
      <VocabularyLibraryView
        sets={[]}
        search=""
        includeArchived={false}
        selectedForCollectionId=""
        onSearch={noop}
        onIncludeArchived={noop}
        onClearSearch={noop}
        onOpen={noop}
        onUse={noop}
        onOpenAction={noop}
      />,
    );
    expect(empty).toContain(">No vocabulary sets yet<");
    expect(empty).not.toContain("Import a CSV or XLSX file");
  });

  it("shows a no-match state with Clear search", () => {
    const html = renderToStaticMarkup(
      <VocabularyLibraryView
        sets={[set()]}
        search="missing"
        includeArchived={false}
        selectedForCollectionId=""
        onSearch={noop}
        onIncludeArchived={noop}
        onClearSearch={noop}
        onOpen={noop}
        onUse={noop}
        onOpenAction={noop}
      />,
    );
    expect(html).toContain("No matching vocabulary sets");
    expect(html).toContain("Clear search");
    expect(html).not.toContain("No vocabulary sets yet");
  });

  it("shows an explicit unavailable state with a way back to the library", () => {
    const html = renderToStaticMarkup(<VocabularyUnavailableView onBack={noop} />);
    expect(html).toContain("Set unavailable");
    expect(html).toContain("Back to vocabulary");
    expect(html).not.toContain("restore");
    expect(html).not.toContain("delete");
  });
});

describe("Vocabulary set editor view", () => {
  it("renders a concise plan, sign search, select-all-visible, inherited/override reps and no raw ID column", () => {
    const html = renderToStaticMarkup(<VocabularySetDetailView {...detailProps()} />);
    expect(html).toContain("Everyday signs");
    expect(html).toContain("2 of 3 signs · 5 attempts · ~1 min");
    expect(html).toContain("Back to vocabulary");
    expect(html).toContain("Default repetitions");
    expect(html).toContain("Search signs");
    expect(html).toContain("All types");
    expect(html).toContain("Static");
    expect(html).toContain("Dynamic");
    expect(html).toContain("घर");
    expect(html).toContain("House");
    expect(html).toContain("स्कुल");
    expect(html).toContain('lang="ne"');
    // No raw ID or row-number columns by default.
    expect(html).not.toContain(">Sign ID<");
    expect(html).not.toContain(">#<");
    expect(html).toContain('title="S1 · static"');
    // Checkbox first, tri-state select-all copy says visible.
    expect(html).toContain('aria-label="Select all visible signs"');
    expect(html).toContain('aria-checked="mixed"');
    expect(html.indexOf('aria-label="Select all visible signs"')).toBeLessThan(
      html.indexOf("घर"),
    );
    // Current version override prefilled; inherited row marked; reset available.
    expect(html).toContain('value="3"');
    expect(html).toContain("Override");
    expect(html).toContain("Inherited");
    expect(html).toContain('aria-label="Reset repetitions for खाना to default"');
    expect(html).toContain("Use for collection");
    expect(html).not.toContain("Unsaved changes");
    expect(html).not.toContain("Save as new version");
    expect(html).not.toContain("Saving creates immutable version");
    expect(html).toMatch(/<h1[^>]*>Everyday signs<\/h1>/);
    expect(html).not.toContain("<h2");
    expect((html.match(/2 of 3 signs · 5 attempts · ~1 min/g) ?? []).length).toBe(1);
  });

  it("shows one text-and-icon In use marker in the editor header", () => {
    const html = renderToStaticMarkup(
      <VocabularySetDetailView {...detailProps({ selectedForCollection: true })} />,
    );
    expect((html.match(/In use/g) ?? []).length).toBe(1);
    const marker = html.match(/<span class="vocab-in-use">.*?<\/span>/)?.[0] ?? "";
    expect(marker).toContain("<svg");
    expect(marker).toContain('aria-hidden="true"');
    expect(marker).toContain("In use");
  });

  it("shows the type filter only when more than one type is present", () => {
    const allStatic: VocabularyRow[] = rows.map((row) => ({ ...row, kind: "static" }));
    const html = renderToStaticMarkup(
      <VocabularySetDetailView
        {...detailProps({
          importDetail: { ...importDetail, rows: allStatic },
          editor: {
            drafts: initializeSignDrafts(allStatic, detail().versions[1]!.selections),
            defaultRepetitions: "2",
            search: "",
            kind: "all",
          },
        })}
      />,
    );
    expect(html).not.toContain('aria-label="Filter signs by type"');
    expect(html).not.toContain("All types");
  });

  it("filters by Nepali/English/ID while keeping hidden selections and stating the visible scope", () => {
    const base = detailProps();
    const html = renderToStaticMarkup(
      <VocabularySetDetailView
        {...base}
        editor={{ ...base.editor, search: "घर", kind: "static" }}
      />,
    );
    expect(html).toContain("घर");
    expect(html).not.toContain("स्कुल");
    expect(html).toMatch(/(Select|Deselect) all visible signs/);
    expect(html).toContain("1 selected outside this filter");

    const byEnglish = renderToStaticMarkup(
      <VocabularySetDetailView
        {...base}
        editor={{ ...base.editor, search: "school", kind: "all" }}
      />,
    );
    expect(byEnglish).toContain("स्कुल");
    expect(byEnglish).not.toContain("घर");

    const byId = renderToStaticMarkup(
      <VocabularySetDetailView
        {...base}
        editor={{ ...base.editor, search: "S1", kind: "all" }}
      />,
    );
    expect(byId).toContain("घर");
    expect(byId).not.toContain("स्कुल");
  });

  it("shows the dirty bar only when dirty and prevents duplicate save while saving", () => {
    const dirtyHtml = renderToStaticMarkup(
      <VocabularySetDetailView {...detailProps({ dirty: true })} />,
    );
    expect(dirtyHtml).toContain("Unsaved changes");
    expect(dirtyHtml).toContain("Discard");
    expect(dirtyHtml).toContain("Save as new version");
    expect(dirtyHtml).toContain("Saving creates immutable version v3");

    const saving = renderToStaticMarkup(
      <VocabularySetDetailView {...detailProps({ dirty: true, activeAction: "save-version" })} />,
    );
    const saveButton = saving.match(/<button[^>]*>Save as new version<\/button>/)?.[0] ?? "";
    expect(saveButton).toContain("disabled");

    const invalid = renderToStaticMarkup(
      <VocabularySetDetailView
        {...detailProps({
          dirty: true,
          editor: {
            ...detailProps().editor,
            drafts: initializeSignDrafts(rows, []),
          },
        })}
      />,
    );
    expect(invalid).toContain("Select at least one sign.");
    const invalidSave = invalid.match(/<button[^>]*>Save as new version<\/button>/)?.[0] ?? "";
    expect(invalidSave).toContain("disabled");
  });

  it("disables mutations for archived sets while keeping rename and duplicate available", () => {
    const archivedDetail = detail({ archivedAtMs: 50 });
    const html = renderToStaticMarkup(
      <VocabularySetDetailView
        {...detailProps({ detail: archivedDetail, selectedForCollection: true })}
      />,
    );
    expect(html).toContain("Archived");
    const useButton = html.match(/<button[^>]*>Use for collection<\/button>/)?.[0] ?? "";
    expect(useButton).toContain("disabled");
    const defaultInput = html.match(/<input[^>]*aria-label="Default repetitions"[^>]*>/)?.[0] ?? "";
    expect(defaultInput).toContain("disabled");
    expect(html).toContain('aria-label="Set actions"');

    const availability = editorActionAvailability({
      archived: true,
      selectedForCollection: true,
      busy: false,
    });
    expect(availability.rename.disabled).toBe(false);
    expect(availability.duplicate.disabled).toBe(false);
    expect(availability.updateImport.disabled).toBe(true);
    expect(availability.archive.disabled).toBe(true);
    expect(availability.use.disabled).toBe(true);
  });

  it("blocks archiving the selected collection set with operator guidance", () => {
    const guidance = archiveBlockReason({ archived: false, selectedForCollection: true });
    expect(guidance).toContain("In use for collection");
    expect(guidance).toContain("Select another set");
    const availability = editorActionAvailability({
      archived: false,
      selectedForCollection: true,
      busy: false,
    });
    expect(availability.archive.disabled).toBe(true);
    expect(availability.archive.hint).toContain("In use for collection");
    expect(availability.rename.disabled).toBe(false);
    expect(availability.duplicate.disabled).toBe(false);
  });

  it("surfaces errors, notices and sign import failures", () => {
    const html = renderToStaticMarkup(
      <VocabularySetDetailView
        {...detailProps({
          error: "The set changed since it was loaded.",
          notice: "Saved as immutable version v2",
          importError: "Import rows unavailable",
        })}
      />,
    );
    expect(html).toContain("The set changed since it was loaded.");
    expect(html).toContain("Saved as immutable version v2");
    expect(html).toContain("Import rows unavailable");
  });
});

describe("Vocabulary dialog bodies", () => {
  it("renders update-import validation issues and version history immutability", () => {
    const preview: VocabularyPreview = {
      format: "csv",
      sha256: "c".repeat(64),
      rows: [],
      issues: [{ row: 4, field: "labelNe", message: "Nepali label is required", severity: "error" }],
      valid: false,
    };
    const previewHtml = renderToStaticMarkup(<UpdateImportPreview preview={preview} />);
    expect(previewHtml).toContain("Row 4");
    expect(previewHtml).toContain("Nepali label is required");

    const historyHtml = renderToStaticMarkup(
      <VersionHistoryTable versions={detail().versions} currentVersionId="ver_2" />,
    );
    expect(historyHtml).toContain("v1");
    expect(historyHtml).toContain("v2");
    expect(historyHtml).toContain("Current");
    expect(historyHtml).toContain("3/3 signs");
    expect(historyHtml).toContain("2/3 signs");
  });
});
