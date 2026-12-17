/**
 * Dataset Explorer API contract.
 *
 * The server wire shape is locked in `openapi.yaml`; `items` is still typed as
 * `unknown[]` so an added or renamed field degrades gracefully instead of
 * breaking the view. Normalisation lives in `src/explorer/model.ts`.
 *
 * GET /api/v1/explorer?category=&group=&key=&q=&limit=&offset=&sort=
 *   &participant=&session=&sign=&vocabularySetId=&negativeClass=&reviewState=&processingState=
 *   &assetVersion=&video=&landmarks=&volume=
 *
 * The filter parameters are additive: an older server ignores them instead of
 * failing. `assetVersion` is a positive integer sample version. `video` and
 * `landmarks` accept `current`, `stale`, `present` or `missing`; an empty value
 * means "any".
 */
export const EXPLORER_CATEGORIES = ["originals", "positive", "negative", "exports", "storage"] as const;
export type ExplorerCategory = (typeof EXPLORER_CATEGORIES)[number];

export const EXPLORER_GROUPS = ["sign", "participant", "session", "category"] as const;
export type ExplorerGroup = (typeof EXPLORER_GROUPS)[number];

/** Values understood by the server's explorer ordering. */
export const EXPLORER_SORTS = [
  "name",
  "name_desc",
  "created",
  "created_desc",
  "size",
  "size_desc",
  "duration",
  "duration_desc",
  "participant",
  "participant_desc",
  "repetition",
  "repetition_desc",
] as const;
export type ExplorerSort = (typeof EXPLORER_SORTS)[number];

/** Current/stale/missing status of a sample's clip or landmark artifact. */
export const EXPLORER_ASSET_STATUSES = ["current", "stale", "present", "missing"] as const;
export type ExplorerAssetStatus = (typeof EXPLORER_ASSET_STATUSES)[number];

export interface ExplorerQuery {
  category: ExplorerCategory;
  group: ExplorerGroup;
  /** Current folder key within the grouping (for example NSL01, a session id or a sign id). */
  key?: string;
  q?: string;
  /** Participant code (for example NSL01). */
  participant?: string;
  /** Session id. */
  session?: string;
  /** Sign id or folder key used by the sign grouping. */
  sign?: string;
  /** Explicit session vocabulary-set origin membership; legacy sessions stay globally browsable. */
  vocabularySetId?: string;
  /** Negative class (`idle`, `transition`, …); only meaningful for negative samples. */
  negativeClass?: string;
  /** Sample review state (`proposed`, `reviewed`, …). */
  reviewState?: string;
  /** Processing lifecycle (`ready`, `outdated`, `failed`, …). */
  processingState?: string;
  /** One explicit sample/asset version number. */
  assetVersion?: number;
  /** Clip coverage for the sample's current version. */
  video?: ExplorerAssetStatus;
  /** Landmark/feature coverage for the sample's current version. */
  landmarks?: ExplorerAssetStatus;
  /** Registered storage volume id. */
  volume?: string;
  limit?: number;
  offset?: number;
  sort?: ExplorerSort;
}

/**
 * Per-folder current-version coverage. A member counts as covered only when a
 * clip or landmark is registered for the sample's current version;
 * `complete` means both are registered, not that files are accessible.
 */
export interface ExplorerFolderCoverage {
  items: number;
  video: number;
  landmarks: number;
  complete: number;
}

export interface ExplorerFolder {
  key: string;
  name: string;
  count: number;
  /** Populated for sample categories (positive/negative) only. */
  coverage?: ExplorerFolderCoverage;
  /** Summed registered bytes for originals/storage folders. */
  sizeBytes?: number;
}

export interface ExplorerPage {
  folders?: unknown;
  items?: unknown;
  total?: unknown;
  limit?: unknown;
  offset?: unknown;
}

/**
 * Frozen file listing for one completed export:
 * GET /api/v1/explorer/exports/{exportId}/files
 * `files` stays unknown for the same additive-wire reason as `items`.
 */
export interface ExplorerExportFilesPage {
  exportId?: string;
  name?: string;
  state?: string;
  clipCount?: number;
  excludedCount?: number;
  total?: number;
  limit?: number;
  offset?: number;
  hasMore?: boolean;
  /** "verified" means the manifest bytes matched the registered checksum. */
  manifestIntegrity?: "verified" | "unverified";
  manifestNote?: string;
  manifestSha256?: string;
  computedManifestSha256?: string;
  datasetId?: string;
  formatVersion?: string;
  createdAtMs?: number;
  /** Remains unknown because file entries are normalised defensively. */
  files?: unknown;
}
