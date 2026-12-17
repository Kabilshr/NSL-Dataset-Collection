import type {
  VocabularyImportDetail,
  VocabularySet,
  VocabularySetDetail,
} from "@nsl/contracts";
import {
  buildSetSelections,
  estimatedMinutes,
  initializeSignDrafts,
  planAttempts,
  setPlanLine,
  setNameFromFile,
  type SignRowDraft,
} from "../lib/vocabulary";

export type SignKind = "all" | "static" | "dynamic";

export interface SignEditorState {
  drafts: SignRowDraft[];
  defaultRepetitions: string;
  search: string;
  kind: SignKind;
}

const READABLE_ACRONYMS = new Set([
  "nsl",
  "isl",
  "asl",
  "bsl",
  "api",
  "csv",
  "xlsx",
  "id",
  "url",
  "pdf",
]);

function readableToken(token: string): string {
  if (!/[a-z]/i.test(token)) return token;
  if (token.length > 1 && token === token.toUpperCase()) return token;
  const lower = token.toLowerCase();
  if (READABLE_ACRONYMS.has(lower)) return lower.toUpperCase();
  if (token.length >= 2 && token.length <= 4 && !/[aeiouy]/i.test(token)) {
    return token.toUpperCase();
  }
  if (token !== lower) return token;
  return token.charAt(0).toUpperCase() + token.slice(1);
}

/**
 * Presentation fallback only: an auto-derived filename stem (e.g.
 * "nsl_test_vocabulary_fixed" from "nsl_test_vocabulary_fixed.csv") is shown
 * as a readable title ("NSL Test Vocabulary Fixed"). Explicit names, including
 * Unicode and legacy source-name labels, are shown unchanged and persistence
 * is never mutated by this helper.
 */
export function displaySetName(set: Pick<VocabularySet, "name" | "sourceName">): string {
  const stem = setNameFromFile(set.sourceName);
  if (!set.name || set.name !== stem) return set.name;
  const sourceStem = set.sourceName
    .trim()
    .replace(/\.(csv|xlsx)$/i, "")
    .trim();
  if (!sourceStem) return set.name;
  const readable = sourceStem
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map(readableToken)
    .join(" ")
    .slice(0, 120);
  return readable || set.name;
}

export type VocabularyLibraryDialogAction =
  | "rename"
  | "duplicate"
  | "update"
  | "history"
  | "details"
  | "archive";

export type VocabularyLibraryAction = "open" | "use" | VocabularyLibraryDialogAction;

export interface VocabularyLibraryActionItem {
  id: string;
  action: VocabularyLibraryAction;
  label: string;
  disabled?: boolean;
  hint?: string;
  danger?: boolean;
  separated?: boolean;
}

export function libraryRowActions(input: {
  archived: boolean;
  inUse: boolean;
}): VocabularyLibraryActionItem[] {
  const items: VocabularyLibraryActionItem[] = [
    { id: "open", action: "open", label: "Open set" },
  ];
  if (!input.archived) {
    items.push({
      id: "use",
      action: "use",
      label: "Use for collection",
      disabled: input.inUse,
      hint: input.inUse ? "In use for collection." : undefined,
    });
  }
  items.push(
    { id: "rename", action: "rename", label: "Rename" },
    { id: "duplicate", action: "duplicate", label: "Duplicate" },
  );
  if (!input.archived) {
    items.push({ id: "update-import", action: "update", label: "Update from file" });
  }
  items.push(
    { id: "version-history", action: "history", label: "Version history" },
    { id: "details", action: "details", label: "Details" },
  );
  if (!input.archived) {
    items.push({
      id: "archive",
      action: "archive",
      label: "Archive",
      danger: true,
      separated: true,
      disabled: input.inUse,
      hint: input.inUse
        ? archiveBlockReason({ archived: false, selectedForCollection: true }) ?? undefined
        : undefined,
    });
  }
  return items;
}

export function signsCountLabel(selected: number, total: number): string {
  const totalLabel = `${total} sign${total === 1 ? "" : "s"}`;
  if (selected === total) return totalLabel;
  return `${selected} of ${total} signs`;
}

export function attemptsCountLabel(total: number): string {
  return `${total} attempt${total === 1 ? "" : "s"}`;
}

export function availableSignKinds(
  rows: readonly { kind?: "static" | "dynamic" }[],
): Array<"static" | "dynamic"> {
  const present = new Set(rows.map((row) => row.kind).filter(Boolean));
  return (["static", "dynamic"] as const).filter((kind) => present.has(kind));
}

export function showTypeFilter(rows: readonly { kind?: "static" | "dynamic" }[]): boolean {
  return availableSignKinds(rows).length > 1;
}

/** Filter drafts for display without mutating selections or draft order. */
export function filterSignDrafts(
  drafts: readonly SignRowDraft[],
  search: string,
  kind: SignKind,
): SignRowDraft[] {
  const query = search.trim().toLowerCase();
  return drafts.filter(({ row }) => {
    if (kind !== "all" && (row.kind ?? "") !== kind) return false;
    if (!query) return true;
    return (
      row.labelNe.toLowerCase().includes(query) ||
      (row.labelEn ?? "").toLowerCase().includes(query) ||
      row.signId.toLowerCase().includes(query)
    );
  });
}

export function selectAllVisibleState(
  drafts: readonly Pick<SignRowDraft, "include">[],
): "all" | "some" | "none" {
  if (drafts.length === 0) return "none";
  const included = drafts.filter((draft) => draft.include).length;
  if (included === 0) return "none";
  if (included === drafts.length) return "all";
  return "some";
}

function validRepetitionNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 20
    ? value
    : null;
}

/** The repetition value a row inherits when no explicit draft override is set. */
export function inheritedRepetitions(draft: SignRowDraft, defaultRepetitionsRaw: string): string {
  const rowValue = validRepetitionNumber(draft.row.repetitions);
  if (rowValue !== null) return String(rowValue);
  const parsedDefault = Number(defaultRepetitionsRaw.trim());
  const defaultValue = validRepetitionNumber(parsedDefault);
  if (defaultValue !== null) return String(defaultValue);
  return "1";
}

export function isRepetitionOverride(draft: Pick<SignRowDraft, "repetitions">): boolean {
  return draft.repetitions.trim() !== "";
}

export function currentVersion(detail: VocabularySetDetail) {
  return detail.versions.find((version) => version.id === detail.set.currentVersionId) ?? null;
}

export function baselineDefaultRepetitions(detail: VocabularySetDetail): string {
  const version = currentVersion(detail);
  return String(version?.defaultRepetitions ?? detail.set.defaultRepetitions);
}

/**
 * Compare the editable drafts/default repetitions with the current immutable
 * version. Search/filter state never contributes to dirty state.
 */
export function editorIsDirty(
  editor: Pick<SignEditorState, "drafts" | "defaultRepetitions">,
  detail: VocabularySetDetail,
  importDetail: VocabularyImportDetail | null,
): boolean {
  const version = currentVersion(detail);
  const baselineDrafts = initializeSignDrafts(importDetail?.rows ?? [], version?.selections ?? []);
  const baselineDefault = baselineDefaultRepetitions(detail);
  if (editor.defaultRepetitions.trim() !== baselineDefault.trim()) return true;
  if (editor.drafts.length !== baselineDrafts.length) return true;
  for (let index = 0; index < editor.drafts.length; index += 1) {
    const current = editor.drafts[index]!;
    const baseline = baselineDrafts[index]!;
    if (current.row.ordinal !== baseline.row.ordinal) return true;
    if (current.include !== baseline.include) return true;
    if (current.repetitions.trim() !== baseline.repetitions.trim()) return true;
  }
  return false;
}

export function resetEditorToVersion(
  editor: SignEditorState,
  detail: VocabularySetDetail,
  importDetail: VocabularyImportDetail | null,
): SignEditorState {
  const version = currentVersion(detail);
  return {
    ...editor,
    drafts: importDetail
      ? initializeSignDrafts(importDetail.rows, version?.selections ?? [])
      : [],
    defaultRepetitions: baselineDefaultRepetitions(detail),
  };
}

export interface EditorPlanStats {
  selectedCount: number;
  totalCount: number;
  attempts: number;
  minutes: number;
  planLine: string;
}

export function editorPlanStats(
  detail: VocabularySetDetail,
  editor: Pick<SignEditorState, "drafts" | "defaultRepetitions">,
): EditorPlanStats {
  const selections = buildSetSelections(editor.drafts);
  const defaultNumber = Number(editor.defaultRepetitions) || detail.set.defaultRepetitions;
  const attempts = planAttempts(
    editor.drafts.map((draft) => draft.row),
    selections,
    defaultNumber,
  );
  const selectedCount = editor.drafts.filter((draft) => draft.include).length;
  const totalCount = editor.drafts.length;
  const minutes = estimatedMinutes(attempts);
  const planLine = setPlanLine({
    ...detail.set,
    selectedSignCount: selectedCount,
    totalAttempts: attempts,
  });
  return { selectedCount, totalCount, attempts, minutes, planLine };
}

export function editorPlanLine(
  detail: VocabularySetDetail,
  editor: Pick<SignEditorState, "drafts" | "defaultRepetitions">,
): string {
  return editorPlanStats(detail, editor).planLine;
}

export function archiveBlockReason(input: {
  archived: boolean;
  selectedForCollection: boolean;
}): string | null {
  if (input.archived) return "This set is already archived.";
  if (input.selectedForCollection) {
    return "In use for collection. Select another set first.";
  }
  return null;
}

export interface ActionAvailability {
  disabled: boolean;
  hint?: string;
}

export interface EditorActionAvailability {
  rename: ActionAvailability;
  duplicate: ActionAvailability;
  updateImport: ActionAvailability;
  versionHistory: ActionAvailability;
  details: ActionAvailability;
  archive: ActionAvailability;
  use: ActionAvailability;
}

export function editorActionAvailability(input: {
  archived: boolean;
  selectedForCollection: boolean;
  busy: boolean;
  dirty?: boolean;
}): EditorActionAvailability {
  const dirty = Boolean(input.dirty);
  const archiveHint = archiveBlockReason({
    archived: input.archived,
    selectedForCollection: input.selectedForCollection,
  });
  return {
    // Rename and Duplicate remain available for archived source sets.
    rename: { disabled: input.busy },
    duplicate: { disabled: input.busy },
    updateImport: {
      disabled: input.busy || input.archived || dirty,
      hint: input.archived
        ? "Archived sets cannot receive new versions."
        : dirty
          ? "Save or discard changes first."
          : undefined,
    },
    versionHistory: { disabled: false },
    details: { disabled: false },
    archive: {
      disabled: input.busy || input.archived || input.selectedForCollection || dirty,
      hint: archiveHint ?? (dirty ? "Save or discard changes first." : undefined),
    },
    use: {
      disabled: input.busy || input.archived || input.selectedForCollection,
      hint: input.selectedForCollection ? "In use for collection." : undefined,
    },
  };
}
