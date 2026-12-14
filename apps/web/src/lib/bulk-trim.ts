import type { Sample } from "@nsl/contracts";
import type { BulkTrimInput, BulkTrimPreviewEntry, BulkTrimResult, BulkTrimScope } from "../api/client";
import { ApiError, isApiError } from "../api/client";
import { isApprovedState, isTerminalState } from "./sample-status";

export const BULK_SCOPES: ReadonlyArray<{ value: BulkTrimScope; label: string }> = [
  { value: "unapproved", label: "All unapproved" },
  { value: "eligible", label: "All eligible (includes approved)" },
  { value: "selected", label: "Selected samples" },
];

export const MIN_RETAINED_MS = 100;
export const MAX_TRIM_OFFSET_MS = 5000;

/** Positive, non-terminal records that still have an automatic proposal. */
export function isBulkCandidate(sample: Sample): boolean {
  return sample.labelOrdinal > 0 &&
    !isTerminalState(sample.state) &&
    sample.autoStartMs != null &&
    sample.autoEndMs != null &&
    sample.autoEndMs > sample.autoStartMs;
}

export function bulkCandidates(
  samples: ReadonlyArray<Sample>,
  scope: BulkTrimScope,
  selectedIds: ReadonlyArray<string>,
): Sample[] {
  const selected = new Set(selectedIds);
  return samples.filter((sample) => {
    if (!isBulkCandidate(sample)) return false;
    if (scope === "selected") return selected.has(sample.id);
    if (scope === "unapproved") return !isApprovedState(sample.state);
    return true;
  });
}

export function approvedCandidates(
  candidates: ReadonlyArray<Sample>,
): Sample[] {
  return candidates.filter((sample) => isApprovedState(sample.state));
}

/** `begin + end` removal must leave a positive, meaningful interval on every candidate. */
export function shortestProposalMs(candidates: ReadonlyArray<Sample>): number | null {
  const durations = candidates
    .map((sample) => (sample.autoEndMs ?? 0) - (sample.autoStartMs ?? 0))
    .filter((duration) => duration > 0);
  return durations.length ? Math.min(...durations) : null;
}

export function maxBulkOffsetMs(candidates: ReadonlyArray<Sample>): number {
  const shortest = shortestProposalMs(candidates);
  if (shortest == null) return 0;
  const bound = Math.min(MAX_TRIM_OFFSET_MS, Math.floor(shortest * 0.4), shortest - MIN_RETAINED_MS);
  return Math.max(0, bound);
}

export function bulkOffsetsValid(
  beginMs: number,
  endMs: number,
  candidates: ReadonlyArray<Sample>,
): string | null {
  if (!Number.isSafeInteger(beginMs) || !Number.isSafeInteger(endMs)) return "Enter whole-millisecond offsets.";
  if (beginMs < 0 || endMs < 0) return "Offsets cannot be negative.";
  const shortest = shortestProposalMs(candidates);
  if (shortest == null) return "Select at least one sample with automatic proposal bounds.";
  if (beginMs + endMs <= 0) return "Set a beginning or ending removal.";
  if (beginMs >= shortest || endMs >= shortest) return "Each offset must be shorter than the proposal interval.";
  if (beginMs + endMs > shortest - MIN_RETAINED_MS) {
    return `Keep at least ${MIN_RETAINED_MS} ms: the shortest proposal is ${shortest} ms.`;
  }
  return null;
}

export function bulkPreviewInput(
  scope: BulkTrimScope,
  selectedIds: ReadonlyArray<string>,
  beginMs: number,
  endMs: number,
) {
  return {
    startOffsetMs: beginMs,
    endOffsetMs: endMs,
    selectedIds: scope === "selected" ? [...selectedIds] : undefined,
    // "Unapproved" excludes approved; the other two scopes include them
    // (selected is explicit; eligible is all positive candidates).
    includeApproved: scope !== "unapproved",
    includeEdited: false,
    preview: true as const,
  };
}

/**
 * Apply exactly the preview scope. The backend validates the whole scope and
 * the affected entries, plus their versions, inside one transaction. The UI
 * never re-derives the candidate set: a stale preview must ask for a new one.
 */
