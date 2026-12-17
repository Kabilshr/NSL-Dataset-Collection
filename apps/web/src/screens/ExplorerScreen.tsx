import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { VocabularySet } from "@nsl/contracts";
import type {
  ExplorerAssetStatus,
  ExplorerCategory,
  ExplorerFolder,
  ExplorerGroup,
  ExplorerQuery,
  ExplorerSort,
} from "../api/explorer";
import { errorMessage, subscribeEvents } from "../api/client";
import { Banner } from "../components/Banner";
import { useApp } from "../state/AppProvider";
import { formatBytes, formatDateTime, formatDuration, formatTimestamp, shortSha } from "../lib/format";
import {
  CATEGORY_OPTIONS,
  GROUP_OPTIONS,
  clearUnsupportedFilters,
  clearedFilterPatch,
  explorerHash,
  explorerQueryKey,
  filterKeysForCategory,
  hasActiveFilters,
  isPreviewable,
  isVideoItem,
  mergeExplorerExportPage,
  normalizeExplorerExportFiles,
  normalizeExplorerPage,
  parseExplorerHash,
  sameExplorerQuery,
  sortOptionsForCategory,
  visibleColumns,
  readExplorerLayout,
  writeExplorerLayout,
  type ExplorerColumn,
  type ExplorerExportSnapshot,
  type ExplorerFilterPatch,
  type ExplorerItem,
  type ExplorerLayout,
  type ExplorerPageView,
} from "../explorer/model";
import { useThumbnailLoader } from "../explorer/useThumbnail";
import { isThumbnailRecoveryEvent, requestThumbnailRecovery } from "../explorer/thumbnails";
import { NEGATIVE_CLASS_LABELS, NEGATIVE_CLASS_ORDER, SAMPLE_STATE_LABELS, SAMPLE_STATE_ORDER } from "../lib/labels";
import { Button, buttonClass } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Checkbox } from "../components/ui/checkbox";
import { Select } from "../components/ui/select";
import { Breadcrumb } from "../components/ui/breadcrumb";
import { Table, TBody, TD, TH, THead, TR } from "../components/ui/table";

const COLUMN_HEADERS: Record<ExplorerColumn, string> = {
  participant: "Participant",
  sign: "Sign",
  kind: "Kind",
  session: "Session",
  duration: "Duration",
  version: "Version",
  video: "Video",
  landmarks: "Landmarks",
  size: "Size",
  samples: "Samples",
  excluded: "Excluded",
  free: "Free",
  created: "Created",
  status: "Status",
};

const CATEGORY_LABELS = new Map(CATEGORY_OPTIONS.map((option) => [option.value, option.label]));

const ASSET_STATUS_OPTIONS: ReadonlyArray<{ value: ExplorerAssetStatus; label: string }> = [
  { value: "current", label: "Current" },
  { value: "present", label: "Any version" },
  { value: "stale", label: "Stale" },
  { value: "missing", label: "Missing" },
];

const PROCESSING_STATE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "not_processed", label: "Not processed" },
  { value: "queued", label: "Queued" },
  { value: "processing", label: "Processing" },
  { value: "ready", label: "Ready" },
  { value: "outdated", label: "Outdated" },
  { value: "failed", label: "Failed" },
];

export interface ExplorerViewProps {
  query: ExplorerQuery;
  page: ExplorerPageView | null;
  loading: boolean;
  error: string | null;
  selectedId: string | null;
  layout: ExplorerLayout;
  onSelect: (id: string | null) => void;
  onLayout: (layout: ExplorerLayout) => void;
  onCategory: (category: ExplorerCategory) => void;
  onGroup: (group: ExplorerGroup) => void;
  onSearch: (q: string) => void;
  onSort: (sort: ExplorerSort | "") => void;
  onFilter: (patch: ExplorerFilterPatch) => void;
  onOpenFolder: (folder: ExplorerFolder) => void;
  onClearFolder: () => void;
  onPage: (offset: number) => void;
  onRetry: () => void;
  exportFiles: ExplorerExportSnapshot | null;
  exportFilesLoading: boolean;
  exportFilesLoadingMore: boolean;
  exportFilesError: string | null;
  onExportFilesRetry: () => void;
  onExportFilesMore: () => void;
  /** Vocabulary sets available for the optional explicit-origin filter. */
  sets?: readonly VocabularySet[];
}

