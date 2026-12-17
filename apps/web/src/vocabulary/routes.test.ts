import { describe, expect, it } from "bun:test";
import { hashForRoute, parseHashRoute, sameHashRoute } from "./routes";

describe("hash routes", () => {
  it("keeps #/vocabulary as the library route and parses encoded set ids", () => {
    const list = parseHashRoute("#/vocabulary");
    expect(list.view).toBe("vocabulary");
    expect(list.vocabularySetId).toBeNull();

    const editor = parseHashRoute("#/vocabulary/set_1");
    expect(editor.view).toBe("vocabulary");
    expect(editor.vocabularySetId).toBe("set_1");

    const encoded = parseHashRoute("#/vocabulary/set%2Fwith%20space?tab=signs");
    expect(encoded.view).toBe("vocabulary");
    expect(encoded.vocabularySetId).toBe("set/with space");

    const malformed = parseHashRoute("#/vocabulary/%E0%A4%A");
    expect(malformed.view).toBe("vocabulary");
    expect(malformed.vocabularySetId).toBe("%E0%A4%A");
  });

  it("preserves existing volunteer, review, settings and fallback routes", () => {
    expect(parseHashRoute("#/volunteer/ses_1")).toMatchObject({
      view: "collect",
      volunteerSessionId: "ses_1",
      vocabularySetId: null,
    });
    expect(parseHashRoute("#/review/ses_2")).toMatchObject({
      view: "recordings",
      reviewSessionId: "ses_2",
    });
    expect(parseHashRoute("#/settings")).toMatchObject({ view: "settings" });
    expect(parseHashRoute("#/collect")).toMatchObject({ view: "collect" });
    expect(parseHashRoute("#/unknown")).toMatchObject({ view: "collect" });
  });

  it("round-trips route hashes for guarded navigation", () => {
    const editor = parseHashRoute("#/vocabulary/set%2F1");
    expect(hashForRoute(editor)).toBe("#/vocabulary/set%2F1");
    expect(hashForRoute(parseHashRoute("#/vocabulary"))).toBe("#/vocabulary");
    expect(hashForRoute(parseHashRoute("#/volunteer/ses_1"))).toBe("#/volunteer/ses_1");
    expect(hashForRoute(parseHashRoute("#/review/ses_2"))).toBe("#/review/ses_2");
    expect(sameHashRoute(parseHashRoute("#/vocabulary/set_1"), parseHashRoute("#/vocabulary/set_1"))).toBe(true);
    expect(sameHashRoute(parseHashRoute("#/vocabulary/set_1"), parseHashRoute("#/vocabulary/set_2"))).toBe(false);
  });
});