export function bulkApplyInput(
  preview: Pick<BulkTrimResult, "affected" | "scope" | "policy" | "token">,
  scope: BulkTrimScope,
  beginMs: number,
  endMs: number,
) {
  if (!preview.affected?.length || !preview.scope?.length || !preview.policy || !preview.token) return null;
  const entries: Array<{ id: string; version: number; startMs: number; endMs: number }> = [];
  for (const entry of preview.affected) {
    if (!entry.id || !Number.isSafeInteger(entry.version) || entry.version < 1) return null;
    if (!Number.isFinite(entry.startMs) || !Number.isFinite(entry.endMs)) return null;
    entries.push({ id: entry.id, version: entry.version, startMs: entry.startMs, endMs: entry.endMs });
  }
  for (const entry of preview.scope) {
    if (!entry.id || !Number.isSafeInteger(entry.version) || entry.version < 1) return null;
  }
  return {
    startOffsetMs: beginMs,
    endOffsetMs: endMs,
    includeApproved: preview.policy.includeApproved,
    includeEdited: preview.policy.includeEdited,
    policy: preview.policy,
    token: preview.token,
    preview: false as const,
    scope: preview.scope,
    entries,
  };
}

export function previewIncludesApproved(
  entries: ReadonlyArray<BulkTrimPreviewEntry> | null | undefined,
  samples: ReadonlyArray<Sample>,
  scope: ReadonlyArray<{ id: string; state: Sample["state"] }> | null | undefined = null,
): Array<{ id: string; state: Sample["state"] }> {
  const byId = new Map(samples.map((sample) => [sample.id, sample]));
  const scopeState = new Map((scope ?? []).map((entry) => [entry.id, entry.state]));
  return (entries ?? []).flatMap((entry) => {
    // `affected[].state` is the resulting state; the preview scope carries the
    // persisted state that decides whether approval is being invalidated.
    const state = scopeState.get(entry.id) ?? byId.get(entry.id)?.state ?? entry.state;
    return state && isApprovedState(state) ? [{ id: entry.id, state }] : [];
  });
}

export function previewResultDuration(entry: BulkTrimPreviewEntry | undefined): number | null {
  if (!entry) return null;
  return entry.endMs > entry.startMs ? entry.endMs - entry.startMs : null;
}

export function previewCurrentDuration(
  entry: BulkTrimPreviewEntry | undefined,
  samples: ReadonlyArray<Sample>,
): number | null {
  if (!entry) return null;
  const current = samples.find((sample) => sample.id === entry.id);
  const start = entry.currentStartMs ?? current?.startMs;
  const end = entry.currentEndMs ?? current?.endMs;
  return start != null && end != null && end > start ? end - start : null;
}

export interface BulkTrimApi {
  bulkTrim(sessionId: string, input: BulkTrimInput): Promise<{
    affected?: Array<{ id: string }> | null;
  }>;
}

export async function previewBulkTrim(
  api: BulkTrimApi,
  sessionId: string,
  scope: BulkTrimScope,
  selectedIds: ReadonlyArray<string>,
  beginMs: number,
  endMs: number,
): Promise<{ preview?: BulkTrimResult; error?: string }> {
  try {
    const preview = await api.bulkTrim(sessionId, bulkPreviewInput(scope, selectedIds, beginMs, endMs));
    return { preview: preview as BulkTrimResult };
  } catch (err) {
    return { error: errorText(err) };
  }
}

export async function applyBulkTrim(
  api: BulkTrimApi,
  sessionId: string,
  preview: Pick<BulkTrimResult, "affected" | "scope">,
  scope: BulkTrimScope,
  beginMs: number,
  endMs: number,
): Promise<{ ids?: string[]; stale?: boolean; error?: string }> {
  const input = bulkApplyInput(preview, scope, beginMs, endMs);
  if (!input) return { error: "The preview did not include persisted versions. Preview again before applying." };
  try {
    const result = await api.bulkTrim(sessionId, input);
    return { ids: (result.affected ?? []).map((entry) => entry.id) };
  } catch (err) {
    if (isApiError(err) &&
      (err.code === "version_conflict" || err.code === "conflict" || err.code === "bulk_conflict")) {
      return { stale: true, error: "This preview is stale; one or more samples changed. Offsets are preserved — preview again." };
    }
    return { error: errorText(err) };
  }
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return "Unexpected error";
}
