import {
  EXPLORER_CATEGORIES,
  EXPLORER_GROUPS,
  EXPLORER_SORTS,
  type ExplorerCategory,
  type ExplorerFolder,
  type ExplorerGroup,
  type ExplorerPage,
  type ExplorerQuery,
  type ExplorerSort,
} from "../api/explorer";

export const DEFAULT_EXPLORER_QUERY: ExplorerQuery = {
  category: "originals",
  group: "sign",
  limit: 50,
  offset: 0,
  sort: "created_desc",
};

export type ExplorerLayout = "list" | "grid";

export const EXPLORER_LAYOUT_STORAGE_KEY = "nsl.explorer.layout.v1";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Stored layout preference; invalid, missing or blocked storage falls back to list. */
export function readExplorerLayout(
  storage: Pick<StorageLike, "getItem"> | null | undefined,
): ExplorerLayout {
  try {
    return storage?.getItem(EXPLORER_LAYOUT_STORAGE_KEY) === "grid" ? "grid" : "list";
  } catch {
    return "list";
  }
}

export function writeExplorerLayout(
  layout: ExplorerLayout,
  storage: Pick<StorageLike, "setItem"> | null | undefined,
): void {
  try {
    storage?.setItem(EXPLORER_LAYOUT_STORAGE_KEY, layout);
  } catch {
    /* private mode or blocked storage: the in-memory choice still applies */
  }
}

export const CATEGORY_OPTIONS: ReadonlyArray<{ value: ExplorerCategory; label: string }> = [
  { value: "originals", label: "Originals" },
  { value: "positive", label: "Positive" },
  { value: "negative", label: "Negative" },
  { value: "exports", label: "Exports" },
  { value: "storage", label: "Storage" },
];

export const GROUP_OPTIONS: ReadonlyArray<{ value: ExplorerGroup; label: string }> = [
  { value: "sign", label: "Sign" },
  { value: "participant", label: "Participant" },
  { value: "session", label: "Session" },
  { value: "category", label: "Category" },
];

export const SORT_OPTIONS: ReadonlyArray<{ value: ExplorerSort | ""; label: string }> = [
  { value: "created_desc", label: "Newest first" },
  { value: "created", label: "Oldest first" },
  { value: "name", label: "Name A–Z" },
  { value: "name_desc", label: "Name Z–A" },
  { value: "size", label: "Smallest first" },
  { value: "size_desc", label: "Largest first" },
];

/** Canonical item shape the UI renders; server aliases are folded in by `normalizeExplorerItem`. */
export interface ExplorerItem {
  id: string;
  name: string;
  kind?: string;
  path?: string;
  format?: string;
  sizeBytes?: number;
  freeBytes?: number;
  createdAtMs?: number;
  updatedAtMs?: number;
  durationMs?: number;
  startMs?: number;
  endMs?: number;
  completedAtMs?: number;
  participantCode?: string;
  sessionId?: string;
  sampleId?: string;
  exportId?: string;
  signId?: string;
  labelNe?: string;
  labelEn?: string;
  expectedSignId?: string;
  negativeClass?: string;
  repetitionIndex?: number;
  version?: number;
  processingState?: string;
  state?: string;
  sha256?: string;
  mimeType?: string;
  url?: string;
  downloadUrl?: string;
  previewUrl?: string;
  thumbnailUrl?: string;
  manifestUrl?: string;
  manifestSha256?: string;
  sampleCount?: number;
  excludedCount?: number;
  available?: boolean;
  note?: string;
  mediaAssetId?: string;
  landmarkAssetId?: string;
  raw: Record<string, unknown>;
}

export interface ExplorerPageView {
  folders: ExplorerFolder[];
  items: ExplorerItem[];
  total: number;
  limit: number;
  offset: number;
}

export type ExplorerColumn =
  | "participant"
  | "sign"
  | "kind"
  | "session"
  | "duration"
  | "size"
  | "samples"
  | "excluded"
  | "free"
  | "created"
  | "status";

