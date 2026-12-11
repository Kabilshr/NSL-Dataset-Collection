import { useCallback, useEffect, useState } from "react";
import type { ExportJob, Manifest } from "@nsl/contracts";
import { errorMessage, subscribeEvents } from "../api/client";
import { formatDateTime } from "../lib/format";
import { useApp } from "../state/AppProvider";

export function ExportsScreen() {
  const { api, notify } = useApp();
  const [name, setName] = useState("");
  const [format, setFormat] = useState<"videos" | "landmarks" | "both">("videos");
  const [includeNegatives, setIncludeNegatives] = useState(false);
  const [groupNegativesAsUnknown, setGroupNegativesAsUnknown] = useState(false);
  const [validation, setValidation] = useState<{ id: string; valid: boolean; checked: number; clips: number; excluded: number; issues: Array<{ sampleId: string; problem: string }> } | null>(null);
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
    return subscribeEvents((type) => {
      if (type === "export") void load();
    });
  }, [load]);

  async function create() {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.createExport({ name: name.trim(), filters: { format, includeNegatives, groupNegativesAsUnknown: includeNegatives && groupNegativesAsUnknown } });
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
          <select value={format} onChange={(e) => setFormat(e.target.value as typeof format)} aria-label="Export format">
            <option value="videos">Videos only</option>
            <option value="landmarks">Landmarks only</option>
            <option value="both">Videos + landmarks</option>
          </select>
          <label className="row" style={{ gap: 6 }}>
            <input type="checkbox" checked={includeNegatives} onChange={(e) => setIncludeNegatives(e.target.checked)} /> include approved negatives
          </label>
          {includeNegatives ? <label className="row">
            <input type="checkbox" checked={groupNegativesAsUnknown} onChange={(event) => setGroupNegativesAsUnknown(event.target.checked)} /> Group negatives as UNKNOWN
          </label> : null}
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
                    <button
                      type="button"
                      className="button small"
                      onClick={() => void api.validateExport(entry.id).then((r) => setValidation({ id: entry.id, ...r })).catch((e) => setError(errorMessage(e)))}
                    >
                      Validate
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

      {validation ? (
        <div className="card">
          <div className="row space-between">
            <h2>Validation · {validation.clips} clips, {validation.checked} checked</h2>
            <button type="button" className="button small" onClick={() => setValidation(null)}>Close</button>
          </div>
          <p className={validation.valid ? "" : "form-error"} style={{ color: validation.valid ? "var(--good)" : "var(--bad)", marginTop: 6 }}>
            {validation.valid ? "Dataset is structurally valid." : `${validation.issues.length} issue(s) found.`}
          </p>
          {!validation.valid ? (
            <ul className="hint" style={{ margin: 0, paddingLeft: 16 }}>
              {validation.issues.slice(0, 8).map((i) => <li key={`${i.sampleId}-${i.problem}`}>{i.sampleId.slice(0, 8)}: {i.problem}</li>)}
            </ul>
          ) : null}
          <p className="hint">Structural validation only; sign-language correctness is not assessed.</p>
        </div>
      ) : null}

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
