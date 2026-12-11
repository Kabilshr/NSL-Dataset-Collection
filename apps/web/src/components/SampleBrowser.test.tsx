import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Sample, SessionDetail } from "@nsl/contracts";
import { SampleBrowser } from "./SampleBrowser";

const detail = {
  labels: [
    { ordinal: 1, signId: "S1", labelNe: "घर", labelEn: "House", repetitions: 2, completedRepetitions: 2 },
  ],
} as unknown as SessionDetail;

function sample(overrides: Partial<Sample>): Sample {
  return {
    id: "s1", sessionId: "ses", labelOrdinal: 1, signId: "S1", labelNe: "घर", repetitionIndex: 1,
    state: "proposed", version: 1, createdAtMs: 0, updatedAtMs: 0, startMs: 0, endMs: 1000,
    ...overrides,
  } as Sample;
}

function render(samples: Sample[], visible = samples) {
  return renderToStaticMarkup(
    <SampleBrowser
      samples={samples}
      visible={visible}
      detail={detail}
      selectedIds={[]}
      activeId={null}
      onSelect={() => undefined}
      onSelectMany={() => undefined}
    />,
  );
}

describe("SampleBrowser repetition coverage", () => {
  test("a rejected repetition is captured and rejected, not missing", () => {
    const html = render([
      sample({ id: "s1", repetitionIndex: 1, state: "proposed" }),
      sample({ id: "s2", repetitionIndex: 2, state: "invalid" }),
    ]);
    expect(html).toContain("2 of 2 expected repetitions captured");
    expect(html).toContain('aria-label="1 rejected"');
    expect(html).not.toContain("Missing repetitions");
  });

  test("only an absent repetition is missing", () => {
    const html = render([sample({ id: "s1", repetitionIndex: 1, state: "proposed" })]);
    expect(html).toContain("1 of 2 expected repetitions captured");
    expect(html).toContain('aria-label="Missing repetitions 2"');
  });

  test("filtering the visible rows does not change coverage counts", () => {
    const all = [
      sample({ id: "s1", repetitionIndex: 1, state: "proposed" }),
      sample({ id: "s2", repetitionIndex: 2, state: "invalid" }),
    ];
    const html = render(all, [all[1]!]);
    expect(html).toContain("2 of 2 expected repetitions captured");
    expect(html).toContain('aria-label="1 rejected"');
    expect(html).not.toContain("Rep 1");
  });

  test("zero-count statistics are omitted from the group header", () => {
    const html = render([sample({ id: "s1", repetitionIndex: 1, state: "proposed" })]);
    expect(html).toContain('aria-label="1 sample awaiting review"');
    expect(html).not.toContain("approved");
    expect(html).toContain('aria-label="Sign ID S1"');
  });

  test("corrected labels keep original sign provenance and expected counts", () => {
    const html = render([
      sample({ id: "s1", repetitionIndex: 1, signId: "S1", effectiveSignId: "S2", effectiveLabelNe: "पानी", state: "proposed" }),
      sample({ id: "s2", repetitionIndex: 2, signId: "S1", effectiveSignId: "S2", effectiveLabelNe: "पानी", state: "reviewed" }),
    ]);
    expect(html).toContain("from S1");
    expect(html).toContain("2 of 2 expected repetitions captured");
    expect(html).toContain('aria-label="1 approved"');
  });
});
