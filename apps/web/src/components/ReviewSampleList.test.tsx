import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Sample, SessionDetail } from "@nsl/contracts";
import { ReviewSampleList } from "./ReviewSampleList";

function sample(id: string, overrides: Partial<Sample> = {}): Sample {
  return {
    id,
    sessionId: "session-1",
    labelOrdinal: 1,
    signId: "S1",
    labelNe: "घर",
    labelEn: "House",
    repetitionIndex: 1,
    state: "proposed",
    startMs: 1000,
    endMs: 2000,
    version: 1,
    createdAtMs: 0,
    updatedAtMs: 0,
    ...overrides,
  };
}

const detail = {
  id: "session-1",
  state: "completed",
  participantCode: "NSL01",
  labels: [{ ordinal: 1, signId: "S1", labelNe: "घर", labelEn: "House", repetitions: 2, completedRepetitions: 2 }],
} as unknown as SessionDetail;

const noop = () => undefined;

describe("ReviewSampleList", () => {
  it("is an accessible list named Samples whose rows are buttons", () => {
    const html = renderToStaticMarkup(
      <ReviewSampleList
        samples={[sample("a"), sample("b", { repetitionIndex: 2, state: "reviewed" })]}
        detail={detail}
        activeId="a"
        onSelect={noop}
      />,
    );

    expect(html).toContain('role="list"');
    expect(html).toContain('aria-label="Samples"');
    expect(html).toContain("Rep 1");
    expect(html).toContain("Rep 2");
    expect(html).toContain("Approved");
    expect(html).toContain("1 of 2 approved");
    expect(html).not.toContain('type="checkbox"');
  });

  it("renders adjacent selection and menu controls, never nested", () => {
    const html = renderToStaticMarkup(
      <ReviewSampleList
        samples={[sample("a"), sample("b", { repetitionIndex: 2, state: "reviewed" })]}
        detail={detail}
        activeId="a"
        onSelect={noop}
        onOpenMenu={noop}
        menuOpenId="b"
      />,
    );
    expect((html.match(/class="review-sample-select"/g) ?? []).length).toBe(2);
    expect((html.match(/class="review-sample-actions"/g) ?? []).length).toBe(2);
    expect(html.indexOf("review-sample-select")).toBeLessThan(html.indexOf("review-sample-actions"));
    expect(html).toContain('aria-label="Actions for घर Rep 2, Approved"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).not.toMatch(/<button[^>]*review-sample-select[^>]*>\s*<button/);
  });

  it("marks terminal rows without removing their read-only selection", () => {
    const html = renderToStaticMarkup(
      <ReviewSampleList
        samples={[sample("a", { state: "invalid" }), sample("b", { repetitionIndex: 2, state: "skipped" })]}
        detail={detail}
        activeId={null}
        onSelect={noop}
        onOpenMenu={noop}
      />,
    );
    expect((html.match(/data-terminal="true"/g) ?? []).length).toBe(2);
    expect(html).toContain("Rejected");
    expect(html).toContain("Excluded");
    expect((html.match(/class="review-sample-select"/g) ?? []).length).toBe(2);
  });

  it("keeps approved rows selectable and marks the current row", () => {
    const html = renderToStaticMarkup(
      <ReviewSampleList
        samples={[sample("approved", { state: "reviewed" })]}
        detail={detail}
        activeId="approved"
        onSelect={noop}
      />,
    );
    expect(html).toContain('aria-current="true"');
    expect(html).toContain("Approved");
  });

  it("shows positive sign groups and omits unreviewable negative rows", () => {
    const html = renderToStaticMarkup(
      <ReviewSampleList
        samples={[sample("a"), sample("negative", { labelOrdinal: 0, negativeClass: "idle", startMs: 3000 })]}
        detail={detail}
        activeId={null}
        onSelect={noop}
      />,
    );
    expect(html).toContain('lang="ne"');
    expect(html).toContain("घर");
    expect(html).not.toContain("Negative");
    expect(html).not.toContain("Idle");
    expect((html.match(/review-sample-row"/g) ?? []).length).toBe(1);
  });

  it("keeps the session snapshot order rather than sorting sign ids", () => {
    const html = renderToStaticMarkup(
      <ReviewSampleList
        samples={[
          sample("b1", { signId: "S2", labelNe: "पानी", effectiveSignId: "S2", effectiveLabelNe: "पानी" }),
          sample("a1", { signId: "S1", labelNe: "घर", effectiveSignId: "S1", effectiveLabelNe: "घर" }),
        ]}
        detail={detail}
        activeId={null}
        onSelect={noop}
      />,
    );
    expect(html.indexOf("पानी")).toBeLessThan(html.indexOf("घर"));
  });
});
