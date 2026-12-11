import { useEffect, useMemo, useState } from "react";
import type { Sample } from "@nsl/contracts";
import type { ApiClient } from "../api/client";
import { errorMessage } from "../api/client";
import { Button } from "./ui/button";
import { Slider } from "./ui/slider";

export interface BulkTrimPanelProps {
  api: ApiClient;
  sessionId: string;
  samples: Sample[];
  filtered: Sample[];
  selectedIds: string[];
  onApplied(affectedIds: string[]): void;
  onClose(): void;
}

type Preview = Awaited<ReturnType<ApiClient["bulkTrim"]>>;
type TrimRequest = Parameters<ApiClient["bulkTrim"]>[1];

const MAX_OFFSET = 5000;
const SCOPE_LABELS = {
  filtered: "Current filter (unreviewed)",
  selected: "Selected samples",
} as const;
type Scope = keyof typeof SCOPE_LABELS;

/** Double-ended slider over two ABSOLUTE removal offsets. */
export function BulkTrimPanel({ api, sessionId, samples, filtered, selectedIds, onApplied, onClose }: BulkTrimPanelProps) {
  const [scope, setScope] = useState<Scope>(selectedIds.length > 0 ? "selected" : "filtered");
  const [beginMs, setBeginMs] = useState(0);
  const [endMs, setEndMs] = useState(0);
  const [includeApproved, setIncludeApproved] = useState(false);
  const [includeEdited, setIncludeEdited] = useState(false);
  const [calculated, setCalculated] = useState<{ request: TrimRequest; result: Preview } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());

  const candidates = useMemo(() => {
    const base = scope === "selected" ? samples.filter((s) => selectedIds.includes(s.id)) : filtered;
    return base.filter((s) => s.labelOrdinal > 0 && s.state !== "invalid" && s.state !== "skipped");
  }, [samples, filtered, selectedIds, scope]);

  const maxOffset = useMemo(() => {
    const durations = candidates.map((s) => ((s.endMs ?? 0) - (s.startMs ?? 0))).filter((d) => d > 0);
    const minDur = durations.length > 0 ? Math.min(...durations) : 3000;
    return Math.max(500, Math.min(MAX_OFFSET, Math.floor(minDur * 0.4)));
  }, [candidates]);

  const setIdList = useMemo(() => candidates.filter((s) => !dismissed.has(s.id)).map((s) => s.id), [candidates, dismissed]);

  const request = useMemo(() => ({
    startOffsetMs: beginMs, endOffsetMs: endMs, selectedIds: setIdList, includeApproved, includeEdited,
  }), [beginMs, endMs, setIdList, includeApproved, includeEdited]);
  const preview = calculated?.request === request ? calculated.result : null;

  async function apply() {
    if (busy || !setIdList.length || !preview?.affected.length) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.bulkTrim(sessionId, {
        ...request, selectedIds: preview.affected.map(({ id }) => id), preview: false,
      });
      setCalculated(null);
      onApplied(result.affected.map(({ id }) => id));
    } catch (err) {
      setError(errorMessage(err));
      setCalculated(null);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    setError(null);
    // Empty IDs mean all positives to the API; an empty UI scope sends no request.
    if (setIdList.length === 0) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const result = await api.bulkTrim(sessionId, { ...request, preview: true });
        if (!cancelled) setCalculated({ request, result });
      } catch (err) {
        if (!cancelled) setError(errorMessage(err));
      }
    }, 250);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [api, request, sessionId, setIdList.length]);

  const totalRemoved = beginMs + endMs;

  return (
    <section className="bulk-panel" aria-label="Bulk trim">
      <div className="row space-between wrap">
        <strong>Bulk trim · absolute offsets from automatic proposals</strong>
        <Button size="sm" onClick={onClose}>Close</Button>
      </div>

      <Slider
        className="bulk-slider"
        min={0}
        max={maxOffset}
        step={50}
        minStepsBetweenThumbs={1}
        value={[beginMs, maxOffset - endMs]}
        onValueChange={(values) => {
          const [nextBegin = 0, nextKeptEnd = 0] = values;
          setBeginMs(Math.max(0, Math.min(maxOffset, nextBegin)));
          setEndMs(Math.max(0, Math.min(maxOffset, maxOffset - nextKeptEnd)));
        }}
        thumbAriaText={(index, value) =>
          index === 0
            ? `Beginning removal ${value} milliseconds`
            : `Ending removal ${maxOffset - value} milliseconds`}
        aria-label="Double-ended trim range"
      />

      <div className="row wrap" style={{ gap: 12 }}>
        <label className="field" style={{ marginBottom: 0 }}>
          <span className="field-label">Beginning −{beginMs} ms</span>
          <input type="number" aria-label="Beginning removal (ms)" min={0} max={maxOffset} step={50} value={beginMs} onChange={(e) => setBeginMs(Math.max(0, Math.min(maxOffset, Number(e.target.value) || 0)))} style={{ width: 110 }} />
        </label>
        <label className="field" style={{ marginBottom: 0 }}>
          <span className="field-label">Ending −{endMs} ms</span>
          <input type="number" aria-label="Ending removal (ms)" min={0} max={maxOffset} step={50} value={endMs} onChange={(e) => setEndMs(Math.max(0, Math.min(maxOffset, Number(e.target.value) || 0)))} style={{ width: 110 }} />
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
        <p className="hint">{setIdList.length && !error ? "Calculating preview…" : "No affected samples"}</p>
      )}

      {error ? <p role="alert" style={{ color: "var(--bad)" }}>{error}</p> : null}

      <div className="row">
        <Button variant="primary" disabled={busy || !preview || preview.affected.length === 0} onClick={() => void apply()}>
          Apply to {preview?.affected.length ?? 0} sample{(preview?.affected.length ?? 0) === 1 ? "" : "s"}
        </Button>
        <Button size="sm" onClick={() => { setBeginMs(0); setEndMs(0); setDismissed(new Set()); }}>Reset offsets</Button>
      </div>
    </section>
  );
}
