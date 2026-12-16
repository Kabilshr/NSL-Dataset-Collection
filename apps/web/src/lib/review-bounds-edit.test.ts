import { describe, expect, it } from "bun:test";
import { boundsEditStarted, type BoundsEditSample } from "./review-bounds-edit";

const base: BoundsEditSample = {
  sampleId: "sample-a",
  startMs: 1000,
  endMs: 2000,
  editVersion: 0,
};

describe("review bounds edit pause detection", () => {
  it("does not pause on rerenders with unchanged bounds or edit version", () => {
    expect(boundsEditStarted(base, { ...base })).toBe(false);
  });

  it("pauses for a raw input change even when the effective interval is unchanged", () => {
    expect(boundsEditStarted(base, { ...base, editVersion: 1 })).toBe(true);
  });

  it("detects a real same-sample edit that changes effective bounds", () => {
    expect(boundsEditStarted(base, { ...base, startMs: 1200, editVersion: 1 })).toBe(true);
    expect(boundsEditStarted(base, { ...base, endMs: 1800, editVersion: 1 })).toBe(true);
  });

  it("does not pause on same-sample detail refresh that clears or restores bounds", () => {
    const cleared = { ...base, startMs: null, endMs: null };
    expect(boundsEditStarted(base, cleared)).toBe(false);
    expect(boundsEditStarted(cleared, base)).toBe(false);
    // An authoritative same-sample refresh is not a user edit.
    expect(boundsEditStarted(base, { ...base, startMs: 1100 })).toBe(false);
  });

  it("leaves sample switches and missing sample selections to selection handling", () => {
    expect(boundsEditStarted(base, {
      ...base, sampleId: "sample-b", startMs: 1200, editVersion: 1,
    })).toBe(false);
    expect(boundsEditStarted(base, {
      ...base, sampleId: null, startMs: null, endMs: null, editVersion: 1,
    })).toBe(false);
  });
});
