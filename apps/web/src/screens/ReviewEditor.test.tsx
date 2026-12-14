import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AppProvider } from "../state/AppProvider";
import { ReviewEditor } from "./ReviewEditor";

function render(): string {
  return renderToStaticMarkup(
    <AppProvider>
      <ReviewEditor sessionId="ses_synthetic" onBack={() => undefined} />
    </AppProvider>,
  );
}

describe("MVP ReviewEditor", () => {
  it("renders the single native source player, editable bounds and the review actions", () => {
    const html = render();
    expect((html.match(/<video/g) ?? []).length).toBe(1);
    expect(html).toContain("controls");
    expect(html).toContain('aria-label="Source recording"');
    expect(html).toContain("Start (ms)");
    expect(html).toContain("End (ms)");
    expect(html).toContain("Play Selection");
    expect(html).toContain("Approve &amp; Next");
    expect(html).toContain("Export Approved Clips");
    expect(html).toContain('aria-label="Review progress"');
    expect(html).toContain("← Recordings");
  });

  it("does not expose the advanced workspace controls in the primary path", () => {
    const html = render();
    for (const removed of ["Bulk trim", "Process…", "+ Negative", "Shortcuts", "Relabel", "Details", "Timeline"]) {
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
