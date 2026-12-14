import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiClient } from "../api/client";
import { errorMessage } from "../api/client";
import { Button, buttonClass } from "./ui/button";
import {
  ExportApprovedError,
  runApprovedClipExport,
  type ApprovedClipExportResult,
} from "../lib/export-approved";
import {
  mergeExplorerExportPage,
  normalizeExplorerExportFiles,
  type ExplorerExportSnapshot,
} from "../explorer/model";

type Phase = "idle" | "running" | "done" | "error";

export interface ExportApprovedClipsProps {
  api: ApiClient;
  sessionId: string;
  participantCode?: string;
}

/**
 * One explicit export action for the session's approved clips. The chain waits
 * for clip processing and for the export job itself; a failure leaves the
 * existing export list untouched and surfaces a retry.
 */
export function ExportApprovedClips({ api, sessionId, participantCode }: ExportApprovedClipsProps) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ApprovedClipExportResult | null>(null);
  const [validation, setValidation] = useState<{ valid: boolean; checked: number; clips: number; issues: Array<{ sampleId: string; problem: string }> } | null>(null);
  const [files, setFiles] = useState<ExplorerExportSnapshot | null>(null);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [filesToken, setFilesToken] = useState(0);
  const cancelled = useRef(false);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => () => {
    cancelled.current = true;
    controller.current?.abort();
  }, []);

  const run = useCallback(async () => {
    if (phase === "running") return;
    cancelled.current = false;
    controller.current?.abort();
    const local = new AbortController();
    controller.current = local;
    setPhase("running");
    setError(null);
    setValidation(null);
    setResult(null);
    setMessage("Checking approved clips…");
    try {
      const next = await runApprovedClipExport({
        api,
        sessionId,
        name: `Approved clips ${participantCode ?? sessionId.slice(0, 8)}`,
        signal: local.signal,
        onProgress: (text) => { if (!cancelled.current) setMessage(text); },
      });
      if (cancelled.current || local.signal.aborted) return;
      setResult(next);
      setPhase("done");
      setMessage(null);
    } catch (err) {
      if (cancelled.current || local.signal.aborted) return;
      setError(err instanceof ExportApprovedError ? err.message : errorMessage(err));
      setPhase("error");
      setMessage(null);
    } finally {
      if (controller.current === local) controller.current = null;
    }
  }, [api, participantCode, phase, sessionId]);

  // The exact export is listed from its frozen manifest-backed snapshot, so the
  // researcher does not have to find it again in another screen.
  useEffect(() => {
    if (!result) {
      setFiles(null);
      setFilesError(null);
      setFilesLoading(false);
      return;
    }
    let active = true;
    setFiles(null);
    setFilesError(null);
    setFilesLoading(true);
    api
      .getExplorerExportFiles(result.exportId, { limit: 100 })
      .then((response) => {
        if (active) setFiles(normalizeExplorerExportFiles(response, result.exportId));
      })
      .catch((err) => {
        if (active) setFilesError(errorMessage(err));
      })
      .finally(() => {
        if (active) setFilesLoading(false);
      });
    return () => { active = false; };
  }, [api, filesToken, result]);

  const loadMoreFiles = useCallback(async () => {
    if (!result || !files?.hasMore || filesLoading) return;
    const exportId = result.exportId;
    setFilesLoading(true);
    setFilesError(null);
    try {
      const page = normalizeExplorerExportFiles(
        await api.getExplorerExportFiles(exportId, { offset: files.files.length, limit: 100 }),
        exportId,
      );
      if (cancelled.current) return;
      setFiles((current) => current ? mergeExplorerExportPage(current, page) ?? current : page);
    } catch (err) {
      if (!cancelled.current) setFilesError(errorMessage(err));
    } finally {
      if (!cancelled.current) setFilesLoading(false);
    }
  }, [api, files, filesLoading, result]);

  const validate = useCallback(async () => {
    if (!result) return;
    try {
      const report = await api.validateExport(result.exportId);
      setValidation(report);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [api, result]);

  return (
    <div className="export-panel">
      <Button
        size="sm"
        aria-busy={phase === "running"}
        disabled={phase === "running"}
        onClick={() => void run()}
      >
        Export Approved Clips
      </Button>
      {phase === "running" && message ? <span className="hint" role="status">{message}</span> : null}
      {error ? (
        <p className="form-error" role="alert">{error}</p>
      ) : null}
      {result ? (
        <div className="export-panel-done">
          <span role="status">
            Exported {result.clips} clip{result.clips === 1 ? "" : "s"}
            {result.excluded > 0 ? ` · ${result.excluded} excluded` : ""}.
          </span>
          <a className={buttonClass({ size: "sm" })} href={api.exportManifestUrl(result.exportId, "csv")} download>
            Download manifest (CSV)
          </a>
          <a className={buttonClass({ size: "sm" })} href="#/exports">Open exports</a>
          <Button size="sm" onClick={() => void validate()}>Validate</Button>
          {validation ? (
            <span className={validation.valid ? "hint" : "form-error"} role="status">
              {validation.valid
                ? `Valid · ${validation.clips} clips checked`
                : `Invalid · ${validation.issues.length} issue${validation.issues.length === 1 ? "" : "s"}`}
            </span>
          ) : null}
          <details className="export-panel-files">
            <summary>Exported files ({files?.total ?? result.clips})</summary>
            {filesLoading ? <p className="hint">Loading files…</p> : null}
            {filesError ? (
              <p className="form-error" role="alert">
                {filesError}{" "}
                <Button size="sm" onClick={() => setFilesToken((token) => token + 1)}>Retry</Button>
              </p>
            ) : null}
            {files && files.files.length > 0 ? (
              <ul>
                {files.files.map((file) => {
                  const href = file.downloadUrl ?? file.url;
                  return (
                    <li key={file.id}>
                      {file.available === false || !href
                        ? <span>{file.name} (missing)</span>
                        : <a href={href} download>{file.name}</a>}
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {!filesLoading && files && files.files.length === 0 ? (
              <p className="hint">The export recorded no files.</p>
            ) : null}
            {files?.hasMore ? (
              <Button size="sm" disabled={filesLoading} onClick={() => void loadMoreFiles()}>
                {filesLoading ? "Loading…" : "Load more files"}
              </Button>
            ) : null}
          </details>
        </div>
      ) : null}
    </div>
  );
}
