import { describe, expect, it } from "bun:test";
import type { Sample } from "@nsl/contracts";
import { ApiError } from "../api/client";
import {
  applyBulkTrim,
  bulkApplyInput,
  bulkCandidates,
  bulkOffsetsValid,
  bulkPreviewInput,
  maxBulkOffsetMs,
  previewBulkTrim,
  previewIncludesApproved,
  previewResultDuration,
} from "./bulk-trim";

function sample(overrides: Partial<Sample> = {}): Sample {
  return {
    id: "s1", sessionId: "session", labelOrdinal: 1, signId: "S1", labelNe: "घर", labelEn: "House",
    repetitionIndex: 1, state: "proposed", startMs: 1000, endMs: 3000,
    autoStartMs: 1000, autoEndMs: 3000, version: 4, createdAtMs: 0, updatedAtMs: 0, ...overrides,
  };
}

const rows = [
  sample({ id: "a" }),
  sample({ id: "b", state: "reviewed", version: 9 }),
  sample({ id: "c", state: "skipped" }),
  sample({ id: "d", autoStartMs: undefined, autoEndMs: undefined }),
  sample({ id: "neg", labelOrdinal: 0, negativeClass: "idle" }),
  sample({ id: "e", state: "proposed", autoStartMs: 100, autoEndMs: 5000 }),
];

const scopeEntry = (id: string, version: number) => ({
  id, version, labelOrdinal: 1, state: "proposed" as const,
});

describe("bulk trim scope", () => {
  it("keeps only positive, non-terminal rows with automatic proposals", () => {
    expect(bulkCandidates(rows, "eligible", []).map((row) => row.id)).toEqual(["a", "b", "e"]);
    expect(bulkCandidates(rows, "unapproved", []).map((row) => row.id)).toEqual(["a", "e"]);
    expect(bulkCandidates(rows, "selected", ["a", "b", "c", "neg"]).map((row) => row.id)).toEqual(["a", "b"]);
  });

  it("bounds offsets from the shortest proposal and keeps a retained interval", () => {
    expect(maxBulkOffsetMs([sample({ autoStartMs: 0, autoEndMs: 2000 })])).toBe(800);
    expect(maxBulkOffsetMs([sample({ autoStartMs: 0, autoEndMs: 600 })])).toBe(240);
    expect(maxBulkOffsetMs([])).toBe(0);
    expect(bulkOffsetsValid(100, 100, [sample({ autoStartMs: 0, autoEndMs: 2000 })])).toBeNull();
    expect(bulkOffsetsValid(0, 0, [sample({ autoStartMs: 0, autoEndMs: 2000 })])).toContain("Set a beginning");
    expect(bulkOffsetsValid(1000, 1000, [sample({ autoStartMs: 0, autoEndMs: 2000 })])).toContain("at least 100 ms");
    expect(bulkOffsetsValid(10, 10, [])).toContain("automatic proposal bounds");
  });

  it("builds a preview request from the scope, never from a result set", () => {
    expect(bulkPreviewInput("selected", ["a", "b"], 100, 200)).toEqual({
      startOffsetMs: 100, endOffsetMs: 200, selectedIds: ["a", "b"],
      includeApproved: true, includeEdited: false, preview: true,
    });
    expect(bulkPreviewInput("eligible", ["a"], 100, 200)).toEqual({
      startOffsetMs: 100, endOffsetMs: 200, selectedIds: undefined,
      includeApproved: true, includeEdited: false, preview: true,
    });
    expect(bulkPreviewInput("unapproved", ["a"], 100, 200)).toMatchObject({
      selectedIds: undefined, includeApproved: false, preview: true,
    });
  });
});

