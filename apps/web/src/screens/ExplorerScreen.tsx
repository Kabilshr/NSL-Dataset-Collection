import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ExplorerCategory, ExplorerFolder, ExplorerGroup, ExplorerQuery, ExplorerSort } from "../api/explorer";
import { errorMessage, subscribeEvents } from "../api/client";
import { Banner } from "../components/Banner";
import { useApp } from "../state/AppProvider";
import { formatBytes, formatDateTime, formatDuration, formatTimestamp, shortSha } from "../lib/format";
import {
  CATEGORY_OPTIONS,
  GROUP_OPTIONS,
  SORT_OPTIONS,
  explorerHash,
  explorerQueryKey,
  isPreviewable,
  isVideoItem,
  normalizeExplorerPage,
  parseExplorerHash,
  sameExplorerQuery,
  visibleColumns,
  readExplorerLayout,
  writeExplorerLayout,
  type ExplorerColumn,
  type ExplorerItem,
  type ExplorerLayout,
  type ExplorerPageView,
} from "../explorer/model";

const COLUMN_HEADERS: Record<ExplorerColumn, string> = {
  participant: "Participant",
  sign: "Sign",
  kind: "Kind",
  session: "Session",
  duration: "Duration",
  size: "Size",
  samples: "Samples",
  excluded: "Excluded",
  free: "Free",
  created: "Created",
  status: "Status",
};

