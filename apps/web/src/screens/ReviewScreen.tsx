import { useCallback, useEffect, useRef, useState } from "react";
import type { NegativeClass, Sample, SampleDetail, SampleState, Session } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { useApp } from "../state/AppProvider";

const STATE_FILTERS: Array<{ value: SampleState | ""; label: string }> = [
  { value: "", label: "All states" },
  { value: "proposed", label: "Proposed" },
  { value: "reviewed", label: "Approved" },
  { value: "invalid", label: "Rejected" },
  { value: "skipped", label: "Skipped" },
  { value: "pending", label: "Pending" },
];

export function ReviewScreen() {
  const { api, reviewSessionId, sessions, refreshStats } = useApp();
  const [sessionId, setSessionId] = useState(reviewSessionId);
  const [state, setState] = useState<SampleState | "">("proposed");
  const [page, setPage] = useState<{ samples: Sample[]; total: number }>({ samples: [], total: 0 });
  const [selected, setSelected] = useState<SampleDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const loadSampleRef = useRef<((id: string) => Promise<void>) | null>(null);
  const loadList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await api.listSamples({ ...(sessionId ? { sessionId } : {}), ...(state ? { state } : {}), limit: 100 });
      setPage(response);
      if (!selected || !response.samples.some((sample) => sample.id === selected.id)) {
      setSelected(null);
      const first = response.samples[0];
      if (first) void loadSampleRef.current?.(first.id);
    }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, sessionId, state]);

  useEffect(() => {
    void loadList();
  }, [loadList]);




  useEffect(() => {
    const hashSession = window.location.hash.match(/^#\/review\/(.+)$/)?.[1];
    setSessionId(reviewSessionId || hashSession || "");
  }, [reviewSessionId]);

  const loadSample = useCallback(async (id: string) => {
    setError(null);
    try {
      setSelected(await api.getSample(id));
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [api]);

  const selectNeighbor = useCallback(
    (delta: 1 | -1) => {
      const list = page.samples;
      if (list.length === 0) return;
      const current = list.findIndex((sample) => sample.id === selected?.id);
      const nextIndex = current < 0 ? 0 : Math.min(list.length - 1, Math.max(0, current + delta));
      const next = list[nextIndex];
      if (next && next.id !== selected?.id) void loadSample(next.id);
    },
    [page.samples, selected, loadSample],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable)) return;
      if (event.key === "j") {
        event.preventDefault();
        selectNeighbor(1);
      } else if (event.key === "k") {
        event.preventDefault();
        selectNeighbor(-1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectNeighbor]);

  loadSampleRef.current = loadSample;

  return (
    <div className="stack">
      <div className="row space-between wrap">
        <h1>Review</h1>
        <span className="hint">J / K move between samples</span>
      </div>
      <div className="row space-between wrap">
        <div className="row wrap">
          <select value={sessionId} onChange={(event) => setSessionId(event.target.value)} aria-label="Session">
            <option value="">All sessions</option>
            {sessions.map((session: Session) => (
              <option key={session.id} value={session.id}>
                {session.participantCode ?? session.participantId.slice(0, 8)} · {session.state}
              </option>
            ))}
          </select>
          <select value={state} onChange={(event) => setState(event.target.value as SampleState | "")} aria-label="Sample state">
            {STATE_FILTERS.map((filter) => (
              <option key={filter.value} value={filter.value}>
                {filter.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {error ? (
        <div className="banner banner-error" role="alert">
          <span>{error}</span>
        </div>
      ) : null}

      {loading ? (
        <p className="empty">Loading samples…</p>
      ) : page.samples.length === 0 ? (
        <p className="empty">No samples match this filter</p>
      ) : (
        <div className="grid" style={{ gridTemplateColumns: "minmax(280px, 1fr) minmax(360px, 1.4fr)", gap: 16, alignItems: "start" }}>
          <div className="card" style={{ maxHeight: "70vh", overflow: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>Label</th>
                  <th>Rep</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {page.samples.map((sample) => (
                  <tr
                    key={sample.id}
                    style={{ cursor: "pointer", background: selected?.id === sample.id ? "var(--surface-2)" : undefined }}
                    onClick={() => void loadSample(sample.id)}
                  >
                    <td lang="ne">
                      {sample.labelOrdinal > 0 ? sample.labelNe || sample.signId : <span className="badge badge-warn">{sample.negativeClass}</span>}
                    </td>
                    <td>{sample.labelOrdinal > 0 ? sample.repetitionIndex : "—"}</td>
                    <td>
                      <span className={sample.state === "reviewed" ? "badge badge-good" : sample.state === "invalid" ? "badge badge-bad" : "badge"}>
                        {sample.state}
                        {sample.version > 1 ? ` v${sample.version}` : ""}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="hint" style={{ marginTop: 8 }}>
              {page.total} total
            </p>
          </div>

          {selected ? (
            <SampleEditor
              key={`${selected.id}:${selected.version}`}
              sample={selected}
              onSaved={(next) => {
                setSelected(next);
                void loadList();
              }}
            />
          ) : (
            <p className="empty">Select a sample</p>
          )}
        </div>
      )}
    </div>
  );
}

function SampleEditor({ sample, onSaved }: { sample: SampleDetail; onSaved: (next: SampleDetail) => void }) {
  const { api, refreshStats, notify } = useApp();
  const [startMs, setStartMs] = useState(String(sample.startMs ?? ""));
  const [endMs, setEndMs] = useState(String(sample.endMs ?? ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sessionId = sample.sessionId;
  const [showSource, setShowSource] = useState(false);
  const [loop, setLoop] = useState(true);
  const [clipReady, setClipReady] = useState(Boolean(sample.clipPath));
  const [clipTick, setClipTick] = useState(0);
  const lowConfidence = sample.confidence !== undefined && sample.confidence < 0.4;
  const featuresMissing = !sample.featuresPath && sample.state === "proposed" && (sample.provenance?.algorithmVersion ?? "").length > 0;

  async function save(nextState: SampleState, negativeClass?: NegativeClass) {
    const start = Number.parseInt(startMs, 10);
    const end = Number.parseInt(endMs, 10);
    setBusy(true);
    setError(null);
    try {
      const next = await api.updateSample(sample.id, {
        expectedVersion: sample.version,
        ...(Number.isFinite(start) && Number.isFinite(end) ? { startMs: start, endMs: end } : {}),
        state: nextState,
        ...(negativeClass ? { negativeClass } : {}),
      });
      onSaved(next);
      void refreshStats();
      notify(`Sample ${nextState}`, "success");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card stack">
      <div className="row space-between wrap">
        <h2 lang="ne">{sample.labelOrdinal > 0 ? sample.labelNe : `Negative: ${sample.negativeClass}`}</h2>
        <span className="hint">
          v{sample.version} · rep {sample.repetitionIndex} · {sample.signId}
        </span>
      </div>
      <div className="row space-between wrap">
        <strong>
          {showSource ? "Original recording" : `Trimmed clip · ${Math.round(((sample.endMs ?? 0) - (sample.startMs ?? 0)) / 1000)}s`}
        </strong>
        <div className="row">
          <label className="row" style={{ gap: 6 }}>
            <input type="checkbox" checked={loop} onChange={(event) => setLoop(event.target.checked)} /> Loop
          </label>
          <button type="button" className="button small" onClick={() => setShowSource((value) => !value)}>
            {showSource ? "View trimmed clip" : "View original recording"}
          </button>
        </div>
      </div>
      <video
        key={`${sample.id}:${sample.version}:${showSource ? "src" : "clip"}:${clipTick}`}
        className="video"
        controls
        loop={!showSource && loop}
        preload="metadata"
        src={showSource ? api.sourceUrl(sessionId) : api.sampleClipUrl(sample.id)}
        aria-label={showSource ? "Source recording" : "Trimmed sample clip"}
        onCanPlay={() => setClipReady(true)}
        onError={() => {
          if (showSource) return;
          // The server regenerates clips on demand; retry until it is ready.
          setClipReady(false);
          window.setTimeout(() => setClipTick((tick) => tick + 1), 1500);
        }}
      />
      <div className="row wrap">
        <label className="field" style={{ marginBottom: 0 }}>
          <span className="field-label">Start (ms)</span>
          <input type="number" value={startMs} onChange={(event) => setStartMs(event.target.value)} style={{ width: 120 }} />
        </label>
        <label className="field" style={{ marginBottom: 0 }}>
          <span className="field-label">End (ms)</span>
          <input type="number" value={endMs} onChange={(event) => setEndMs(event.target.value)} style={{ width: 120 }} />
        </label>
        <span className="hint">{sample.uncertaintyMs !== undefined ? `uncertainty ±${sample.uncertaintyMs} ms` : ""}</span>
      </div>
      {lowConfidence || featuresMissing ? (
        <div className="banner banner-warn">
          <span>
            {lowConfidence ? "Low automatic confidence — check this boundary manually. " : ""}
            {featuresMissing ? "No landmark features recorded for this proposal." : ""}
          </span>
        </div>
      ) : null}
      {error ? (
        <div className="banner banner-error" role="alert">
          <span>{error}</span>
        </div>
      ) : null}
      <div className="row wrap">
        <button type="button" className="button primary" disabled={busy} onClick={() => void save("reviewed")}>
          Approve
        </button>
        <button
          type="button"
          className="button danger"
          disabled={busy}
          onClick={() => {
            const choice = window.prompt("Negative class (idle, transition, button_reach, unrelated_movement, no_signer, other)", "other");
            if (choice) void save("invalid", choice.trim().toLowerCase().replace(/\s+/g, "_") as NegativeClass);
          }}
        >
          Reject
        </button>
        <button type="button" className="button" disabled={busy} onClick={() => void save(sample.state === "reviewed" ? "proposed" : "proposed")}>
          Save trim only
        </button>
      </div>
      {sample.versions && sample.versions.length > 1 ? (
        <p className="hint">
          {sample.versions.length} versions · newest {sample.versions[0]?.source ?? ""}
        </p>
      ) : null}
    </div>
  );
}