export function ExplorerView({
  query,
  page,
  loading,
  error,
  selectedId,
  layout,
  onSelect,
  onLayout,
  onCategory,
  onGroup,
  onSearch,
  onSort,
  onFilter,
  onOpenFolder,
  onClearFolder,
  onPage,
  onRetry,
  exportFiles,
  exportFilesLoading,
  exportFilesLoadingMore,
  exportFilesError,
  onExportFilesRetry,
  onExportFilesMore,
  sets = [],
}: ExplorerViewProps) {
  const [search, setSearch] = useState(query.q ?? "");
  const [exportFileId, setExportFileId] = useState<string | null>(null);
  const detailRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setSearch(query.q ?? "");
  }, [query.q]);

  useEffect(() => {
    if (search.trim() === (query.q ?? "")) return;
    const timer = window.setTimeout(() => onSearch(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [onSearch, query.q, search]);

  useEffect(() => {
    setExportFileId(null);
  }, [selectedId]);

  const selected = page?.items.find((item) => item.id === selectedId) ?? null;
  const exportFile = exportFiles?.files.find((file) => file.id === exportFileId) ?? null;

  useEffect(() => {
    if (selected) detailRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedId, exportFileId]);
  const columns = visibleColumns(page?.items ?? []);
  const filterKeys = filterKeysForCategory(query.category);
  const filtersActive = hasActiveFilters(query);
  const sortOptions = sortOptionsForCategory(query.category);
  const hasActions = Boolean(
    page?.items.some(
      (item) =>
        (item.available !== false && item.url) ||
        (item.available !== false && item.previewUrl) ||
        item.manifestUrl ||
        item.sessionId,
    ),
  );
  const offset = page?.offset ?? query.offset ?? 0;
  const limit = page?.limit ?? query.limit ?? 50;
  const total = page?.total ?? 0;

  return (
    <div className="stack explorer">
      <div className="row space-between wrap">
        <h1>Dataset</h1>
        {page ? <span className="hint">{total} items</span> : null}
      </div>

      <nav className="explorer-categories" aria-label="Dataset category">
        {CATEGORY_OPTIONS.map((option) => (
          <Button
            key={option.value}
            type="button"
            className={`nav-button${query.category === option.value ? " active" : ""}`}
            aria-current={query.category === option.value ? "page" : undefined}
            onClick={() => onCategory(option.value)}
          >
            {option.label}
          </Button>
        ))}
      </nav>

      <form
        className="explorer-toolbar"
        onSubmit={(event) => {
          event.preventDefault();
          onSearch(search.trim());
        }}
      >
        <label className="explorer-control">
          <span className="field-label">Group</span>
          <Select value={query.group} onChange={(event) => onGroup(event.target.value as ExplorerGroup)}>
            {GROUP_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </label>
        <label className="explorer-control grow">
          <Input
            type="search"
            value={search}
            placeholder="Name, sign or participant"
            aria-label="Search dataset"
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <label className="explorer-control">
          <span className="field-label">Sort</span>
          <Select
            value={query.sort ?? "created_desc"}
            onChange={(event) => onSort(event.target.value as ExplorerSort)}
          >
            {sortOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </label>
        <div className="explorer-layout-switch" role="group" aria-label="Results layout">
          <Button
            type="button"
            size="sm"
            className={layout === "list" ? "active" : undefined}
            aria-pressed={layout === "list"}
            onClick={() => onLayout("list")}
          >
            List
          </Button>
          <Button
            type="button"
            size="sm"
            className={layout === "grid" ? "active" : undefined}
            aria-pressed={layout === "grid"}
            onClick={() => onLayout("grid")}
          >
            Grid
          </Button>
        </div>
      </form>

      {filterKeys.length > 0 ? (
        <div className="explorer-filters" role="group" aria-label="Filters">
          {filterKeys.includes("participant") ? (
            <FilterText
              label="Participant"
              value={query.participant}
              placeholder="NSL01"
              onCommit={(participant) => onFilter({ participant })}
            />
          ) : null}
          {filterKeys.includes("session") ? (
            <FilterText
              label="Session"
              value={query.session}
              placeholder="session id"
              onCommit={(session) => onFilter({ session })}
            />
          ) : null}
          {filterKeys.includes("sign") ? (
            <FilterText
              label="Sign"
              value={query.sign}
              placeholder="sign id"
              onCommit={(sign) => onFilter({ sign })}
            />
          ) : null}
          {filterKeys.includes("vocabularySetId") ? (
            <FilterSelect
              label="Vocabulary set"
              value={query.vocabularySetId}
              anyLabel="Any set"
              options={sets.map((entry) => ({
                value: entry.id,
                label: entry.archivedAtMs ? `${entry.name} (archived)` : entry.name,
              }))}
              onChange={(vocabularySetId) => onFilter({ vocabularySetId })}
            />
          ) : null}
          {filterKeys.includes("negativeClass") ? (
            <FilterSelect
              label="Negative class"
              value={query.negativeClass}
              anyLabel="Any class"
              options={NEGATIVE_CLASS_ORDER.map((value) => ({ value, label: NEGATIVE_CLASS_LABELS[value] }))}
              onChange={(negativeClass) => onFilter({ negativeClass })}
            />
          ) : null}
          {filterKeys.includes("reviewState") ? (
            <FilterSelect
              label="Review"
              value={query.reviewState}
              anyLabel="Any state"
              options={SAMPLE_STATE_ORDER.map((value) => ({ value, label: SAMPLE_STATE_LABELS[value] }))}
              onChange={(reviewState) => onFilter({ reviewState })}
            />
          ) : null}
          {filterKeys.includes("processingState") ? (
            <FilterSelect
              label="Processing"
              value={query.processingState}
              anyLabel="Any state"
              options={PROCESSING_STATE_OPTIONS}
              onChange={(processingState) => onFilter({ processingState })}
            />
          ) : null}
          {filterKeys.includes("assetVersion") ? (
            <FilterText
              label="Version"
              value={query.assetVersion === undefined ? undefined : String(query.assetVersion)}
              placeholder="any"
              numeric
              onCommit={(value) =>
                onFilter({
                  assetVersion: value && /^[1-9]\d*$/.test(value) ? Number(value) : undefined,
                })
              }
            />
          ) : null}
          {filterKeys.includes("video") ? (
            <FilterSelect
              label="Video"
              value={query.video}
              anyLabel="Any"
              options={ASSET_STATUS_OPTIONS}
              onChange={(video) => onFilter({ video: video as ExplorerAssetStatus | undefined })}
            />
          ) : null}
          {filterKeys.includes("landmarks") ? (
            <FilterSelect
              label="Landmarks"
              value={query.landmarks}
              anyLabel="Any"
              options={ASSET_STATUS_OPTIONS}
              onChange={(landmarks) => onFilter({ landmarks: landmarks as ExplorerAssetStatus | undefined })}
            />
          ) : null}
          {filterKeys.includes("volume") ? (
            <FilterText
              label="Volume"
              value={query.volume}
              placeholder="volume id"
              onCommit={(volume) => onFilter({ volume })}
            />
          ) : null}
          {filtersActive ? (
            <Button
              type="button"
              className="link-button explorer-filter-clear"
              onClick={() => onFilter(clearedFilterPatch())}
            >
              Clear filters
            </Button>
          ) : null}
        </div>
      ) : null}

      {query.key ? (
        <Breadcrumb label="Current folder">
          <Button type="button" variant="ghost" size="sm" onClick={onClearFolder}>
            {CATEGORY_LABELS.get(query.category) ?? query.category}
          </Button>
          <span aria-hidden="true">/</span>
          <span className="mono">{query.key}</span>
        </Breadcrumb>
      ) : null}

      {page && page.folders.length > 0 ? (
        <section className="explorer-folders" aria-label="Folders">
          {page.folders.map((folder) => (
            <Button
              key={folder.key}
              type="button"
              className={`explorer-folder${query.key === folder.key ? " active" : ""}`}
              onClick={() => onOpenFolder(folder)}
            >
              <span>{folder.name}</span>
              <span className="hint">
                {folder.count}
                {folder.coverage ? (
                  <span
                    className="explorer-folder-coverage"
                    title={`video ${folder.coverage.video}/${folder.coverage.items} · landmarks ${folder.coverage.landmarks}/${folder.coverage.items}`}
                  >
                    · {folder.coverage.complete}/{folder.coverage.items} registered pairs
                  </span>
                ) : folder.sizeBytes !== undefined ? (
                  <span className="explorer-folder-coverage">· {formatBytes(folder.sizeBytes)}</span>
                ) : null}
              </span>
            </Button>
          ))}
        </section>
      ) : null}

      {error ? (
        <Banner
          tone="error"
          title="Could not load this view"
          action={
            <Button type="button" size="sm" onClick={onRetry}>
              Retry
            </Button>
          }
        >
          {error}
        </Banner>
      ) : null}

      {loading && !page ? <p className="hint">Loading…</p> : null}

      {page && page.items.length > 0 ? (
        layout === "grid" ? (
          <ExplorerGrid items={page.items} selectedId={selectedId} onSelect={onSelect} />
        ) : (
        <Table aria-label="Dataset files">
            <THead>
              <TR>
                <TH>Name</TH>
                {columns.map((column) => (
                  <TH key={column}>{COLUMN_HEADERS[column]}</TH>
                ))}
                {hasActions ? <TH aria-label="Actions" /> : null}
              </TR>
            </THead>
            <TBody>
              {page.items.map((item) => (
                <TR key={item.id} className={selectedId === item.id ? "explorer-row-selected" : undefined}>
                  <TD>
                    <Button
                      type="button"
                      className="explorer-item-name"
                      onClick={() => onSelect(item.id)}
                      title={item.note}
                    >
                      {item.name}
                    </Button>
                  </TD>
                  {columns.map((column) => (
                    <TD key={column}>{renderCell(column, item)}</TD>
                  ))}
                  {hasActions ? (
                    <TD>
                      <div className="row explorer-actions">
                        {isPreviewable(item) ? (
                          <Button type="button" size="sm" onClick={() => onSelect(item.id)}>
                            Preview
                          </Button>
                        ) : item.url && item.available !== false ? (
                          <a className={buttonClass({size: "sm"})} href={item.url} target="_blank" rel="noreferrer">
                            Open
                          </a>
                        ) : null}
                        {item.previewUrl && item.available !== false ? (
                          <a className={buttonClass({size: "sm"})} href={item.previewUrl} target="_blank" rel="noreferrer">
                            Landmarks
                          </a>
                        ) : null}
                        {item.manifestUrl ? (
                          <a className={buttonClass({size: "sm"})} href={item.manifestUrl} target="_blank" rel="noreferrer">
                            Manifest
                          </a>
                        ) : null}
                        {item.sessionId ? (
                          <a className={buttonClass({size: "sm"})} href={`#/review/${encodeURIComponent(item.sessionId)}`}>
                            Review
                          </a>
                        ) : null}
                      </div>
                    </TD>
                  ) : null}
                </TR>
              ))}
            </TBody>
          </Table>
        )
      ) : null}

      {page && page.items.length === 0 && !loading ? (
        <p className="empty">
          {page.folders.length > 0 ? "No files at this level." : "No files for this selection."}
        </p>
      ) : null}

      {page && (total > limit || offset > 0) ? (
        <div className="row space-between explorer-pager">
          <span className="hint">
            {Math.min(offset + 1, total)}–{Math.min(offset + page.items.length, total)} of {total}
          </span>
          <div className="row">
            <Button
              type="button"
              size="sm"
              disabled={offset <= 0}
              onClick={() => onPage(Math.max(0, offset - limit))}
            >
              Previous
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={offset + limit >= total}
              onClick={() => onPage(offset + limit)}
            >
              Next
            </Button>
          </div>
        </div>
      ) : null}

      {selected ? (
        <section className="explorer-detail" aria-label="Selected item" ref={detailRef}>
          <div className="row space-between">
            <h2>{selected.name}</h2>
            <Button type="button" size="sm" onClick={() => onSelect(null)}>
              Close
            </Button>
          </div>

          <InspectorDetail item={selected} />

          {selected.exportId ? (
            <ExportSnapshotPanel
              snapshot={exportFiles}
              loading={exportFilesLoading}
              loadingMore={exportFilesLoadingMore}
              error={exportFilesError}
              selectedFileId={exportFileId}
              onInspect={setExportFileId}
              onRetry={onExportFilesRetry}
              onMore={onExportFilesMore}
            />
          ) : null}

          {exportFile ? (
            <div className="explorer-export-file">
              <div className="row space-between">
                <h3>{exportFile.name}</h3>
                <Button type="button" size="sm" onClick={() => setExportFileId(null)}>
                  Back to snapshot
                </Button>
              </div>
              <InspectorDetail item={exportFile} snapshotFile />
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

function InspectorDetail({ item, snapshotFile = false }: { item: ExplorerItem; snapshotFile?: boolean }) {
  const [videoFailed, setVideoFailed] = useState(false);

  useEffect(() => {
    setVideoFailed(false);
  }, [item.id]);

  return (
    <>
      {isPreviewable(item) && !videoFailed ? (
        <video
          key={item.id}
          className="video"
          src={item.url}
          controls
          playsInline
          preload="metadata"
          onError={() => setVideoFailed(true)}
        />
      ) : null}
      {videoFailed ? <p className="hint">Preview could not be loaded. The file may be unavailable or unsupported.</p> : null}
      {item.available === false ? (
        <p className="hint">
          {snapshotFile
            ? "This file is missing from the export snapshot."
            : "No playable media is registered for this item."}
        </p>
      ) : null}

      <div className="row wrap">
        {item.url && item.available !== false ? (
          <a className={buttonClass({size: "sm"})} href={item.url} target="_blank" rel="noreferrer">
            Open file
          </a>
        ) : null}
        {item.downloadUrl && item.available !== false ? (
          <a className={buttonClass({size: "sm"})} href={item.downloadUrl} target="_blank" rel="noreferrer">
            Download
          </a>
        ) : null}
        {item.previewUrl && item.available !== false ? (
          <a className={buttonClass({size: "sm"})} href={item.previewUrl} target="_blank" rel="noreferrer">
            Landmark preview
          </a>
        ) : null}
        {item.manifestUrl ? (
          <a className={buttonClass({size: "sm"})} href={item.manifestUrl} target="_blank" rel="noreferrer">
            Manifest
          </a>
        ) : null}
        {item.sessionId ? (
          <a className={buttonClass({size: "sm"})} href={`#/review/${encodeURIComponent(item.sessionId)}`}>
            Review session
          </a>
        ) : null}
      </div>

      <dl className="explorer-meta">
        <Meta label="ID" value={item.id} mono />
        {item.path ? <Meta label="Path" value={item.path} mono /> : null}
        {item.kind || item.format ? (
          <Meta label="Kind" value={[item.kind, item.format].filter(Boolean).join(" · ")} />
        ) : null}
        {item.participantCode ? <Meta label="Participant" value={item.participantCode} mono /> : null}
        {item.labelNe || item.labelEn || item.signId ? (
          <Meta
            label="Sign"
            value={
              <>
                {item.labelNe ? <span lang="ne">{item.labelNe}</span> : null}
                {item.labelNe && item.labelEn ? " · " : null}
                {item.labelEn ?? null}
                {item.signId ? (
                  <>
                    {item.labelNe || item.labelEn ? " · " : null}
                    <span className="mono">{item.signId}</span>
                  </>
                ) : null}
              </>
            }
          />
        ) : null}
        {item.expectedSignId && item.expectedSignId !== item.signId ? (
          <Meta label="Expected sign" value={item.expectedSignId} mono />
        ) : null}
        {item.negativeClass ? <Meta label="Negative class" value={item.negativeClass} /> : null}
        {item.sessionId ? <Meta label="Session" value={item.sessionId} mono /> : null}
        {item.sampleId ? <Meta label="Sample" value={item.sampleId} mono /> : null}
        {item.exportId ? <Meta label="Export" value={item.exportId} mono /> : null}
        {item.repetitionIndex !== undefined ? (
          <Meta label="Repetition" value={item.repetitionIndex} />
        ) : null}
        {item.version !== undefined ? <Meta label="Version" value={item.version} /> : null}
        {item.assetVersion !== undefined ? (
          <Meta label="Asset version" value={`v${item.assetVersion}`} mono />
        ) : null}
        {item.thumbnailUrl ? (
          <Meta
            label="Thumbnail"
            value="Source frame near the interval midpoint; not the processed clip."
          />
        ) : null}
        {item.videoStatus ? (
          <Meta label="Video" value={<AssetStatusValue status={item.videoStatus} />} />
        ) : null}
        {item.landmarkStatus ? (
          <Meta label="Landmarks" value={<AssetStatusValue status={item.landmarkStatus} />} />
        ) : null}
        {item.volumeId || item.volumeName ? (
          <Meta
            label="Volume"
            value={[item.volumeName, item.volumeId].filter(Boolean).join(" · ")}
            mono={!item.volumeName}
          />
        ) : null}
        {item.durationMs !== undefined ? (
          <Meta label="Duration" value={formatDuration(item.durationMs)} />
        ) : null}
        {item.frames !== undefined ? <Meta label="Frames" value={item.frames} /> : null}
        {item.startMs !== undefined && item.endMs !== undefined ? (
          <Meta
            label="Range"
            value={`${formatTimestamp(item.startMs)}–${formatTimestamp(item.endMs)}`}
            mono
          />
        ) : null}
        {item.sizeBytes !== undefined ? <Meta label="Size" value={formatBytes(item.sizeBytes)} /> : null}
        {item.freeBytes !== undefined ? <Meta label="Free space" value={formatBytes(item.freeBytes)} /> : null}
        {item.sampleCount !== undefined ? <Meta label="Samples" value={item.sampleCount} /> : null}
        {item.excludedCount !== undefined ? <Meta label="Excluded" value={item.excludedCount} /> : null}
        {item.createdAtMs !== undefined ? (
          <Meta label="Created" value={formatDateTime(item.createdAtMs)} />
        ) : null}
        {item.completedAtMs !== undefined ? (
          <Meta label="Completed" value={formatDateTime(item.completedAtMs)} />
        ) : null}
        {item.updatedAtMs !== undefined ? (
          <Meta label="Updated" value={formatDateTime(item.updatedAtMs)} />
        ) : null}
        {item.processingState ? <Meta label="Processing" value={item.processingState} /> : null}
        {item.state ? <Meta label="State" value={item.state} /> : null}
        {item.sha256 ? <Meta label="SHA-256" value={shortSha(item.sha256)} mono /> : null}
        {item.manifestSha256 ? <Meta label="Manifest SHA-256" value={shortSha(item.manifestSha256)} mono /> : null}
        {item.available === false ? (
          <Meta label="Availability" value={snapshotFile ? "Missing from snapshot" : unavailableLabel(item)} />
        ) : null}
        {item.note ? <Meta label="Note" value={item.note} /> : null}
      </dl>
    </>
  );
}

function ExportSnapshotPanel({
  snapshot,
  loading,
  loadingMore,
  error,
  selectedFileId,
  onInspect,
  onRetry,
  onMore,
}: {
  snapshot: ExplorerExportSnapshot | null;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  selectedFileId: string | null;
  onInspect: (id: string) => void;
  onRetry: () => void;
  onMore: () => void;
}) {
  return (
    <div className="explorer-export">
      <div className="row space-between wrap">
        <h3>Export snapshot</h3>
        {snapshot ? (
          <span className="hint">
            {snapshot.total !== undefined
              ? `${snapshot.files.length} of ${snapshot.total} files`
              : `${snapshot.files.length} files`}
          </span>
        ) : null}
      </div>
      <p className="hint">
        Files recorded when this export was built. Browsing reads the snapshot and does not query or
        change the live inventory.
        {snapshot?.createdAtMs !== undefined ? ` Frozen ${formatDateTime(snapshot.createdAtMs)}.` : ""}
      </p>

      {snapshot?.manifestIntegrity ? (
        <p
          className={`explorer-export-integrity explorer-integrity-${snapshot.manifestIntegrity}`}
          title={snapshot.manifestSha256 ? `SHA-256 ${snapshot.manifestSha256}` : undefined}
        >
          {snapshot.manifestIntegrity === "verified"
            ? "Manifest verified against its registered checksum."
            : `Manifest unverified${snapshot.manifestNote ? `: ${snapshot.manifestNote}` : "."}`}
        </p>
      ) : null}

      {loading ? <p className="hint">Loading export files…</p> : null}
      {error ? (
        <Banner
          tone="error"
          title="Could not load the export snapshot"
          action={
            <Button type="button" size="sm" onClick={onRetry}>
              Retry
            </Button>
          }
        >
          {error}
        </Banner>
      ) : null}
      {!loading && !error && snapshot && snapshot.files.length === 0 ? (
        <p className="empty">The export recorded no files.</p>
      ) : null}

      {snapshot && snapshot.files.length > 0 ? (
        <ul className="explorer-export-files">
          {snapshot.files.map((file) => (
            <li key={file.id}>
              <Button
                type="button"
                className={`explorer-export-file-row${selectedFileId === file.id ? " active" : ""}`}
                aria-pressed={selectedFileId === file.id}
                title={file.path ?? file.name}
                onClick={() => onInspect(file.id)}
              >
                <span className="explorer-export-file-name">{file.name}</span>
                <span className="hint">
                  {[
                    file.kind,
                    file.participantCode,
                    file.signId,
                    file.frames !== undefined ? `${file.frames} frames` : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </Button>
              {file.available === false ? <span className="explorer-unavailable">Missing</span> : null}
            </li>
          ))}
        </ul>
      ) : null}

      {snapshot?.hasMore ? (
        <div className="row">
          <Button type="button" size="sm" disabled={loadingMore} onClick={onMore}>
            {loadingMore ? "Loading…" : "Load more files"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function FilterText({
  label,
  value,
  placeholder,
  numeric = false,
  onCommit,
}: {
  label: string;
  value: string | undefined;
  placeholder: string;
  numeric?: boolean;
  onCommit: (value: string | undefined) => void;
}) {
  const [text, setText] = useState(value ?? "");

  useEffect(() => {
    setText(value ?? "");
  }, [value]);

  const commit = () => {
    const next = text.trim();
    if (next !== (value ?? "")) onCommit(next || undefined);
  };

  return (
    <label className="explorer-filter">
      <span>{label}</span>
      <input
        type={numeric ? "number" : "search"}
        min={numeric ? 1 : undefined}
        step={numeric ? 1 : undefined}
        maxLength={numeric ? undefined : 200}
        value={text}
        placeholder={placeholder}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          } else if (event.key === "Escape") {
            setText(value ?? "");
          }
        }}
      />
    </label>
  );
}

function FilterSelect({
  label,
  value,
  anyLabel,
  options,
  onChange,
}: {
  label: string;
  value: string | undefined;
  anyLabel: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (value: string | undefined) => void;
}) {
  return (
    <label className="explorer-filter">
      <span>{label}</span>
      <Select value={value ?? ""} onChange={(event) => onChange(event.target.value || undefined)}>
        <option value="">{anyLabel}</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </Select>
    </label>
  );
}

function ExplorerGrid({
  items,
  selectedId,
  onSelect,
}: {
  items: ExplorerItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  return (
    <ul className="explorer-grid" aria-label="Dataset files">
      {items.map((item) => (
        <li key={item.id}>
          <Button
            type="button"
            className={`explorer-tile${selectedId === item.id ? " selected" : ""}`}
            onClick={() => onSelect(item.id)}
            title={item.path ?? item.name}
          >
            <ExplorerTileMedia item={item} />
            <span className="explorer-tile-name">{item.name}</span>
            <span className="explorer-tile-meta">
              {item.participantCode ? <span>{item.participantCode}</span> : null}
              {item.labelNe ? (
                <span lang="ne">{item.labelNe}</span>
              ) : item.signId ? (
                <span>{item.signId}</span>
              ) : null}
              {item.durationMs !== undefined ? <span>{formatDuration(item.durationMs)}</span> : null}
              {item.sizeBytes !== undefined ? <span>{formatBytes(item.sizeBytes)}</span> : null}
            </span>
            <span className={`explorer-tile-status${item.available === false ? " explorer-unavailable" : ""}`}>
              {item.available === false
                ? unavailableLabel(item)
                : item.videoStatus === "stale" || item.landmarkStatus === "stale"
                  ? "Stale assets"
                  : item.state ?? item.kind ?? ""}
            </span>
          </Button>
        </li>
      ))}
    </ul>
  );
}

function ExplorerTileMedia({ item }: { item: ExplorerItem }) {
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const [visible, setVisible] = useState(false);
  const thumbnailUrl = item.thumbnailUrl;
  const enabled = Boolean(thumbnailUrl) && item.available !== false;

  // Native loading="lazy" is not enough once loading has to pass through the
  // shared request limiter: start only when the tile approaches the viewport.
  useEffect(() => {
    if (!enabled || visible) return;
    const node = hostRef.current;
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, visible]);

  const { src, onImageError } = useThumbnailLoader(
    enabled && visible ? thumbnailUrl : undefined,
    enabled && visible,
  );

  return (
    <span className="explorer-tile-media" ref={hostRef}>
      {src ? (
        <>
          <img
            src={src}
            alt="Source frame preview"
            title="Source frame near the interval midpoint; not the processed clip"
            loading="lazy"
            decoding="async"
            onError={onImageError}
          />
          <span className="explorer-tile-frame">source frame</span>
        </>
      ) : (
        <ExplorerGlyph item={item} />
      )}
    </span>
  );
}

/** Generic file mark; never pretends to be a frame from the recording. */
function ExplorerGlyph({ item }: { item: ExplorerItem }) {
  return (
    <svg
      className="explorer-tile-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      <path d="M6 3h8l4 4v14H6z" strokeLinejoin="round" />
      <path d="M14 3v4h4" strokeLinejoin="round" />
      {isVideoItem(item) ? <path d="M10.4 12.1l3.8 2.3-3.8 2.3z" fill="currentColor" stroke="none" /> : null}
    </svg>
  );
}

function Meta({ label, value, mono = false }: { label: string; value: ReactNode; mono?: boolean }) {
  return (
    <>
      <dt>{label}</dt>
      <dd className={mono ? "mono" : undefined}>{value}</dd>
    </>
  );
}

function AssetStatusValue({ status }: { status: ExplorerAssetStatus | undefined }) {
  if (!status) return <>—</>;
  const label = status === "current" ? "Current registration" : status === "stale" ? "Stale registration" : status === "present" ? "Registered" : "Not registered";
  return <span className={`explorer-asset-${status}`}>{label}</span>;
}

function unavailableLabel(item: ExplorerItem): string {
  const note = item.note?.toLowerCase() ?? "";
  return note.includes("no current processed clip") ? "No clip" : "No media";
}

function renderCell(column: ExplorerColumn, item: ExplorerItem) {
  switch (column) {
    case "participant":
      return <span className="mono">{item.participantCode}</span>;
    case "sign":
      return (
        <>
          {item.labelNe ? <span lang="ne">{item.labelNe}</span> : item.labelEn ? <span>{item.labelEn}</span> : null}
          {item.signId ? <div className="mono">{item.signId}</div> : null}
        </>
      );
    case "kind":
      return item.kind ?? "—";
    case "session":
      return <span className="mono">{shortId(item.sessionId)}</span>;
    case "duration":
      return item.durationMs !== undefined ? formatDuration(item.durationMs) : "—";
    case "version": {
      const value = item.assetVersion ?? item.version;
      return value === undefined ? "—" : <span className="mono">v{value}</span>;
    }
    case "video":
      return <AssetStatusValue status={item.videoStatus} />;
    case "landmarks":
      return <AssetStatusValue status={item.landmarkStatus} />;
    case "size":
      return item.sizeBytes !== undefined ? formatBytes(item.sizeBytes) : "—";
    case "samples":
      return item.sampleCount !== undefined ? item.sampleCount : "—";
    case "excluded":
      return item.excludedCount !== undefined ? item.excludedCount : "—";
    case "free":
      return item.freeBytes !== undefined ? formatBytes(item.freeBytes) : "—";
    case "created":
      return <span className="explorer-nowrap">{formatDateTime(item.createdAtMs)}</span>;
    case "status":
      return (
        <>
          {item.available === false ? (
            <span className="explorer-unavailable" title={item.note}>
              {unavailableLabel(item)}
            </span>
          ) : item.state ? (
            <span>{item.state}</span>
          ) : (
            "—"
          )}
          {item.available === false && item.state ? <div className="mono">{item.state}</div> : null}
        </>
      );
    default:
      return "—";
  }
}

function shortId(value: string | undefined): string {
  if (!value) return "—";
  return value.length > 10 ? `…${value.slice(-8)}` : value;
}

function browserStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function ExplorerScreen() {
  const { api, sets } = useApp();
  const [query, setQuery] = useState<ExplorerQuery>(() => parseExplorerHash(window.location.hash));
  const [page, setPage] = useState<ExplorerPageView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [layout, setLayout] = useState<ExplorerLayout>(() => readExplorerLayout(browserStorage()));
  const [exportFiles, setExportFiles] = useState<ExplorerExportSnapshot | null>(null);
  const [exportFilesLoading, setExportFilesLoading] = useState(false);
  const [exportFilesLoadingMore, setExportFilesLoadingMore] = useState(false);
  const [exportFilesError, setExportFilesError] = useState<string | null>(null);
  const [exportFilesToken, setExportFilesToken] = useState(0);

  const queryKey = explorerQueryKey(query);
  const selectedItem = page?.items.find((item) => item.id === selectedId) ?? null;
  const selectedExportId = selectedItem?.exportId;
  const selectedExportIdRef = useRef<string | undefined>(selectedExportId);
  selectedExportIdRef.current = selectedExportId;
  const exportGenerationRef = useRef(0);
  const exportMoreRequestRef = useRef(0);
  const exportMoreBusyRef = useRef(false);

  const changeLayout = useCallback((next: ExplorerLayout) => {
    setLayout(next);
    writeExplorerLayout(next, browserStorage());
  }, []);

  // Deep links and browser back/forward both land here.
  useEffect(() => {
    const onHashChange = () => {
      if (!window.location.hash.startsWith("#/explorer")) return;
      const next = parseExplorerHash(window.location.hash);
      setQuery((current) => (sameExplorerQuery(current, next) ? current : next));
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const navigate = useCallback((next: ExplorerQuery) => {
    setQuery(next);
    const hash = explorerHash(next);
    if (window.location.hash !== hash) window.location.hash = hash;
  }, []);

  useEffect(() => {
    setSelectedId(null);
    setPage(null);
    setError(null);
  }, [queryKey]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    api
      .getExplorer(query)
      .then((response) => {
        if (active) {
          setPage(normalizeExplorerPage(response, query));
          setError(null);
        }
      })
      .catch((err) => {
        if (active) setError(errorMessage(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, query, reloadToken]);

  // Export files are a frozen snapshot fetched per selected export. It is kept
  // separate from the live inventory and never re-derived from disk paths.
  useEffect(() => {
    exportGenerationRef.current += 1;
    exportMoreRequestRef.current += 1;
    exportMoreBusyRef.current = false;
    if (!selectedExportId) {
      setExportFiles(null);
      setExportFilesError(null);
      setExportFilesLoading(false);
      setExportFilesLoadingMore(false);
      return;
    }
    const generation = exportGenerationRef.current;
    let active = true;
    setExportFiles(null);
    setExportFilesError(null);
    setExportFilesLoading(true);
    setExportFilesLoadingMore(false);
    api
      .getExplorerExportFiles(selectedExportId, { limit: 200 })
      .then((response) => {
        if (active) setExportFiles(normalizeExplorerExportFiles(response, selectedExportId));
      })
      .catch((err) => {
        if (active) setExportFilesError(errorMessage(err));
      })
      .finally(() => {
        if (active) setExportFilesLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, selectedExportId, exportFilesToken]);

  const loadMoreExportFiles = useCallback(() => {
    const exportId = selectedExportId;
    if (!exportId || !exportFiles?.hasMore || exportMoreBusyRef.current) return;
    const generation = exportGenerationRef.current;
    const requestId = ++exportMoreRequestRef.current;
    const offset = exportFiles.files.length;
    exportMoreBusyRef.current = true;
    setExportFilesLoadingMore(true);
    setExportFilesError(null);
    const isCurrent = () =>
      exportGenerationRef.current === generation && selectedExportIdRef.current === exportId;
    api
      .getExplorerExportFiles(exportId, { offset, limit: 200 })
      .then((response) => {
        if (!isCurrent()) return;
        const page = normalizeExplorerExportFiles(response, exportId);
        if (page.exportId !== exportId) {
          setExportFilesError("The export snapshot changed while loading. Reopen the export.");
          return;
        }
        setExportFiles((current) => {
          if (!current) return current;
          return mergeExplorerExportPage(current, page) ?? current;
        });
      })
      .catch((err) => {
        if (isCurrent()) setExportFilesError(errorMessage(err));
      })
      .finally(() => {
        // A newer selection or first-page reload owns the state now.
        if (exportMoreRequestRef.current !== requestId) return;
        exportMoreBusyRef.current = false;
        setExportFilesLoadingMore(false);
      });
  }, [api, exportFiles, selectedExportId]);

  // Dataset changes arrive over SSE; refetch quietly instead of offering a Refresh button.
  useEffect(() => {
    let timer: number | undefined;
    const unsubscribe = subscribeEvents((type, payload) => {
      // Thumbnails paused by an active recording may recover once the source is
      // written or the session finishes; no polling happens while recording.
      if (isThumbnailRecoveryEvent(type, payload)) requestThumbnailRecovery();
      if (!["sample", "samples", "session", "export", "processing", "config"].includes(type)) return;
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => setReloadToken((token) => token + 1), 750);
    });
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      unsubscribe();
    };
  }, []);

  const commitSearch = useCallback((q: string) => {
    navigate({ ...query, q: q || undefined, offset: 0 });
  }, [navigate, query]);

  return (
    <ExplorerView
      query={query}
      page={page}
      loading={loading}
      error={error}
      selectedId={selectedId}
      layout={layout}
      onSelect={setSelectedId}
      onLayout={changeLayout}
      onCategory={(category) =>
        navigate({ ...clearUnsupportedFilters(query, category), key: undefined, offset: 0 })
      }
      onGroup={(group) => navigate({ ...query, group, key: undefined, offset: 0 })}
      onSearch={commitSearch}
      onSort={(sort) => navigate({ ...query, sort: sort || undefined, offset: 0 })}
      onFilter={(patch) => navigate({ ...query, ...patch, key: undefined, offset: 0 })}
      onOpenFolder={(folder) => navigate({ ...query, key: folder.key, offset: 0 })}
      onClearFolder={() => navigate({ ...query, key: undefined, offset: 0 })}
      onPage={(offset) => navigate({ ...query, offset })}
      onRetry={() => setReloadToken((token) => token + 1)}
      exportFiles={exportFiles}
      exportFilesLoading={exportFilesLoading}
      exportFilesLoadingMore={exportFilesLoadingMore}
      exportFilesError={exportFilesError}
      onExportFilesRetry={() => setExportFilesToken((token) => token + 1)}
      onExportFilesMore={loadMoreExportFiles}
      sets={sets}
    />
  );
}
