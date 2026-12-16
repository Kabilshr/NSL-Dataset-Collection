import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AppProvider } from "../state/AppProvider";
import {
  applySliderRange,
  effectiveDraftInterval,
  endFieldEdit,
  initialDraftForSample,
  sliderRangeEdit,
  sliderRangeValues,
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
  active: { id: "sample-a", labelOrdinal: 1, startMs: 600, endMs: 1800 },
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
      editable: true,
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
      editable: true,
    });
  });

  it("applies keyboard slider commits that fire onValueCommit before onValueChange", () => {
    // Radix calls onValueCommit first for Arrow/Home/End keys. The commit
    // handler must apply [610, 1800] itself; the following onValueChange with
    // the same values is then a no-op rather than a second edit/revision.
    const values = sliderRangeValues([610, 1800], 600, 1800);
    expect(values).toEqual([610, 1800]);
    const committed = applySliderRange(initialDraft(), values, draftContext);
    expect(committed.changed).toBe(true);
    expect(committed.state.draft).toEqual({ start: "610", end: "1800" });
    expect(committed.state.lastValidDraft).toEqual({
      sampleId: "sample-a", startMs: 610, endMs: 1800,
    });
    const duplicateChange = applySliderRange(committed.state, values, draftContext);
    expect(duplicateChange.changed).toBe(false);
    expect(duplicateChange.state).toBe(committed.state);
    expect(effectiveDraftInterval(committed.state, draftContext)).toMatchObject({
      startMs: 610, endMs: 1800, source: "draft", editable: true,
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
      editable: true,
    });
  });

  it("initializes the exact reproduction intersections locally without changing saved bounds", () => {
    const cases = [
      { saved: [193, 4693], window: [1916, 4693], normalized: [1916, 4693] },
      { saved: [4693, 8815], window: [4694, 8815], normalized: [4694, 8815] },
      { saved: [8815, 13165], window: [10311, 13165], normalized: [10311, 13165] },
      { saved: [17193, 21019], window: [18779, 21019], normalized: [18779, 21019] },
    ] as const;
    for (const entry of cases) {
      const sample = {
        labelOrdinal: 1,
        startMs: entry.saved[0],
        endMs: entry.saved[1],
        editWindowStartMs: entry.window[0],
        editWindowEndMs: entry.window[1],
        editWindowSource: "attempt" as const,
      };
      expect(initialDraftForSample(sample, 48_128)).toEqual({
        start: String(entry.normalized[0]),
        end: String(entry.normalized[1]),
      });
      // Initialization is local only and leaves saved bounds untouched.
      expect([sample.startMs, sample.endMs]).toEqual([entry.saved[0], entry.saved[1]]);
    }
  });

  it("allows a trusted pending row with absent bounds to enter a first manual interval, unlike a disjoint saved interval", () => {
    const window = { kind: "window" as const, start: 1000, end: 5000, provenance: "derived" as const, source: "attempt" };
    const absent = initialDraftForSample({ labelOrdinal: 1 }, 10_000);
    expect(absent).toBeNull();
    const absentContext: DraftEditContext = {
      active: { id: "pending", labelOrdinal: 1, startMs: undefined, endMs: undefined },
      durationMs: 10_000,
      editWindow: window,
    };
    expect(effectiveDraftInterval({ draft: { start: "", end: "" }, lastValidDraft: null }, absentContext))
      .toBeNull();
    const edited = startFieldEdit({ draft: { start: "", end: "" }, lastValidDraft: null }, "1200", absentContext);
    const completed = endFieldEdit(edited, "3000", absentContext);
    expect(effectiveDraftInterval(completed, absentContext)).toEqual({
      startMs: 1200, endMs: 3000, source: "draft", editable: true,
    });

    const disjoint = initialDraftForSample({
      labelOrdinal: 1, startMs: 100, endMs: 900, editWindowStartMs: 1000, editWindowEndMs: 5000,
    }, 10_000);
    expect(disjoint).toBeNull();
    const disjointContext: DraftEditContext = {
      active: { id: "disjoint", labelOrdinal: 1, startMs: 100, endMs: 900 },
      durationMs: 10_000,
      editWindow: window,
    };
    expect(effectiveDraftInterval({ draft: { start: "100", end: "900" }, lastValidDraft: null }, disjointContext))
      .toEqual({ startMs: 100, endMs: 900, source: "persisted", editable: false });
    expect(startFieldEdit(
      { draft: { start: "100", end: "900" }, lastValidDraft: null }, "1200", disjointContext,
    ).lastValidDraft).toBeNull();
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
    expect(boundsFeedback(true, false, false, { durationTrusted: false }).text).toContain("No verified source duration");
    expect(boundsFeedback(true, false, true, { editable: false }).text).toContain("do not intersect");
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
