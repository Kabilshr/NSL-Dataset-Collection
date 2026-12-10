/**
 * Dataset Explorer API contract.
 *
 * The server wire shape is locked in `openapi.yaml`; `items` is still typed as
 * `unknown[]` so an added or renamed field degrades gracefully instead of
 * breaking the view. Normalisation lives in `src/explorer/model.ts`.
 *
 * GET /api/v1/explorer?category=&group=&key=&q=&limit=&offset=&sort=
 */
export const EXPLORER_CATEGORIES = ["originals", "positive", "negative", "exports", "storage"] as const;
export type ExplorerCategory = (typeof EXPLORER_CATEGORIES)[number];

export const EXPLORER_GROUPS = ["sign", "participant", "session", "category"] as const;
export type ExplorerGroup = (typeof EXPLORER_GROUPS)[number];

/** Values understood by the server's explorer ordering. */
export const EXPLORER_SORTS = ["name", "name_desc", "created", "created_desc", "size", "size_desc"] as const;
export type ExplorerSort = (typeof EXPLORER_SORTS)[number];

export interface ExplorerQuery {
  category: ExplorerCategory;
  group: ExplorerGroup;
  /** Current folder key within the grouping (for example NSL01, a session id or a sign id). */
  key?: string;
  q?: string;
  limit?: number;
  offset?: number;
  sort?: ExplorerSort;
}

export interface ExplorerFolder {
  key: string;
  name: string;
  count: number;
}

export interface ExplorerPage {
  folders?: unknown;
  items?: unknown;
  total?: unknown;
  limit?: unknown;
  offset?: unknown;
}
