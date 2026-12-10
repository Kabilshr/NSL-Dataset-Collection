import { describe, expect, it } from "bun:test";
import {
  DEFAULT_EXPLORER_QUERY,
  EXPLORER_LAYOUT_STORAGE_KEY,
  explorerHash,
  explorerQueryKey,
  isPreviewable,
  isVideoItem,
  normalizeExplorerFolder,
  normalizeExplorerItem,
  normalizeExplorerPage,
  parseExplorerHash,
  readExplorerLayout,
  sameExplorerQuery,
  visibleColumns,
  writeExplorerLayout,
} from "./model";

describe("explorer query", () => {
  it("parses a deep link and round-trips it", () => {
    const query = parseExplorerHash(
      "#/explorer?category=positive&group=participant&key=NSL01&q=house&sort=name_desc&limit=25&offset=50",
    );
    expect(query).toEqual({
      category: "positive",
      group: "participant",
      key: "NSL01",
      q: "house",
      sort: "name_desc",
      limit: 25,
      offset: 50,
    });
    expect(parseExplorerHash(explorerHash(query))).toEqual(query);
  });

  it("falls back to defaults for unknown routes and values", () => {
    expect(parseExplorerHash("#/recordings").category).toBe(DEFAULT_EXPLORER_QUERY.category);
    const query = parseExplorerHash("#/explorer?category=bogus&group=sign&limit=0&offset=-4&sort=nope");
    expect(query.category).toBe("originals");
    expect(query.limit).toBe(1);
    expect(query.offset).toBe(0);
    expect(query.sort).toBe("created_desc");
  });

  it("compares by value, not identity", () => {
    const a = { category: "negative" as const, group: "sign" as const, key: "S1" };
    expect(sameExplorerQuery(a, { ...a })).toBe(true);
    expect(sameExplorerQuery(a, { ...a, key: "S2" })).toBe(false);
    expect(explorerQueryKey(a)).toBe(explorerQueryKey({ ...a }));
  });
});

