import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExplorerQuery } from "../api/explorer";
import { ExplorerView, type ExplorerViewProps } from "./ExplorerScreen";
import { normalizeExplorerPage } from "../explorer/model";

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
      onOpenFolder={noop}
      onClearFolder={noop}
      onPage={noop}
      onRetry={noop}
      {...props}
    />,
  );
}

describe("Dataset Explorer view", () => {
  it("renders categories, grouping, search and server-driven empty state", () => {
    const page = normalizeExplorerPage({ folders: [], items: [], total: 0 }, query);
    const html = renderView({ page });
    expect(html).toContain("Explorer");
    expect(html).toContain("Originals");
    expect(html).toContain("Positive");
    expect(html).toContain("Negative");
    expect(html).toContain("Exports");
    expect(html).toContain("Storage");
    expect(html).toContain("Search");
    expect(html).toContain("No files for this selection.");
    // No manual refresh control; only failure retries exist.
    expect(html).not.toContain("Refresh");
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

  it("omits data columns the page does not provide", () => {
    const page = normalizeExplorerPage({ items: [{ id: "m", name: "manifest.csv", url: "/manifest.csv" }], total: 1 }, query);
    const html = renderView({ page });
    expect(html).toContain("manifest.csv");
    expect(html).not.toContain("<th>Participant</th>");
    expect(html).not.toContain("<th>Duration</th>");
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
    expect(html).toContain("<th>Samples</th>");
    expect(html).toContain("<th>Excluded</th>");
    expect(html).toContain('href="/api/v1/exports/exp_1/manifest"');
    expect(html).not.toContain("<video");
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
    expect(html).toContain("<th>Kind</th>");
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
