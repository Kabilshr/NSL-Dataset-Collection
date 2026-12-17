import { useMemo, useRef, useState } from "react";
import type {
  VocabularyImportDetail,
  VocabularyPreview,
  VocabularySet,
  VocabularySetDetail,
} from "@nsl/contracts";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { Checkbox } from "../components/ui/checkbox";
import { Table, TBody, TD, TH, THead, TR } from "../components/ui/table";
import { formatDateTime, shortSha } from "../lib/format";
import {
  buildSetSelections,
  editorValidationError,
  estimatedMinutes,
  filterVocabularySets,
  initializeSignDrafts,
  planAttempts,
  setPlanLine,
  type SignRowDraft,
} from "../lib/vocabulary";
import {
  summarizeImportQueue,
  type ImportQueueItem,
} from "./import-queue";

const ACCEPT = ".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export interface VocabularyLibraryViewProps {
  sets: readonly VocabularySet[];
  search: string;
  includeArchived: boolean;
  selectedId: string | null;
  selectedForCollectionId: string;
  onSearch(value: string): void;
  onIncludeArchived(value: boolean): void;
  onOpen(setId: string): void;
  onUse(setId: string): void;
}

export function VocabularyLibraryView({
  sets,
  search,
  includeArchived,
  selectedId,
  selectedForCollectionId,
  onSearch,
  onIncludeArchived,
  onOpen,
  onUse,
}: VocabularyLibraryViewProps) {
  const visible = useMemo(
    () => filterVocabularySets(sets, search, includeArchived),
    [sets, search, includeArchived],
  );
  return (
    <section className="vocab-library stack" aria-labelledby="vocab-library-heading">
      <div className="row space-between wrap">
        <h2 id="vocab-library-heading">Vocabulary sets</h2>
        <div className="row wrap">
          <Input
            type="search"
            value={search}
            onChange={(event) => onSearch(event.target.value)}
            placeholder="Search sets or source files"
            aria-label="Search vocabulary sets"
          />
          <label className="row" style={{ gap: 6 }}>
            <Checkbox
              type="checkbox"
              checked={includeArchived}
              onChange={(event) => onIncludeArchived(event.target.checked)}
            />
            Show archived
          </label>
        </div>
      </div>
      {visible.length === 0 ? (
        <p className="empty">
          {sets.length === 0
            ? "No vocabulary sets yet. Import a CSV or XLSX file to create one."
            : "No sets match this search."}
        </p>
      ) : (
        <Table aria-label="Vocabulary sets">
          <THead>
            <TR>
              <TH>Set</TH>
              <TH className="vocab-library-source">Source</TH>
              <TH>Signs</TH>
              <TH>Attempts</TH>
              <TH>Version</TH>
              <TH className="vocab-library-updated">Updated</TH>
              <TH className="vocab-library-actions" aria-label="Actions" />
            </TR>
          </THead>
          <TBody>
            {visible.map((entry) => {
              const archived = Boolean(entry.archivedAtMs);
              const selected = selectedId === entry.id;
              const inUse = selectedForCollectionId === entry.id;
              return (
                <TR key={entry.id} className={`vocab-set-row${selected ? " selected" : ""}`}>
                  <TD>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="vocab-set-open"
                      onClick={() => onOpen(entry.id)}
                      aria-current={selected ? "true" : undefined}
                    >
                      {entry.name}
                    </Button>
                    {archived ? <span className="vocab-archived"> Archived</span> : null}
                    {inUse ? <span className="hint"> · selected for collection</span> : null}
                  </TD>
                   <TD className="vocab-library-source">{entry.sourceName}</TD>
                  <TD>
                    {entry.selectedSignCount === entry.signCount
                      ? `${entry.signCount} signs`
                      : `${entry.selectedSignCount} of ${entry.signCount} signs`}
                  </TD>
                  <TD>{entry.totalAttempts} attempts</TD>
                  <TD className="mono">v{entry.versionNo}</TD>
                   <TD className="vocab-library-updated">{formatDateTime(entry.updatedAtMs)}</TD>
                   <TD className="vocab-library-actions">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => onUse(entry.id)}
                      disabled={archived}
                      aria-pressed={inUse}
                    >
                      Use for collection
                    </Button>
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      )}
    </section>
  );
}

export interface ImportQueueViewProps {
  items: readonly ImportQueueItem[];
  busy: boolean;
  onFiles(files: File[]): void;
  onResolve(itemId: string, choice: "reuse" | "separate"): void;
}

export function ImportQueueView({ items, busy, onFiles, onResolve }: ImportQueueViewProps) {
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const summary = summarizeImportQueue(items);

  const takeFiles = (list: FileList | null | undefined) => {
    const files = Array.from(list ?? []);
    if (files.length > 0) onFiles(files);
  };

  return (
    <section className="vocab-import stack" aria-labelledby="vocab-import-heading">
      <div className="row space-between wrap">
        <h2 id="vocab-import-heading">Import vocabulary files</h2>
        <span className="hint">CSV or XLSX up to 8 MiB. Files are processed one at a time.</span>
      </div>
      <div
        className={`vocab-dropzone${dragging ? " dragging" : ""}`}
        role="region"
        aria-label="Drop vocabulary files"
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (busy) return;
          takeFiles(event.dataTransfer?.files);
        }}
      >
        <span>Drop CSV or XLSX files here or choose files</span>
        <Input
          ref={inputRef}
          type="file"
          multiple
          accept={ACCEPT}
          disabled={busy}
          aria-label="Vocabulary files"
          onChange={(event) => {
            const input = event.currentTarget;
            takeFiles(input.files);
            input.value = "";
          }}
        />
      </div>
      {items.length > 0 ? (
        <>
          <p
            className="vocab-import-summary"
            role="status"
            aria-live="polite"
            data-tone={
              summary.failed > 0 || summary.invalid > 0 || summary.needsChoice > 0
                ? "warn"
                : "good"
            }
          >
            {summary.text}
          </p>
          <ul className="vocab-queue" aria-label="Import queue">
            {items.map((item) => (
              <li key={item.id} className={`vocab-queue-item status-${item.status}`}>
                <div className="row space-between wrap">
                  <span>
                    <strong className="vocab-file-name">{item.fileName}</strong>
                    {item.status === "pending" ? <span className="hint"> · Waiting</span> : null}
                    {item.status === "previewing" ? <span className="hint"> · Checking file…</span> : null}
                    {item.status === "importing" ? <span className="hint"> · Importing…</span> : null}
                    {item.status === "imported" ? (
                      <span className="hint"> · {item.message ?? `Imported as “${item.name}”`}</span>
                    ) : null}
                    {item.status === "reused" ? (
                      <span className="hint"> · {item.message ?? `Reused “${item.name}”`}</span>
                    ) : null}
                    {item.status === "invalid" ? (
                      <span className="hint"> · Invalid file{item.message ? ` · ${item.message}` : ""}</span>
                    ) : null}
                    {item.status === "error" ? (
                      <span className="hint" style={{ color: "var(--bad)" }}>
                        {" "}
                        · {item.error ?? "Failed"}
                      </span>
                    ) : null}
                  </span>
                  {item.name && item.status !== "imported" && item.status !== "reused" ? (
                    <span className="hint">Set name: {item.name}</span>
                  ) : null}
                </div>
                {item.issues.length > 0 ? (
                  <ul className="vocab-issues" role={item.status === "invalid" ? "alert" : undefined}>
                    {item.issues.map((issue, index) => (
                      <li key={`${issue.row}-${issue.field}-${index}`}>
                        Row {issue.row} · {issue.field}: {issue.message}
                        {issue.severity === "warning" ? " (warning)" : ""}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {item.status === "needs-choice" ||
                (item.hadChoice && (item.status === "reused" || item.status === "imported")) ? (
                  <div className="vocab-choice stack" role="group" aria-label={`Choose how to import ${item.fileName}`}>
                    {item.status === "needs-choice" ? (
                      <>
                        <p className="hint">
                          {item.duplicate?.existingSetId ? (
                            <>
                              Same SHA-256{" "}
                              <span className="mono">
                                {shortSha(item.preview?.sha256)} ({item.preview?.sha256.slice(0, 12) ?? ""})
                              </span>{" "}
                              as existing set “{item.duplicate.existingSetName}”. Choose reuse or a separate set.
                            </>
                          ) : (
                            <>
                              Same SHA-256{" "}
                              <span className="mono">{shortSha(item.preview?.sha256)}</span> as an existing
                              import. Choose reuse or import separately.
                            </>
                          )}
                        </p>
                        <div className="row wrap">
                          <Button
                            type="button"
                            size="sm"
                            disabled={busy}
                            onClick={() => onResolve(item.id, "reuse")}
                          >
                            {item.duplicate?.existingSetId ? "Reuse existing set" : "Reuse existing import"}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            disabled={busy}
                            onClick={() => onResolve(item.id, "separate")}
                          >
                            {item.duplicate?.existingSetId ? "Create separate set" : "Import separately"}
                          </Button>
                        </div>
                      </>
                    ) : (
                      <p className="hint">
                        {item.status === "reused"
                          ? item.message ?? `Reused existing set “${item.name}”`
                          : item.message ?? `Created separate set “${item.name}”`}
                      </p>
                    )}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

export interface SignEditorState {
  drafts: SignRowDraft[];
  defaultRepetitions: string;
  search: string;
  kind: "all" | "static" | "dynamic";
}

export interface VocabularySetDetailViewProps {
  detail: VocabularySetDetail;
  importDetail: VocabularyImportDetail | null;
  importError: string | null;
  editor: SignEditorState;
  rename: string;
  duplicateName: string;
  duplicateVersionId: string;
  selectedForCollection: boolean;
  activeAction: string | null;
  error: string | null;
  notice: string | null;
  updateFile: File | null;
  updatePreview: VocabularyPreview | null;
  updateError: string | null;
  onRenameChange(value: string): void;
  onRename(): void;
  onUse(): void;
  onDuplicateNameChange(value: string): void;
  onDuplicateVersionChange(value: string): void;
  onDuplicate(): void;
  onArchive(): void;
  onDefaultRepetitionsChange(value: string): void;
  onSignSearchChange(value: string): void;
  onSignKindChange(value: "all" | "static" | "dynamic"): void;
  onDraftChange(ordinal: number, patch: Partial<Pick<SignRowDraft, "include" | "repetitions">>): void;
  onSaveVersion(): void;
  onUpdateFile(file: File | null): void;
  onUpdateImport(): void;
}

export function VocabularySetDetailView({
  detail,
  importDetail,
  importError,
  editor,
  rename,
  duplicateName,
  duplicateVersionId,
  selectedForCollection,
  activeAction,
  error,
  notice,
  updateFile,
  updatePreview,
  updateError,
  onRenameChange,
  onRename,
  onUse,
  onDuplicateNameChange,
  onDuplicateVersionChange,
  onDuplicate,
  onArchive,
  onDefaultRepetitionsChange,
  onSignSearchChange,
  onSignKindChange,
  onDraftChange,
  onSaveVersion,
  onUpdateFile,
  onUpdateImport,
}: VocabularySetDetailViewProps) {
  const entry = detail.set;
  const archived = Boolean(entry.archivedAtMs);
  const busy = activeAction !== null;
  const validationError = editorValidationError(editor.defaultRepetitions, editor.drafts);
  const selections = buildSetSelections(editor.drafts);
  const rows = importDetail?.rows ?? [];
  const defaultNumber = Number(editor.defaultRepetitions) || entry.defaultRepetitions;
  const attempts = planAttempts(rows, selections, defaultNumber);
  const selectedCount = editor.drafts.filter((draft) => draft.include).length;
  const query = editor.search.trim().toLowerCase();
  const visibleDrafts = editor.drafts.filter(({ row }) => {
    if (editor.kind !== "all" && (row.kind ?? "") !== editor.kind) return false;
    if (!query) return true;
    return (
      row.labelNe.toLowerCase().includes(query) ||
      (row.labelEn ?? "").toLowerCase().includes(query) ||
      row.signId.toLowerCase().includes(query)
    );
  });
  const versions = [...detail.versions].sort((a, b) => b.versionNo - a.versionNo);

  return (
    <section className="vocab-detail stack" aria-label={`Configure ${entry.name}`}>
      <div className="row space-between wrap">
        <div>
          <h2>
            {entry.name}
            {archived ? <span className="vocab-archived"> Archived</span> : null}
          </h2>
          <p className="hint">
            {entry.sourceName} · {entry.format.toUpperCase()} · SHA-256{" "}
            <span className="mono">{shortSha(entry.sha256)}</span> · {setPlanLine(entry)}
          </p>
        </div>
        <span className="hint mono">v{entry.versionNo}</span>
      </div>

      {error ? (
        <div className="banner banner-error" role="alert">
          <span>{error}</span>
        </div>
      ) : null}
      {notice ? (
        <p className="hint" role="status">
          {notice}
        </p>
      ) : null}

      <div className="vocab-controls">
        <div className="vocab-control">
          <label className="field" style={{ marginBottom: 0 }}>
            <span className="field-label">Set name</span>
            <Input
              type="text"
              value={rename}
              maxLength={120}
              onChange={(event) => onRenameChange(event.target.value)}
              aria-label="Set name"
            />
          </label>
          <Button
            type="button"
            size="sm"
            disabled={busy || rename.trim() === ""}
            onClick={onRename}
          >
            Rename
          </Button>
        </div>
        <div className="vocab-control">
          <span className="field-label">Collection</span>
          <div className="row wrap">
            <Button
              type="button"
              size="sm"
              variant="primary"
              onClick={onUse}
              disabled={archived || busy}
              aria-pressed={selectedForCollection}
            >
              Use for collection
            </Button>
            {selectedForCollection ? <span className="hint">Selected for collection</span> : null}
          </div>
        </div>
        <div className="vocab-control">
          <span className="field-label">Duplicate</span>
          <div className="row wrap">
            <Input
              type="text"
              value={duplicateName}
              maxLength={120}
              onChange={(event) => onDuplicateNameChange(event.target.value)}
              aria-label="New set name"
              placeholder="New set name"
            />
            <Select
              value={duplicateVersionId}
              onChange={(event) => onDuplicateVersionChange(event.target.value)}
              aria-label="Duplicate source version"
            >
              {versions.map((version) => (
                <option key={version.id} value={version.id}>
                  v{version.versionNo}
                  {version.id === entry.currentVersionId ? " (current)" : ""} ·{" "}
                  {version.selectedSignCount}/{version.signCount} signs
                </option>
              ))}
            </Select>
            <Button
              type="button"
              size="sm"
              disabled={busy || duplicateName.trim() === "" || duplicateVersionId === ""}
              onClick={onDuplicate}
            >
              Duplicate
            </Button>
          </div>
        </div>
        <div className="vocab-control">
          <span className="field-label">Lifecycle</span>
          <Button
            type="button"
            size="sm"
            variant="danger"
            disabled={archived || busy}
            onClick={onArchive}
          >
            Archive
          </Button>
        </div>
      </div>

      <section className="vocab-versions stack" aria-label="Version history">
        <h3>Version history</h3>
        <p className="hint">Versions are immutable snapshots; saving edits creates a new version.</p>
        <Table aria-label="Immutable versions">
          <THead>
            <TR>
              <TH>Version</TH>
              <TH>Source</TH>
              <TH>Signs</TH>
              <TH>Attempts</TH>
              <TH>Default reps</TH>
              <TH>Created</TH>
            </TR>
          </THead>
          <TBody>
            {versions.map((version) => {
              const current = version.id === entry.currentVersionId;
              return (
                <TR key={version.id} className={current ? "vocab-version-current" : undefined}>
                  <TD>
                    <span className="mono">v{version.versionNo}</span>
                    {current ? <span className="hint"> Current</span> : null}
                  </TD>
                  <TD>
                    {version.sourceName}
                    <span className="hint"> · {shortSha(version.sha256)}</span>
                  </TD>
                  <TD>
                    {version.selectedSignCount}/{version.signCount} signs
                  </TD>
                  <TD>{version.totalAttempts}</TD>
                  <TD>{version.defaultRepetitions}</TD>
                  <TD>{formatDateTime(version.createdAtMs)}</TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      </section>

      <section className="vocab-update-import" aria-label="Update import">
        <h3>Update import</h3>
        <div className="row wrap">
          <Input
            type="file"
            accept={ACCEPT}
            disabled={archived || busy}
            aria-label="Update import file"
            onChange={(event) => onUpdateFile(event.target.files?.[0] ?? null)}
          />
          <Button
            type="button"
            size="sm"
            disabled={archived || busy || !updateFile}
            onClick={onUpdateImport}
          >
            Update import
          </Button>
        </div>
        <p className="hint" style={{ marginTop: 6 }}>
          Imports a new file as a new immutable version of this set. Same sign IDs must keep the same
          labels.
        </p>
        {updatePreview ? (
          updatePreview.valid ? (
            <p className="hint">
              Preview valid · {updatePreview.rows.length} rows · SHA-256{" "}
              <span className="mono">{shortSha(updatePreview.sha256)}</span>
            </p>
          ) : (
            <ul className="vocab-issues" role="alert">
              {updatePreview.issues.map((issue, index) => (
                <li key={`${issue.row}-${issue.field}-${index}`}>
                  Row {issue.row} · {issue.field}: {issue.message}
                </li>
              ))}
            </ul>
          )
        ) : null}
        {updateError ? (
          <p className="hint" role="alert" style={{ color: "var(--bad)" }}>
            {updateError}
          </p>
        ) : null}
      </section>

      <section className="vocab-editor stack" aria-label="Sign configuration">
        <div className="row space-between wrap">
          <h3>Signs</h3>
          <div className="row wrap">
            <label className="field" style={{ marginBottom: 0 }}>
              <span className="field-label">Default repetitions</span>
              <Input
                type="number"
                min={1}
                max={20}
                value={editor.defaultRepetitions}
                onChange={(event) => onDefaultRepetitionsChange(event.target.value)}
                disabled={archived || busy}
                style={{ width: 90 }}
                aria-label="Default repetitions"
              />
            </label>
            <Input
              type="search"
              placeholder="Search label or ID"
              value={editor.search}
              onChange={(event) => onSignSearchChange(event.target.value)}
              aria-label="Search signs"
            />
            <Select
              value={editor.kind}
              onChange={(event) => onSignKindChange(event.target.value as SignEditorState["kind"])}
              aria-label="Filter signs by type"
            >
              <option value="all">All types</option>
              <option value="static">Static</option>
              <option value="dynamic">Dynamic</option>
            </Select>
          </div>
        </div>
        <p className="hint">
          {selectedCount}/{editor.drafts.length} selected · {attempts} attempts · ~
          {estimatedMinutes(attempts)} min
        </p>
        {importError ? (
          <p className="hint" role="alert" style={{ color: "var(--bad)" }}>
            {importError}
          </p>
        ) : null}
        {!importDetail ? (
          <p className="hint">Loading signs…</p>
        ) : (
          <Table aria-label="Signs in this version">
            <THead>
              <TR>
                <TH>#</TH>
                <TH>Sign ID</TH>
                <TH>Nepali</TH>
                <TH>English</TH>
                <TH>Type</TH>
                <TH>Reps</TH>
                <TH>Include</TH>
              </TR>
            </THead>
            <TBody>
              {visibleDrafts.map((draft) => (
                <TR key={draft.row.ordinal}>
                  <TD className="mono">{draft.row.ordinal}</TD>
                  <TD className="mono">{draft.row.signId}</TD>
                  <TD lang="ne">{draft.row.labelNe}</TD>
                  <TD>{draft.row.labelEn || "—"}</TD>
                  <TD>{draft.row.kind || "—"}</TD>
                  <TD style={{ width: 96 }}>
                    <Input
                      type="number"
                      min={1}
                      max={20}
                      value={draft.repetitions}
                      placeholder={draft.row.repetitions ? String(draft.row.repetitions) : "default"}
                      disabled={archived || busy}
                      onChange={(event) =>
                        onDraftChange(draft.row.ordinal, { repetitions: event.target.value })
                      }
                      aria-label={`Repetitions for ${draft.row.labelNe}`}
                    />
                  </TD>
                  <TD>
                    <Checkbox
                      type="checkbox"
                      checked={draft.include}
                      disabled={archived || busy}
                      onChange={(event) =>
                        onDraftChange(draft.row.ordinal, { include: event.target.checked })
                      }
                      aria-label={`Include ${draft.row.labelNe}`}
                    />
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
        {validationError ? (
          <p className="hint" role="alert" style={{ color: "var(--bad)" }}>
            {validationError}
          </p>
        ) : null}
        <div className="row space-between wrap">
          <p className="hint">Saving creates immutable version v{entry.versionNo + 1}.</p>
          <Button
            type="button"
            variant="primary"
            onClick={onSaveVersion}
            disabled={archived || busy || Boolean(validationError) || !importDetail}
          >
            Save as new version
          </Button>
        </div>
      </section>
    </section>
  );
}

// Re-export helper for consumers that initialise a draft from a loaded version.
export { initializeSignDrafts };
