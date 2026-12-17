import type { ExportFilters } from "@nsl/contracts";

export interface ExportFilterInput {
  format: "videos" | "landmarks" | "both";
  includeNegatives: boolean;
  groupNegativesAsUnknown: boolean;
  /** Empty or undefined keeps the combined dataset export (no set filter). */
  vocabularySetId?: string;
}

export function buildExportFilters(input: ExportFilterInput): ExportFilters {
  const filters: ExportFilters = {
    format: input.format,
    includeNegatives: input.includeNegatives,
    groupNegativesAsUnknown: input.includeNegatives && input.groupNegativesAsUnknown,
  };
  if (input.vocabularySetId) filters.vocabularySetIds = [input.vocabularySetId];
  return filters;
}
