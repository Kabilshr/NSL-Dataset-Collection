import { useMemo, useState } from "react";
import type { VocabularyImportDetail, VocabularyPreview, VocabularyRow } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { useApp } from "../state/AppProvider";
import { formatDateTime } from "../lib/format";
import { Button, buttonClass } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Checkbox } from "../components/ui/checkbox";
import { Select } from "../components/ui/select";

type RowDraft = { row: VocabularyRow; include: boolean; repetitions: string };

export function VocabularyScreen() {
  const { api, imports, refreshImports, notify, config, refreshConfig } = useApp();
  const selectedImportId = config.config?.importId ?? "";
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<VocabularyPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<VocabularyImportDetail | null>(null);
  const [rows, setRows] = useState<RowDraft[]>([]);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"all" | "static" | "dynamic">("all");

  const loadImport = async (id: string) => {
    setError(null);
    try {
      const response = await api.getVocabularyImport(id);
      setDetail(response);
      setRows(response.rows.map((row) => ({ row, include: true, repetitions: row.repetitions ? String(row.repetitions) : "" })));
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const doPreview = async () => {
    if (!file) return;
    setError(null);
    setPreview(null);
    setBusy(true);
    try {
      setPreview(await api.previewVocabulary(file));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const activate = async (importId: string) => {
    const ordinals = rows.filter((entry) => entry.include).map((entry) => entry.row.ordinal);
    const perLabelReps: Record<string, number> = {};
    for (const entry of rows) {
      const reps = Number.parseInt(entry.repetitions, 10);
      if (Number.isFinite(reps) && reps >= 1) perLabelReps[String(entry.row.ordinal)] = Math.min(20, reps);
    }
    try {
      await api.putCollectionConfig({ importId, ordinals: ordinals.length > 0 ? ordinals : undefined, perLabelReps });
      await refreshConfig();
      notify("Collection configuration updated", "success");
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const doImport = async () => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const created = await api.importVocabulary(file);
      await refreshImports();
      await api.putCollectionConfig({ importId: created.id });
      await refreshConfig();
      await loadImport(created.id);
      setFile(null);
      setPreview(null);
      notify(`Imported ${created.rowCount} labels`, "success");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    return rows.filter(({ row }) => {
      if (filter !== "all" && (row.kind ?? "") !== filter) return false;
      if (!query) return true;
      return (
        row.labelNe.toLowerCase().includes(query) ||
        (row.labelEn ?? "").toLowerCase().includes(query) ||
        row.signId.toLowerCase().includes(query)
      );
    });
  }, [rows, search, filter]);

  const selectedCount = rows.filter((entry) => entry.include).length;

  return (
    <div className="stack">
      <div className="page-heading">
        <h1>Vocabulary</h1>
      </div>
      <div className="card">
        <div className="row space-between wrap">
          <h2>Import vocabulary</h2>
          <div className="row wrap">
            <Input
              type="file"
              accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                setPreview(null);
              }}
              aria-label="Vocabulary file"
            />
            <Button type="button"  disabled={!file || busy} onClick={() => void doPreview()}>
              Preview
            </Button>
            <Button type="button" variant="primary" disabled={!file || busy || preview?.valid === false} onClick={() => void doImport()}>
              Import
            </Button>
          </div>
        </div>
        {preview ? (
          preview.valid ? (
            <p className="hint">
              Valid · {preview.rows.length} rows · SHA-256 <span className="mono">{preview.sha256.slice(0, 12)}…</span>
            </p>
          ) : (
            <div className="banner banner-error" role="alert">
              <div className="stack">
                {preview.issues
                  .filter((issue) => issue.severity === "error")
                  .slice(0, 6)
                  .map((issue, index) => (
                    <span key={index}>
                      Row {issue.row} · {issue.field}: {issue.message}
                    </span>
                  ))}
              </div>
            </div>
          )
        ) : null}
        {error ? (
          <div className="banner banner-error" role="alert">
            <span>{error}</span>
          </div>
        ) : null}
        {imports.length > 0 ? (
          <div className="row wrap">
            <label className="field" style={{ minWidth: 320, marginBottom: 0 }}>
              <span className="field-label">Active vocabulary</span>
              <Select value={selectedImportId} onChange={(event) => void loadImport(event.target.value)}>
                {imports.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.sourceName} — {entry.rowCount} labels — {formatDateTime(entry.createdAtMs)}
                  </option>
                ))}
              </Select>
            </label>
            <Button
              type="button"
              variant="primary"
              disabled={!detail}
              onClick={() => detail && void activate(detail.id)}
            >
              Use for collection
            </Button>
            {config.configured && config.config ? (
              <span className="hint">
                Active: {imports.find((entry) => entry.id === config.config!.importId)?.sourceName ?? config.config.importId}
                {config.config.ordinals?.length ? ` · ${config.config.ordinals.length} signs` : ""}
              </span>
            ) : null}
          </div>
        ) : (
          <p className="empty">No vocabulary imported yet</p>
        )}
      </div>

      {detail ? (
        <div className="card">
          <div className="row space-between wrap">
            <h2>{detail.rowCount} labels</h2>
            <div className="row wrap">
              <Input
                type="search"
                placeholder="Search label or ID"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                aria-label="Search labels"
              />
              <Select value={filter} onChange={(event) => setFilter(event.target.value as typeof filter)} aria-label="Filter by type">
                <option value="all">All types</option>
                <option value="static">Static</option>
                <option value="dynamic">Dynamic</option>
              </Select>
              <span className="badge">
                {selectedCount}/{rows.length} selected
              </span>
            </div>
          </div>
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>Sign ID</th>
                <th>Nepali</th>
                <th>English</th>
                <th>Type</th>
                <th>Reps</th>
                <th>
                  <span className="hint">Include</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {visible.map(({ row, include, repetitions }) => (
                <tr key={row.ordinal}>
                  <td className="mono">{row.ordinal}</td>
                  <td className="mono">{row.signId}</td>
                  <td lang="ne">{row.labelNe}</td>
                  <td>{row.labelEn || "—"}</td>
                  <td>{row.kind || "—"}</td>
                  <td style={{ width: 90 }}>
                    <Input
                      type="number"
                      min={1}
                      max={20}
                      value={repetitions}
                      placeholder="2"
                      onChange={(event) =>
                        setRows((current) =>
                          current.map((entry) => (entry.row.ordinal === row.ordinal ? { ...entry, repetitions: event.target.value } : entry)),
                        )
                      }
                      aria-label={`Repetitions for ${row.labelNe}`}
                    />
                  </td>
                  <td>
                    <Checkbox
                      type="checkbox"
                      checked={include}
                      onChange={(event) =>
                        setRows((current) =>
                          current.map((entry) => (entry.row.ordinal === row.ordinal ? { ...entry, include: event.target.checked } : entry)),
                        )
                      }
                      aria-label={`Include ${row.labelNe}`}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <SelectionSummary rows={rows} />
        </div>
      ) : null}
    </div>
  );
}

function SelectionSummary({ rows }: { rows: RowDraft[] }) {
  const selected = rows.filter((entry) => entry.include);
  const total = selected.reduce((sum, entry) => sum + Math.max(1, Number(entry.repetitions) || 2), 0);
  if (selected.length === 0) return null;
  return (
    <p className="hint" style={{ marginTop: 12 }}>
      Session plan: {selected.length} labels · {total} repetitions · ~{Math.max(1, Math.round(total * 12 / 60))} min
    </p>
  );
}

