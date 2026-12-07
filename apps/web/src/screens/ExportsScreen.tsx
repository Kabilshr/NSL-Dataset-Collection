import { useCallback, useEffect, useState } from "react";
import type { ExportJob, Manifest } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { formatDateTime } from "../lib/format";
import { useApp } from "../state/AppProvider";

export function ExportsScreen() {
  const { api, notify } = useApp();
  const [name, setName] = useState("");
  const [exports, setExports] = useState<ExportJob[]>([]);
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setExports((await api.listExports()).exports);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [api]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(timer);
  }, [load]);

  async function create() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.createExport({ name: name.trim() });
      setName("");
      await load();
      notify("Export queued", "success");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function openManifest(exportId: string) {
    try {
      setManifest(await api.getExportManifest(exportId));
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  return (
    <div className="stack">
      <div className="card">
        <h2 style={{ marginBottom: 12 }}>Dataset export</h2>
        <p className="hint" style={{ marginBottom: 12 }}>
          Approved samples only. Samples without active training and retention consent are excluded.
        </p>
        <div className="row wrap">
          <input type="text" placeholder="Dataset name" value={name} onChange={(event) => setName(event.target.value)} aria-label="Dataset name" />
          <button type="button" className="button primary" disabled={busy || !name.trim()} onClick={() => void create()}>
            {busy ? "Queuing…" : "Create export"}
          </button>
        </div>
        {error ? (
          <div className="banner banner-error" role="alert">
            <span>{error}</span>
          </div>
        ) : null}
      </div>

      {exports.length === 0 ? (
        <p className="empty">No exports yet</p>
      ) : (
        <div className="card">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>State</th>
                <th>Samples</th>
                <th>Excluded</th>
                <th>Created</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {exports.map((entry) => (
                <tr key={entry.id}>
                  <td>{entry.name}</td>
                  <td>
                    <span className={entry.state === "succeeded" ? "badge badge-good" : entry.state === "failed" ? "badge badge-bad" : "badge"}>
                      {entry.state}
                    </span>
                  </td>
                  <td>{entry.sampleCount ?? 0}</td>
                  <td>{entry.excludedCount ?? 0}</td>
                  <td>{formatDateTime(entry.createdAtMs)}</td>
                  <td className="row space-between">
                    <button type="button" className="button small" onClick={() => void openManifest(entry.id)}>
                      Manifest
                    </button>
                    {entry.state === "succeeded" ? (
                      <a className="button small" href={api.exportManifestUrl(entry.id, "csv")} download>
                        CSV
                      </a>
                    ) : null}
                    {entry.state === "failed" ? (
                      <span className="hint">{entry.lastError}</span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {manifest ? (
        <div className="card">
          <div className="row space-between">
            <h2>Manifest · {manifest.clips.length} clips</h2>
            <button type="button" className="button small" onClick={() => setManifest(null)}>
              Close
            </button>
          </div>
          <table>
            <thead>
              <tr>
                <th>Sign</th>
                <th>Participant</th>
                <th>Rep</th>
                <th>Range (ms)</th>
                <th>File</th>
              </tr>
            </thead>
            <tbody>
              {manifest.clips.map((clip) => (
                <tr key={clip.sampleId}>
                  <td lang="ne">{clip.labelNe}</td>
                  <td>{clip.participantCode}</td>
                  <td>{clip.repetitionIndex}</td>
                  <td className="mono">
                    {clip.startMs}–{clip.endMs}
                  </td>
                  <td className="mono">{clip.relpath}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {manifest.excluded && manifest.excluded.length > 0 ? (
            <p className="hint" style={{ marginTop: 8 }}>
              {manifest.excluded.length} excluded: {manifest.excluded[0]?.reason}
              {manifest.excluded.length > 1 ? " …" : ""}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