const COLUMN_ORDER: readonly ExplorerColumn[] = [
  "participant",
  "sign",
  "kind",
  "session",
  "duration",
  "size",
  "samples",
  "excluded",
  "free",
  "created",
  "status",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function firstText(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = text(record[key]);
    if (value) return value;
  }
  return undefined;
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function firstNumber(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = toNumber(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function toEpochMs(value: unknown): number | undefined {
  const numeric = toNumber(value);
  if (numeric !== undefined) return numeric;
  const raw = text(value);
  if (!raw) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function firstEpochMs(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = toEpochMs(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function toBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "true" || value === "yes") return true;
  if (value === 0 || value === "false" || value === "no") return false;
  return undefined;
}

function basename(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const normalised = path.replace(/[\\/]+$/, "");
  const parts = normalised.split(/[\\/]/);
  return parts[parts.length - 1] || undefined;
}

function linksUrl(record: Record<string, unknown>): string | undefined {
  const links = record["links"];
  if (!isRecord(links)) return undefined;
  return firstText(links, ["preview", "download", "media", "file", "self", "href", "url"]);
}

export function normalizeExplorerItem(value: unknown, index = 0): ExplorerItem {
  const raw = isRecord(value) ? value : {};
  const path = firstText(raw, ["path", "relPath", "relpath", "relativePath", "relative_path", "storagePath", "filePath", "location"]);
  const id =
    firstText(raw, ["id", "itemId", "assetId", "item_id", "asset_id", "sampleId", "exportId", "sessionId", "key", "path"]) ??
    `item-${index}`;
  const name =
    firstText(raw, [
      "name",
      "displayName",
      "fileName",
      "filename",
      "file_name",
      "labelNe",
      "label",
      "title",
      "key",
    ]) ??
    basename(path) ??
    id;

  const item: ExplorerItem = { id, name, raw };
  if (path) item.path = path;

  const kind = firstText(raw, ["kind", "type", "assetType", "asset_type"]);
  if (kind) item.kind = kind;

  const format = firstText(raw, ["format"]);
  if (format) item.format = format;

  const sizeBytes = firstNumber(raw, ["sizeBytes", "size_bytes", "size", "bytes", "fileSizeBytes", "fileSize", "file_size"]);
  if (sizeBytes !== undefined) item.sizeBytes = sizeBytes;

  const freeBytes = firstNumber(raw, ["freeBytes", "free_bytes", "free", "availableBytes", "available_bytes", "bytesFree"]);
  if (freeBytes !== undefined) item.freeBytes = freeBytes;

  const createdAtMs = firstEpochMs(raw, [
    "createdAtMs",
    "createdAt",
    "created_at",
    "created",
    "modifiedAtMs",
    "modifiedAt",
    "modified_at",
    "mtimeMs",
    "mtime",
    "updatedAt",
  ]);
  if (createdAtMs !== undefined) item.createdAtMs = createdAtMs;

  const durationMs =
    firstNumber(raw, ["durationMs", "duration_ms", "durationMillis"]) ??
    (() => {
      const seconds = firstNumber(raw, ["durationSeconds", "duration_seconds", "durationSec", "duration_s"]);
      return seconds === undefined ? undefined : Math.round(seconds * 1000);
    })();
  if (durationMs !== undefined) item.durationMs = durationMs;

  const participantCode = firstText(raw, [
    "participantCode",
    "participant_code",
    "participant",
    "participantId",
    "participant_id",
    "signerCode",
    "signer_code",
    "signer",
  ]);
  if (participantCode) item.participantCode = participantCode;

  const signId = firstText(raw, ["signId", "sign_id", "sign"]);
  if (signId) item.signId = signId;

  const labelNe = firstText(raw, ["labelNe", "label_ne", "nepaliLabel", "nepali"]);
  if (labelNe) item.labelNe = labelNe;

  const labelEn = firstText(raw, ["labelEn", "label_en", "englishLabel", "english"]);
  if (labelEn) item.labelEn = labelEn;

  const sessionId = firstText(raw, ["sessionId", "session_id", "session"]);
  if (sessionId) item.sessionId = sessionId;

  const sampleId = firstText(raw, ["sampleId", "sample_id"]);
  if (sampleId) item.sampleId = sampleId;

  const exportId = firstText(raw, ["exportId", "export_id"]);
  if (exportId) item.exportId = exportId;

  const expectedSignId = firstText(raw, ["expectedSignId", "expected_sign_id"]);
  if (expectedSignId) item.expectedSignId = expectedSignId;

  const negativeClass = firstText(raw, ["negativeClass", "negative_class"]);
  if (negativeClass) item.negativeClass = negativeClass;

  const repetitionIndex = firstNumber(raw, ["repetitionIndex", "repetition_index"]);
  if (repetitionIndex !== undefined) item.repetitionIndex = repetitionIndex;

  const version = firstNumber(raw, ["version"]);
  if (version !== undefined) item.version = version;

  const processingState = firstText(raw, ["processingState", "processing_state"]);
  if (processingState) item.processingState = processingState;

  const sampleCount = firstNumber(raw, ["sampleCount", "sample_count"]);
  if (sampleCount !== undefined) item.sampleCount = sampleCount;

  const excludedCount = firstNumber(raw, ["excludedCount", "excluded_count"]);
  if (excludedCount !== undefined) item.excludedCount = excludedCount;

  const sha256 = firstText(raw, ["sha256"]);
  if (sha256) item.sha256 = sha256;

  const manifestSha256 = firstText(raw, ["manifestSha256", "manifest_sha256"]);
  if (manifestSha256) item.manifestSha256 = manifestSha256;

  const startMs = firstNumber(raw, ["startMs", "start_ms"]);
  if (startMs !== undefined) item.startMs = startMs;

  const endMs = firstNumber(raw, ["endMs", "end_ms"]);
  if (endMs !== undefined) item.endMs = endMs;

  const completedAtMs = firstEpochMs(raw, ["completedAtMs", "completed_at_ms"]);
  if (completedAtMs !== undefined) item.completedAtMs = completedAtMs;

  const updatedAtMs = firstEpochMs(raw, ["updatedAtMs", "updated_at_ms"]);
  if (updatedAtMs !== undefined) item.updatedAtMs = updatedAtMs;

  const state = firstText(raw, ["state", "status"]);
  if (state) item.state = state;

  const mimeType = firstText(raw, ["mimeType", "mime_type", "mime", "contentType", "content_type"]);
  if (mimeType) item.mimeType = mimeType;

  const url =
    firstText(raw, [
      "url",
      "href",
      "streamUrl",
      "stream_url",
      "mediaUrl",
      "media_url",
      "videoUrl",
      "video_url",
      "clipUrl",
      "clip_url",
      "sourceUrl",
      "source_url",
      "fileUrl",
      "file_url",
      "assetUrl",
      "asset_url",
    ]) ?? linksUrl(raw);
  if (url) item.url = url;

  const downloadUrl = firstText(raw, ["downloadUrl", "download_url"]);
  if (downloadUrl) item.downloadUrl = downloadUrl;

  const previewUrl = firstText(raw, ["previewUrl", "preview_url"]);
  if (previewUrl) item.previewUrl = previewUrl;

  const thumbnailUrl = firstText(raw, [
    "thumbnailUrl",
    "thumbnail_url",
    "thumbUrl",
    "thumb_url",
    "thumbnail",
  ]);
  if (thumbnailUrl) item.thumbnailUrl = thumbnailUrl;

  const manifestUrl = firstText(raw, ["manifestUrl", "manifest_url"]);
  if (manifestUrl) item.manifestUrl = manifestUrl;

  const available = toBoolean(raw["available"] ?? raw["isAvailable"] ?? raw["is_available"]);
  const missing = toBoolean(raw["missing"] ?? raw["isMissing"] ?? raw["is_missing"] ?? raw["deleted"]);
  if (available !== undefined) item.available = available;
  else if (missing !== undefined) item.available = !missing;

  const note = firstText(raw, ["note", "message", "error", "reason"]);
  if (note) item.note = note;

  return item;
}

export function normalizeExplorerFolder(value: unknown, index = 0): ExplorerFolder | null {
  if (typeof value === "string") {
    const name = value.trim();
    return name ? { key: name, name, count: 0 } : null;
  }
  if (!isRecord(value)) return null;
  const key =
    firstText(value, ["key", "id", "name", "path"]) ?? `folder-${index}`;
  const name = firstText(value, ["name", "label", "title", "key"]) ?? key;
  const count = firstNumber(value, ["count", "itemCount", "item_count", "items", "files", "total", "size"]) ?? 0;
  return { key, name, count };
}

export function normalizeExplorerPage(
  page: ExplorerPage | null | undefined,
  query: ExplorerQuery,
): ExplorerPageView {
  const itemsRaw = Array.isArray(page?.items) ? page.items : [];
  const foldersRaw = Array.isArray(page?.folders) ? page.folders : [];
  const items = itemsRaw.map((value, index) => normalizeExplorerItem(value, index));
  const folders = foldersRaw
    .map((value, index) => normalizeExplorerFolder(value, index))
    .filter((folder): folder is ExplorerFolder => folder !== null);
  const limit = Math.max(1, toNumber(page?.limit) ?? query.limit ?? 50);
  const offset = Math.max(0, toNumber(page?.offset) ?? query.offset ?? 0);
  const total = Math.max(0, toNumber(page?.total) ?? offset + items.length);
  return { folders, items, total, limit, offset };
}

const VIDEO_EXTENSIONS = [".mp4", ".webm", ".mov", ".mkv", ".m4v", ".avi"];

export function isVideoItem(item: ExplorerItem): boolean {
  if (!item.url) return false;
  const mime = item.mimeType?.toLowerCase() ?? "";
  if (mime.startsWith("video/")) return true;
  const kind = item.kind?.toLowerCase() ?? "";
  if (/(video|original|recording|clip|footage)/.test(kind)) return true;
  const target = (item.path ?? item.url).toLowerCase().split("?")[0] ?? "";
  return VIDEO_EXTENSIONS.some((extension) => target.endsWith(extension));
}

export function isPreviewable(item: ExplorerItem): boolean {
  return item.available !== false && isVideoItem(item);
}

/** Columns are rendered only when at least one item on the page has that data. */
export function visibleColumns(items: readonly ExplorerItem[]): ExplorerColumn[] {
  const present = new Set<ExplorerColumn>();
  const kinds = new Set<string>();
  for (const item of items) {
    if (item.participantCode) present.add("participant");
    if (item.labelNe || item.labelEn || item.signId) present.add("sign");
    if (item.kind) kinds.add(item.kind);
    if (item.sessionId) present.add("session");
    if (item.durationMs !== undefined) present.add("duration");
    if (item.sizeBytes !== undefined) present.add("size");
    if (item.sampleCount !== undefined) present.add("samples");
    if (item.excludedCount !== undefined) present.add("excluded");
    if (item.freeBytes !== undefined) present.add("free");
    if (item.createdAtMs !== undefined) present.add("created");
    if (item.state || item.available === false) present.add("status");
  }
  // Kind is only informative when a category mixes assets (for example storage).
  if (kinds.size > 1) present.add("kind");
  return COLUMN_ORDER.filter((column) => present.has(column));
}

export function explorerQueryKey(query: ExplorerQuery): string {
  return [
    query.category,
    query.group,
    query.key ?? "",
    query.q ?? "",
    query.limit ?? "",
    query.offset ?? "",
    query.sort ?? "",
  ].join("\u0000");
}

export function sameExplorerQuery(a: ExplorerQuery, b: ExplorerQuery): boolean {
  return explorerQueryKey(a) === explorerQueryKey(b);
}

function isCategory(value: string): value is ExplorerCategory {
  return (EXPLORER_CATEGORIES as readonly string[]).includes(value);
}

function isGroup(value: string): value is ExplorerGroup {
  return (EXPLORER_GROUPS as readonly string[]).includes(value);
}

function isSort(value: string): value is ExplorerSort {
  return (EXPLORER_SORTS as readonly string[]).includes(value);
}

export function parseExplorerHash(hash: string): ExplorerQuery {
  const raw = hash.replace(/^#\/?/, "");
  const separator = raw.indexOf("?");
  const path = separator === -1 ? raw : raw.slice(0, separator);
  if (path.split("/")[0] !== "explorer" || separator === -1) {
    return { ...DEFAULT_EXPLORER_QUERY };
  }

  const params = new URLSearchParams(raw.slice(separator + 1));
  const query: ExplorerQuery = { ...DEFAULT_EXPLORER_QUERY };

  const category = params.get("category");
  if (category && isCategory(category)) query.category = category;
  const group = params.get("group");
  if (group && isGroup(group)) query.group = group;

  const key = text(params.get("key"));
  if (key) query.key = key;
  const q = text(params.get("q"));
  if (q) query.q = q;
  const sort = params.get("sort");
  if (sort && isSort(sort)) query.sort = sort;

  const limit = toNumber(params.get("limit"));
  if (limit !== undefined) query.limit = Math.min(200, Math.max(1, Math.round(limit)));
  const offset = toNumber(params.get("offset"));
  if (offset !== undefined) query.offset = Math.max(0, Math.round(offset));

  return query;
}

export function explorerHash(query: ExplorerQuery): string {
  const params = new URLSearchParams();
  params.set("category", query.category);
  params.set("group", query.group);
  if (query.key) params.set("key", query.key);
  if (query.q) params.set("q", query.q);
  if (query.sort) params.set("sort", query.sort);
  if (query.limit !== undefined && query.limit !== DEFAULT_EXPLORER_QUERY.limit) {
    params.set("limit", String(query.limit));
  }
  if (query.offset) params.set("offset", String(query.offset));
  return `#/explorer?${params.toString()}`;
}
