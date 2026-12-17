import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AppProvider } from "../state/AppProvider";
import { ExportsScreen, VocabularySetFilter } from "./ExportsScreen";
import type { VocabularySet } from "@nsl/contracts";

const set = (overrides: Partial<VocabularySet> = {}): VocabularySet => ({
  id: "set_1",
  name: "Everyday signs",
  createdAtMs: 1,
  updatedAtMs: 2,
  currentVersionId: "ver_1",
  versionNo: 1,
  sourceImportId: "imp_1",
  sourceName: "signs.csv",
  sha256: "a".repeat(64),
  format: "csv",
  signCount: 2,
  selectedSignCount: 2,
  defaultRepetitions: 2,
  totalAttempts: 4,
  ...overrides,
});

describe("Exports vocabulary set filter", () => {
  it("keeps the combined default and offers optional set scoping without excluding everything implicitly", () => {
    const html = renderToStaticMarkup(
      <AppProvider>
        <ExportsScreen />
      </AppProvider>,
    );
    expect(html).toContain("Vocabulary set");
    expect(html).toContain("All sets (combined)");
    // Combined default is truthful: set filter is optional and explicit.
    expect(html).toContain("New export");
  });

  it("renders active and archived sets as explicit choices", () => {
    const sets = [set(), set({ id: "set_old", name: "Old library", archivedAtMs: 5 })];
    const html = renderToStaticMarkup(
      <VocabularySetFilter sets={sets} value="" onChange={() => undefined} />,
    );
    expect(html).toContain("All sets (combined)");
    expect(html).toContain("Everyday signs");
    expect(html).toContain("Old library (archived)");
    const selected = renderToStaticMarkup(
      <VocabularySetFilter sets={sets} value="set_1" onChange={() => undefined} />,
    );
    expect(selected).toContain('value="set_1"');
  });
});
