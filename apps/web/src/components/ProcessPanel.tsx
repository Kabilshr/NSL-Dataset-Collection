import { useEffect, useState } from "react";
import type { ApiClient } from "../api/client";
import { errorMessage } from "../api/client";

export function ProcessPanel({ api, sessionId, selectedIds, onClose, onChanged }: {
  api: ApiClient; sessionId: string; selectedIds: string[]; onClose(): void; onChanged(): void;
}) {
  const [summary, setSummary] = useState<Record<string, number>>({});
  const [scope, setScope] = useState<"approved" | "selected">("approved");
  const [includeNegative, setIncludeNegative] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setSummary({});
    if (scope === "selected" && selectedIds.length === 0) return;
    const refresh = async () => {
      try {
        const result = await api.processingSummary(sessionId, {
          sampleIds: scope === "selected" ? selectedIds : undefined,
          includeNegative,
        });
        if (active) setSummary(result);
      } catch {
        if (active) setSummary({});
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => { active = false; window.clearInterval(timer); };
  }, [api, sessionId, selectedIds, scope, includeNegative]);

  async function run() {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await api.processSession(sessionId, { scope, includeNegative, sampleIds: scope === "selected" ? selectedIds : undefined });
      setMessage(`Queued ${res.queued} · already ready ${res.alreadyReady} · eligible ${res.eligible}`);
      onChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const pending = summary["requiringProcessing"] ?? 0;
  return (
    <section className="bulk-panel" aria-label="Process approved samples">
      <div className="row space-between">
        <strong>Process approved samples</strong>
        <button type="button" className="button small" onClick={onClose}>Close</button>
      </div>
      <div className="hint">
        approved {summary["approved"] ?? 0} · ready {summary["ready"] ?? 0} · outdated {summary["outdated"] ?? 0} ·
        failed {summary["failed"] ?? 0} · queued {summary["queued"] ?? 0} · processing {summary["processing"] ?? 0}
      </div>
      <div className="row wrap" style={{ gap: 8 }}>
        <select value={scope} onChange={(e) => setScope(e.target.value as typeof scope)} aria-label="Processing scope">
          <option value="approved">All approved in session</option>
          <option value="selected">Selected approved samples</option>
        </select>
        <label className="row" style={{ gap: 6 }}>
          <input type="checkbox" checked={includeNegative} onChange={(e) => setIncludeNegative(e.target.checked)} /> include approved negatives
        </label>
        <button type="button" className="button primary" onClick={() => void run()} disabled={busy || pending === 0}>
          {busy ? "Queuing…" : `Process ${pending} requiring processing`}
        </button>
      </div>
      {message ? <p className="hint">{message}</p> : null}
      {error ? <p role="alert" style={{ color: "var(--bad)", fontSize: 12 }}>{error}</p> : null}
      <p className="hint" style={{ margin: 0 }}>
        Processing runs in the background (one FFmpeg job at a time). Editing a processed sample marks it outdated; reprocess explicitly.
      </p>
    </section>
  );
}
