import type {
  Session,
  VocabularyImport,
  VocabularyRow,
  VocabularySet,
  VocabularySetSelection,
} from "@nsl/contracts";

export const SELECTED_SET_STORAGE_KEY = "nsl.collect.vocabularySetId";

/** Average seconds a signer needs per repetition (matches session-math). */
const SECONDS_PER_ATTEMPT = 12;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function storageOrNull(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readSelectedSetId(storage: Pick<StorageLike, "getItem"> | null | undefined = storageOrNull()): string {
  try {
    return (storage?.getItem(SELECTED_SET_STORAGE_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

export function writeSelectedSetId(
  setId: string,
  storage: Pick<StorageLike, "setItem"> | null | undefined = storageOrNull(),
): void {
  try {
    if (setId) storage?.setItem(SELECTED_SET_STORAGE_KEY, setId);
  } catch {
    /* blocked storage: the in-memory selection still applies for this page */
  }
}

export type SelectedSetStatus = "ready" | "empty" | "loading" | "unavailable" | "archived" | "invalid";

export interface SelectedSetResolution {
  status: SelectedSetStatus;
  set: VocabularySet | null;
  valid: boolean;
  reason: string | null;
}

/**
 * Resolve the persisted selection without silently switching sets. Only an
 * empty preference can be auto-initialised by the caller; a stored id that is
 * archived, missing or invalid stays selected and blocks starting.
 */
export function resolveSelectedSet(
  sets: readonly VocabularySet[],
  selectedId: string,
  loading = false,
): SelectedSetResolution {
  if (!selectedId) {
    return { status: "empty", set: null, valid: false, reason: null };
  }
  const found = sets.find((entry) => entry.id === selectedId) ?? null;
  if (!found) {
    if (loading && sets.length === 0) {
      return { status: "loading", set: null, valid: false, reason: null };
    }
    return {
      status: "unavailable",
      set: null,
      valid: false,
      reason: "The selected vocabulary set is unavailable. Choose another set or manage vocabulary.",
    };
  }
  if (found.archivedAtMs) {
    return {
      status: "archived",
      set: found,
      valid: false,
      reason: `The selected vocabulary set “${found.name}” is archived. Choose another set or duplicate it in Vocabulary.`,
    };
  }
  if (!found.currentVersionId || found.selectedSignCount <= 0 || found.totalAttempts <= 0) {
    return {
      status: "invalid",
      set: found,
      valid: false,
      reason: `The selected vocabulary set “${found.name}” has no valid signs or attempts. Update it in Vocabulary.`,
    };
  }
  return { status: "ready", set: found, valid: true, reason: null };
}

export interface SetOption {
  id: string;
  label: string;
  archived: boolean;
  unavailable?: boolean;
}

function matchesSetQuery(set: VocabularySet, query: string): boolean {
  if (!query) return true;
  const haystack = `${set.name} ${set.sourceName} ${set.id} ${set.sha256}`.toLowerCase();
  return haystack.includes(query);
}

/** Searchable selector options; keeps the stored selection visible even when archived/missing. */
export function selectableSetOptions(
  sets: readonly VocabularySet[],
  selectedId: string,
  search: string,
  loading = false,
): SetOption[] {
  if (loading && sets.length === 0 && selectedId) {
    return [{ id: selectedId, label: "Loading selected set…", archived: false }];
  }
  const query = search.trim().toLowerCase();
  const options: SetOption[] = sets
    .filter((entry) => !entry.archivedAtMs && matchesSetQuery(entry, query))
    .map((entry) => ({ id: entry.id, label: entry.name, archived: false }));
  if (!selectedId || options.some((option) => option.id === selectedId)) return options;

  const selectedSet = sets.find((entry) => entry.id === selectedId);
  if (selectedSet) {
    options.unshift({
      id: selectedSet.id,
      label: selectedSet.archivedAtMs ? `${selectedSet.name} (archived)` : selectedSet.name,
      archived: Boolean(selectedSet.archivedAtMs),
    });
  } else {
    options.unshift({
      id: selectedId,
      label: "Selected set unavailable",
      archived: false,
      unavailable: true,
    });
  }
  return options;
}

export function estimatedMinutes(totalAttempts: number): number {
  const attempts = Number.isFinite(totalAttempts) ? Math.max(0, totalAttempts) : 0;
  if (attempts <= 0) return 0;
  return Math.max(1, Math.round((attempts * SECONDS_PER_ATTEMPT) / 60));
}

export function setPlanLine(set: VocabularySet): string {
  const signs =
    set.selectedSignCount === set.signCount
      ? `${set.selectedSignCount} sign${set.selectedSignCount === 1 ? "" : "s"}`
      : `${set.selectedSignCount} of ${set.signCount} signs`;
  const attempts = `${set.totalAttempts} attempt${set.totalAttempts === 1 ? "" : "s"}`;
  return `${signs} · ${attempts} · ~${estimatedMinutes(set.totalAttempts)} min`;
}

export function filterVocabularySets(
  sets: readonly VocabularySet[],
  search: string,
  includeArchived: boolean,
): VocabularySet[] {
  const query = search.trim().toLowerCase();
  return sets.filter(
    (entry) => (includeArchived || !entry.archivedAtMs) && matchesSetQuery(entry, query),
  );
}

export function findSetBySha(
  sets: readonly VocabularySet[],
  sha256: string,
): VocabularySet | undefined {
  return sets.find((entry) => entry.sha256 === sha256);
}

/** Historical provenance comes from the recorded origin or immutable import, never a mutable set name. */
export function sessionVocabularyOriginLabel(
  session: Pick<Session, "vocabularyOrigin" | "vocabularyImportId">,
  imports: readonly VocabularyImport[],
): string {
  const origin = session.vocabularyOrigin;
  if (origin) {
    if (origin.kind === "set") {
      const name = origin.vocabularySetName?.trim() || origin.vocabularySetId || "Vocabulary set";
      return origin.vocabularySetVersion ? `${name} v${origin.vocabularySetVersion}` : name;
    }
    if (origin.kind === "legacy") {
      const source =
        origin.vocabularySourceName?.trim() ||
        imports.find((entry) => entry.id === origin.vocabularyImportId)?.sourceName ||
        "Vocabulary import";
      return `${source} · legacy import`;
    }
    return "Vocabulary not recorded";
  }
  if (session.vocabularyImportId) {
    const source = imports.find((entry) => entry.id === session.vocabularyImportId)?.sourceName;
    return source ? `${source} · legacy import` : "Legacy vocabulary import";
  }
  return "Vocabulary not recorded";
}

export interface SignRowDraft {
  row: VocabularyRow;
  include: boolean;
  repetitions: string;
}

function validRepetition(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 20;
}

function parseRepetitionInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= 1 && value <= 20 ? value : null;
}

export function initializeSignDrafts(
  rows: readonly VocabularyRow[],
  selections: readonly VocabularySetSelection[],
): SignRowDraft[] {
  const byOrdinal = new Map(selections.map((selection) => [selection.ordinal, selection]));
  return rows.map((row) => {
    const selection = byOrdinal.get(row.ordinal);
    return {
      row,
      include: Boolean(selection),
      repetitions:
        selection && validRepetition(selection.repetitionOverride)
          ? String(selection.repetitionOverride)
          : "",
    };
  });
}

export function buildSetSelections(drafts: readonly SignRowDraft[]): VocabularySetSelection[] {
  const selections: VocabularySetSelection[] = [];
  for (const draft of drafts) {
    if (!draft.include) continue;
    const override = parseRepetitionInput(draft.repetitions);
    selections.push(
      override === null
        ? { ordinal: draft.row.ordinal }
        : { ordinal: draft.row.ordinal, repetitionOverride: override },
    );
  }
  return selections;
}

/** Repetition precedence: selection override, imported row override, set-version default. */
export function planAttempts(
  rows: readonly VocabularyRow[],
  selections: readonly VocabularySetSelection[],
  defaultRepetitions: number,
): number {
  const rowsByOrdinal = new Map(rows.map((row) => [row.ordinal, row]));
  const fallback = validRepetition(defaultRepetitions) ? defaultRepetitions : 1;
  return selections.reduce((total, selection) => {
    if (validRepetition(selection.repetitionOverride)) return total + selection.repetitionOverride;
    const row = rowsByOrdinal.get(selection.ordinal);
    if (row && validRepetition(row.repetitions)) return total + row.repetitions;
    return total + fallback;
  }, 0);
}

export function editorValidationError(
  defaultRepetitionsRaw: string,
  drafts: readonly SignRowDraft[],
): string | null {
  const defaultRepetitions = parseRepetitionInput(defaultRepetitionsRaw);
  if (defaultRepetitions === null) {
    return "Default repetitions must be a whole number from 1 to 20.";
  }
  const selected = drafts.filter((draft) => draft.include);
  if (selected.length === 0) return "Select at least one sign.";
  for (const draft of selected) {
    if (draft.repetitions.trim() === "") continue;
    if (parseRepetitionInput(draft.repetitions) === null) {
      return `Repetitions for ${draft.row.labelNe} must be a whole number from 1 to 20.`;
    }
  }
  return null;
}

export function setNameFromFile(filename: string): string {
  const cleaned = filename
    .trim()
    .replace(/\.(csv|xlsx)$/i, "")
    .trim();
  const name = (cleaned || "Vocabulary set").slice(0, 120);
  return name.trim() || "Vocabulary set";
}

export function uniqueSetName(base: string, existingNames: Iterable<string>): string {
  const normalizedBase = base.trim().slice(0, 120) || "Vocabulary set";
  const existing = new Set<string>();
  for (const name of existingNames) existing.add(name.trim().toLowerCase());
  if (!existing.has(normalizedBase.toLowerCase())) return normalizedBase;
  let counter = 2;
  while (true) {
    const suffix = ` (${counter})`;
    const prefix = normalizedBase.slice(0, 120 - suffix.length).trimEnd();
    const candidate = `${prefix}${suffix}`;
    if (!existing.has(candidate.toLowerCase())) return candidate;
    counter += 1;
  }
}

export interface CollectionStartRequestInput {
  clientRequestId: string;
  existingId?: string;
  participantName?: string;
  setVersionId: string;
}

/** Start payload pinned to the selected immutable set version with the unchanged operator attestation. */
export function buildCollectionStartRequest(input: CollectionStartRequestInput) {
  return {
    clientRequestId: input.clientRequestId,
    participantId: input.existingId,
    participantName: input.participantName,
    vocabularySetVersionId: input.setVersionId,
    // Consent lives on the external form; starting attests collection/retention only.
    permissions: {
      version: "external-v1",
      scopeTraining: true,
      scopeRetention: true,
      scopeSharing: false,
    },
  };
}
