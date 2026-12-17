import { useEffect, useMemo, useRef } from "react";
import { Check } from "lucide-react";
import type {
  VocabularyImportDetail,
  VocabularyPreview,
  VocabularySet,
  VocabularySetDetail,
  VocabularySetVersion,
} from "@nsl/contracts";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { Checkbox } from "../components/ui/checkbox";
import { Table, TBody, TD, TH, THead, TR } from "../components/ui/table";
import { formatDateTime, shortSha } from "../lib/format";
import { editorValidationError, type SignRowDraft } from "../lib/vocabulary";
import {
  ActionMenu,
  type ActionMenuItem,
} from "./ActionMenu";
import {
  attemptsCountLabel,
  displaySetName,
  editorActionAvailability,
  editorPlanStats,
  filterSignDrafts,
  inheritedRepetitions,
  isRepetitionOverride,
  libraryRowActions,
  selectAllVisibleState,
  showTypeFilter,
  signsCountLabel,
  type SignEditorState,
  type VocabularyLibraryDialogAction,
} from "./presentation";

export type { SignEditorState } from "./presentation";

function InUseMarker() {
  return (
    <span className="vocab-in-use">
      <Check size={12} strokeWidth={2.5} aria-hidden="true" />
      In use
    </span>
  );
}

export interface VocabularyLibraryViewProps {
  sets: readonly VocabularySet[];
  search: string;
  includeArchived: boolean;
  selectedForCollectionId: string;
  onSearch(value: string): void;
  onIncludeArchived(value: boolean): void;
  onClearSearch(): void;
  onOpen(setId: string): void;
  onUse(setId: string): void;
  onOpenAction(setId: string, action: VocabularyLibraryDialogAction): void;
}

