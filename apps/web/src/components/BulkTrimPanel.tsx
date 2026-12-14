import { useEffect, useMemo, useRef, useState } from "react";
import type { Sample } from "@nsl/contracts";
import type { ApiClient, BulkTrimResult, BulkTrimScope } from "../api/client";
import { formatTimestamp } from "../lib/format";
import {
  BULK_SCOPES,
  applyBulkTrim,
  bulkCandidates,
  bulkOffsetsValid,
  maxBulkOffsetMs,
  previewBulkTrim,
  previewCurrentDuration,
  previewIncludesApproved,
  previewResultDuration,
} from "../lib/bulk-trim";
import { AlertDialog, AlertDialogActions, AlertDialogCancel, AlertDialogConfirm, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from "./ui/alert-dialog";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Select } from "./ui/select";
import { Slider } from "./ui/slider";

export interface BulkTrimPanelProps {
  api: ApiClient;
  sessionId: string;
  samples: Sample[];
  initialSelectedIds?: string[];
  onApplied(affectedIds: string[]): void;
  onClose(): void;
}

const clamp = (value: number, max: number) => Math.max(0, Math.min(max, Math.round(value)));

/**
 * Explicit, preview-scoped bulk trim. Preview is a deliberate action; applying
 * sends the exact candidate ids and versions from that preview so the server
 * can reject a stale set instead of silently recomputing one.
 */
