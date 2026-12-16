import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AppProvider } from "../state/AppProvider";
import {
  effectiveDraftInterval,
  endFieldEdit,
  sliderRangeEdit,
  startFieldEdit,
  type DraftEditContext,
  type DraftEditState,
} from "../lib/review-editor-draft";
import { boundsFeedback, ReviewEditor } from "./ReviewEditor";

function render(): string {
  return renderToStaticMarkup(
    <AppProvider>
      <ReviewEditor sessionId="ses_synthetic" onBack={() => undefined} />
    </AppProvider>,
  );
}

const draftContext: DraftEditContext = {
  active: { id: "sample-a", startMs: 600, endMs: 1800 },
  durationMs: 10_000,
  editWindow: { kind: "window", start: 0, end: 10_000, provenance: "derived", source: "capture" },
};

function initialDraft(): DraftEditState {
  return {
    draft: { start: "600", end: "1800" },
    lastValidDraft: null,
  };
}

describe("ReviewEditor draft interval resolution", () => {
  it("keeps an unsaved valid Start edit effective when a later Start value is invalid", () => {
    let state = startFieldEdit(initialDraft(), "700", draftContext);
    expect(state.draft).toEqual({ start: "700", end: "1800" });
    expect(state.lastValidDraft).toEqual({ sampleId: "sample-a", startMs: 700, endMs: 1800 });

    // The invalid raw input stays in the field for correction, while the
    // immediately preceding valid Start edit remains the effective interval.
    state = startFieldEdit(state, "2500", draftContext);
    expect(state.draft).toEqual({ start: "2500", end: "1800" });
    expect(state.lastValidDraft).toEqual({ sampleId: "sample-a", startMs: 700, endMs: 1800 });
    expect(effectiveDraftInterval(state, draftContext)).toEqual({
      startMs: 700,
      endMs: 1800,
      source: "last-valid-draft",
    });
  });

  it("keeps an unsaved valid range-slider edit effective when a later Start value is invalid", () => {
    let state = sliderRangeEdit(initialDraft(), [800, 1700], draftContext);
    expect(state.draft).toEqual({ start: "800", end: "1700" });
    expect(state.lastValidDraft).toEqual({ sampleId: "sample-a", startMs: 800, endMs: 1700 });

    state = startFieldEdit(state, "2500", draftContext);
    expect(state.draft).toEqual({ start: "2500", end: "1700" });
    expect(effectiveDraftInterval(state, draftContext)).toEqual({
      startMs: 800,
      endMs: 1700,
      source: "last-valid-draft",
    });
  });

  it("updates the last valid draft from every valid Start, End and slider edit", () => {
    let state = initialDraft();
    state = startFieldEdit(state, "700", draftContext);
    expect(state.lastValidDraft).toEqual({ sampleId: "sample-a", startMs: 700, endMs: 1800 });
    state = endFieldEdit(state, "1900", draftContext);
    expect(state.lastValidDraft).toEqual({ sampleId: "sample-a", startMs: 700, endMs: 1900 });
    state = sliderRangeEdit(state, [850, 1750], draftContext);
    expect(state.lastValidDraft).toEqual({ sampleId: "sample-a", startMs: 850, endMs: 1750 });
    expect(effectiveDraftInterval(state, draftContext)).toEqual({
      startMs: 850,
      endMs: 1750,
      source: "draft",
    });
  });
});

describe("Essential ReviewEditor", () => {
  it("renders one native source player with the compact review toolbar", () => {
    const html = render();
    expect((html.match(/<video/g) ?? []).length).toBe(1);
    expect(html).toContain("controls");
    expect(html).toContain('aria-label="Source recording"');
    expect(html).toContain('role="toolbar"');
    expect(html).toContain('aria-label="Playback"');
    expect(html).toContain("Play Selection");
    expect(html).toContain("Next sample");
    expect(html).toContain("Loop");
    expect(html).toContain("Start (ms)");
    expect(html).toContain("End (ms)");
    expect(html).toContain("review-range");
    expect(html).toContain("Approve &amp; Next");
    expect(html).toContain("Export Approved Clips");
    expect(html).toContain('aria-label="Review progress"');
    expect(html).toContain("← Recordings");
  });

  it("adds the passive source overview without mounting the legacy timeline", () => {
    const html = render();
    expect(html).toContain('aria-label="Source overview"');
    expect(html).toContain("Source overview");
    expect(html).not.toContain("Timeline");
    expect(html).not.toContain("Follow playhead");
    expect(html).not.toContain("Drag start");
  });

  it("does not repeat the selection duration in the form when the bounds are valid", () => {
    expect(boundsFeedback(true, true, true)).toEqual({
      text: "Selection bounds are valid and inside the verified edit window.",
      srOnly: true,
    });
    expect(boundsFeedback(true, true, true).text).not.toMatch(/^Selection \d/);
    // Invalid and untrusted states remain visible and announced.
    expect(boundsFeedback(true, false, true)).toMatchObject({ srOnly: false });
    expect(boundsFeedback(true, false, false).text).toContain("No verified editable window");
    // The playback toolbar still owns the visible duration (component test).
  });

  it("keeps the bulk panel hidden until its compact trigger", () => {
    const html = render();
    expect(html).toContain("Bulk trim…");
    expect(html).not.toContain('aria-label="Bulk trim"');
    expect(html).not.toContain("absolute offsets from automatic proposals");
    expect(html).not.toContain("Choose samples");
  });

  it("does not expose advanced workspace controls in the primary path", () => {
    const html = render();
    for (const removed of ["Process…", "+ Negative", "Shortcuts", "Relabel", "Details", "Use Proposal", "Reject"]) {
      expect(html).not.toContain(removed);
    }
  });

  it("keeps only the primary approval action in the footer", () => {
    const html = render();
    expect(html).not.toContain(">Reject<");
    expect(html).not.toContain("← Prev");
    expect(html).not.toContain("Next →");
  });
});