export function VocabularyLibraryView({
  sets,
  search,
  includeArchived,
  selectedForCollectionId,
  onSearch,
  onIncludeArchived,
  onClearSearch,
  onOpen,
  onUse,
  onOpenAction,
}: VocabularyLibraryViewProps) {
  const query = search.trim().toLowerCase();
  const visible = useMemo(
    () =>
      sets.filter((entry) => {
        if (!includeArchived && entry.archivedAtMs) return false;
        if (!query) return true;
        const haystack =
          `${entry.name} ${displaySetName(entry)} ${entry.sourceName} ${entry.id} ${entry.sha256}`.toLowerCase();
        return haystack.includes(query);
      }),
    [sets, includeArchived, query],
  );

  return (
    <section className="vocab-library stack" aria-label="Vocabulary sets">
      <div className="vocab-library-toolbar row wrap">
        <Input
          type="search"
          value={search}
          onChange={(event) => onSearch(event.target.value)}
          placeholder="Search sets"
          aria-label="Search vocabulary sets"
        />
        <label className="vocab-filter row">
          <Checkbox
            type="checkbox"
            checked={includeArchived}
            onChange={(event) => onIncludeArchived(event.target.checked)}
          />
          <span>Show archived</span>
        </label>
      </div>
      {visible.length === 0 ? (
        sets.length === 0 ? (
          <p className="empty">No vocabulary sets yet</p>
        ) : (
          <div className="empty vocab-no-match">
            <p>No matching vocabulary sets</p>
            <Button type="button" size="sm" onClick={onClearSearch}>
              Clear search
            </Button>
          </div>
        )
      ) : (
        <Table aria-label="Vocabulary sets" className="vocab-library-table">
          <THead>
            <TR>
              <TH>Name</TH>
              <TH>Signs</TH>
              <TH>Attempts</TH>
              <TH className="vocab-library-updated">Updated</TH>
              <TH className="vocab-library-actions" aria-label="Actions" />
            </TR>
          </THead>
          <TBody>
            {visible.map((entry) => {
              const archived = Boolean(entry.archivedAtMs);
              const inUse = selectedForCollectionId === entry.id;
              const name = displaySetName(entry);
              const actions: ActionMenuItem[] = libraryRowActions({ archived, inUse }).map(
                (spec) => ({
                  id: spec.id,
                  label: spec.label,
                  hint: spec.hint,
                  disabled: spec.disabled,
                  danger: spec.danger,
                  separated: spec.separated,
                  onSelect: () => {
                    if (spec.action === "open") onOpen(entry.id);
                    else if (spec.action === "use") onUse(entry.id);
                    else onOpenAction(entry.id, spec.action);
                  },
                }),
              );
              return (
                <TR
                  key={entry.id}
                  className={`vocab-set-row vocab-row-target${inUse ? " in-use" : ""}`}
                  tabIndex={0}
                  onClick={(event) => {
                    const target = event.target as HTMLElement | null;
                    if (target?.closest("button, a, input, select, [role=menu]")) return;
                    onOpen(entry.id);
                  }}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onOpen(entry.id);
                    }
                  }}
                >
                  <TD data-label="Name">
                    <span className="vocab-set-name">{name}</span>
                    {inUse ? <InUseMarker /> : null}
                    {archived ? <span className="vocab-archived">Archived</span> : null}
                  </TD>
                  <TD data-label="Signs">{signsCountLabel(entry.selectedSignCount, entry.signCount)}</TD>
                  <TD data-label="Attempts">{attemptsCountLabel(entry.totalAttempts)}</TD>
                  <TD data-label="Updated" className="vocab-library-updated">
                    {formatDateTime(entry.updatedAtMs)}
                  </TD>
                  <TD data-label="" className="vocab-library-actions">
                    <ActionMenu label={`Actions for ${name}`} items={actions} />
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

export function VocabularyUnavailableView({ onBack }: { onBack(): void }) {
  return (
    <section className="vocab-unavailable stack" aria-labelledby="vocab-unavailable-heading">
      <h2 id="vocab-unavailable-heading">Set unavailable</h2>
      <p className="hint">
        This vocabulary set could not be found or loaded. Check the link or return to the library.
      </p>
      <div>
        <Button type="button" size="sm" onClick={onBack}>
          Back to vocabulary
        </Button>
      </div>
    </section>
  );
}

function TriStateCheckbox({
  state,
  label,
  disabled,
  onChange,
}: {
  state: "all" | "some" | "none";
  label: string;
  disabled?: boolean;
  onChange(checked: boolean): void;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === "some";
  }, [state]);
  return (
    <Checkbox
      ref={ref}
      type="checkbox"
      checked={state === "all"}
      aria-checked={state === "some" ? "mixed" : state === "all"}
      data-state={state}
      disabled={disabled}
      onChange={(event) => onChange(event.target.checked)}
      aria-label={label}
      title={label}
    />
  );
}

export interface VocabularySetDetailViewProps {
  detail: VocabularySetDetail;
  importDetail: VocabularyImportDetail | null;
  importError: string | null;
  editor: SignEditorState;
  selectedForCollection: boolean;
  dirty: boolean;
  activeAction: string | null;
  error: string | null;
  notice: string | null;
  onBack(): void;
  onUse(): void;
  onDefaultRepetitionsChange(value: string): void;
  onSignSearchChange(value: string): void;
  onSignKindChange(kind: SignEditorState["kind"]): void;
  onDraftChange(
    ordinal: number,
    patch: Partial<Pick<SignRowDraft, "include" | "repetitions">>,
  ): void;
  onSetVisibleInclude(include: boolean): void;
  onSaveVersion(): void;
  onDiscard(): void;
  onOpenRename(): void;
  onOpenDuplicate(): void;
  onOpenUpdateImport(): void;
  onOpenVersionHistory(): void;
  onOpenDetails(): void;
  onArchive(): void;
}

export function VocabularySetDetailView({
  detail,
  importDetail,
  importError,
  editor,
  selectedForCollection,
  dirty,
  activeAction,
  error,
  notice,
  onBack,
  onUse,
  onDefaultRepetitionsChange,
  onSignSearchChange,
  onSignKindChange,
  onDraftChange,
  onSetVisibleInclude,
  onSaveVersion,
  onDiscard,
  onOpenRename,
  onOpenDuplicate,
  onOpenUpdateImport,
  onOpenVersionHistory,
  onOpenDetails,
  onArchive,
}: VocabularySetDetailViewProps) {
  const entry = detail.set;
  const archived = Boolean(entry.archivedAtMs);
  const busy = activeAction !== null;
  const rows = importDetail?.rows ?? [];
  const name = displaySetName(entry);
  const validationError = editorValidationError(editor.defaultRepetitions, editor.drafts);
  const plan = editorPlanStats(detail, editor);
  const showKindFilter = showTypeFilter(rows);
  const effectiveKind = showKindFilter ? editor.kind : "all";
  const visibleDrafts = useMemo(
    () => filterSignDrafts(editor.drafts, editor.search, effectiveKind),
    [editor.drafts, editor.search, effectiveKind],
  );
  const visibleState = selectAllVisibleState(visibleDrafts);
  const visibleSelected = visibleDrafts.filter((draft) => draft.include).length;
  const hiddenSelected = plan.selectedCount - visibleSelected;
  const availability = editorActionAvailability({
    archived,
    selectedForCollection,
    busy,
    dirty,
  });
  const actions: ActionMenuItem[] = [
    {
      id: "rename",
      label: "Rename",
      disabled: availability.rename.disabled,
      onSelect: onOpenRename,
    },
    {
      id: "duplicate",
      label: "Duplicate",
      disabled: availability.duplicate.disabled,
      onSelect: onOpenDuplicate,
    },
  ];
  if (!archived) {
    actions.push({
      id: "update-import",
      label: "Update from file",
      hint: availability.updateImport.hint,
      disabled: availability.updateImport.disabled,
      onSelect: onOpenUpdateImport,
    });
  }
  actions.push(
    {
      id: "version-history",
      label: "Version history",
      disabled: availability.versionHistory.disabled,
      onSelect: onOpenVersionHistory,
    },
    {
      id: "details",
      label: "Details",
      disabled: availability.details.disabled,
      onSelect: onOpenDetails,
    },
  );
  if (!archived) {
    actions.push({
      id: "archive",
      label: "Archive",
      hint: availability.archive.hint,
      disabled: availability.archive.disabled,
      danger: true,
      separated: true,
      onSelect: onArchive,
    });
  }
  const nextVersion = entry.versionNo + 1;

  return (
    <section className="vocab-editor stack" aria-label={`Configure ${name}`}>
      <div className="vocab-editor-head stack">
        <div className="row wrap">
          <Button type="button" variant="ghost" size="sm" onClick={onBack}>
            Back to vocabulary
          </Button>
        </div>
        <div className="vocab-editor-title row space-between wrap">
          <div className="stack vocab-editor-heading">
            <h1>
              {name}
              {archived ? <span className="vocab-archived">Archived</span> : null}
              {selectedForCollection ? <InUseMarker /> : null}
            </h1>
            <p className="hint">{plan.planLine}</p>
          </div>
          <div className="row wrap">
            <Button
              type="button"
              size="sm"
              onClick={onUse}
              disabled={availability.use.disabled}
              aria-pressed={selectedForCollection}
            >
              Use for collection
            </Button>
            <ActionMenu label="Set actions" items={actions} />
          </div>
        </div>
        {archived ? (
          <p className="hint vocab-archived-note">
            Archived sets remain available for history, rename and duplicate; they cannot be used
            for collection or receive new versions.
          </p>
        ) : null}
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

      <section className="vocab-signs stack" aria-label="Sign configuration">
        <div className="vocab-editor-toolbar row wrap">
          <label className="field vocab-default-reps">
            <span className="field-label">Default repetitions</span>
            <Input
              type="number"
              min={1}
              max={20}
              value={editor.defaultRepetitions}
              onChange={(event) => onDefaultRepetitionsChange(event.target.value)}
              disabled={archived || busy || !importDetail}
              className="vocab-reps-input"
              aria-label="Default repetitions"
            />
          </label>
          <Input
            type="search"
            placeholder="Search Nepali, English or ID"
            value={editor.search}
            onChange={(event) => onSignSearchChange(event.target.value)}
            aria-label="Search signs"
            className="vocab-sign-search"
          />
          {showKindFilter ? (
            <Select
              value={editor.kind}
              onChange={(event) =>
                onSignKindChange(event.target.value as SignEditorState["kind"])
              }
              aria-label="Filter signs by type"
            >
              <option value="all">All types</option>
              <option value="static">Static</option>
              <option value="dynamic">Dynamic</option>
            </Select>
          ) : null}
        </div>

        <p className="hint vocab-selection-summary" role="status" aria-live="polite">
          {plan.selectedCount} of {plan.totalCount} signs selected
          {hiddenSelected > 0
            ? ` · ${hiddenSelected} selected outside this filter`
            : ""}
        </p>

        {importError ? (
          <p className="hint vocab-error" role="alert">
            {importError}
          </p>
        ) : null}
        {!importDetail && !importError ? <p className="hint">Loading signs…</p> : null}
        {importDetail ? (
          <Table aria-label="Signs in this version" className="vocab-sign-table">
            <THead>
              <TR>
                <TH className="vocab-col-check">
                  <TriStateCheckbox
                    state={visibleState}
                    label={
                      visibleState === "all"
                        ? "Deselect all visible signs"
                        : "Select all visible signs"
                    }
                    disabled={archived || busy || visibleDrafts.length === 0}
                    onChange={onSetVisibleInclude}
                  />
                </TH>
                <TH>Sign</TH>
                <TH>Repetitions</TH>
              </TR>
            </THead>
            <TBody>
              {visibleDrafts.map((draft) => {
                const override = isRepetitionOverride(draft);
                const inherited = inheritedRepetitions(draft, editor.defaultRepetitions);
                return (
                  <TR key={draft.row.ordinal} className="vocab-sign-row">
                    <TD className="vocab-col-check">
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
                    <TD data-label="Sign">
                      <div
                        className="vocab-sign-label"
                        title={`${draft.row.signId}${draft.row.kind ? ` · ${draft.row.kind}` : ""}`}
                        aria-label={`${draft.row.labelNe}${draft.row.labelEn ? ` (${draft.row.labelEn})` : ""}, ${draft.row.signId}${draft.row.kind ? `, ${draft.row.kind}` : ""}`}
                      >
                        <span className="vocab-sign-ne" lang="ne">
                          {draft.row.labelNe}
                        </span>
                        {draft.row.labelEn ? (
                          <span className="vocab-sign-en">{draft.row.labelEn}</span>
                        ) : null}
                      </div>
                    </TD>
                    <TD data-label="Repetitions" className="vocab-reps-cell">
                      <Input
                        type="number"
                        min={1}
                        max={20}
                        value={draft.repetitions}
                        placeholder={inherited}
                        disabled={archived || busy}
                        onChange={(event) =>
                          onDraftChange(draft.row.ordinal, {
                            repetitions: event.target.value,
                          })
                        }
                        className="vocab-reps-input"
                        aria-label={`Repetitions for ${draft.row.labelNe}`}
                      />
                      {override ? (
                        <>
                          <span className="vocab-rep-state vocab-rep-override">Override</span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={archived || busy}
                            onClick={() => onDraftChange(draft.row.ordinal, { repetitions: "" })}
                            aria-label={`Reset repetitions for ${draft.row.labelNe} to default`}
                          >
                            Reset
                          </Button>
                        </>
                      ) : (
                        <span
                          className="vocab-rep-state hint"
                          title={
                            draft.row.repetitions
                              ? `Inherited from import row (${draft.row.repetitions})`
                              : `Inherited from default (${inherited})`
                          }
                        >
                          Inherited
                        </span>
                      )}
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        ) : null}

        {validationError ? (
          <p className="hint vocab-validation" role="alert">
            {validationError}
          </p>
        ) : null}

        {dirty ? (
          <div className="vocab-dirty-bar" role="region" aria-label="Unsaved changes">
            <div className="vocab-dirty-copy">
              <strong>Unsaved changes</strong>
              <span className="hint">Saving creates immutable version v{nextVersion}.</span>
            </div>
            <div className="row wrap">
              <Button type="button" size="sm" onClick={onDiscard} disabled={busy}>
                Discard
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                onClick={onSaveVersion}
                disabled={archived || busy || Boolean(validationError) || !importDetail}
              >
                Save as new version
              </Button>
            </div>
          </div>
        ) : null}
      </section>
    </section>
  );
}

export function UpdateImportPreview({ preview }: { preview: VocabularyPreview | null }) {
  if (!preview) return null;
  if (preview.valid) {
    return (
      <p className="hint" role="status">
        Preview valid · {preview.rows.length} rows · SHA-256{" "}
        <span className="mono">{shortSha(preview.sha256)}</span>
      </p>
    );
  }
  return (
    <ul className="vocab-issues" role="alert">
      {preview.issues.map((issue, index) => (
        <li key={`${issue.row}-${issue.field}-${index}`}>
          Row {issue.row} · {issue.field}: {issue.message}
        </li>
      ))}
    </ul>
  );
}

export function VersionHistoryTable({
  versions,
  currentVersionId,
}: {
  versions: readonly VocabularySetVersion[];
  currentVersionId: string;
}) {
  const ordered = [...versions].sort((a, b) => b.versionNo - a.versionNo);
  return (
    <Table aria-label="Immutable versions" className="vocab-version-table">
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
        {ordered.map((version) => {
          const current = version.id === currentVersionId;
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
  );
}
