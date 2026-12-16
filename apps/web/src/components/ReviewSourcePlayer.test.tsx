import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReviewSourcePlayer } from "./ReviewSourcePlayer";

function render(overrides: Partial<React.ComponentProps<typeof ReviewSourcePlayer>> = {}) {
  return renderToStaticMarkup(
    <ReviewSourcePlayer
      src="/api/v1/sessions/ses/source"
      sampleId="sample-1"
      startMs={1000}
      endMs={2500}
      durationHintMs={10_000}
      onNext={() => undefined}
      {...overrides}
    />,
  );
}

describe("ReviewSourcePlayer toolbar", () => {
  it("keeps exactly one native streaming video and one toolbar", () => {
    const html = render();
    expect((html.match(/<video/g) ?? []).length).toBe(1);
    expect((html.match(/role="toolbar"/g) ?? []).length).toBe(1);
    expect(html).toContain('aria-label="Source recording"');
    expect(html).toContain("controls");
    expect(html).toContain('src="/api/v1/sessions/ses/source"');
  });

  it("derives the toggle label from playback state and exposes the selection clock", () => {
    const html = render();
    expect(html).toContain('aria-label="Play"');
    expect(html).toContain('aria-label="Loop selection"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain("Selection 0:01.500");
    expect(html).toContain("Play Selection");
    expect(html).toContain("Next sample");
  });

  it("disables selection playback without a positive interval and disables next without a target", () => {
    const html = render({ startMs: 3000, endMs: 3000, onNext: undefined });
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Play Selection<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Next sample<\/button>/);
  });

  it("shows the source clock against the duration hint before metadata", () => {
    const html = render({ durationHintMs: 62_000 });
    expect(html).toContain("0:00.000 / 1:02.000");
  });

  it("explains Loop constrains both normal Play and Play Selection when an interval is valid", () => {
    const html = render();
    expect(html).toContain('aria-label="Loop selection"');
    expect(html).toContain('title="Loop normal Play and Play Selection to the selected interval"');
    expect(html).toContain('aria-description="Loop normal Play and Play Selection to the selected interval"');
    expect(html).not.toMatch(/<button[^>]*aria-label="Loop selection"[^>]*disabled/);
  });

  it("disables Loop with an explanation when no valid effective interval exists", () => {
    for (const overrides of [
      { startMs: 3000, endMs: 3000 },
      { startMs: null, endMs: null },
    ]) {
      const html = render(overrides);
      const loop = html.match(/<button[^>]*aria-label="Loop selection"[^>]*>Loop<\/button>/)?.[0] ?? "";
      expect(loop).toContain('disabled=""');
      expect(loop).toContain('title="Loop needs a valid selection interval"');
      expect(loop).toContain('aria-description="Loop needs a valid selection interval"');
    }
  });
});
