import { describe, expect, it } from "bun:test";
import type { ExportFilters } from "@nsl/contracts";
import { buildExportFilters } from "./export-filters";

describe("export set filter", () => {
  it("keeps the combined dataset export default without a set filter", () => {
    const filters: ExportFilters = buildExportFilters({
      format: "videos",
      includeNegatives: true,
      groupNegativesAsUnknown: false,
    });
    expect(filters).toEqual({
      format: "videos",
      includeNegatives: true,
      groupNegativesAsUnknown: false,
    });
    expect("vocabularySetIds" in filters).toBe(false);
  });

  it("scopes explicitly to one set only when selected", () => {
    const filters = buildExportFilters({
      format: "both",
      includeNegatives: false,
      groupNegativesAsUnknown: true,
      vocabularySetId: "set_1",
    });
    expect(filters).toEqual({
      format: "both",
      includeNegatives: false,
      groupNegativesAsUnknown: false,
      vocabularySetIds: ["set_1"],
    });
  });
});
