import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AppProvider } from "../state/AppProvider";
import { boundsFeedback, ReviewEditor } from "./ReviewEditor";

function render(): string {
  return renderToStaticMarkup(
    <AppProvider>
      <ReviewEditor sessionId="ses_synthetic" onBack={() => undefined} />
    </AppProvider>,
  );
}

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
