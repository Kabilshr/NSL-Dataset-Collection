import { useCallback, useEffect, useState } from "react";
import type { ExportJob, Manifest, VocabularySet } from "@nsl/contracts";
import { errorMessage, subscribeEvents } from "../api/client";
import { formatDateTime } from "../lib/format";
import { buildExportFilters } from "../lib/export-filters";
import { useApp } from "../state/AppProvider";
import { Button, buttonClass } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Checkbox } from "../components/ui/checkbox";
import { Select } from "../components/ui/select";
import { Breadcrumb } from "../components/ui/breadcrumb";
import { Table, TBody, TD, TH, THead, TR } from "../components/ui/table";

export function VocabularySetFilter({
  sets,
  value,
  onChange,
}: {
  sets: readonly VocabularySet[];
  value: string;
  onChange(value: string): void;
}) {
  return (
    <label className="field" style={{ marginBottom: 0 }}>
      <span className="field-label">Vocabulary set</span>
      <Select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-label="Vocabulary set filter"
      >
        <option value="">All sets (combined)</option>
        {sets.map((entry) => (
          <option key={entry.id} value={entry.id}>
            {entry.name}
            {entry.archivedAtMs ? " (archived)" : ""}
          </option>
        ))}
      </Select>
    </label>
  );
}

export function ExportsScreen() {
  const { api, notify, sets } = useApp();
  const [name, setName] = useState("");
  const [format, setFormat] = useState<"videos" | "landmarks" | "both">("videos");
  const [includeNegatives, setIncludeNegatives] = useState(false);
  const [groupNegativesAsUnknown, setGroupNegativesAsUnknown] = useState(false);
  const [vocabularySetId, setVocabularySetId] = useState("");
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
      await api.createExport({
        name: name.trim(),
        filters: buildExportFilters({
          format,
          includeNegatives,
          groupNegativesAsUnknown,
          vocabularySetId: vocabularySetId || undefined,
        }),
      });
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
      <div className="page-heading">
        <h1>Exports</h1>
      </div>
      <div className="card">
        <h2 style={{ marginBottom: 12 }}>New export</h2>
        <p className="hint" style={{ marginBottom: 12 }}>
          Approved samples only. Samples without active training and retention consent are excluded.
        </p>
        <div className="row wrap">
          <Input type="text" placeholder="Dataset name" value={name} onChange={(event) => setName(event.target.value)} aria-label="Dataset name" />
          <Select value={format} onChange={(e) => setFormat(e.target.value as typeof format)} aria-label="Export format">
            <option value="videos">Videos only</option>
            <option value="landmarks">Landmarks only</option>
            <option value="both">Videos + landmarks</option>
          </Select>
          <VocabularySetFilter
            sets={sets}
            value={vocabularySetId}
            onChange={setVocabularySetId}
          />
          <label className="row" style={{ gap: 6 }}>
            <Checkbox type="checkbox" checked={includeNegatives} onChange={(e) => setIncludeNegatives(e.target.checked)} /> include approved negatives
          </label>
          {includeNegatives ? <label className="row">
            <Checkbox type="checkbox" checked={groupNegativesAsUnknown} onChange={(event) => setGroupNegativesAsUnknown(event.target.checked)} /> Group negatives as UNKNOWN
          </label> : null}
          <Button type="button" variant="primary" disabled={busy || !name.trim()} onClick={() => void create()}>
            {busy ? "Queuing…" : "Create export"}
          </Button>
        </div>
        {vocabularySetId ? (
          <p className="hint" style={{ marginTop: 8 }}>
            Scoped to explicitly versioned sessions in the selected set. Legacy sessions and other sets are
            excluded; clear the set filter for the combined dataset behavior.
          </p>
        ) : null}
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
          <Table>
            <THead>
              <TR>
                <TH>Name</TH>
                <TH>State</TH>
                <TH>Samples</TH>
                <TH>Excluded</TH>
                <TH>Created</TH>
                <TH aria-label="Actions" />
              </TR>
            </THead>
            <TBody>
              {exports.map((entry) => (
                <TR key={entry.id}>
                  <TD>{entry.name}</TD>
                  <TD>
                    <span className={entry.state === "succeeded" ? "badge badge-good" : entry.state === "failed" ? "badge badge-bad" : "badge"}>
                      {entry.state}
                    </span>
                  </TD>
                  <TD>{entry.sampleCount ?? 0}</TD>
                  <TD>{entry.excludedCount ?? 0}</TD>
                  <TD>{formatDateTime(entry.createdAtMs)}</TD>
                  <TD className="row space-between">
                    <Button type="button" size="sm" onClick={() => void openManifest(entry.id)}>
                      Manifest
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => void api.validateExport(entry.id).then((r) => setValidation({ id: entry.id, ...r })).catch((e) => setError(errorMessage(e)))}
                    >
                      Validate
                    </Button>
                    {entry.state === "succeeded" ? (
                      <a className={buttonClass({size: "sm"})} href={api.exportManifestUrl(entry.id, "csv")} download>
                        CSV
                      </a>
                    ) : null}
                    {entry.state === "failed" ? (
                      <span className="hint">{entry.lastError}</span>
                    ) : null}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}

      {validation ? (
        <div className="card">
          <div className="row space-between">
            <h2>Validation · {validation.clips} clips, {validation.checked} checked</h2>
            <Button type="button" size="sm" onClick={() => setValidation(null)}>Close</Button>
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
            <Button type="button" size="sm" onClick={() => setManifest(null)}>
              Close
            </Button>
          </div>
          <Table>
            <THead>
              <TR>
                <TH>Sign</TH>
                <TH>Participant</TH>
                <TH>Rep</TH>
                <TH>Range (ms)</TH>
                <TH>File</TH>
              </TR>
            </THead>
            <TBody>
              {manifest.clips.map((clip) => (
                <TR key={clip.sampleId}>
                  <TD lang="ne">{clip.labelNe}</TD>
                  <TD>{clip.participantCode}</TD>
                  <TD>{clip.repetitionIndex}</TD>
                  <TD className="mono">
                    {clip.startMs}–{clip.endMs}
                  </TD>
                  <TD className="mono">{clip.relpath}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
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
