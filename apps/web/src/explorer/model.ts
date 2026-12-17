import {
  EXPLORER_CATEGORIES,
  EXPLORER_GROUPS,
  EXPLORER_SORTS,
  type ExplorerAssetStatus,
  type ExplorerCategory,
  type ExplorerFolder,
  type ExplorerFolderCoverage,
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
  { value: "positive", label: "Signs" },
  { value: "negative", label: "Unknown" },
  { value: "exports", label: "Exports" },
  { value: "storage", label: "Storage" },
];

export const GROUP_OPTIONS: ReadonlyArray<{ value: ExplorerGroup; label: string }> = [
  { value: "sign", label: "Sign" },
  { value: "participant", label: "Participant" },
  { value: "session", label: "Session" },
  { value: "category", label: "Category" },
];

export type ExplorerFilterKey =
  | "participant"
  | "session"
  | "sign"
  | "vocabularySetId"
  | "negativeClass"
  | "reviewState"
  | "processingState"
  | "assetVersion"
  | "video"
  | "landmarks"
  | "volume";

export const EXPLORER_FILTER_KEYS: readonly ExplorerFilterKey[] = [
  "participant",
  "session",
  "sign",
  "vocabularySetId",
  "negativeClass",
  "reviewState",
  "processingState",
  "assetVersion",
  "video",
  "landmarks",
  "volume",
];

export type ExplorerFilterPatch = Partial<Pick<ExplorerQuery, ExplorerFilterKey>>;

const SORT_LABELS: Record<ExplorerSort, string> = {
  created_desc: "Newest first",
  created: "Oldest first",
  name: "Name A–Z",
  name_desc: "Name Z–A",
  size: "Smallest first",
  size_desc: "Largest first",
  duration: "Duration, shortest",
  duration_desc: "Duration, longest",
  participant: "Participant A–Z",
  participant_desc: "Participant Z–A",
  repetition: "Repetition, first",
  repetition_desc: "Repetition, last",
};

const BASE_SORT_VALUES: readonly ExplorerSort[] = ["created_desc", "created", "name", "name_desc", "size", "size_desc"];

/**
 * Sort choices that the inventory can actually order for a category. Offering
 * repetition for exports would be a control that silently does nothing, so
 * unsupported sorts are not rendered.
 */
export function sortValuesForCategory(category: ExplorerCategory): ExplorerSort[] {
  const values = [...BASE_SORT_VALUES];
  if (category !== "exports") {
    values.push("duration", "duration_desc", "participant", "participant_desc");
  }
  if (category === "positive" || category === "negative") {
    values.push("repetition", "repetition_desc");
  }
  return values;
}

export function sortOptionsForCategory(
  category: ExplorerCategory,
): ReadonlyArray<{ value: ExplorerSort; label: string }> {
  return sortValuesForCategory(category).map((value) => ({ value, label: SORT_LABELS[value] }));
}

export function sortAllowedForCategory(category: ExplorerCategory, sort: ExplorerSort | undefined): boolean {
  return !sort || sortValuesForCategory(category).includes(sort);
}

/** Filters with a real effect for the selected category. */
export function filterKeysForCategory(category: ExplorerCategory): ExplorerFilterKey[] {
  switch (category) {
    case "originals":
      return ["participant", "vocabularySetId", "volume"];
    case "positive":
      return [
        "participant",
        "session",
        "sign",
        "vocabularySetId",
        "reviewState",
        "processingState",
        "video",
        "landmarks",
      ];
    case "negative":
      return [
        "participant",
        "session",
        "sign",
        "vocabularySetId",
        "negativeClass",
        "reviewState",
        "processingState",
        "video",
        "landmarks",
      ];
    case "storage":
      // Storage rows are assets, not samples: a "missing clip/landmark" filter
      // would describe a sample the row may not belong to. Keep the asset-scoped
      // filters only until the backend defines storage-level status semantics.
      return ["participant", "session", "sign", "vocabularySetId", "assetVersion", "volume"];
    case "exports":
      return [];
  }
}

export function clearedFilterPatch(): ExplorerFilterPatch {
  return {
    participant: undefined,
    session: undefined,
    sign: undefined,
    vocabularySetId: undefined,
    negativeClass: undefined,
    reviewState: undefined,
    processingState: undefined,
    assetVersion: undefined,
    video: undefined,
    landmarks: undefined,
    volume: undefined,
  };
}