describe("explorer normalisation", () => {
  it("accepts common field aliases for an unknown server item", () => {
    const item = normalizeExplorerItem({
      unexpected_id: "ignored-alias",
      file_name: "clip.webm",
      content_type: "video/webm",
      bytes: 2048,
      created_at: "2026-12-10T10:00:00Z",
      duration_ms: 1500,
      participant_code: "NSL02",
      label_ne: "घर",
      session_id: "ses_1",
      state: "approved",
      href: "/api/v1/files/clip.webm",
      path: "positive/NSL02/clip.webm",
    });
    expect(item.id).toBe("positive/NSL02/clip.webm");
    expect(item.name).toBe("clip.webm");
    expect(item.mimeType).toBe("video/webm");
    expect(item.sizeBytes).toBe(2048);
    expect(item.durationMs).toBe(1500);
    expect(item.participantCode).toBe("NSL02");
    expect(item.labelNe).toBe("घर");
    expect(item.url).toBe("/api/v1/files/clip.webm");
    expect(isVideoItem(item)).toBe(true);
  });

  it("normalises canonical fields and detects unavailable assets", () => {
    const item = normalizeExplorerItem({
      id: "s1",
      name: "clip.mp4",
      kind: "video",
      sizeBytes: 10,
      createdAtMs: 1000,
      durationMs: 2500,
      participantCode: "NSL01",
      labelNe: "खाना",
      labelEn: "Food",
      signId: "S1",
      sessionId: "ses_1",
      available: false,
      url: "/media/s1.mp4",
    });
    expect(item.name).toBe("clip.mp4");
    expect(isPreviewable(item)).toBe(false);
    expect(visibleColumns([item])).toEqual([
      "participant",
      "sign",
      "session",
      "duration",
      "size",
      "created",
      "status",
    ]);
  });

  it("maps the server explorer wire shape", () => {
    const item = normalizeExplorerItem({
      id: "sm_1",
      category: "positive",
      name: "घर · r1",
      kind: "positive",
      sampleId: "sm_1",
      sessionId: "ses_1",
      participantCode: "NSL01",
      signId: "S1",
      labelNe: "घर",
      labelEn: "House",
      expectedSignId: "S9",
      repetitionIndex: 1,
      version: 2,
      processingState: "ready",
      state: "approved",
      createdAtMs: 100,
      updatedAtMs: 200,
      startMs: 0,
      endMs: 1200,
      durationMs: 1200,
      sizeBytes: 9,
      url: "/api/v1/explorer/assets/clip_1/media",
      downloadUrl: "/api/v1/explorer/assets/clip_1/media?download=1",
      previewUrl: "/api/v1/explorer/assets/land_1/preview",
      mimeType: "video/mp4",
      available: true,
    });
    expect(item.name).toBe("घर · r1");
    expect(item.sampleId).toBe("sm_1");
    expect(item.expectedSignId).toBe("S9");
    expect(item.repetitionIndex).toBe(1);
    expect(item.version).toBe(2);
    expect(item.processingState).toBe("ready");
    expect(item.startMs).toBe(0);
    expect(item.endMs).toBe(1200);
    expect(item.downloadUrl).toBe("/api/v1/explorer/assets/clip_1/media?download=1");
    expect(item.previewUrl).toBe("/api/v1/explorer/assets/land_1/preview");
    expect(isPreviewable(item)).toBe(true);
  });

  it("uses path basename and string folders", () => {
    const item = normalizeExplorerItem({ path: "originals/NSL01/recording.webm" });
    expect(item.name).toBe("recording.webm");
    expect(item.id).toBe("originals/NSL01/recording.webm");
    expect(normalizeExplorerFolder("NSL01")).toEqual({ key: "NSL01", name: "NSL01", count: 0 });
  });

  it("normalises the page envelope with safe fallbacks", () => {
    const query = { category: "originals" as const, group: "sign" as const, limit: 50, offset: 0 };
    const page = normalizeExplorerPage(
      { folders: ["S1"], items: [{ name: "a" }, { name: "b" }], total: 2, limit: 10, offset: 0 },
      query,
    );
    expect(page.folders).toHaveLength(1);
    expect(page.items.map((item) => item.id)).toEqual(["item-0", "item-1"]);
    expect(page.total).toBe(2);

    const fallback = normalizeExplorerPage({ items: [{}] }, query);
    expect(fallback.total).toBe(1);
    expect(fallback.limit).toBe(50);
  });

  it("only offers columns backed by page data", () => {
    expect(visibleColumns([normalizeExplorerItem({ name: "manifest.csv" })])).toEqual([]);
    expect(visibleColumns([])).toEqual([]);
    expect(visibleColumns([normalizeExplorerItem({ name: "x", freeBytes: 10, path: "mnt/a" })])).toEqual([
      "free",
    ]);
  });

  it("does not treat arbitrary links as playable video", () => {
    const csv = normalizeExplorerItem({ name: "manifest.csv", mimeType: "text/csv", url: "/manifest.csv" });
    expect(isVideoItem(csv)).toBe(false);
    const noUrl = normalizeExplorerItem({ name: "clip.mp4", kind: "video" });
    expect(isVideoItem(noUrl)).toBe(false);
  });
});

describe("explorer layout preference", () => {
  function memoryStorage() {
    const values = new Map<string, string>();
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };
  }

  it("defaults to list and persists a chosen layout", () => {
    const storage = memoryStorage();
    expect(readExplorerLayout(null)).toBe("list");
    expect(readExplorerLayout(storage)).toBe("list");
    writeExplorerLayout("grid", storage);
    expect(storage.getItem(EXPLORER_LAYOUT_STORAGE_KEY)).toBe("grid");
    expect(readExplorerLayout(storage)).toBe("grid");
    writeExplorerLayout("list", storage);
    expect(readExplorerLayout(storage)).toBe("list");
  });

  it("ignores unknown stored values", () => {
    const storage = memoryStorage();
    storage.setItem(EXPLORER_LAYOUT_STORAGE_KEY, "mosaic");
    expect(readExplorerLayout(storage)).toBe("list");
  });

  it("never throws when storage is blocked", () => {
    const blocked = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readExplorerLayout(blocked)).toBe("list");
    expect(() => writeExplorerLayout("grid", blocked)).not.toThrow();
  });
});
