import { useEffect, useState } from "react";
import type { SampleDetail } from "@nsl/contracts";
import type { ApiClient } from "../api/client";
import { errorMessage } from "../api/client";

export const NEGATIVE_CLASSES = ["idle", "transition", "button_reach", "unrelated_movement", "no_signer", "other", "unknown"] as const;

export function NegativePanel({ api, sessionId, playheadMs, onCreated, onCoverage, onClose }: {
  api: ApiClient;
  sessionId: string;
  playheadMs: number;
  onCreated(detail: SampleDetail): void;
  onCoverage(): void;
  onClose(): void;
}) {
  const [start, setStart] = useState<number | null>(null);
  const [end, setEnd] = useState<number | null>(null);
  const [cls, setCls] = useState("idle");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [suggestions, setSuggestions] = useState<Array<{ startMs: number; endMs: number; negativeClass: string; reason: string }>>([]);
  const [suggestBusy, setSuggestBusy] = useState(false);
  const [coverageMessage, setCoverageMessage] = useState("");

  async function generateCoverage() {
    setBusy(true);
    setError(null);
    setCoverageMessage("");
    try {
      const result = await api.generateNegativeCoverage(sessionId);
      setCoverageMessage(`Added ${result.created} UNKNOWN proposals.`);
      onCoverage();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    setSuggestBusy(true);
    api.negativeCandidates(sessionId)
      .then((r) => { if (!cancelled) setSuggestions(r.suggestions); })
      .catch(() => { if (!cancelled) setSuggestions([]); })
      .finally(() => { if (!cancelled) setSuggestBusy(false); });
    return () => { cancelled = true; };
  }, [api, sessionId]);

  async function create() {
    if (start == null || end == null) return;
    setBusy(true);
    setError(null);
    try {
      const detail = await api.createNegative(sessionId, { startMs: start, endMs: end, negativeClass: cls, note });
      onCreated(detail);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="bulk-panel" aria-label="Negative annotation">
      <div className="row space-between">
        <strong>Negative annotation</strong>
        <button type="button" className="button small" onClick={onClose}>Close</button>
      </div>
      <div className="row wrap" style={{ gap: 6 }}>
        <button type="button" className="button small" onClick={() => setStart(Math.round(playheadMs))}>Mark in at playhead ({Math.round(playheadMs)} ms)</button>
        <button type="button" className="button small" onClick={() => setEnd(Math.round(playheadMs))}>Mark out</button>
        <span className="hint mono">{start ?? "—"} → {end ?? "—"} ({start != null && end != null && end > start ? end - start : 0} ms)</span>
      </div>
      <div className="row wrap" style={{ gap: 6 }}>
        <select value={cls} onChange={(e) => setCls(e.target.value)} aria-label="Negative class">
          {NEGATIVE_CLASSES.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <input type="text" placeholder="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} style={{ minWidth: 180 }} />
        <button type="button" className="button primary" disabled={busy || start == null || end == null || end <= start} onClick={() => void create()}>
          Create negative (proposed)
        </button>
      </div>
      <div className="row wrap">
        <button type="button" className="button small" disabled={busy} onClick={() => void generateCoverage()}>
          Propose UNKNOWN from unassigned footage
        </button>
        {coverageMessage && <span role="status">{coverageMessage}</span>}
      </div>
      {error ? <p role="alert" style={{ color: "var(--bad)", fontSize: 12 }}>{error}</p> : null}
      <details>
        <summary className="hint">Suggested idle intervals ({suggestions.length}{suggestBusy ? " · scanning…" : ""})</summary>
        <ul style={{ margin: "4px 0", paddingLeft: 16, maxHeight: 90, overflow: "auto", fontSize: 12 }}>
          {suggestions.map((s) => (
            <li key={`${s.startMs}-${s.endMs}`}>
              {Math.round(s.startMs)}–{Math.round(s.endMs)} ms · {s.negativeClass}
              <button type="button" className="button small" style={{ marginLeft: 6 }} onClick={() => { setStart(Math.round(s.startMs)); setEnd(Math.round(s.endMs)); }}>
                Use range
              </button>
            </li>
          ))}
          {suggestions.length === 0 && !suggestBusy ? <li>No conservative suggestions.</li> : null}
        </ul>
        <p className="hint" style={{ margin: 0 }}>Suggestions are not saved or approved automatically.</p>
      </details>
    </section>
  );
}