describe("bulk trim apply", () => {
  const preview = {
    token: "preview-token",
    policy: { includeApproved: true, includeEdited: false },
    affected: [
      { id: "a", startMs: 1100, endMs: 2900, version: 4, state: "proposed" as const },
      { id: "b", startMs: 1100, endMs: 2900, version: 9, state: "proposed" as const },
    ],
    scope: [scopeEntry("a", 4), scopeEntry("b", 9), scopeEntry("c", 1)],
    protected: [],
    skipped: [],
  };

  it("applies the exact preview scope versions and affected entries", () => {
    const input = bulkApplyInput(preview, "eligible", 100, 100);
    expect(input).toEqual({
      startOffsetMs: 100,
      endOffsetMs: 100,
      includeApproved: true,
      includeEdited: false,
      policy: { includeApproved: true, includeEdited: false },
      token: "preview-token",
      preview: false,
      scope: preview.scope,
      entries: [
        { id: "a", version: 4, startMs: 1100, endMs: 2900 },
        { id: "b", version: 9, startMs: 1100, endMs: 2900 },
      ],
    });
  });

  it("refuses to apply a preview without versions or a scope", () => {
    expect(bulkApplyInput({ affected: [{ id: "a", startMs: 0, endMs: 1, version: 1, state: "proposed" }], scope: [scopeEntry("a", 1)] }, "eligible", 1, 0))
      .toBeNull();
    expect(bulkApplyInput({ affected: [{ id: "a", startMs: 0, endMs: 1, version: 0, state: "proposed" }], scope: [] }, "eligible", 1, 0))
      .toBeNull();
    expect(bulkApplyInput({ affected: [{ id: "a", startMs: 0, endMs: 1, version: 1, state: "proposed" }], scope: [] }, "eligible", 1, 0))
      .toBeNull();
    expect(bulkApplyInput({ affected: [], scope: [] }, "eligible", 1, 0)).toBeNull();
  });

  it("detects approved candidates for the confirmation dialog", () => {
    expect(previewIncludesApproved([
      { id: "a", startMs: 0, endMs: 1, version: 1, state: "proposed" },
      { id: "b", startMs: 0, endMs: 1, version: 2, state: "proposed" },
    ], rows, [
      { id: "a", state: "reviewed" },
      { id: "b", state: "proposed" },
    ]).map((row) => row.id)).toEqual(["a"]);
    expect(previewIncludesApproved([], rows)).toEqual([]);
    // Without scope, the persisted sample state still wins over the result state.
    expect(previewIncludesApproved([
      { id: "b", startMs: 0, endMs: 1, version: 9, state: "proposed" },
    ], rows).map((row) => row.id)).toEqual(["b"]);
  });

  it("reports the result duration", () => {
    expect(previewResultDuration(preview.affected[0])).toBe(1800);
    expect(previewResultDuration(undefined)).toBeNull();
  });
});

describe("bulk trim panel calls", () => {
  it("previews with the scope and applies the stored preview snapshot", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const api = {
      bulkTrim: async (_sessionId: string, input: Record<string, unknown>) => {
        calls.push(input);
        return input.preview
          ? {
             affected: [{ id: "a", startMs: 1100, endMs: 2900, version: 4, state: "proposed" }],
             policy: { includeApproved: true, includeEdited: false },
              token: "preview-token",
             scope: [scopeEntry("a", 4)],
            protected: [],
            skipped: [],
          }
          : { affected: [{ id: "a" }] };
      },
    };
    const preview = await previewBulkTrim(api as never, "session", "selected", ["a"], 100, 100);
    expect(preview.preview?.affected?.[0]?.version).toBe(4);
    expect(calls[0]).toMatchObject({ selectedIds: ["a"], includeApproved: true, preview: true });

    const applied = await applyBulkTrim(api as never, "session", preview.preview!, "selected", 100, 100);
    expect(applied).toEqual({ ids: ["a"] });
    expect(calls[1]).toMatchObject({
      startOffsetMs: 100, endOffsetMs: 100, includeApproved: true, preview: false,
      scope: [scopeEntry("a", 4)],
      entries: [{ id: "a", version: 4, startMs: 1100, endMs: 2900 }],
    });
  });

  it("turns a stale preview conflict into a re-preview prompt without applying", async () => {
    let calls = 0;
    const api = {
      bulkTrim: async () => {
        calls += 1;
        throw new ApiError("bulk_conflict", "stale", 409);
      },
    };
    const preview = {
      token: "preview-token",
      policy: { includeApproved: true, includeEdited: false },
      affected: [{ id: "a", startMs: 1100, endMs: 2900, version: 4, state: "proposed" as const }],
      scope: [scopeEntry("a", 4)],
    };
    const result = await applyBulkTrim(api as never, "session", preview, "eligible", 100, 100);
    expect(result.stale).toBe(true);
    expect(result.error).toContain("preview again");
    expect(result.ids).toBeUndefined();
    expect(calls).toBe(1);
  });

  it("refuses an apply without preview versions", async () => {
    const api = { bulkTrim: async () => ({ affected: [] }) };
    const result = await applyBulkTrim(api as never, "session", {
      affected: [{ id: "a", startMs: 0, endMs: 1, version: 0, state: "proposed" }],
      scope: [scopeEntry("a", 0)],
    }, "eligible", 10, 10);
    expect(result.error).toContain("persisted versions");
    expect(result.ids).toBeUndefined();
  });
});
