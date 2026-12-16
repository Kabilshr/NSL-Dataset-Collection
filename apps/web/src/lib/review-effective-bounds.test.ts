import { describe, expect, it } from "bun:test";
import type { EditWindow } from "./sample-window";
import {
  initialPersistedIntersection,
  resolveEffectiveInterval,
  validDraftInterval,
  validPersistedInterval,
} from "./review-effective-bounds";

const trusted: EditWindow = { kind: "window", start: 1000, end: 5000, provenance: "derived", source: "capture" };
const legacy: EditWindow = { kind: "fixed", start: 1200, end: 2500, reason: "legacy range" };
const unavailable: EditWindow = { kind: "unavailable", reason: "no window" };

function resolve(overrides: Partial<Parameters<typeof resolveEffectiveInterval>[0]> = {}) {
  return resolveEffectiveInterval({
    active: { id: "a", labelOrdinal: 1, startMs: 1000, endMs: 2000 },
    draftStartMs: 1000,
    draftEndMs: 2000,
    durationMs: 10_000,
    editWindow: trusted,
    lastValidDraft: null,
    ...overrides,
  });
}

describe("effective review interval", () => {
  it("lets a valid draft inside the source and trusted window win over persisted bounds", () => {
    expect(resolve({ draftStartMs: 1400, draftEndMs: 2600 })).toEqual({
      startMs: 1400,
      endMs: 2600,
      source: "draft",
      editable: true,
    });
  });

  it("initializes locally to the saved/window intersection without changing persisted bounds", () => {
    expect(resolve({
      active: { id: "a", labelOrdinal: 1, startMs: 193, endMs: 4693 },
      draftStartMs: 193,
      draftEndMs: 4693,
    })).toEqual({
      startMs: 1000,
      endMs: 4693,
      source: "initialized",
      editable: true,
    });
    expect(resolve({
      active: { id: "pending", labelOrdinal: 1, startMs: undefined, endMs: undefined },
      draftStartMs: null,
      draftEndMs: null,
    })).toBeNull();
    const exact = resolve({
      active: { id: "water", labelOrdinal: 1, startMs: 17193, endMs: 21019 },
      draftStartMs: 18779,
      draftEndMs: 21019,
      durationMs: 48_128,
      editWindow: { kind: "window", start: 18779, end: 21019, provenance: "derived", source: "attempt" },
    });
    expect(exact).toEqual({ startMs: 18779, endMs: 21019, source: "draft", editable: true });
  });

  it("keeps the initialized intersection effective while raw fields are invalid", () => {
    expect(resolve({
      active: { id: "a", labelOrdinal: 1, startMs: 193, endMs: 4693 },
      draftStartMs: 5000,
      draftEndMs: 400,
    })).toEqual({
      startMs: 1000,
      endMs: 4693,
      source: "initialized",
      editable: true,
    });
  });

  it("keeps the centralized interval visible/playable for invalid drafts but not editable", () => {
    expect(validDraftInterval(3000, 1000, 10_000, trusted)).toBeNull();
    expect(validDraftInterval(1000, 12_000, 10_000, trusted)).toBeNull();
    expect(validDraftInterval(500, 2000, 10_000, trusted)).toBeNull();
    expect(validDraftInterval(1000, 6000, 10_000, trusted)).toBeNull();
    for (const [start, end] of [[3000, 1000], [1000, 12_000], [500, 2000], [1000, 6000]] as const) {
      expect(resolve({ draftStartMs: start, draftEndMs: end })).toEqual({
        startMs: 1000,
        endMs: 2000,
        source: "persisted",
        editable: true,
      });
    }
  });

  it("uses the last valid draft while the current draft is invalid", () => {
    const result = resolve({
      draftStartMs: 5000,
      draftEndMs: 1000,
      lastValidDraft: { sampleId: "a", startMs: 1300, endMs: 2400 },
    });
    expect(result).toEqual({
      startMs: 1300,
      endMs: 2400,
      source: "last-valid-draft",
      editable: true,
    });
  });

  it("ignores a last valid draft from another sample and revalidates against current limits", () => {
    expect(resolve({
      draftStartMs: 5000,
      draftEndMs: 1000,
      lastValidDraft: { sampleId: "other", startMs: 1300, endMs: 2400 },
    })).toEqual({ startMs: 1000, endMs: 2000, source: "persisted", editable: true });
    expect(resolve({
      draftStartMs: 5000,
      draftEndMs: 1000,
      durationMs: 1500,
      lastValidDraft: { sampleId: "a", startMs: 1300, endMs: 2400 },
    })).toBeNull();
    expect(resolve({
      draftStartMs: 5000,
      draftEndMs: 1000,
      editWindow: { ...trusted, end: 2200 },
      lastValidDraft: { sampleId: "a", startMs: 1300, endMs: 2400 },
    })).toEqual({ startMs: 1000, endMs: 2000, source: "persisted", editable: true });
  });

  it("keeps valid legacy persisted intervals inspectable but not editable", () => {
    const legacySample = { id: "a", labelOrdinal: 1, startMs: 1200, endMs: 2500 };
    expect(validPersistedInterval(legacySample, 10_000)).toEqual({ startMs: 1200, endMs: 2500 });
    expect(resolve({
      active: legacySample,
      draftStartMs: 1400,
      draftEndMs: 2600,
      editWindow: legacy,
    })).toEqual({ startMs: 1200, endMs: 2500, source: "persisted", editable: false });
    expect(resolve({ active: legacySample, editWindow: unavailable })).toEqual({
      startMs: 1200,
      endMs: 2500,
      source: "persisted",
      editable: false,
    });
  });

  it("keeps an empty intersection inspectable when source-bounded, without an editable interval", () => {
    const emptyWindow: EditWindow = { kind: "window", start: 3000, end: 9000, provenance: "derived", source: "attempt" };
    expect(initialPersistedIntersection({ startMs: 1000, endMs: 2000 }, emptyWindow)).toBeNull();
    expect(resolve({
      active: { id: "a", labelOrdinal: 1, startMs: 1000, endMs: 2000 },
      draftStartMs: 3500,
      draftEndMs: 4500,
      editWindow: emptyWindow,
    })).toEqual({ startMs: 1000, endMs: 2000, source: "persisted", editable: false });
    // Saved footage outside the source is not inspectable as an interval.
    expect(resolve({
      active: { id: "a", labelOrdinal: 1, startMs: 1000, endMs: 12_000 },
      editWindow: emptyWindow,
    })).toBeNull();
    // Existing valid saved footage stays editable only when the intersection is nonempty.
    expect(resolve({
      active: { id: "a", labelOrdinal: 1, startMs: 193, endMs: 4693 },
      draftStartMs: 193,
      draftEndMs: 4693,
      editWindow: { kind: "window", start: 1916, end: 4693, provenance: "derived", source: "attempt" },
    })).toEqual({ startMs: 1916, endMs: 4693, source: "initialized", editable: true });
  });

  it("rejects persisted bounds outside source and does not authorize without trusted duration", () => {
    expect(validPersistedInterval({ startMs: 1000, endMs: 12_000 }, 10_000)).toBeNull();
    expect(validPersistedInterval({ startMs: 3000, endMs: 2000 }, 10_000)).toBeNull();
    for (const duration of [0, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolve({ durationMs: duration })).toBeNull();
      expect(resolve({
        durationMs: duration,
        editWindow: unavailable,
        draftStartMs: 1000,
        draftEndMs: 2000,
      })).toBeNull();
      expect(validPersistedInterval({ startMs: 1000, endMs: 2000 }, duration)).toBeNull();
    }
  });

  it("preserves inspection playback from native media duration when authoritative duration is absent, without editability", () => {
    const legacySample = { id: "a", labelOrdinal: 1, startMs: 1200, endMs: 2500 };
    expect(resolve({
      active: legacySample,
      draftStartMs: 1200,
      draftEndMs: 2500,
      durationMs: 0,
      editWindow: unavailable,
      inspectionDurationMs: 10_000,
    })).toEqual({ startMs: 1200, endMs: 2500, source: "persisted", editable: false });
    expect(resolve({
      active: legacySample,
      durationMs: Number.NaN,
      editWindow: unavailable,
      inspectionDurationMs: 10_000,
      draftStartMs: 1400,
      draftEndMs: 2600,
    })).toEqual({ startMs: 1200, endMs: 2500, source: "persisted", editable: false });
    // Out-of-media legacy bounds remain uninspectable.
    expect(resolve({
      active: legacySample,
      durationMs: 0,
      editWindow: unavailable,
      inspectionDurationMs: 2000,
    })).toBeNull();
    // Authoritative duration wins when present.
    expect(resolve({
      active: legacySample,
      durationMs: 2000,
      editWindow: unavailable,
      inspectionDurationMs: 10_000,
    })).toBeNull();
  });

  it("allows a trusted positive row with absent saved bounds to edit, unlike a valid disjoint saved interval", () => {
    const absent = { id: "pending", labelOrdinal: 1, startMs: undefined, endMs: undefined };
    expect(resolve({
      active: absent,
      draftStartMs: null,
      draftEndMs: null,
    })).toBeNull();
    expect(resolve({
      active: absent,
      draftStartMs: 1400,
      draftEndMs: 2600,
    })).toEqual({ startMs: 1400, endMs: 2600, source: "draft", editable: true });
    const disjoint = { id: "a", labelOrdinal: 1, startMs: 100, endMs: 900 };
    expect(resolve({
      active: disjoint,
      draftStartMs: 1400,
      draftEndMs: 2600,
    })).toEqual({ startMs: 100, endMs: 900, source: "persisted", editable: false });
  });

  it("treats negative samples as inspectable without a trusted edit window", () => {
    expect(resolve({
      active: { id: "neg", labelOrdinal: 0, startMs: 1000, endMs: 2000 },
      draftStartMs: 1400,
      draftEndMs: 2600,
    })).toEqual({ startMs: 1000, endMs: 2000, source: "persisted", editable: false });
  });

  it("returns null for missing values instead of inventing zero bounds", () => {
    expect(resolve({ draftStartMs: null, draftEndMs: null, active: { id: "a", labelOrdinal: 1 } })).toBeNull();
    expect(resolve({ active: null })).toBeNull();
    expect(validPersistedInterval({}, 10_000)).toBeNull();
    expect(validDraftInterval(null, 2000, 10_000, trusted)).toBeNull();
  });
});
