import { describe, expect, it } from "bun:test";
import { sampleSeekTarget, sampleSelectionChange } from "./sample-seek";

describe("selected sample seek coordination", () => {
  it("marks only an actual initial or sample-id change as needing a seek", () => {
    expect(sampleSelectionChange(undefined, null)).toEqual({ changed: true, pendingSampleId: null });
    expect(sampleSelectionChange(null, "a")).toEqual({ changed: true, pendingSampleId: "a" });
    expect(sampleSelectionChange("a", "b")).toEqual({ changed: true, pendingSampleId: "b" });
    // Props/detail refresh for the same sample must not schedule another seek.
    expect(sampleSelectionChange("a", "a")).toEqual({ changed: false, pendingSampleId: null });
  });

  it("waits for matching fresh detail, an effective start and media readiness", () => {
    expect(sampleSeekTarget("a", "a", 1200, true, 1)).toBe(1200);
    expect(sampleSeekTarget("a", "b", 1200, true, 1)).toBeNull();
    expect(sampleSeekTarget("a", "a", null, true, 1)).toBeNull();
    expect(sampleSeekTarget("a", "a", 1200, false, 1)).toBeNull();
    expect(sampleSeekTarget("a", "a", 1200, true, 0)).toBeNull();
    expect(sampleSeekTarget(null, "a", 1200, true, 1)).toBeNull();
    expect(sampleSeekTarget("a", "a", Number.NaN, true, 1)).toBeNull();
    expect(sampleSeekTarget("a", "a", 1200, true, 1, false)).toBeNull();
    expect(sampleSeekTarget("a", "a", 1200, true, 1, true)).toBe(1200);
  });

  it("does not fabricate a target for missing bounds", () => {
    expect(sampleSeekTarget("a", "a", null, true, 4)).toBeNull();
  });
});