export function BulkTrimPanel({
  api, sessionId, samples, initialSelectedIds = [], onApplied, onClose,
}: BulkTrimPanelProps) {
  const [scope, setScope] = useState<BulkTrimScope>(initialSelectedIds.length > 0 ? "selected" : "unapproved");
  const [selectedIds, setSelectedIds] = useState<string[]>(initialSelectedIds);
  const [beginMs, setBeginMs] = useState(0);
  const [endMs, setEndMs] = useState(0);
  const [preview, setPreview] = useState<BulkTrimResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const lastKey = useRef("");

  const candidates = useMemo(
    () => bulkCandidates(samples, scope, selectedIds),
    [samples, scope, selectedIds],
  );
  const allCandidates = useMemo(() => bulkCandidates(samples, "eligible", []), [samples]);
  const maxOffset = maxBulkOffsetMs(candidates);
  const validation = bulkOffsetsValid(beginMs, endMs, candidates);
  const key = `${scope}|${beginMs}|${endMs}|${scope === "selected" ? selectedIds.join(",") : ""}`;
  const affected = preview?.affected ?? [];
  const protectedEntries = preview?.protected ?? [];
  const skippedEntries = preview?.skipped ?? [];
  const unchangedEntries = preview?.unchanged ?? [];
  const approved = previewIncludesApproved(preview?.affected, samples, preview?.scope);

  useEffect(() => {
    setBeginMs((value) => clamp(value, maxOffset));
    setEndMs((value) => clamp(value, maxOffset));
  }, [maxOffset]);

  useEffect(() => {
    if (lastKey.current === key) return;
    lastKey.current = key;
    setPreview(null);
    setError(null);
  }, [key]);

  function toggleSelected(id: string, checked: boolean) {
    setSelectedIds((current) => checked ? [...new Set([...current, id])] : current.filter((value) => value !== id));
  }

  async function requestPreview() {
    if (busy || validation) return;
    setBusy(true);
    setError(null);
    const result = await previewBulkTrim(api, sessionId, scope, selectedIds, beginMs, endMs);
    if (result.preview) {
      setPreview(result.preview);
      lastKey.current = key;
    } else {
      setPreview(null);
      setError(result.error ?? "Preview failed.");
    }
    setBusy(false);
  }

  async function apply() {
    if (!preview || busy) return;
    const ids = affected.map((entry) => entry.id);
    setBusy(true);
    setError(null);
    const result = await applyBulkTrim(api, sessionId, preview, scope, beginMs, endMs);
    if (result.ids) {
      onApplied(result.ids.length ? result.ids : ids);
    } else {
      if (result.stale) setPreview(null);
      setError(result.error ?? "Bulk trim failed.");
    }
    setBusy(false);
    setConfirmOpen(false);
  }

  const applyDisabled = busy || !preview || affected.length === 0 || !!validation;

  return (
    <section className="bulk-panel" aria-label="Bulk trim" aria-busy={busy}>
      <div className="row space-between wrap">
        <strong>Bulk trim · absolute offsets from automatic proposals</strong>
        <Button size="sm" onClick={onClose}>Cancel</Button>
      </div>

      <div className="row wrap bulk-scope">
        <Select value={scope} aria-label="Bulk scope"
          onChange={(event) => setScope(event.target.value as BulkTrimScope)}>
          {BULK_SCOPES.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </Select>
        <span className="hint">{candidates.length} candidate{candidates.length === 1 ? "" : "s"}</span>
        <span className="hint mono">max {maxOffset} ms</span>
      </div>

      <details className="bulk-selection">
        <summary>Choose samples · {selectedIds.length} selected</summary>
        <div className="row wrap bulk-selection-actions">
          <Button size="sm" onClick={() => setSelectedIds(allCandidates.map((sample) => sample.id))}>Select all</Button>
          <Button size="sm" onClick={() => setSelectedIds([])}>None</Button>
        </div>
        <div className="bulk-selection-list">
          {allCandidates.length === 0 ? <span className="hint">No eligible samples with automatic proposals.</span> : null}
          {allCandidates.map((sample) => (
            <label key={sample.id} className="bulk-selection-row">
              <input
                type="checkbox"
                checked={selectedIds.includes(sample.id)}
                onChange={(event) => toggleSelected(sample.id, event.target.checked)}
              />
              <span lang="ne">{sample.effectiveLabelNe || sample.labelNe}</span>
              <span>Rep {sample.repetitionIndex}</span>
              <span className="mono">v{sample.version}</span>
            </label>
          ))}
        </div>
      </details>

      <Slider
        className="bulk-slider"
        min={0}
        max={Math.max(1, maxOffset)}
        step={10}
        disabled={maxOffset <= 1 || busy}
        value={[Math.min(beginMs, maxOffset), Math.min(maxOffset, Math.max(beginMs, maxOffset - endMs))]}
        onValueChange={(values) => {
          const [nextBegin = 0, nextKeptEnd = 0] = values;
          const nextStart = clamp(nextBegin, maxOffset);
          const nextEnd = clamp(maxOffset - Math.max(nextStart, nextKeptEnd), maxOffset);
          setBeginMs(nextStart);
          setEndMs(nextStart + nextEnd > maxOffset ? Math.max(0, maxOffset - nextStart) : nextEnd);
        }}
        thumbAriaText={(index, value) =>
          index === 0
            ? `Beginning removal ${value} milliseconds`
            : `Ending removal ${maxOffset - value} milliseconds`}
        aria-label="Double-ended trim range"
      />

      <div className="row wrap bulk-offsets">
        <label className="field">
          <span className="field-label">Beginning −{beginMs} ms</span>
          <Input type="number" inputMode="numeric" min={0} max={maxOffset} step={10} value={beginMs}
            aria-label="Beginning removal (ms)"
            onChange={(event) => setBeginMs(clamp(Number(event.target.value) || 0, maxOffset))} />
        </label>
        <label className="field">
          <span className="field-label">Ending −{endMs} ms</span>
          <Input type="number" inputMode="numeric" min={0} max={maxOffset} step={10} value={endMs}
            aria-label="Ending removal (ms)"
            onChange={(event) => setEndMs(clamp(Number(event.target.value) || 0, maxOffset))} />
        </label>
        <span className="hint">Removed total {beginMs + endMs} ms</span>
      </div>

      {validation ? <p className="form-error" role="status">{validation}</p> : null}
      {error ? <p className="form-error" role="alert">{error}</p> : null}

      {preview ? (
        <div className="bulk-preview">
          <div className="row wrap">
            <span>scope {preview.scope?.length ?? 0}</span>
            <span>affected {affected.length}</span>
            <span>protected {protectedEntries.length}</span>
            <span>skipped {skippedEntries.length}</span>
            <span>unchanged {unchangedEntries.length}</span>
          </div>
          <ul className="bulk-preview-list">
            {affected.map((entry) => {
              const current = previewCurrentDuration(entry, samples);
              const result = previewResultDuration(entry);
              return (
                <li key={entry.id}>
                  <span className="mono">{entry.id.slice(0, 8)}</span>
                  <span className="mono">v{entry.version}</span>
                  <span>{current == null ? "—" : `${formatTimestamp(current)}`} → {result == null ? "—" : formatTimestamp(result)}</span>
                </li>
              );
            })}
          </ul>
          {protectedEntries.length ? (
            <details>
              <summary>Protected · {protectedEntries.length}</summary>
              <ul>{protectedEntries.map((entry) => <li key={entry.id}>{entry.id.slice(0, 8)}: {entry.reason}</li>)}</ul>
            </details>
          ) : null}
          {skippedEntries.length ? (
            <details>
              <summary>Skipped · {skippedEntries.length}</summary>
              <ul>{skippedEntries.map((entry) => <li key={entry.id}>{entry.id.slice(0, 8)}: {entry.reason}</li>)}</ul>
            </details>
          ) : null}
        </div>
      ) : (
        <p className="hint">Preview is explicit: offsets or scope changes require a fresh preview.</p>
      )}

      <div className="row wrap bulk-actions">
        <Button size="sm" onClick={() => void requestPreview()} disabled={busy || !!validation}>
          {busy ? "Working…" : "Preview"}
        </Button>
        <Button variant="primary" size="sm" onClick={() => approved.length ? setConfirmOpen(true) : void apply()}
          disabled={applyDisabled}>
          Apply to {affected.length} sample{affected.length === 1 ? "" : "s"}
        </Button>
      </div>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogTitle>Include approved samples?</AlertDialogTitle>
          <AlertDialogDescription>
            {approved.length} approved sample{approved.length === 1 ? "" : "s"} will be trimmed and returned to
            proposed. Re-approval is required. The exact preview versions are sent; a stale preview fails without writing.
          </AlertDialogDescription>
          <AlertDialogActions>
            <AlertDialogCancel>Keep approval</AlertDialogCancel>
            <AlertDialogConfirm onClick={() => void apply()}>Trim and reopen</AlertDialogConfirm>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