const CATEGORY_LABELS = new Map(CATEGORY_OPTIONS.map((option) => [option.value, option.label]));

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
  onOpenFolder: (folder: ExplorerFolder) => void;
  onClearFolder: () => void;
  onPage: (offset: number) => void;
  onRetry: () => void;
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
  onOpenFolder,
  onClearFolder,
  onPage,
  onRetry,
}: ExplorerViewProps) {
  const [search, setSearch] = useState(query.q ?? "");
  const [videoFailed, setVideoFailed] = useState(false);
  const detailRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setSearch(query.q ?? "");
  }, [query.q]);

  useEffect(() => {
    setVideoFailed(false);
  }, [selectedId]);

  const selected = page?.items.find((item) => item.id === selectedId) ?? null;

  useEffect(() => {
    if (selected) detailRef.current?.scrollIntoView({ block: "nearest" });
  }, [selectedId]);
  const columns = visibleColumns(page?.items ?? []);
  const hasActions = Boolean(
    page?.items.some((item) => item.url || item.previewUrl || item.manifestUrl || item.sessionId),
  );
  const offset = page?.offset ?? query.offset ?? 0;
  const limit = page?.limit ?? query.limit ?? 50;
  const total = page?.total ?? 0;

  return (
    <div className="stack explorer">
      <div className="row space-between wrap">
        <h1>Explorer</h1>
        {page ? <span className="hint">{total} items</span> : null}
      </div>

      <nav className="explorer-categories" aria-label="Dataset category">
        {CATEGORY_OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            className={`nav-button${query.category === option.value ? " active" : ""}`}
            aria-current={query.category === option.value ? "page" : undefined}
            onClick={() => onCategory(option.value)}
          >
            {option.label}
          </button>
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
          <select value={query.group} onChange={(event) => onGroup(event.target.value as ExplorerGroup)}>
            {GROUP_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label className="explorer-control grow">
          <span className="field-label">Search</span>
          <input
            type="search"
            value={search}
            placeholder="Name, sign or participant"
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <label className="explorer-control">
          <span className="field-label">Sort</span>
          <select value={query.sort ?? "created_desc"} onChange={(event) => onSort(event.target.value as ExplorerSort | "")}>
            {SORT_OPTIONS.map((option) => (
              <option key={option.value || "default"} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" className="button">
          Search
        </button>
        <div className="explorer-layout-switch" role="group" aria-label="Results layout">
          <button
            type="button"
            className={`button small${layout === "list" ? " active" : ""}`}
            aria-pressed={layout === "list"}
            onClick={() => onLayout("list")}
          >
            List
          </button>
          <button
            type="button"
            className={`button small${layout === "grid" ? " active" : ""}`}
            aria-pressed={layout === "grid"}
            onClick={() => onLayout("grid")}
          >
            Grid
          </button>
        </div>
      </form>

      {query.key ? (
        <nav className="explorer-path" aria-label="Current folder">
          <button type="button" className="link-button" onClick={onClearFolder}>
            {CATEGORY_LABELS.get(query.category) ?? query.category}
          </button>
          <span aria-hidden="true">/</span>
          <span className="mono">{query.key}</span>
        </nav>
      ) : null}

      {page && page.folders.length > 0 ? (
        <section className="explorer-folders" aria-label="Folders">
          {page.folders.map((folder) => (
            <button
              key={folder.key}
              type="button"
              className={`explorer-folder${query.key === folder.key ? " active" : ""}`}
              onClick={() => onOpenFolder(folder)}
            >
              <span>{folder.name}</span>
              <span className="hint">{folder.count}</span>
            </button>
          ))}
        </section>
      ) : null}

      {error ? (
        <Banner
          tone="error"
          title="Could not load this view"
          action={
            <button type="button" className="button small" onClick={onRetry}>
              Retry
            </button>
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
        <div className="explorer-table-wrap">
          <table aria-label="Dataset files">
            <thead>
              <tr>
                <th>Name</th>
                {columns.map((column) => (
                  <th key={column}>{COLUMN_HEADERS[column]}</th>
                ))}
                {hasActions ? <th aria-label="Actions" /> : null}
              </tr>
            </thead>
            <tbody>
              {page.items.map((item) => (
                <tr key={item.id} className={selectedId === item.id ? "explorer-row-selected" : undefined}>
                  <td>
                    <button
                      type="button"
                      className="explorer-item-name"
                      onClick={() => onSelect(item.id)}
                      title={item.note}
                    >
                      {item.name}
                    </button>
                    {item.path && item.path !== item.name ? (
                      <div className="mono explorer-item-path">{item.path}</div>
                    ) : null}
                  </td>
                  {columns.map((column) => (
                    <td key={column}>{renderCell(column, item)}</td>
                  ))}
                  {hasActions ? (
                    <td>
                      <div className="row explorer-actions">
                        {isPreviewable(item) ? (
                          <button type="button" className="button small" onClick={() => onSelect(item.id)}>
                            Preview
                          </button>
                        ) : item.url && item.available !== false ? (
                          <a className="button small" href={item.url} target="_blank" rel="noreferrer">
                            Open
                          </a>
                        ) : null}
                        {item.previewUrl ? (
                          <a className="button small" href={item.previewUrl} target="_blank" rel="noreferrer">
                            Landmarks
                          </a>
                        ) : null}
                        {item.manifestUrl ? (
                          <a className="button small" href={item.manifestUrl} target="_blank" rel="noreferrer">
                            Manifest
                          </a>
                        ) : null}
                        {item.sessionId ? (
                          <a className="button small" href={`#/review/${encodeURIComponent(item.sessionId)}`}>
                            Review
                          </a>
                        ) : null}
                      </div>
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
            <button
              type="button"
              className="button small"
              disabled={offset <= 0}
              onClick={() => onPage(Math.max(0, offset - limit))}
            >
              Previous
            </button>
            <button
              type="button"
              className="button small"
              disabled={offset + limit >= total}
              onClick={() => onPage(offset + limit)}
            >
              Next
            </button>
          </div>
        </div>
      ) : null}

      {selected ? (
        <section className="explorer-detail" aria-label="Selected item" ref={detailRef}>
          <div className="row space-between">
            <h2>{selected.name}</h2>
            <button type="button" className="button small" onClick={() => onSelect(null)}>
              Close
            </button>
          </div>

          {isPreviewable(selected) && !videoFailed ? (
            <video
              key={selected.id}
              className="video"
              src={selected.url}
              controls
              playsInline
              preload="metadata"
              onError={() => setVideoFailed(true)}
            />
          ) : null}
          {videoFailed ? <p className="hint">Preview could not be loaded. The file may be unavailable or unsupported.</p> : null}
          {selected.available === false ? (
            <p className="hint">No playable media is registered for this item.</p>
          ) : null}

          <div className="row wrap">
            {selected.url && selected.available !== false ? (
              <a className="button small" href={selected.url} target="_blank" rel="noreferrer">
                Open file
              </a>
            ) : null}
            {selected.downloadUrl && selected.available !== false ? (
              <a className="button small" href={selected.downloadUrl} target="_blank" rel="noreferrer">
                Download
              </a>
            ) : null}
            {selected.previewUrl ? (
              <a className="button small" href={selected.previewUrl} target="_blank" rel="noreferrer">
                Landmark preview
              </a>
            ) : null}
            {selected.manifestUrl ? (
              <a className="button small" href={selected.manifestUrl} target="_blank" rel="noreferrer">
                Manifest
              </a>
            ) : null}
            {selected.sessionId ? (
              <a className="button small" href={`#/review/${encodeURIComponent(selected.sessionId)}`}>
                Review session
              </a>
            ) : null}
          </div>

          <dl className="explorer-meta">
            <Meta label="ID" value={selected.id} mono />
            {selected.path ? <Meta label="Path" value={selected.path} mono /> : null}
            {selected.kind || selected.format ? (
              <Meta
                label="Kind"
                value={[selected.kind, selected.format].filter(Boolean).join(" · ")}
              />
            ) : null}
            {selected.participantCode ? <Meta label="Participant" value={selected.participantCode} mono /> : null}
            {selected.labelNe || selected.labelEn || selected.signId ? (
              <Meta
                label="Sign"
                value={
                  <>
                    {selected.labelNe ? <span lang="ne">{selected.labelNe}</span> : null}
                    {selected.labelNe && selected.labelEn ? " · " : null}
                    {selected.labelEn ?? null}
                    {selected.signId ? (
                      <>
                        {selected.labelNe || selected.labelEn ? " · " : null}
                        <span className="mono">{selected.signId}</span>
                      </>
                    ) : null}
                  </>
                }
              />
            ) : null}
            {selected.expectedSignId && selected.expectedSignId !== selected.signId ? (
              <Meta label="Expected sign" value={selected.expectedSignId} mono />
            ) : null}
            {selected.negativeClass ? <Meta label="Negative class" value={selected.negativeClass} /> : null}
            {selected.sessionId ? <Meta label="Session" value={selected.sessionId} mono /> : null}
            {selected.sampleId ? <Meta label="Sample" value={selected.sampleId} mono /> : null}
            {selected.exportId ? <Meta label="Export" value={selected.exportId} mono /> : null}
            {selected.repetitionIndex ? <Meta label="Repetition" value={selected.repetitionIndex} /> : null}
            {selected.version ? <Meta label="Version" value={selected.version} /> : null}
            {selected.durationMs !== undefined ? (
              <Meta label="Duration" value={formatDuration(selected.durationMs)} />
            ) : null}
            {selected.startMs !== undefined && selected.endMs !== undefined ? (
              <Meta
                label="Range"
                value={`${formatTimestamp(selected.startMs)}–${formatTimestamp(selected.endMs)}`}
                mono
              />
            ) : null}
            {selected.sizeBytes !== undefined ? <Meta label="Size" value={formatBytes(selected.sizeBytes)} /> : null}
            {selected.freeBytes !== undefined ? <Meta label="Free space" value={formatBytes(selected.freeBytes)} /> : null}
            {selected.sampleCount !== undefined ? <Meta label="Samples" value={selected.sampleCount} /> : null}
            {selected.excludedCount !== undefined ? <Meta label="Excluded" value={selected.excludedCount} /> : null}
            {selected.createdAtMs !== undefined ? (
              <Meta label="Created" value={formatDateTime(selected.createdAtMs)} />
            ) : null}
            {selected.completedAtMs !== undefined ? (
              <Meta label="Completed" value={formatDateTime(selected.completedAtMs)} />
            ) : null}
            {selected.updatedAtMs !== undefined ? (
              <Meta label="Updated" value={formatDateTime(selected.updatedAtMs)} />
            ) : null}
            {selected.processingState ? <Meta label="Processing" value={selected.processingState} /> : null}
            {selected.state ? <Meta label="State" value={selected.state} /> : null}
            {selected.sha256 ? <Meta label="SHA-256" value={shortSha(selected.sha256)} mono /> : null}
            {selected.manifestSha256 ? <Meta label="Manifest SHA-256" value={shortSha(selected.manifestSha256)} mono /> : null}
            {selected.available === false ? <Meta label="Availability" value={unavailableLabel(selected)} /> : null}
            {selected.note ? <Meta label="Note" value={selected.note} /> : null}
          </dl>
        </section>
      ) : null}
    </div>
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
          <button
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
              {item.available === false ? unavailableLabel(item) : item.state ?? item.kind ?? ""}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function ExplorerTileMedia({ item }: { item: ExplorerItem }) {
  const [thumbnailFailed, setThumbnailFailed] = useState(false);
  const thumbnailUrl = item.thumbnailUrl;
  const showThumbnail = Boolean(thumbnailUrl) && item.available !== false && !thumbnailFailed;

  return (
    <span className="explorer-tile-media">
      {showThumbnail && thumbnailUrl ? (
        <img src={thumbnailUrl} alt="" loading="lazy" onError={() => setThumbnailFailed(true)} />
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
  const { api } = useApp();
  const [query, setQuery] = useState<ExplorerQuery>(() => parseExplorerHash(window.location.hash));
  const [page, setPage] = useState<ExplorerPageView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [layout, setLayout] = useState<ExplorerLayout>(() => readExplorerLayout(browserStorage()));

  const queryKey = explorerQueryKey(query);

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

  // Dataset changes arrive over SSE; refetch quietly instead of offering a Refresh button.
  useEffect(() => {
    let timer: number | undefined;
    const unsubscribe = subscribeEvents((type) => {
      if (!["sample", "samples", "session", "export", "processing", "config"].includes(type)) return;
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => setReloadToken((token) => token + 1), 750);
    });
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      unsubscribe();
    };
  }, []);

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
      onCategory={(category) => navigate({ ...query, category, key: undefined, offset: 0 })}
      onGroup={(group) => navigate({ ...query, group, key: undefined, offset: 0 })}
      onSearch={(q) => navigate({ ...query, q: q || undefined, offset: 0 })}
      onSort={(sort) => navigate({ ...query, sort: sort || undefined, offset: 0 })}
      onOpenFolder={(folder) => navigate({ ...query, key: folder.key, offset: 0 })}
      onClearFolder={() => navigate({ ...query, key: undefined, offset: 0 })}
      onPage={(offset) => navigate({ ...query, offset })}
      onRetry={() => setReloadToken((token) => token + 1)}
    />
  );
}
