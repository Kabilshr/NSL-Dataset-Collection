import { describe, expect, it } from "bun:test";
import {
  DEFAULT_EXPLORER_QUERY,
  EXPLORER_LAYOUT_STORAGE_KEY,
  clearUnsupportedFilters,
  clearedFilterPatch,
  explorerHash,
  filterKeysForCategory,
  hasActiveFilters,
  explorerQueryKey,
  isPreviewable,
  mergeExplorerExportPage,
  isVideoItem,
  normalizeExplorerExportFiles,
  normalizeExplorerFolder,
  normalizeExplorerItem,
  normalizeExplorerPage,
  parseExplorerHash,
  readExplorerLayout,
  sameExplorerQuery,
  sortValuesForCategory,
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

  it("round-trips the additive inventory filters", () => {
    const negative = parseExplorerHash(
      "#/explorer?category=negative&group=session&participant=NSL01&session=ses_1&sign=S1" +
        "&negativeClass=idle&reviewState=reviewed&processingState=ready" +
        "&video=current&landmarks=stale&sort=repetition_desc&limit=25&offset=50",
    );
    expect(negative).toEqual({
      category: "negative",
      group: "session",
      participant: "NSL01",
      session: "ses_1",
      sign: "S1",
      negativeClass: "idle",
      reviewState: "reviewed",
      processingState: "ready",
      video: "current",
      landmarks: "stale",
      sort: "repetition_desc",
      limit: 25,
      offset: 50,
    });
    expect(parseExplorerHash(explorerHash(negative))).toEqual(negative);

    const storage = parseExplorerHash(
      "#/explorer?category=storage&group=participant&participant=NSL02&session=ses_2" +
        "&sign=S2&assetVersion=2&volume=vol_1&sort=duration_desc&limit=25&offset=0",
    );
    expect(storage).toEqual({
      category: "storage",
      group: "participant",
      participant: "NSL02",
      session: "ses_2",
      sign: "S2",
      assetVersion: 2,
      volume: "vol_1",
      sort: "duration_desc",
      limit: 25,
      offset: 0,
    });
    expect(parseExplorerHash(explorerHash(storage))).toEqual(storage);
  });

  it("round-trips a vocabulary set filter deep link", () => {
    const positive = parseExplorerHash(
      "#/explorer?category=positive&group=sign&vocabularySetId=set_1&participant=NSL01",
    );
    expect(positive.vocabularySetId).toBe("set_1");
    expect(parseExplorerHash(explorerHash(positive))).toEqual(positive);

    const exportsQuery = parseExplorerHash("#/explorer?category=exports&vocabularySetId=set_1");
    expect(exportsQuery.vocabularySetId).toBeUndefined();

    expect(hasActiveFilters({ category: "positive", group: "sign", vocabularySetId: "set_1" })).toBe(true);
    expect(clearUnsupportedFilters({ category: "positive", group: "sign", vocabularySetId: "set_1" }, "exports").vocabularySetId).toBeUndefined();
    expect(filterKeysForCategory("originals")).toContain("vocabularySetId");
    expect(filterKeysForCategory("positive")).toContain("vocabularySetId");
    expect(filterKeysForCategory("negative")).toContain("vocabularySetId");
    expect(filterKeysForCategory("storage")).toContain("vocabularySetId");
  });

  it("drops filters the deep-linked category cannot act on", () => {
    const positive = parseExplorerHash(
      "#/explorer?category=positive&negativeClass=idle&assetVersion=2&volume=vol_1&video=current",
    );
    expect(positive.negativeClass).toBeUndefined();
    expect(positive.assetVersion).toBeUndefined();
    expect(positive.volume).toBeUndefined();
    expect(positive.video).toBe("current");

    const storage = parseExplorerHash(
      "#/explorer?category=storage&video=current&landmarks=missing&negativeClass=idle",
    );
    expect(storage.video).toBeUndefined();
    expect(storage.landmarks).toBeUndefined();
    expect(storage.negativeClass).toBeUndefined();
  });

  it("accepts numeric asset versions and ignores invalid filter values", () => {
    const numeric = parseExplorerHash("#/explorer?category=storage&assetVersion=3&video=0&landmarks=no");
    expect(numeric.assetVersion).toBe(3);
    expect(numeric.video).toBeUndefined();
    expect(numeric.landmarks).toBeUndefined();

    const invalid = parseExplorerHash(
      "#/explorer?category=storage&assetVersion=nope&video=history&landmarks=sometimes",
    );
    expect(invalid.assetVersion).toBeUndefined();
    expect(invalid.video).toBeUndefined();
    expect(invalid.landmarks).toBeUndefined();
  });

  it("ignores a sort the category cannot honour", () => {
    expect(parseExplorerHash("#/explorer?category=exports&sort=repetition").sort).toBe("created_desc");
    expect(parseExplorerHash("#/explorer?category=negative&sort=repetition").sort).toBe("repetition");
  });

  it("compares queries with different filters as different", () => {
    const base = { category: "originals" as const, group: "sign" as const };
    expect(explorerQueryKey({ ...base, participant: "NSL01" })).not.toBe(
      explorerQueryKey({ ...base, participant: "NSL02" }),
    );
    expect(explorerQueryKey({ ...base, video: "current" })).not.toBe(explorerQueryKey(base));
    expect(explorerQueryKey({ ...base, video: "stale" })).not.toBe(
      explorerQueryKey({ ...base, video: "current" }),
    );
  });

  it("compares by value, not identity", () => {
    const a = { category: "negative" as const, group: "sign" as const, key: "S1" };
    expect(sameExplorerQuery(a, { ...a })).toBe(true);
    expect(sameExplorerQuery(a, { ...a, key: "S2" })).toBe(false);
    expect(explorerQueryKey(a)).toBe(explorerQueryKey({ ...a }));
  });
});