export function hasActiveFilters(query: ExplorerQuery): boolean {
  return EXPLORER_FILTER_KEYS.some((key) => {
    const value = query[key];
    return value !== undefined && value !== "";
  });
}

/** Drops filters the new category cannot honour so a stale filter never empties the view silently. */
export function clearUnsupportedFilters(query: ExplorerQuery, category: ExplorerCategory): ExplorerQuery {
  const allowed = new Set<ExplorerFilterKey>(filterKeysForCategory(category));
  const next: ExplorerQuery = { ...query, category };
  for (const key of EXPLORER_FILTER_KEYS) {
    if (!allowed.has(key)) next[key] = undefined;
  }
  if (!sortAllowedForCategory(category, next.sort)) next.sort = undefined;
  return next;
}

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
  /** Landmark frame count for a landmark artifact. */
  frames?: number;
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
  /** Sample annotation version (`sm.version`). */
  version?: number;
  /** Processed-asset version (`clip-vN.mp4`), when the server can derive it. */
  assetVersion?: number;
  /** Server verdict for the sample's clip: current, stale or missing. */
  videoStatus?: ExplorerAssetStatus;
  /** Server verdict for the sample's landmark file: current, stale or missing. */
  landmarkStatus?: ExplorerAssetStatus;
  processingState?: string;
  state?: string;
  volumeId?: string;
  volumeName?: string;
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
  | "version"
  | "video"
  | "landmarks"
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
  "version",
  "video",
  "landmarks",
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

