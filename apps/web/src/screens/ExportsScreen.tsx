import { useCallback, useEffect, useState } from "react";
import type { ExportJob, Manifest, SampleState } from "@nsl/contracts";
import { errorMessage, isApiError } from "../api/client";
import { Banner } from "../components/Banner";
import { StatusBadge } from "../components/StatusBadge";
import { formatBytes, formatDateTime, shortSha } from "../lib/format";
import { JOB_STATE_LABELS, SAMPLE_STATE_LABELS, SAMPLE_STATE_ORDER, stateTone } from "../lib/labels";
import { useApp } from "../state/AppProvider";

export function ExportsScreen() {
  const { api, volumes, selectedVolumeId, notify } = useApp();
  const [exports, setExports] = useState<ExportJob[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [volumeId, setVolumeId] = useState(selectedVolumeId);
  const [includeStates, setIncludeStates] = useState<Set<SampleState>>(new Set(["reviewed"]));
  const [requireTraining, setRequireTraining] = useState(true);
  const [requireRetention, setRequireRetention] = useState(true);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [selectedExportId, setSelectedExportId] = useState<string | null>(null);
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [manifestText, setManifestText] = useState("");
  const [manifestError, setManifestError] = useState<string | null>(null);
  const [manifestLoading, setManifestLoading] = useState(false);
  const [manifestNonce, setManifestNonce] = useState(0);

  const refresh = useCallback(
    async (showSpinner = true) => {
      if (showSpinner) setLoading(true);
      try {
        const response = await api.listExports();
        setExports([...response.exports].sort((a, b) => b.createdAtMs - a.createdAtMs));
        setError(null);
      } catch (caught) {
        setError(errorMessage(caught));
      } finally {
        setLoading(false);
      }
    },
    [api],
  );

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      void refresh(false);
    }, 6_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    if (!volumeId && selectedVolumeId) setVolumeId(selectedVolumeId);
  }, [selectedVolumeId, volumeId]);

  useEffect(() => {
    if (!selectedExportId) {
      setManifest(null);
      setManifestText("");
      setManifestError(null);
      return;
    }
    let cancelled = false;
    setManifestLoading(true);
    setManifestError(null);
    setManifest(null);
    setManifestText("");
    api
      .getExportManifest(selectedExportId, "json")
      .then((value) => {
        if (!cancelled) setManifest(value);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        if (isApiError(caught) && caught.code === "not_found") {
          setManifestError("The manifest is available only after this export completes.");
        } else {
          setManifestError(errorMessage(caught));
        }
      })
      .finally(() => {
        if (!cancelled) setManifestLoading(false);
      });
    api
      .getExportManifestText(selectedExportId, "csv")
      .then((text) => {
        if (!cancelled) setManifestText(text);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [api, selectedExportId, manifestNonce]);

  function toggleState(state: SampleState, checked: boolean) {
    setIncludeStates((previous) => {
      const next = new Set(previous);
      if (checked) next.add(state);
      else next.delete(state);
      return next;
    });
  }

  async function createExport() {
    if (!name.trim()) {
      setCreateError("A dataset name is required.");
      return;
    }
    if (includeStates.size === 0) {
      setCreateError("Select at least one sample state to include.");
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const created = await api.createExport({
        name: name.trim(),
        ...(volumeId ? { volumeId } : {}),
        filters: {
          includeStates: [...includeStates],
          requireTrainingConsent: requireTraining,
          requireRetentionConsent: requireRetention,
        },
      });
      setName("");
      await refresh();
      setSelectedExportId(created.id);
      notify(`Export "${created.name}" queued.`, "success");
    } catch (caught) {
      setCreateError(errorMessage(caught));
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="stack">
      <header className="page-header">
        <div>
          <h1>Exports</h1>
          <p className="hint">
            Reviewed samples only by default. Samples without active training and retention consent are excluded
            unless explicitly disabled here.
          </p>
        </div>
        <button type="button" className="button" onClick={() => void refresh()} disabled={loading}>
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </header>

      {error ? (
        <Banner tone="error" title="Could not load exports">
          {error}
        </Banner>
      ) : null}

      <section className="card">
        <header className="card-header">
          <h2>Create export</h2>
          <p className="hint">Paths in manifests are relative to the export root.</p>
        </header>
        <div className="grid three compact">
          <label className="field">
            <span className="field-label">Dataset name</span>
            <input
              value={name}
              maxLength={80}
              placeholder="nsl-dataset-2026-01"
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">Volume</span>
            <select value={volumeId} onChange={(event) => setVolumeId(event.target.value)}>
              <option value="">Default volume</option>
              {volumes.map((volume) => (
                <option key={volume.id} value={volume.id}>
                  {volume.label} ({volume.mode})
                </option>
              ))}
            </select>
          </label>
          <div className="field">
            <span className="field-label">Consent requirements</span>
            <label className="toggle compact">
              <input
                type="checkbox"
                checked={requireTraining}
                onChange={(event) => setRequireTraining(event.target.checked)}
              />
              <span>Require training consent</span>
            </label>
            <label className="toggle compact">
              <input
                type="checkbox"
                checked={requireRetention}
                onChange={(event) => setRequireRetention(event.target.checked)}
              />
              <span>Require retention consent</span>
            </label>
          </div>
        </div>

        <fieldset className="fieldset">
          <legend>Include sample states</legend>
          <div className="row wrap gap">
            {SAMPLE_STATE_ORDER.map((state) => (
              <label key={state} className="toggle compact">
                <input
                  type="checkbox"
                  checked={includeStates.has(state)}
                  onChange={(event) => toggleState(state, event.target.checked)}
                />
                <span>{SAMPLE_STATE_LABELS[state]}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="row">
          <button type="button" className="button primary" onClick={() => void createExport()} disabled={creating}>
            {creating ? "Queueing…" : "Create export"}
          </button>
        </div>
        {createError ? <p className="form-error">{createError}</p> : null}
      </section>

      <section className="card">
        <header className="card-header">
          <h2>Exports</h2>
          <p className="hint">Status refreshes every 6 seconds. Manifests appear once the build completes.</p>
        </header>
        <div className="table-scroll">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Name</th>
              <th scope="col">State</th>
              <th scope="col">Samples</th>
              <th scope="col">Excluded</th>
              <th scope="col">Volume</th>
              <th scope="col">Created</th>
              <th scope="col">Manifest</th>
              <th scope="col">Error</th>
            </tr>
          </thead>
          <tbody>
            {exports.length === 0 ? (
              <tr>
                <td colSpan={8} className="empty">
                  {loading ? "Loading exports…" : "No exports yet."}
                </td>
              </tr>
            ) : (
              exports.map((item) => (
                <tr key={item.id} className={item.id === selectedExportId ? "selected-row" : ""}>
                  <td>{item.name}</td>
                  <td>
                    <StatusBadge label={JOB_STATE_LABELS[item.state]} tone={stateTone(item.state)} />
                  </td>
                  <td>{item.sampleCount ?? "—"}</td>
                  <td>{item.excludedCount ?? "—"}</td>
                  <td className="mono">{item.volumeId ?? "default"}</td>
                  <td>{formatDateTime(item.createdAtMs)}</td>
                  <td>
                    <button
                      type="button"
                      className="button small"
                      onClick={() => {
                        setSelectedExportId(item.id);
                        setManifestNonce((value) => value + 1);
                      }}
                      disabled={item.state !== "succeeded"}
                      title={item.state !== "succeeded" ? "Available after the export succeeds" : undefined}
                    >
                      View
                    </button>
                  </td>
                  <td className="form-error">{item.lastError ?? ""}</td>
                </tr>
              ))
            )}
            </tbody>
          </table>
        </div>
      </section>

      {selectedExportId ? (
        <section className="card">
          <header className="card-header">
            <h2>Manifest</h2>
            <p className="hint">
              {manifestLoading
                ? "Loading manifest…"
                : manifest
                  ? `Dataset ${manifest.datasetId} · format ${manifest.formatVersion} · ${manifest.clips.length} clips`
                  : "No manifest loaded."}
            </p>
          </header>

          {manifestError ? (
            <Banner tone="warn" title="Manifest unavailable">
              {manifestError}
            </Banner>
          ) : null}

          {manifest ? (
            <div className="stack tight">
              <dl className="facts">
                <div>
                  <dt>Created</dt>
                  <dd>{formatDateTime(manifest.createdAtMs)}</dd>
                </div>
                <div>
                  <dt>Clips</dt>
                  <dd>{manifest.clips.length}</dd>
                </div>
                <div>
                  <dt>Excluded</dt>
                  <dd>{manifest.excluded?.length ?? 0}</dd>
                </div>
              </dl>
              <div className="row wrap gap">
                <a className="button small" href={api.exportManifestUrl(selectedExportId, "json")} target="_blank" rel="noreferrer">
                  Open JSON manifest
                </a>
                <a className="button small" href={api.exportManifestUrl(selectedExportId, "csv")} download>
                  Download CSV manifest
                </a>
              </div>

              <div className="table-scroll">
                <table className="table">
                  <thead>
                    <tr>
                      <th scope="col">Sample</th>
                      <th scope="col">Participant</th>
                      <th scope="col">Sign</th>
                      <th scope="col">Nepali</th>
                      <th scope="col">Rep</th>
                      <th scope="col">Negative</th>
                      <th scope="col">Start</th>
                      <th scope="col">End</th>
                      <th scope="col">SHA-256</th>
                      <th scope="col">Path</th>
                    </tr>
                  </thead>
                  <tbody>
                    {manifest.clips.slice(0, 80).map((clip) => (
                      <tr key={clip.sampleId}>
                        <td className="mono">{clip.sampleId}</td>
                        <td>{clip.participantCode}</td>
                        <td className="mono">{clip.signId}</td>
                        <td lang="ne" className="nepali">
                          {clip.labelNe}
                        </td>
                        <td>{clip.repetitionIndex}</td>
                        <td>{clip.negativeClass ?? "—"}</td>
                        <td>{clip.startMs}</td>
                        <td>{clip.endMs}</td>
                        <td className="mono">{shortSha(clip.sha256)}</td>
                        <td className="mono ellipsis" title={clip.relpath}>
                          {clip.relpath}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {manifest.clips.length > 80 ? (
                <p className="hint">Showing the first 80 of {manifest.clips.length} clips.</p>
              ) : null}
              {manifest.excluded && manifest.excluded.length > 0 ? (
                <>
                  <h3>Excluded samples</h3>
                  <ul className="issue-list">
                    {manifest.excluded.slice(0, 20).map((excluded) => (
                      <li key={excluded.sampleId}>
                        <span className="mono">{excluded.sampleId}</span>: {excluded.reason}
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
            </div>
          ) : null}

          {manifestText ? (
            <>
              <h3>CSV manifest preview</h3>
              <pre className="manifest-preview">{manifestText.slice(0, 4000)}</pre>
              {manifestText.length > 4000 ? <p className="hint">Preview truncated; download for the full file.</p> : null}
            </>
          ) : null}

          {manifest?.filters ? (
            <p className="hint">
              Filters: states {manifest.filters.includeStates?.join(", ") ?? "reviewed"} · training consent{" "}
              {manifest.filters.requireTrainingConsent === false ? "not required" : "required"} · retention consent{" "}
              {manifest.filters.requireRetentionConsent === false ? "not required" : "required"}
            </p>
          ) : null}
          {manifest ? (
            <p className="hint">Manifest JSON size: {formatBytes(new Blob([JSON.stringify(manifest)]).size)}</p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
