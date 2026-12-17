import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExplorerQuery } from "../api/explorer";
import { ExplorerView, type ExplorerViewProps } from "./ExplorerScreen";
import { normalizeExplorerExportFiles, normalizeExplorerPage } from "../explorer/model";

const query: ExplorerQuery = { category: "positive", group: "sign", limit: 50, offset: 0 };
const noop = () => undefined;

function renderView(props: Partial<ExplorerViewProps> = {}): string {
  return renderToStaticMarkup(
    <ExplorerView
      query={query}
      page={null}
      loading={false}
      error={null}
      selectedId={null}
      layout="list"
      onSelect={noop}
      onLayout={noop}
      onCategory={noop}
      onGroup={noop}
      onSearch={noop}
      onSort={noop}
      onFilter={noop}
      onOpenFolder={noop}
      onClearFolder={noop}
      onPage={noop}
      onRetry={noop}
      exportFiles={null}
      exportFilesLoading={false}
      exportFilesLoadingMore={false}
      exportFilesError={null}
      onExportFilesRetry={noop}
      onExportFilesMore={noop}
      {...props}
    />,
  );
}

describe("Dataset Explorer view", () => {
  it("renders categories, grouping, search and server-driven empty state", () => {
    const page = normalizeExplorerPage({ folders: [], items: [], total: 0 }, query);
    const html = renderView({ page });
    expect(html).toContain("Dataset");
    expect(html).toContain("Originals");
    expect(html).toContain("Signs");
    expect(html).toContain("Unknown");
    expect(html).toContain("Exports");
    expect(html).toContain("Storage");
    expect(html).toContain('aria-label="Search dataset"');
    expect(html).not.toContain(">Search</button>");
    expect(html).toContain("No files for this selection.");
    // No manual refresh control; only failure retries exist.
    expect(html).not.toContain("Refresh");
  });

  it("renders compact filters only for categories that can honour them", () => {
    const empty = (category: ExplorerQuery["category"]) =>
      normalizeExplorerPage({ items: [], total: 0 }, { ...query, category });

    const positive = renderView({ page: empty("positive") });
    expect(positive).toContain('aria-label="Filters"');
    expect(positive).toContain("Participant");
    expect(positive).toContain("Review");
    expect(positive).toContain("Processing");
    expect(positive).not.toContain("Negative class");

    const negative = renderView({ page: empty("negative"), query: { ...query, category: "negative" } });
    expect(negative).toContain("Negative class");

    const storage = renderView({ page: empty("storage"), query: { ...query, category: "storage" } });
    expect(storage).toContain("Version");
    expect(storage).toContain("Volume");
    // Storage rows are assets, not samples; missing clip/landmark status is not
    // a truthful storage filter until the backend defines it.
    expect(storage).not.toContain(">Video<");
    expect(storage).not.toContain(">Landmarks<");

    const exports = renderView({ page: empty("exports"), query: { ...query, category: "exports" } });
    expect(exports).not.toContain('aria-label="Filters"');
  });

  it("offers only sorts the category supports", () => {
    const page = normalizeExplorerPage({ items: [], total: 0 }, query);
    const negative = renderView({ page, query: { ...query, category: "negative" } });
    expect(negative).toContain("Duration, shortest");
    expect(negative).toContain("Participant A–Z");
    expect(negative).toContain("Repetition");

    const exportsView = renderView({ page, query: { ...query, category: "exports" } });
    expect(exportsView).not.toContain("Repetition");
    expect(exportsView).not.toContain("Duration, shortest");
  });

  it("keeps active filters visible and offers a real clear action", () => {
    const filtered: ExplorerQuery = {
      ...query,
      category: "negative",
      participant: "NSL01",
      negativeClass: "idle",
      video: "current",
      landmarks: "stale",
    };
    const html = renderView({ query: filtered, page: normalizeExplorerPage({ items: [], total: 0 }, filtered) });
    expect(html).toContain('value="NSL01"');
    expect(html).toContain("Clear filters");
    expect(html).toContain('value="idle"');
  });

  it("exposes an optional vocabulary-set filter for set-origin sessions", () => {
    const set = {
      id: "set_1",
      name: "Everyday signs",
      createdAtMs: 1,
      updatedAtMs: 2,
      currentVersionId: "ver_1",
      versionNo: 1,
      sourceImportId: "imp_1",
      sourceName: "signs.csv",
      sha256: "a".repeat(64),
      format: "csv" as const,
      signCount: 2,
      selectedSignCount: 2,
      defaultRepetitions: 2,
      totalAttempts: 4,
    };
    const archived = { ...set, id: "set_old", name: "Old library", archivedAtMs: 5 };
    const html = renderView({
      query: { ...query, category: "positive", vocabularySetId: "set_1" },
      page: normalizeExplorerPage({ items: [], total: 0 }, { ...query, category: "positive" }),
      sets: [set, archived],
    });
    expect(html).toContain("Vocabulary set");
    expect(html).toContain("Everyday signs");
    expect(html).toContain("Old library (archived)");
    expect(html).toContain('value="set_1"');
    const exportsView = renderView({
      query: { ...query, category: "exports" },
      page: normalizeExplorerPage({ items: [], total: 0 }, { ...query, category: "exports" }),
      sets: [set],
    });
    expect(exportsView).not.toContain("Vocabulary set");
  });

  it("exposes a list/grid switch that reflects the current layout", () => {
    const page = normalizeExplorerPage({ items: [], total: 0 }, query);
    const list = renderView({ page });
    expect(list).toContain(">List</button>");
    expect(list).toContain(">Grid</button>");
    expect(list).toContain('aria-pressed="true"');

    const grid = renderView({ page, layout: "grid" });
    expect(grid).toContain('aria-pressed="true"');
    expect(grid).toContain('aria-pressed="false"');
  });

  it("renders a compact grid with honest generic icons and no media elements", () => {
    const page = normalizeExplorerPage(
      {
        items: [
          {
            id: "a",
            name: "clip.webm",
            kind: "positive",
            participantCode: "NSL01",
            labelNe: "घर",
            durationMs: 1200,
            sizeBytes: 2048,
            state: "proposed",
            url: "/api/v1/explorer/assets/a/media",
          },
          {
            id: "b",
            name: "smp-v1.jsonl",
            kind: "landmarks",
            participantCode: "NSL01",
            url: "/api/v1/explorer/assets/b/media",
          },
        ],
        total: 2,
      },
      query,
    );
    const html = renderView({ page, layout: "grid" });
    expect(html).toContain('class="explorer-grid"');
    expect(html).not.toContain("<table");
    expect(html).toContain("clip.webm");
    expect(html).toContain("smp-v1.jsonl");
    expect(html).toContain("explorer-tile-icon");
    // No registered thumbnail is available: no fabricated image and no video mount.
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<video");
  });

  it("shows a glyph until a thumbnail is actually loaded, even with a URL", () => {
    const page = normalizeExplorerPage(
      {
        items: [
          {
            id: "a",
            name: "clip-v1.mp4",
            available: true,
            version: 2,
            videoStatus: "stale",
            landmarkStatus: "missing",
            thumbnailUrl: "/api/v1/explorer/samples/sm_1/thumbnail",
            url: "/api/v1/explorer/assets/a/media",
            participantCode: "NSL01",
          },
        ],
        total: 1,
      },
      query,
    );
    // Static rendering has no effects, so no request and no image may appear.
    const html = renderView({ page, layout: "grid" });
    expect(html).toContain("explorer-tile-icon");
    expect(html).not.toContain("<img");

    const list = renderView({ page, selectedId: "a" });
    expect(list).toContain(">Version</th>");
    expect(list).toContain(">Video</th>");
    expect(list).toContain(">Landmarks</th>");
    expect(list).toContain(">Stale<");
    expect(list).toContain(">Missing<");
    expect(list).toContain("Source frame near the interval midpoint; not the processed clip.");
  });

  it("does not show a thumbnail for an unavailable item", () => {
    const page = normalizeExplorerPage(
      {
        items: [
          {
            id: "b",
            name: "missing.mp4",
            available: false,
            thumbnailUrl: "/api/v1/explorer/assets/b/thumb",
          },
        ],
        total: 1,
      },
      query,
    );
    const html = renderView({ page, layout: "grid" });
    expect(html).not.toContain("<img");
    expect(html).toContain("explorer-tile-icon");
  });

  it("keeps the selected item highlighted when switching layout", () => {
    const page = normalizeExplorerPage(
      { items: [{ id: "a", name: "clip.webm", state: "approved" }], total: 1 },
      query,
    );
    const html = renderView({ page, layout: "grid", selectedId: "a" });
    expect(html).toContain("explorer-tile selected");
    expect(html).toContain("Selected item");
    expect(html).toContain("clip.webm");
  });

  it("renders folders and adapts columns to available fields", () => {
    const page = normalizeExplorerPage(
      {
        folders: [{ key: "NSL01", name: "NSL01", count: 4 }],
        items: [
          {
            id: "a",
            name: "a.webm",
            participantCode: "NSL01",
            labelNe: "घर",
            labelEn: "House",
            signId: "S1",
            durationMs: 1200,
            sizeBytes: 2048,
            createdAtMs: 1_700_000_000_000,
            state: "approved",
            url: "/api/v1/files/a.webm",
          },
        ],
        total: 1,
      },
      query,
    );
    const html = renderView({ page });
    expect(html).toContain("NSL01");
    expect(html).toContain("a.webm");
    expect(html).toContain("घर");
    expect(html).toContain("Participant");
    expect(html).toContain("Sign");
    expect(html).toContain("Duration");
    expect(html).toContain("Size");
    expect(html).toContain("Created");
    expect(html).toContain("Status");
    expect(html).toContain("Preview");
  });

  it("shows folder coverage only when the server provides a plan", () => {
    const page = normalizeExplorerPage(
      {
        folders: [
          {
            key: "S1",
            name: "House",
            count: 4,
            coverage: { items: 4, video: 3, landmarks: 2, complete: 2 },
          },
          { key: "S2", name: "Food", count: 2, sizeBytes: 4096 },
        ],
        items: [],
        total: 0,
      },
      query,
    );
    const html = renderView({ page });
    expect(html).toContain("2/4 registered pairs");
    expect(html).toContain("video 3/4");
    expect(html).toContain("landmarks 2/4");
    expect(html).toContain("4.0 KiB");
  });

  it("omits data columns the page does not provide", () => {
    const page = normalizeExplorerPage({ items: [{ id: "m", name: "manifest.csv", url: "/manifest.csv" }], total: 1 }, query);
    const html = renderView({ page });
    expect(html).toContain("manifest.csv");
    expect(html).not.toContain(">Participant</th>");
    expect(html).not.toContain(">Duration</th>");
    expect(html).toContain("Open");
  });

  it("shows one video for the selected item and no clip-generation controls", () => {
    const page = normalizeExplorerPage(
      {
        items: [
          {
            id: "v1",
            name: "recording.webm",
            mimeType: "video/webm",
            durationMs: 5000,
            url: "/api/v1/files/recording.webm",
            sessionId: "ses_1",
          },
        ],
        total: 1,
      },
      query,
    );
    const html = renderView({ page, selectedId: "v1" });
    expect(html.match(/<video/g)?.length).toBe(1);
    expect(html).toContain("recording.webm");
    expect(html).toContain("Review session");
    expect(html).not.toContain("Generate clip");
    expect(html).not.toContain("Create clip");
    expect(html).not.toContain("Extract");
  });

  it("does not embed non-video assets", () => {
    const page = normalizeExplorerPage(
      { items: [{ id: "e1", name: "export.zip", mimeType: "application/zip", url: "/api/v1/exports/e1.zip" }], total: 1 },
      query,
    );
    const html = renderView({ page, selectedId: "e1" });
    expect(html).not.toContain("<video");
    expect(html).toContain("Open file");
  });

  it("marks unavailable assets and offers a Retry only on failure", () => {
    const page = normalizeExplorerPage(
      { items: [{ id: "x", name: "missing.mp4", available: false, url: "/missing.mp4" }], total: 1 },
      query,
    );
    const html = renderView({ page, selectedId: "x" });
    expect(html).toContain("No media");
    expect(html).not.toContain("<video");
    expect(html).toContain("No playable media is registered for this item.");

    const failed = renderView({ error: "Request failed with HTTP 500" });
    expect(failed).toContain("Could not load this view");
    expect(failed).toContain("Retry");

    const noClip = normalizeExplorerPage(
      { items: [{ id: "n", name: "sample", available: false, note: "no current processed clip" }], total: 1 },
      query,
    );
    expect(renderView({ page: noClip })).toContain("No clip");
  });

  it("links exports to manifests without playing them as video", () => {
    const page = normalizeExplorerPage(
      {
        items: [
          {
            id: "exp_1",
            name: "API set",
            kind: "export",
            exportId: "exp_1",
            state: "succeeded",
            available: true,
            manifestUrl: "/api/v1/exports/exp_1/manifest",
            sampleCount: 10,
            excludedCount: 2,
            createdAtMs: 1_700_000_000_000,
          },
        ],
        total: 1,
      },
      { ...query, category: "exports" },
    );
    const html = renderView({ page, selectedId: "exp_1", query: { ...query, category: "exports" } });
    expect(html).toContain(">Samples</th>");
    expect(html).toContain(">Excluded</th>");
    expect(html).toContain('href="/api/v1/exports/exp_1/manifest"');
    expect(html).not.toContain("<video");
  });

  it("browses a frozen export snapshot and marks missing files", () => {
    const exportsQuery: ExplorerQuery = { ...query, category: "exports" };
    const page = normalizeExplorerPage(
      {
        items: [
          {
            id: "exp_1",
            name: "API set",
            kind: "export",
            exportId: "exp_1",
            state: "succeeded",
            manifestUrl: "/api/v1/exports/exp_1/manifest",
          },
        ],
        total: 1,
      },
      exportsQuery,
    );
    const snapshot = normalizeExplorerExportFiles(
      {
        exportId: "exp_1",
        name: "API set",
        state: "succeeded",
        clipCount: 2,
        files: [
          {
            path: "clips/NSL01-v1.mp4",
            kind: "clip",
            present: true,
            bytes: 2048,
            participantCode: "NSL01",
            signId: "S1",
            repetitionIndex: 1,
            url: "/api/v1/explorer/exports/exp_1/files/0",
          },
          {
            path: "landmarks/NSL01-v1.jsonl",
            kind: "landmarks",
            present: false,
            frames: 30,
            previewUrl: "/api/v1/explorer/assets/land/preview",
          },
        ],
      },
      "exp_1",
    );

    const html = renderView({
      page,
      query: exportsQuery,
      selectedId: "exp_1",
      exportFiles: snapshot,
    });
    expect(html).toContain("Export snapshot");
    expect(html).toContain("does not query or");
    expect(html).toContain("clips/NSL01-v1.mp4");
    expect(html).toContain("landmarks/NSL01-v1.jsonl");
    expect(html).toContain("30 frames");
    expect(html).toContain("Missing");
    expect(html).toContain('title="clips/NSL01-v1.mp4"');
  });

  it("pages export files with an explicit load-more control", () => {
    const exportsQuery: ExplorerQuery = { ...query, category: "exports" };
    const page = normalizeExplorerPage(
      { items: [{ id: "exp_1", name: "Export", exportId: "exp_1", kind: "export" }], total: 1 },
      exportsQuery,
    );
    const snapshot = normalizeExplorerExportFiles(
      {
        exportId: "exp_1",
        total: 3,
        offset: 0,
        limit: 2,
        hasMore: true,
        files: [{ path: "a.mp4", present: true }, { path: "b.mp4", present: true }],
      },
      "exp_1",
    );
    const html = renderView({ page, query: exportsQuery, selectedId: "exp_1", exportFiles: snapshot });
    expect(html).toContain("2 of 3 files");
    expect(html).toContain("Load more files");
  });

  it("shows manifest verification truthfully in the export snapshot", () => {
    const exportsQuery: ExplorerQuery = { ...query, category: "exports" };
    const page = normalizeExplorerPage(
      { items: [{ id: "exp_1", name: "Export", exportId: "exp_1", kind: "export" }], total: 1 },
      exportsQuery,
    );
    const unverified = normalizeExplorerExportFiles(
      {
        exportId: "exp_1",
        manifestIntegrity: "unverified",
        manifestNote: "manifest checksum was not recorded",
        files: [],
      },
      "exp_1",
    );
    const unverifiedHtml = renderView({
      page,
      query: exportsQuery,
      selectedId: "exp_1",
      exportFiles: unverified,
    });
    expect(unverifiedHtml).toContain("Manifest unverified");
    expect(unverifiedHtml).toContain("manifest checksum was not recorded");

    const verified = normalizeExplorerExportFiles(
      { exportId: "exp_1", manifestIntegrity: "verified", manifestSha256: "a".repeat(64), files: [] },
      "exp_1",
    );
    const verifiedHtml = renderView({
      page,
      query: exportsQuery,
      selectedId: "exp_1",
      exportFiles: verified,
    });
    expect(verifiedHtml).toContain("Manifest verified against its registered checksum.");
    expect(verifiedHtml).not.toContain("Manifest unverified");
  });

  it("never offers a landmark preview for a missing item", () => {
    const page = normalizeExplorerPage(
      {
        items: [
          {
            id: "missing",
            name: "missing.jsonl",
            available: false,
            previewUrl: "/api/v1/explorer/assets/missing/preview",
          },
        ],
        total: 1,
      },
      query,
    );
    const html = renderView({ page, selectedId: "missing" });
    expect(html).not.toContain('href="/api/v1/explorer/assets/missing/preview"');
    expect(html).not.toContain("Landmark preview");
  });

  it("keeps export snapshot failures retryable and local", () => {
    const exportsQuery: ExplorerQuery = { ...query, category: "exports" };
    const page = normalizeExplorerPage(
      { items: [{ id: "exp_1", name: "Export", exportId: "exp_1", kind: "export" }], total: 1 },
      exportsQuery,
    );
    const html = renderView({
      page,
      query: exportsQuery,
      selectedId: "exp_1",
      exportFilesError: "Request failed with HTTP 500",
    });
    expect(html).toContain("Could not load the export snapshot");
    expect(html).toContain("Retry");
  });

  it("shows kind and landmark preview links for mixed storage assets", () => {
    const page = normalizeExplorerPage(
      {
        items: [
          { id: "a", name: "source.webm", kind: "source", url: "/a.webm", available: true },
          {
            id: "b",
            name: "sample-v1.jsonl",
            kind: "landmarks",
            url: "/b.jsonl",
            previewUrl: "/api/v1/explorer/assets/b/preview",
            available: true,
          },
        ],
        total: 2,
      },
      { ...query, category: "storage" },
    );
    const html = renderView({ page, query: { ...query, category: "storage" } });
    expect(html).toContain(">Kind</th>");
    expect(html).toContain("landmarks");
    expect(html).toContain('href="/api/v1/explorer/assets/b/preview"');
    expect(html).toContain("Landmarks");
  });

  it("renders a folder breadcrumb and pagination from server totals", () => {
    const page = normalizeExplorerPage(
      { items: [{ id: "a", name: "a.webm" }], total: 120, limit: 50, offset: 50 },
      { ...query, key: "NSL01", offset: 50 },
    );
    const html = renderView({ page, query: { ...query, key: "NSL01", offset: 50 } });
    expect(html).toContain("51–51 of 120");
    expect(html).toContain("Previous");
    expect(html).toContain("Next");
    expect(html).toContain("NSL01");
  });
});
