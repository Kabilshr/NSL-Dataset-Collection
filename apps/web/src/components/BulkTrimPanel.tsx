import { useEffect, useMemo, useState } from "react";
import type { Sample } from "@nsl/contracts";
import type { ApiClient } from "../api/client";
import { errorMessage } from "../api/client";

export interface BulkTrimPanelProps {
  api: ApiClient;
  sessionId: string;
  samples: Sample[];
  filtered: Sample[];
  selectedIds: string[];
  onApplied(): void;
  onClose(): void;
}

type Preview = Awaited<ReturnType<ApiClient["bulkTrim"]>>;

const MAX_OFFSET = 5000;
const SCOPE_LABELS = {
  filtered: "Current filter (unreviewed)",
  selected: "Selected samples",
} as const;
type Scope = keyof typeof SCOPE_LABELS;

/** Double-ended slider over two ABSOLUTE removal offsets. */
export function BulkTrimPanel({ api, sessionId, filtered, selectedIds, onApplied, onClose }: BulkTrimPanelProps) {
  const [scope, setScope] = useState<Scope>(selectedIds.length > 0 ? "selected" : "filtered");
  const [beginMs, setBeginMs] = useState(0);
  const [endMs, setEndMs] = useState(0);
  const [includeApproved, setIncludeApproved] = useState(false);
  const [includeEdited, setIncludeEdited] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());

  const candidates = useMemo(() => {
    const base = scope === "selected" ? filtered.filter((s) => selectedIds.includes(s.id)) : filtered;
    return base.filter((s) => s.labelOrdinal > 0 && s.state !== "invalid" && s.state !== "skipped");
  }, [filtered, selectedIds, scope]);

  const maxOffset = useMemo(() => {
    const durations = candidates.map((s) => ((s.endMs ?? 0) - (s.startMs ?? 0))).filter((d) => d > 0);
    const minDur = durations.length > 0 ? Math.min(...durations) : 3000;
    return Math.max(500, Math.min(MAX_OFFSET, Math.floor(minDur * 0.4)));
  }, [candidates]);

  const setIdList = useMemo(() => candidates.filter((s) => !dismissed.has(s.id)).map((s) => s.id), [candidates, dismissed]);

  async function runPreview() {
    setBusy(true);
    setError(null);
    try {
      const result = await api.bulkTrim(sessionId, {
        startOffsetMs: beginMs, endOffsetMs: endMs,
        selectedIds: scope === "selected" || dismissed.size > 0 ? setIdList : undefined,
        includeApproved, includeEdited, preview: true,
      });
      setPreview(result);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    setBusy(true);
    setError(null);
    try {
      await api.bulkTrim(sessionId, {
        startOffsetMs: beginMs, endOffsetMs: endMs,
        selectedIds: scope === "selected" || dismissed.size > 0 ? setIdList : undefined,
        includeApproved, includeEdited, preview: false,
      });
      setPreview(null);
      onApplied();
    } catch (err) {
      setError(errorMessage(err));
      setPreview(null);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    const timer = window.setTimeout(() => void runPreview(), 250);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [beginMs, endMs, scope, includeApproved, includeEdited, dismissed]);

  const totalRemoved = beginMs + endMs;
  const trackStart = (beginMs / maxOffset) * 50;
  const trackEnd = 100 - (endMs / maxOffset) * 50;

  return (
    <section className="bulk-panel" aria-label="Bulk trim">
      <div className="row space-between wrap">
        <strong>Bulk trim · absolute offsets from automatic proposals</strong>
        <button type="button" className="button small" onClick={onClose}>Close</button>
      </div>

      <div className="bulk-range" role="group" aria-label="Double-ended trim range">
        <span className="bulk-removed" style={{ left: 0, width: `${trackStart}%` }} />
        <span className="bulk-removed" style={{ right: 0, width: `${100 - trackEnd}%` }} />
        <span className="bulk-kept" style={{ left: `${trackStart}%`, right: `${100 - trackEnd}%` }} />
        <input
          type="range" min={0} max={maxOffset} step={50} value={beginMs}
          aria-label="Beginning removal (ms)"
          onChange={(e) => setBeginMs(Math.min(Number(e.target.value), maxOffset))}
        />
        <input
          type="range" min={0} max={maxOffset} step={50} value={endMs}
          aria-label="Ending removal (ms)"
          onChange={(e) => setEndMs(Math.min(Number(e.target.value), maxOffset))}
        />
      </div>

      <div className="row wrap" style={{ gap: 12 }}>
        <label className="field" style={{ marginBottom: 0 }}>
          <span className="field-label">Beginning −{beginMs} ms</span>
          <input type="number" min={0} max={maxOffset} step={50} value={beginMs} onChange={(e) => setBeginMs(Math.max(0, Math.min(maxOffset, Number(e.target.value) || 0)))} style={{ width: 110 }} />
        </label>
        <label className="field" style={{ marginBottom: 0 }}>
          <span className="field-label">Ending −{endMs} ms</span>
          <input type="number" min={0} max={maxOffset} step={50} value={endMs} onChange={(e) => setEndMs(Math.max(0, Math.min(maxOffset, Number(e.target.value) || 0)))} style={{ width: 110 }} />
        </label>
        <select value={scope} onChange={(e) => setScope(e.target.value as Scope)} aria-label="Bulk scope">
          {Object.entries(SCOPE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <span className="hint">Removed total {totalRemoved} ms · {setIdList.length} candidates</span>
      </div>

      <div className="row wrap" style={{ gap: 12 }}>
        <label className="row" style={{ gap: 6 }}>
          <input type="checkbox" checked={includeApproved} onChange={(e) => setIncludeApproved(e.target.checked)} /> include approved (re-approval required)
        </label>
        <label className="row" style={{ gap: 6 }}>
          <input type="checkbox" checked={includeEdited} onChange={(e) => setIncludeEdited(e.target.checked)} /> include individually edited
        </label>
      </div>

      {preview ? (
        <div className="bulk-preview">
          <span>Affected {preview.affected.length} · protected {preview.protected.length} · skipped {preview.skipped.length} · remove {totalRemoved} ms each</span>
          {preview.skipped.length > 0 ? (
            <ul className="hint" style={{ margin: "4px 0 0", paddingLeft: 16 }}>
              {preview.skipped.slice(0, 4).map((s) => <li key={s.id}>{s.id.slice(0, 8)}: {s.reason}</li>)}
            </ul>
          ) : null}
          <details>
            <summary className="hint">Exclude individual samples</summary>
            <div className="row wrap" style={{ gap: 6, maxHeight: 90, overflow: "auto" }}>
              {preview.affected.map((a) => (
                <label key={a.id} className="row" style={{ gap: 4, fontSize: 12 }}>
                  <input type="checkbox" checked={!dismissed.has(a.id)} onChange={(e) => {
                    setDismissed((prev) => {
                      const next = new Set(prev);
                      if (e.target.checked) next.delete(a.id); else next.add(a.id);
                      return next;
                    });
                  }} />
                  {a.id.slice(0, 8)}
                </label>
              ))}
            </div>
          </details>
        </div>
      ) : (
        <p className="hint">{busy ? "Calculating preview…" : "No affected samples"}</p>
      )}

      {error ? <p role="alert" style={{ color: "var(--bad)" }}>{error}</p> : null}

      <div className="row">
        <button type="button" className="button primary" disabled={busy || !preview || preview.affected.length === 0} onClick={() => void apply()}>
          Apply to {preview?.affected.length ?? 0} sample{(preview?.affected.length ?? 0) === 1 ? "" : "s"}
        </button>
        <button type="button" className="button small" onClick={() => { setBeginMs(0); setEndMs(0); setDismissed(new Set()); }}>Reset offsets</button>
      </div>
    </section>
  );
}
