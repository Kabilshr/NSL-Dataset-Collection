import { describe, expect, it } from "bun:test";
import type { EditWindow } from "./sample-window";
import {
  resolveEffectiveInterval,
  validDraftInterval,
  validPersistedInterval,
} from "./review-effective-bounds";

const trusted: EditWindow = { kind: "window", start: 1000, end: 5000, provenance: "derived", source: "capture" };
const legacy: EditWindow = { kind: "fixed", start: 1200, end: 2500, reason: "legacy range" };
const unavailable: EditWindow = { kind: "unavailable", reason: "no window" };

function resolve(overrides: Partial<Parameters<typeof resolveEffectiveInterval>[0]> = {}) {
  return resolveEffectiveInterval({
    active: { id: "a", startMs: 1000, endMs: 2000 },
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
    });
  });

  it("keeps persisted fallback for reversed, out-of-source and out-of-window drafts", () => {
    expect(validDraftInterval(3000, 1000, 10_000, trusted)).toBeNull();
    expect(validDraftInterval(1000, 12_000, 10_000, trusted)).toBeNull();
    expect(validDraftInterval(500, 2000, 10_000, trusted)).toBeNull();
    expect(validDraftInterval(1000, 6000, 10_000, trusted)).toBeNull();
    for (const draft of [[3000, 1000], [1000, 12_000], [500, 2000], [1000, 6000]] as const) {
      expect(resolve({ draftStartMs: draft[0], draftEndMs: draft[1] })).toEqual({
        startMs: 1000,
        endMs: 2000,
        source: "persisted",
      });
    }
  });

  it("uses the last valid draft while the current draft is invalid", () => {
    const result = resolve({
      draftStartMs: 5000,
      draftEndMs: 1000,
      lastValidDraft: { sampleId: "a", startMs: 1300, endMs: 2400 },
    });
    expect(result).toEqual({ startMs: 1300, endMs: 2400, source: "last-valid-draft" });
  });

  it("ignores a last valid draft from another sample and revalidates against current limits", () => {
    expect(resolve({
      draftStartMs: 5000,
      draftEndMs: 1000,
      lastValidDraft: { sampleId: "other", startMs: 1300, endMs: 2400 },
    })).toEqual({ startMs: 1000, endMs: 2000, source: "persisted" });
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
    })).toEqual({ startMs: 1000, endMs: 2000, source: "persisted" });
  });

  it("keeps valid legacy persisted intervals visible and playable without an edit window", () => {
    const legacySample = { id: "a", startMs: 1200, endMs: 2500 };
    expect(validPersistedInterval(legacySample, 10_000, legacy)).toEqual({ startMs: 1200, endMs: 2500 });
    expect(resolve({
      active: legacySample,
      draftStartMs: 1400,
      draftEndMs: 2600,
      editWindow: legacy,
    })).toEqual({ startMs: 1200, endMs: 2500, source: "persisted" });
    expect(resolve({ active: legacySample, editWindow: unavailable })).toEqual({
      startMs: 1200,
      endMs: 2500,
      source: "persisted",
    });
  });

  it("rejects persisted bounds outside the trusted window or source", () => {
    expect(validPersistedInterval({ startMs: 500, endMs: 2000 }, 10_000, trusted)).toBeNull();
    expect(validPersistedInterval({ startMs: 1000, endMs: 6000 }, 10_000, trusted)).toBeNull();
    expect(validPersistedInterval({ startMs: 3000, endMs: 2000 }, 10_000, trusted)).toBeNull();
    expect(validPersistedInterval({ startMs: 1000, endMs: 12_000 }, 10_000, trusted)).toBeNull();
  });

  it("returns null for missing values instead of inventing zero bounds", () => {
    expect(resolve({ draftStartMs: null, draftEndMs: null, active: { id: "a" } })).toBeNull();
    expect(resolve({ active: null })).toBeNull();
    expect(validPersistedInterval({}, 10_000, trusted)).toBeNull();
    expect(validDraftInterval(null, 2000, 10_000, trusted)).toBeNull();
  });
});
