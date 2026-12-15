import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Sample, TimelineChunk } from "@nsl/contracts";
import { ReviewOverview } from "./ReviewOverview";

function sample(overrides: Partial<Sample> = {}): Sample {
  return {
    id: "a", sessionId: "s", labelOrdinal: 1, signId: "S1", labelNe: "घर", labelEn: "House",
    repetitionIndex: 2, state: "proposed", startMs: 1000, endMs: 2500, version: 1,
    createdAtMs: 0, updatedAtMs: 0, ...overrides,
  };
}

function chunk(mediaMs: number): TimelineChunk {
  return { seq: 1, bytes: 1, mediaMs, wallMs: 1, sha256: "0".repeat(64) };
}

const noop = () => undefined;

function render(overrides: Partial<React.ComponentProps<typeof ReviewOverview>> = {}) {
  return renderToStaticMarkup(
    <ReviewOverview
      durationMs={10_000}
      samples={[
        sample(),
        sample({
          id: "b", repetitionIndex: 1, startMs: 3000, endMs: 4500, state: "reviewed",
          signId: "S2", labelNe: "साथी", labelEn: "Friend",
        }),
        sample({ id: "n", labelOrdinal: 0, startMs: 6000, endMs: 7000, negativeClass: "idle", state: "reviewed" }),
        sample({ id: "t", startMs: 8000, endMs: 8100, state: "skipped" }),
        sample({ id: "tiny", startMs: 9500, endMs: 9510, state: "proposed", repetitionIndex: 3 }),
      ]}
      activeId="a"
      chunks={[chunk(3000), chunk(6000)]}
      playheadMs={2500}
      onSelect={noop}
      onSeek={noop}
      {...overrides}
    />,
  );
}

describe("ReviewOverview", () => {
  it("renders a passive source axis named for assistive tech", () => {
    const html = render();
    expect(html).toContain('aria-label="Source overview"');
    expect(html).toContain("Source overview");
    expect((html.match(/review-overview-chunk/g) ?? []).length).toBe(2);
    // The terminal skipped interval is history, not an active segment.
    expect((html.match(/class="review-overview-segment"/g) ?? []).length).toBe(4);
  });

  it("keeps exact percentage widths without a minimum", () => {
    const html = render();
    // 10 ms of 10 s stays 0.1%: no minimum visual width.
    expect(html).toContain("left:95%;width:0.1%");
    expect(html).toContain("left:10%;width:15%");
  });

  it("marks the active label and gives every segment the full detail name", () => {
    const html = render();
    expect(html).toContain('aria-current="true"');
    expect(html).toContain("घर");
    expect(html).toContain("House");
    expect(html).toContain("Rep 2");
    expect(html).toContain("0:01.000 to 0:02.500");
    expect(html).toContain("0:01.500 long");
    expect(html).toContain("Proposed");
    expect(html).toContain("चिन्ह छैन");
    expect(html).toContain("Idle / no sign");
  });

  it("shows a shape-distinct state indicator on active and inactive label segments", () => {
    const html = render();
    const buttons = html.match(/<button[^>]*class="review-overview-segment"[^>]*>[\s\S]*?<\/button>/g) ?? [];
    const labels = buttons.filter((button) => button.includes('data-kind="label"'));
    expect(labels.length).toBeGreaterThan(1);
    for (const button of labels) {
      expect(button).toContain("review-overview-segment-state");
    }
    const active = labels.find((button) => button.includes('data-active="true"')) ?? "";
    const inactiveApproved = labels.find((button) =>
      button.includes('data-state="reviewed"') && !button.includes('data-active="true"')) ?? "";
    expect(active).toContain("lucide-circle-dashed");
    expect(active).toContain("Proposed");
    expect(inactiveApproved).toContain("lucide-circle-check");
    expect(inactiveApproved).toContain("Approved");
  });

  it("distinguishes label segments from neutral UNKNOWN segments", () => {
    const html = render();
    expect(html).toContain('data-kind="label"');
    expect(html).toContain('data-kind="unknown"');
    expect(html).not.toContain('data-state="skipped"');
  });

  it("reports an unavailable duration instead of inventing an axis", () => {
    const html = render({ durationMs: 0 });
    expect(html).toContain("Duration unavailable");
    expect(html).toContain("No verified source duration.");
    expect(html).not.toContain("review-overview-playhead");
  });

  function segments(html: string) {
    return html.match(/<button[^>]*class="review-overview-segment"[^>]*>[\s\S]*?<\/button>/g) ?? [];
  }

  function segment(html: string, label: string) {
    return segments(html).find((button) => button.includes(`aria-label="${label}`)) ?? "";
  }

  it("moves the colored active interval block from the live draft while neighbors stay put", () => {
    const persisted = render();
    const beforeActive = segment(persisted, "घर");
    const beforeNeighbor = segment(persisted, "साथी");
    expect(beforeActive).toContain("left:10%;width:15%");
    expect(beforeNeighbor).toContain("left:30%;width:15%");

    const live = render({ draftBounds: { id: "a", startMs: 1200, endMs: 2200 } });
    const afterActive = segment(live, "घर");
    const afterNeighbor = segment(live, "साथी");
    expect(afterActive).toContain('data-active="true"');
    expect(afterActive).toContain("left:12%;width:10%");
    expect(afterNeighbor).toBe(beforeNeighbor);
    expect(live).toContain("0:01.200–0:02.200");
  });

  it("restores persisted geometry when a live draft is cancelled or rejected", () => {
    const before = render();
    const live = render({ draftBounds: { id: "a", startMs: 1200, endMs: 2200 } });
    expect(segment(live, "घर")).toContain("left:12%;width:10%");
    const restored = render({ draftBounds: null });
    expect(segment(restored, "घर")).toBe(segment(before, "घर"));
    expect(segment(restored, "साथी")).toBe(segment(before, "साथी"));
  });

  it("uses the latest persisted bounds after save and keeps neighbors stationary", () => {
    const saved = render({
      samples: [
        sample({ startMs: 1200, endMs: 2200 }),
        sample({
          id: "b", repetitionIndex: 1, startMs: 3000, endMs: 4500, state: "reviewed",
          signId: "S2", labelNe: "साथी", labelEn: "Friend",
        }),
      ],
      draftBounds: null,
    });
    const savedActive = segment(saved, "घर");
    expect(savedActive).toContain('data-active="true"');
    expect(savedActive).toContain("left:12%;width:10%");
    expect(segment(saved, "साथी")).toContain("left:30%;width:15%");
  });

  it("falls back to persisted geometry for unusable draft bounds", () => {
    const persisted = render();
    const invalid = render({ draftBounds: { id: "a", startMs: 2200, endMs: 1200 } });
    expect(segment(invalid, "घर")).toBe(segment(persisted, "घर"));
    expect(segment(invalid, "साथी")).toBe(segment(persisted, "साथी"));
  });
});
