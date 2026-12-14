import { describe, expect, it } from "bun:test";
import { parseMilliseconds, validSelection } from "./review-bounds";

describe("review bounds parsing", () => {
  it("accepts whole non-negative safe integers", () => {
    expect(parseMilliseconds("0")).toBe(0);
    expect(parseMilliseconds(" 4500 ")).toBe(4500);
    expect(parseMilliseconds("0007")).toBe(7);
    expect(parseMilliseconds(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("rejects decimal truncation, units, signs and unsafe numbers", () => {
    for (const value of ["1.5", "12.0", "12abc", "-1", "+3", "1e3", "", "   ", "0x10", "NaN", "Infinity"]) {
      expect(parseMilliseconds(value)).toBeNull();
    }
    expect(parseMilliseconds(String(Number.MAX_SAFE_INTEGER + 1))).toBeNull();
  });

  it("requires a start before an end within the known source duration", () => {
    expect(validSelection(0, 4500, 24_000)).toBe(true);
    expect(validSelection(600, 7500, 24_000)).toBe(true);
    expect(validSelection(0, 4500, 0)).toBe(true);
    expect(validSelection(4500, 4500, 24_000)).toBe(false);
    expect(validSelection(5000, 4500, 24_000)).toBe(false);
    expect(validSelection(0, 25_000, 24_000)).toBe(false);
    expect(validSelection(null, 4500, 24_000)).toBe(false);
    expect(validSelection(0, null, 24_000)).toBe(false);
  });
});