function assetStatusFrom(value: unknown): ExplorerAssetStatus | undefined {
  const raw = text(value)?.toLowerCase();
  return raw === "current" || raw === "stale" || raw === "present" || raw === "missing"
    ? raw
    : undefined;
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

  const frames = firstNumber(raw, ["frames", "frameCount", "frame_count"]);
  if (frames !== undefined) item.frames = frames;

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

  const assetVersion = firstNumber(raw, [
    "assetVersion",
    "asset_version",
    "mediaVersion",
    "media_version",
    "versionNumber",
    "version_number",
  ]);
  if (assetVersion !== undefined) item.assetVersion = assetVersion;

  // Status comes from the server's current-version check; a path pattern is
  // not proof and is never inferred on the client.
  const videoStatus = assetStatusFrom(raw["videoStatus"] ?? raw["video_status"]);
  if (videoStatus) item.videoStatus = videoStatus;
  const landmarkStatus = assetStatusFrom(raw["landmarkStatus"] ?? raw["landmark_status"]);
  if (landmarkStatus) item.landmarkStatus = landmarkStatus;

  const volumeId = firstText(raw, ["volumeId", "volume_id"]);
  if (volumeId) item.volumeId = volumeId;

  const volumeName = firstText(raw, ["volumeName", "volume_name", "volumeLabel", "volume_label"]);
  if (volumeName) item.volumeName = volumeName;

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

function normalizeFolderCoverage(value: Record<string, unknown>): ExplorerFolderCoverage | undefined {
  const source = isRecord(value["coverage"]) ? value["coverage"] : value;
  const items = firstNumber(source, ["items", "count", "itemCount", "item_count"]);
  const video = firstNumber(source, ["video", "videoCount", "video_count"]);
  const landmarks = firstNumber(source, ["landmarks", "landmarkCount", "landmark_count"]);
  const complete = firstNumber(source, ["complete", "completeCount", "complete_count"]);
  if (video === undefined && landmarks === undefined && complete === undefined) return undefined;
  // Coverage is only honest when the server actually checked current versions;
  // an absent block stays absent instead of becoming 0/0.
  return {
    items: items ?? 0,
    video: video ?? 0,
    landmarks: landmarks ?? 0,
    complete: complete ?? 0,
  };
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
  const folder: ExplorerFolder = { key, name, count };
  const coverage = normalizeFolderCoverage(value);
  if (coverage) folder.coverage = coverage;
  const sizeBytes = firstNumber(value, ["sizeBytes", "size_bytes"]);
  if (sizeBytes !== undefined) folder.sizeBytes = sizeBytes;
  return folder;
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

export interface ExplorerExportSnapshot {
  exportId: string;
  name?: string;
  state?: string;
  clipCount?: number;
  excludedCount?: number;
  /** Total files recorded by the export, independent of the current page. */
  total?: number;
  offset: number;
  limit?: number;
  hasMore: boolean;
  /** "verified" only when the manifest matches its registered checksum. */
  manifestIntegrity?: "verified" | "unverified";
  manifestNote?: string;
  manifestSha256?: string;
  computedManifestSha256?: string;
  createdAtMs?: number;
  files: ExplorerItem[];
}

/**
 * Normalises the frozen export listing. The snapshot is distinct from the live
 * inventory: a file marked `present: false` is shown as missing, never as a
 * browsable asset, and an absent `present` field stays unknown.
 */
export function normalizeExplorerExportFiles(
  payload: unknown,
  exportId: string,
): ExplorerExportSnapshot {
  const raw = isRecord(payload) ? payload : {};
  const filesRaw = Array.isArray(raw["files"]) ? raw["files"] : [];
  const files = filesRaw.map((value, index) => {
    const record = isRecord(value) ? value : {};
    const item = normalizeExplorerItem(record, index);
    const filePath = firstText(record, ["path", "relPath", "relpath"]);
    const sampleId = firstText(record, ["sampleId", "sample_id"]);
    item.id = filePath ?? sampleId ?? `file-${index}`;
    item.name = basename(filePath) ?? item.name;
    const present = toBoolean(record["present"] ?? record["exists"] ?? record["isPresent"]);
    if (present !== undefined) item.available = present;
    // The snapshot endpoint streams `url`; the same handler switches to an
    // attachment with download=1.
    if (item.url) {
      item.downloadUrl = `${item.url}${item.url.includes("?") ? "&" : "?"}download=1`;
    }
    return item;
  });

  const offset = Math.max(0, firstNumber(raw, ["offset"]) ?? 0);
  const total = firstNumber(raw, ["total", "count"]);
  const declaredMore = toBoolean(raw["hasMore"] ?? raw["has_more"]);
  const snapshot: ExplorerExportSnapshot = {
    exportId: firstText(raw, ["exportId", "export_id"]) ?? exportId,
    offset,
    hasMore: declaredMore ?? (total !== undefined ? offset + files.length < total : false),
    files,
  };
  const name = firstText(raw, ["name"]);
  if (name) snapshot.name = name;
  const state = firstText(raw, ["state", "status"]);
  if (state) snapshot.state = state;
  const clipCount = firstNumber(raw, ["clipCount", "clip_count"]);
  if (clipCount !== undefined) snapshot.clipCount = clipCount;
  const excludedCount = firstNumber(raw, ["excludedCount", "excluded_count"]);
  if (excludedCount !== undefined) snapshot.excludedCount = excludedCount;
  const limit = firstNumber(raw, ["limit"]);
  if (limit !== undefined) snapshot.limit = limit;
  if (total !== undefined) snapshot.total = total;
  const integrity = firstText(raw, ["manifestIntegrity", "manifest_integrity"]);
  if (integrity === "verified" || integrity === "unverified") snapshot.manifestIntegrity = integrity;
  const manifestNote = firstText(raw, ["manifestNote", "manifest_note"]);
  if (manifestNote) snapshot.manifestNote = manifestNote;
  const manifestSha256 = firstText(raw, ["manifestSha256", "manifest_sha256"]);
  if (manifestSha256) snapshot.manifestSha256 = manifestSha256;
  const computedSha = firstText(raw, ["computedManifestSha256", "computed_manifest_sha256"]);
  if (computedSha) snapshot.computedManifestSha256 = computedSha;
  const createdAtMs = firstEpochMs(raw, ["createdAtMs", "created_at_ms"]);
  if (createdAtMs !== undefined) snapshot.createdAtMs = createdAtMs;
  return snapshot;
}

/**
 * Appends a later export page to the loaded snapshot. Returns null when the
 * page belongs to another export, so a late response can never leak files into
 * the export the user is now looking at.
 */
export function mergeExplorerExportPage(
  current: ExplorerExportSnapshot,
  page: ExplorerExportSnapshot,
): ExplorerExportSnapshot | null {
  if (current.exportId !== page.exportId) return null;
  const seen = new Set(current.files.map((file) => file.id));
  return {
    ...page,
    files: [...current.files, ...page.files.filter((file) => !seen.has(file.id))],
  };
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
    if (item.version !== undefined || item.assetVersion !== undefined) present.add("version");
    if (item.videoStatus) present.add("video");
    if (item.landmarkStatus) present.add("landmarks");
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
    query.participant ?? "",
    query.session ?? "",
    query.sign ?? "",
    query.vocabularySetId ?? "",
    query.negativeClass ?? "",
    query.reviewState ?? "",
    query.processingState ?? "",
    query.assetVersion ?? "",
    query.video ?? "",
    query.landmarks ?? "",
    query.volume ?? "",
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

function assetVersionFromText(value: string | null): number | undefined {
  const raw = text(value);
  if (!raw || !/^[1-9]\d{0,6}$/.test(raw)) return undefined;
  return Number(raw);
}

function filterParam(params: URLSearchParams, name: string): string | undefined {
  return text(params.get(name));
}

function assetFilterParam(params: URLSearchParams, name: string): ExplorerAssetStatus | undefined {
  return assetStatusFrom(params.get(name));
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
  if (sort && isSort(sort) && sortAllowedForCategory(query.category, sort)) query.sort = sort;

  const participant = filterParam(params, "participant");
  if (participant) query.participant = participant;
  const session = filterParam(params, "session");
  if (session) query.session = session;
  const sign = filterParam(params, "sign");
  if (sign) query.sign = sign;
  const vocabularySetId = filterParam(params, "vocabularySetId");
  if (vocabularySetId) query.vocabularySetId = vocabularySetId;
  const negativeClass = filterParam(params, "negativeClass");
  if (negativeClass) query.negativeClass = negativeClass;
  const reviewState = filterParam(params, "reviewState");
  if (reviewState) query.reviewState = reviewState;
  const processingState = filterParam(params, "processingState");
  if (processingState) query.processingState = processingState;
  const assetVersion = assetVersionFromText(params.get("assetVersion"));
  if (assetVersion !== undefined) query.assetVersion = assetVersion;
  const video = assetFilterParam(params, "video");
  if (video) query.video = video;
  const landmarks = assetFilterParam(params, "landmarks");
  if (landmarks) query.landmarks = landmarks;
  const volume = filterParam(params, "volume");
  if (volume) query.volume = volume;

  const limit = toNumber(params.get("limit"));
  if (limit !== undefined) query.limit = Math.min(200, Math.max(1, Math.round(limit)));
  const offset = toNumber(params.get("offset"));
  if (offset !== undefined) query.offset = Math.max(0, Math.round(offset));

  // A deep link may carry a filter the category cannot act on. Dropping it here
  // is honest: the UI never silently applies a hidden filter the user cannot see
  // or clear individually.
  return clearUnsupportedFilters(query, query.category);
}

export function explorerHash(query: ExplorerQuery): string {
  const params = new URLSearchParams();
  params.set("category", query.category);
  params.set("group", query.group);
  if (query.key) params.set("key", query.key);
  if (query.q) params.set("q", query.q);
  if (query.participant) params.set("participant", query.participant);
  if (query.session) params.set("session", query.session);
  if (query.sign) params.set("sign", query.sign);
  if (query.vocabularySetId) params.set("vocabularySetId", query.vocabularySetId);
  if (query.negativeClass) params.set("negativeClass", query.negativeClass);
  if (query.reviewState) params.set("reviewState", query.reviewState);
  if (query.processingState) params.set("processingState", query.processingState);
  if (query.assetVersion !== undefined) params.set("assetVersion", String(query.assetVersion));
  if (query.video) params.set("video", query.video);
  if (query.landmarks) params.set("landmarks", query.landmarks);
  if (query.volume) params.set("volume", query.volume);
  if (query.sort) params.set("sort", query.sort);
  if (query.limit !== undefined && query.limit !== DEFAULT_EXPLORER_QUERY.limit) {
    params.set("limit", String(query.limit));
  }
  if (query.offset) params.set("offset", String(query.offset));
  return `#/explorer?${params.toString()}`;
}
