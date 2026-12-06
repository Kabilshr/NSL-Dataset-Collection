import { useEffect, useState } from "react";
import type {
  NegativeClass,
  Sample,
  SampleDetail,
  SampleState,
  SampleUpdate,
  SampleVersion,
  Session,
} from "@nsl/contracts";
import { errorMessage, isApiError } from "../api/client";
import { Banner } from "../components/Banner";
import { StatusBadge } from "../components/StatusBadge";
import { formatDateTime, formatTimestamp } from "../lib/format";
import {
  NEGATIVE_CLASS_LABELS,
  NEGATIVE_CLASS_ORDER,
  SAMPLE_STATE_LABELS,
  SAMPLE_STATE_ORDER,
  SESSION_STATE_LABELS,
  stateTone,
} from "../lib/labels";
import { useApp } from "../state/AppProvider";

type StateFilter = SampleState | "all";

function parseMs(value: string, field: string): number | undefined | null {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
    return null;
  }
  void field;
  return parsed;
}

export function ReviewScreen() {
  const { api, reviewSessionId, setReviewSessionId, refreshStats, notify } = useApp();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [stateFilter, setStateFilter] = useState<StateFilter>("all");
  const [samples, setSamples] = useState<Sample[]>([]);
  const [total, setTotal] = useState(0);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<SampleDetail | null>(null);
  const [versions, setVersions] = useState<SampleVersion[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [startInput, setStartInput] = useState("");
  const [endInput, setEndInput] = useState("");
  const [noteInput, setNoteInput] = useState("");
  const [negativeClass, setNegativeClass] = useState<NegativeClass>("idle");
  const [saving, setSaving] = useState(false);
  const [mediaError, setMediaError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await api.listSessions({ limit: 100 });
        if (cancelled) return;
        setSessions(response.sessions);
        setSessionsError(null);
        if (!reviewSessionId && response.sessions[0]) setReviewSessionId(response.sessions[0].id);
      } catch (error) {
        if (!cancelled) setSessionsError(errorMessage(error));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, reviewSessionId, setReviewSessionId]);

  useEffect(() => {
    if (!reviewSessionId) {
      setSamples([]);
      setTotal(0);
      return;
    }
    let cancelled = false;
    setListLoading(true);
    setListError(null);
    setSelectedId(null);
    setDetail(null);
    setVersions([]);
    api
      .listSamples({
        sessionId: reviewSessionId,
        ...(stateFilter === "all" ? {} : { state: stateFilter }),
        limit: 100,
        offset: 0,
      })
      .then((page) => {
        if (cancelled) return;
        setSamples(page.samples);
        setTotal(page.total);
      })
      .catch((error: unknown) => {
        if (!cancelled) setListError(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setListLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, reviewSessionId, stateFilter]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setVersions([]);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);
    setMediaError(false);
    Promise.all([api.getSample(selectedId), api.listSampleVersions(selectedId)])
      .then(([sample, versionPage]) => {
        if (cancelled) return;
        setDetail(sample);
        setVersions(versionPage.versions);
        setStartInput(sample.startMs !== undefined ? String(sample.startMs) : "");
        setEndInput(sample.endMs !== undefined ? String(sample.endMs) : "");
        setNoteInput("");
        setNegativeClass(sample.negativeClass ?? "idle");
      })
      .catch((error: unknown) => {
        if (!cancelled) setDetailError(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, selectedId]);

  const selectedSession = sessions.find((session) => session.id === reviewSessionId) ?? null;
  const sourceAvailable = Boolean(
    selectedSession && (selectedSession.state === "completed" || selectedSession.state === "finalizing"),
  );
  const sourceUrl = reviewSessionId ? api.sourceUrl(reviewSessionId) : undefined;
  const fragment =
    detail?.startMs !== undefined && detail?.endMs !== undefined
      ? `#t=${(detail.startMs / 1000).toFixed(3)},${(detail.endMs / 1000).toFixed(3)}`
      : "";

  async function loadMore() {
    if (!reviewSessionId) return;
    setListLoading(true);
    setListError(null);
    try {
      const page = await api.listSamples({
        sessionId: reviewSessionId,
        ...(stateFilter === "all" ? {} : { state: stateFilter }),
        limit: 100,
        offset: samples.length,
      });
      setSamples((previous) => [...previous, ...page.samples]);
      setTotal(page.total);
    } catch (error) {
      setListError(errorMessage(error));
    } finally {
      setListLoading(false);
    }
  }

  async function reloadSelected() {
    if (!selectedId) return;
    setDetailLoading(true);
    setDetailError(null);
    try {
      const sample = await api.getSample(selectedId);
      const versionPage = await api.listSampleVersions(selectedId);
      setDetail(sample);
      setVersions(versionPage.versions);
      setStartInput(sample.startMs !== undefined ? String(sample.startMs) : "");
      setEndInput(sample.endMs !== undefined ? String(sample.endMs) : "");
      setNegativeClass(sample.negativeClass ?? "idle");
    } catch (error) {
      setDetailError(errorMessage(error));
    } finally {
      setDetailLoading(false);
    }
  }

  async function applyUpdate(kind: "save" | "approve" | "reject") {
    if (!detail) return;
    const start = parseMs(startInput, "start");
    if (start === null) {
      setDetailError("Start must be a non-negative integer number of milliseconds.");
      return;
    }
    const end = parseMs(endInput, "end");
    if (end === null) {
      setDetailError("End must be a non-negative integer number of milliseconds.");
      return;
    }
    if (start !== undefined && end !== undefined && end <= start) {
      setDetailError("End must be greater than start.");
      return;
    }
    if (kind === "reject" && !negativeClass) {
      setDetailError("Choose a negative class before rejecting.");
      return;
    }

    const update: SampleUpdate = { expectedVersion: detail.version };
    if (start !== undefined) update.startMs = start;
    if (end !== undefined) update.endMs = end;
    if (noteInput.trim()) update.note = noteInput.trim();
    if (kind === "approve") update.state = "reviewed";
    if (kind === "reject") {
      update.state = "invalid";
      update.negativeClass = negativeClass;
    }

    setSaving(true);
    setDetailError(null);
    try {
      const updated = await api.updateSample(detail.id, update);
      setDetail(updated);
      setSamples((previous) =>
        previous.map((sample) => (sample.id === updated.id ? { ...sample, ...updated } : sample)),
      );
      const versionPage = await api.listSampleVersions(updated.id);
      setVersions(versionPage.versions);
      setNoteInput("");
      notify(
        kind === "approve"
          ? "Sample approved (reviewed)."
          : kind === "reject"
            ? "Sample rejected as invalid."
            : "Sample times saved.",
        "success",
      );
      void refreshStats();
    } catch (error) {
      if (isApiError(error) && error.code === "version_conflict") {
        setDetailError(
          "This sample changed elsewhere (version conflict). Reload the sample before editing again.",
        );
      } else {
        setDetailError(errorMessage(error));
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="stack">
      <header className="page-header">
        <div>
          <h1>Review</h1>
          <p className="hint">
            Automatic boundaries are proposals. Preview, correct start/end, then approve as reviewed or reject as
            invalid with a negative class. Every edit is a new annotation version.
          </p>
        </div>
        <button
          type="button"
          className="button"
          onClick={() => {
            if (selectedId) void reloadSelected();
          }}
          disabled={!selectedId || detailLoading}
        >
          Reload sample
        </button>
      </header>

      {sessionsError ? (
        <Banner tone="error" title="Could not load sessions">
          {sessionsError}
        </Banner>
      ) : null}

      <section className="card">
        <div className="grid three compact">
          <label className="field">
            <span className="field-label">Session</span>
            <select
              value={reviewSessionId}
              onChange={(event) => {
                setReviewSessionId(event.target.value);
                setSelectedId(null);
              }}
            >
              <option value="">Select a session…</option>
              {sessions.map((session) => (
                <option key={session.id} value={session.id}>
                  {session.participantCode ?? session.participantId} · {SESSION_STATE_LABELS[session.state]} ·{" "}
                  {formatDateTime(session.createdAtMs)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">Sample state</span>
            <select value={stateFilter} onChange={(event) => setStateFilter(event.target.value as StateFilter)}>
              <option value="all">All states</option>
              {SAMPLE_STATE_ORDER.map((state) => (
                <option key={state} value={state}>
                  {SAMPLE_STATE_LABELS[state]}
                </option>
              ))}
            </select>
          </label>
          <div className="field">
            <span className="field-label">Status</span>
            <div className="row wrap gap">
              <StatusBadge label={`${samples.length} shown`} tone="info" />
              <StatusBadge label={`${total} total`} tone="neutral" />
              {selectedSession ? (
                <StatusBadge
                  label={SESSION_STATE_LABELS[selectedSession.state]}
                  tone={stateTone(selectedSession.state)}
                />
              ) : null}
            </div>
          </div>
        </div>
        {listError ? <p className="form-error">{listError}</p> : null}
      </section>

      <div className="grid review-grid">
        <section className="card review-list">
          <header className="card-header">
            <h2>Samples</h2>
            <p className="hint">Select a sample to preview and edit. Showing up to 100 per page.</p>
          </header>
          {listLoading && samples.length === 0 ? <p className="hint">Loading samples…</p> : null}
          {!listLoading && samples.length === 0 ? (
            <p className="hint">
              No samples in this state. Finalization and boundary proposal jobs may still be running; refresh
              later or change the filter.
            </p>
          ) : null}
          <ul className="sample-list">
            {samples.map((sample) => (
              <li key={sample.id}>
                <button
                  type="button"
                  className={`sample-row${sample.id === selectedId ? " selected" : ""}`}
                  onClick={() => setSelectedId(sample.id)}
                  aria-pressed={sample.id === selectedId}
                >
                  <span className="mono sample-ordinal">{sample.labelOrdinal}</span>
                  <span className="sample-copy">
                    <span lang="ne" className="nepali">
                      {sample.labelNe}
                    </span>
                    <span className="hint mono">
                      {sample.signId} · rep {sample.repetitionIndex} · v{sample.version}
                    </span>
                    <span className="hint">
                      {formatTimestamp(sample.startMs)} → {formatTimestamp(sample.endMs)} ·{" "}
                      {sample.confidence !== undefined ? `confidence ${(sample.confidence * 100).toFixed(0)}%` : "no confidence"}
                    </span>
                  </span>
                  <StatusBadge label={SAMPLE_STATE_LABELS[sample.state]} tone={stateTone(sample.state)} />
                </button>
              </li>
            ))}
          </ul>
          {samples.length < total ? (
            <div className="row">
              <button type="button" className="button" onClick={() => void loadMore()} disabled={listLoading}>
                {listLoading ? "Loading…" : `Load more (${total - samples.length} remaining)`}
              </button>
            </div>
          ) : null}
        </section>

        <section className="card review-detail">
          <header className="card-header">
            <h2>Preview &amp; annotate</h2>
            <p className="hint">Video preview uses the finalized session source with a time fragment.</p>
          </header>

          {!selectedId ? (
            <p className="hint">Select a sample from the list.</p>
          ) : detailLoading && !detail ? (
            <p className="hint">Loading sample…</p>
          ) : detail ? (
            <div className="stack">
              <div className="row wrap gap align-center">
                <StatusBadge label={SAMPLE_STATE_LABELS[detail.state]} tone={stateTone(detail.state)} />
                <StatusBadge label={`v${detail.version}`} tone="neutral" />
                <span className="hint mono">
                  {detail.signId} · label {detail.labelOrdinal} · rep {detail.repetitionIndex}
                </span>
              </div>
              <h3 lang="ne" className="nepali big">
                {detail.labelNe}
              </h3>

              {sourceUrl && sourceAvailable ? (
                <video
                  key={`${sourceUrl}${fragment}`}
                  className="review-video"
                  src={`${sourceUrl}${fragment}`}
                  controls
                  preload="metadata"
                  onError={() => setMediaError(true)}
                />
              ) : (
                <Banner tone="info" title="Source media not ready">
                  The session must finish finalization before the concatenated source can be previewed.
                </Banner>
              )}
              {mediaError ? (
                <Banner tone="warn" title="Preview failed">
                  The source could not be decoded or the session is not finalized yet. You can still correct
                  timestamps; clips will be exported after processing.
                </Banner>
              ) : null}
              <p className="hint">
                Stored uncertainty: {detail.uncertaintyMs !== undefined ? `${detail.uncertaintyMs} ms` : "—"} ·
                start source: {detail.startSource ?? "—"} · end source: {detail.endSource ?? "—"}
              </p>

              <div className="grid three compact">
                <label className="field">
                  <span className="field-label">Start (ms)</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={startInput}
                    onChange={(event) => setStartInput(event.target.value)}
                  />
                </label>
                <label className="field">
                  <span className="field-label">End (ms)</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={endInput}
                    onChange={(event) => setEndInput(event.target.value)}
                  />
                </label>
                <label className="field">
                  <span className="field-label">Negative class (required to reject)</span>
                  <select
                    value={negativeClass}
                    onChange={(event) => setNegativeClass(event.target.value as NegativeClass)}
                  >
                    {NEGATIVE_CLASS_ORDER.map((item) => (
                      <option key={item} value={item}>
                        {NEGATIVE_CLASS_LABELS[item]}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label className="field">
                <span className="field-label">Review note (optional)</span>
                <textarea
                  rows={2}
                  maxLength={2000}
                  value={noteInput}
                  onChange={(event) => setNoteInput(event.target.value)}
                />
              </label>

              <div className="row wrap gap">
                <button type="button" className="button" disabled={saving} onClick={() => void applyUpdate("save")}>
                  Save times
                </button>
                <button
                  type="button"
                  className="button primary"
                  disabled={saving}
                  onClick={() => void applyUpdate("approve")}
                >
                  Approve (reviewed)
                </button>
                <button
                  type="button"
                  className="button danger"
                  disabled={saving}
                  onClick={() => void applyUpdate("reject")}
                >
                  Reject (invalid + class)
                </button>
                <button type="button" className="button ghost" disabled={saving} onClick={() => void reloadSelected()}>
                  Reload
                </button>
              </div>
              {detailError ? <p className="form-error">{detailError}</p> : null}

              {detail.featuresPath || detail.clipPath || detail.provenance ? (
                <dl className="facts">
                  {detail.featuresPath ? (
                    <div>
                      <dt>Features</dt>
                      <dd className="mono ellipsis">{detail.featuresPath}</dd>
                    </div>
                  ) : null}
                  {detail.clipPath ? (
                    <div>
                      <dt>Clip</dt>
                      <dd className="mono ellipsis">{detail.clipPath}</dd>
                    </div>
                  ) : null}
                  {detail.provenance?.algorithmVersion ? (
                    <div>
                      <dt>Algorithm</dt>
                      <dd>{detail.provenance.algorithmVersion}</dd>
                    </div>
                  ) : null}
                  {detail.provenance?.notes ? (
                    <div>
                      <dt>Provenance note</dt>
                      <dd>{detail.provenance.notes}</dd>
                    </div>
                  ) : null}
                </dl>
              ) : null}

              <div>
                <h3>Version history</h3>
                {versions.length === 0 ? (
                  <p className="hint">No versions reported.</p>
                ) : (
                  <div className="table-scroll">
                    <table className="table">
                      <thead>
                        <tr>
                          <th scope="col">Version</th>
                          <th scope="col">State</th>
                          <th scope="col">Start</th>
                          <th scope="col">End</th>
                          <th scope="col">Negative</th>
                          <th scope="col">Source</th>
                          <th scope="col">Note</th>
                          <th scope="col">Created</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[...versions]
                          .sort((a, b) => b.version - a.version)
                          .map((version) => (
                            <tr key={`${version.sampleId}-${version.version}`}>
                              <td>{version.version}</td>
                              <td>{version.state ?? "—"}</td>
                              <td>{formatTimestamp(version.startMs)}</td>
                              <td>{formatTimestamp(version.endMs)}</td>
                              <td>{version.negativeClass ?? "—"}</td>
                              <td>{version.source ?? "—"}</td>
                              <td>{version.note ?? "—"}</td>
                              <td>{formatDateTime(version.createdAtMs)}</td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <p className="hint">Select a sample.</p>
          )}
        </section>
      </div>
    </div>
  );
}