describe("explorer filter and sort availability", () => {
  it("offers only filters that apply to the category", () => {
    expect(filterKeysForCategory("exports")).toEqual([]);
    expect(filterKeysForCategory("originals")).toEqual(["participant", "vocabularySetId", "volume"]);
    expect(filterKeysForCategory("negative")).toContain("negativeClass");
    expect(filterKeysForCategory("positive")).not.toContain("negativeClass");
    expect(filterKeysForCategory("positive")).toContain("video");
    expect(filterKeysForCategory("positive")).toContain("landmarks");
    expect(filterKeysForCategory("storage")).toEqual([
      "participant",
      "session",
      "sign",
      "vocabularySetId",
      "assetVersion",
      "volume",
    ]);
  });

  it("offers repetition ordering only where samples are listed", () => {
    expect(sortValuesForCategory("positive")).toContain("repetition");
    expect(sortValuesForCategory("negative")).toContain("repetition");
    expect(sortValuesForCategory("exports")).not.toContain("repetition");
    expect(sortValuesForCategory("exports")).not.toContain("duration");
    expect(sortValuesForCategory("storage")).toContain("duration");
  });

  it("drops filters and sorts the new category cannot honour", () => {
    const next = clearUnsupportedFilters(
      {
        category: "negative",
        group: "sign",
        participant: "NSL01",
        negativeClass: "idle",
        sort: "repetition",
      },
      "exports",
    );
    expect(next.category).toBe("exports");
    expect(next.participant).toBeUndefined();
    expect(next.negativeClass).toBeUndefined();
    expect(next.sort).toBeUndefined();
  });

  it("reports and clears active filters without inventing values", () => {
    expect(hasActiveFilters({ category: "positive", group: "sign" })).toBe(false);
    expect(hasActiveFilters({ category: "positive", group: "sign", video: "current" })).toBe(true);
    expect(clearedFilterPatch()).toEqual({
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
    });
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

  it("normalises server asset status and volume without guessing", () => {
    const stale = normalizeExplorerItem({
      id: "clip_old",
      name: "clip-v1.mp4",
      version: 2,
      assetVersion: 1,
      videoStatus: "stale",
      landmarkStatus: "missing",
      volumeId: "vol_1",
      volumeName: "External 1",
      thumbnailUrl: "/api/v1/explorer/assets/clip_old/thumb",
      available: true,
      url: "/api/v1/explorer/assets/clip_old/media",
    });
    expect(stale.assetVersion).toBe(1);
    expect(stale.videoStatus).toBe("stale");
    expect(stale.landmarkStatus).toBe("missing");
    expect(stale.volumeId).toBe("vol_1");
    expect(stale.volumeName).toBe("External 1");
    expect(stale.thumbnailUrl).toBe("/api/v1/explorer/assets/clip_old/thumb");
    expect(visibleColumns([stale])).toEqual(["version", "video", "landmarks"]);

    // A path convention alone is never treated as a current/stale verdict.
    const unknown = normalizeExplorerItem({ id: "clip", name: "clip-v1.mp4", version: 2 });
    expect(unknown.videoStatus).toBeUndefined();
    expect(unknown.landmarkStatus).toBeUndefined();
    expect(visibleColumns([unknown])).toEqual(["version"]);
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

  it("accepts optional folder coverage and size without inventing them", () => {
    expect(
      normalizeExplorerFolder({
        key: "S1",
        name: "House",
        count: 4,
        coverage: { items: 4, video: 3, landmarks: 2, complete: 2 },
      }),
    ).toEqual({
      key: "S1",
      name: "House",
      count: 4,
      coverage: { items: 4, video: 3, landmarks: 2, complete: 2 },
    });
    expect(
      normalizeExplorerFolder({ key: "S2", name: "Food", count: 2, sizeBytes: 4096 }),
    ).toEqual({ key: "S2", name: "Food", count: 2, sizeBytes: 4096 });
    expect(normalizeExplorerFolder({ key: "S3", name: "Plain", count: 0 })).toEqual({
      key: "S3",
      name: "Plain",
      count: 0,
    });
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

describe("export snapshot", () => {
  it("normalises frozen files without inventing presence", () => {
    const snapshot = normalizeExplorerExportFiles(
      {
        exportId: "exp_1",
        name: "Training set",
        state: "succeeded",
        clipCount: 2,
        excludedCount: 1,
        files: [
          {
            path: "clips/NSL01-v1.mp4",
            kind: "clip",
            present: true,
            bytes: 2048,
            participantCode: "NSL01",
            url: "/api/v1/explorer/exports/exp_1/files/0",
            previewUrl: "/api/v1/explorer/assets/land/preview",
          },
          { path: "clips/NSL02-v1.mp4", kind: "clip", present: false },
          { path: "clips/NSL03-v1.mp4", kind: "clip" },
        ],
      },
      "exp_1",
    );
    expect(snapshot.exportId).toBe("exp_1");
    expect(snapshot.name).toBe("Training set");
    expect(snapshot.clipCount).toBe(2);
    expect(snapshot.excludedCount).toBe(1);
    expect(snapshot.files.map((file) => [file.name, file.available])).toEqual([
      ["NSL01-v1.mp4", true],
      ["NSL02-v1.mp4", false],
      ["NSL03-v1.mp4", undefined],
    ]);
    expect(snapshot.files[0]?.downloadUrl).toBe(
      "/api/v1/explorer/exports/exp_1/files/0?download=1",
    );
    expect(snapshot.files[0]?.previewUrl).toBe("/api/v1/explorer/assets/land/preview");
  });

  it("reports pagination honestly from total or hasMore", () => {
    const snapshot = normalizeExplorerExportFiles(
      { total: 450, offset: 200, limit: 200, files: [{ path: "a.mp4" }] },
      "exp_3",
    );
    expect(snapshot.total).toBe(450);
    expect(snapshot.offset).toBe(200);
    expect(snapshot.limit).toBe(200);
    expect(snapshot.hasMore).toBe(true);

    const last = normalizeExplorerExportFiles(
      { total: 201, offset: 200, limit: 200, files: [{ path: "b.mp4" }] },
      "exp_3",
    );
    expect(last.hasMore).toBe(false);
  });

  it("will not merge a late page from another export", () => {
    const current = normalizeExplorerExportFiles(
      { exportId: "exp_1", total: 2, files: [{ path: "a.mp4" }] },
      "exp_1",
    );
    const next = normalizeExplorerExportFiles(
      { exportId: "exp_1", total: 2, offset: 1, files: [{ path: "b.mp4" }] },
      "exp_1",
    );
    expect(mergeExplorerExportPage(current, next)?.files.map((file) => file.id)).toEqual([
      "a.mp4",
      "b.mp4",
    ]);

    const other = normalizeExplorerExportFiles(
      { exportId: "exp_2", files: [{ path: "c.mp4" }] },
      "exp_2",
    );
    expect(mergeExplorerExportPage(current, other)).toBeNull();
  });

  it("deduplicates files when a page overlaps", () => {
    const current = normalizeExplorerExportFiles(
      { exportId: "exp_1", files: [{ path: "a.mp4" }] },
      "exp_1",
    );
    const page = normalizeExplorerExportFiles(
      { exportId: "exp_1", offset: 0, files: [{ path: "a.mp4" }, { path: "b.mp4" }] },
      "exp_1",
    );
    expect(mergeExplorerExportPage(current, page)?.files.map((file) => file.id)).toEqual([
      "a.mp4",
      "b.mp4",
    ]);
  });

  it("keeps the URL download separator correct", () => {
    const snapshot = normalizeExplorerExportFiles(
      { files: [{ path: "a.mp4", url: "/stream?asset=1" }] },
      "exp_2",
    );
    expect(snapshot.files[0]?.downloadUrl).toBe("/stream?asset=1&download=1");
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
