import { useId, useRef, useState } from "react";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import {
  MAX_SET_NAME_LENGTH,
  summarizeImportQueue,
  type ImportQueueItem,
} from "./import-queue";

export const VOCABULARY_ACCEPT =
  ".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const VOCABULARY_TEMPLATE_FILENAME = "vocabulary-template.csv";

/**
 * Accepted by the existing importer (`sign_id` + Nepali `label_ne` header and
 * a non-empty `sign_id` on every row) and valid as-is when uploaded.
 */
export const VOCABULARY_CSV_TEMPLATE = [
  "sign_id,label_ne,label_en,kind,repetitions",
  "SIGN-001,नमस्ते,Hello,static,2",
  "",
].join("\n");

const VOCABULARY_TEMPLATE_HREF = `data:text/csv;charset=utf-8,${encodeURIComponent(
  VOCABULARY_CSV_TEMPLATE,
)}`;

export interface ImportDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  items: readonly ImportQueueItem[];
  busy: boolean;
  onFiles(files: File[]): void;
  onRemove(itemId: string): void;
  onNameChange(itemId: string, name: string): void;
  onResolve(itemId: string, choice: "reuse" | "separate"): void;
  onImport(): void;
}

function statusLine(item: ImportQueueItem): string {
  switch (item.status) {
    case "pending":
      return "Waiting";
    case "previewing":
      return "Checking file…";
    case "ready":
      if (item.duplicate && item.hadChoice && item.decision === "reuse") {
        return "Ready · creates a set from existing import";
      }
      if (item.duplicate && item.hadChoice && item.decision === "separate") {
        return "Ready · separate set";
      }
      return item.preview
        ? `Ready · ${item.preview.rows.length} sign${item.preview.rows.length === 1 ? "" : "s"}`
        : "Ready";
    case "importing":
      return "Importing…";
    case "imported":
      return item.message ?? `Imported as “${item.name}”`;
    case "reused":
      return item.message ?? `Reused “${item.name}”`;
    case "invalid": {
      const count = item.issues.length;
      return count > 0
        ? `Invalid file · ${count} issue${count === 1 ? "" : "s"}`
        : "Invalid file";
    }
    case "error":
      return "Import failed";
    case "needs-choice":
      return "Needs a choice";
  }
}

function ChoiceGroup({
  item,
  busy,
  onResolve,
}: {
  item: ImportQueueItem;
  busy: boolean;
  onResolve(itemId: string, choice: "reuse" | "separate"): void;
}) {
  const duplicate = item.duplicate;
  if (!duplicate) return null;
  const sha = item.preview?.sha256 ?? "";
  const shortSha = sha ? `${sha.slice(0, 12)}…` : "";
  const reuseLabel = duplicate.existingSetId ? "Reuse existing set" : "Reuse existing import";
  const separateLabel = duplicate.existingSetId ? "Create separate set" : "Import separately";
  const decisionHint =
    item.status === "ready" && item.decision === "separate"
      ? "Separate set selected; it will be imported as a new set."
      : item.status === "ready" && item.decision === "reuse"
        ? "Existing import selected; it will create a new set from that import."
        : null;
  return (
    <div
      className="vocab-choice stack"
      role="group"
      aria-label={`Choose how to import ${item.fileName}`}
    >
      <p className="hint">
        {duplicate.existingSetId ? (
          <>
            Same SHA-256 <span className="mono">{shortSha}</span> as existing set “
            {duplicate.existingSetName}”. Choose reuse or a separate set.
          </>
        ) : (
          <>
            Same SHA-256 <span className="mono">{shortSha}</span> as an existing import. Choose
            reuse or import separately.
          </>
        )}
      </p>
      <div className="row wrap">
        <Button
          type="button"
          size="sm"
          disabled={busy}
          aria-pressed={item.decision === "reuse"}
          onClick={() => onResolve(item.id, "reuse")}
        >
          {reuseLabel}
        </Button>
        <Button
          type="button"
          size="sm"
          variant={item.decision === "separate" ? "primary" : "secondary"}
          disabled={busy}
          aria-pressed={item.decision === "separate"}
          onClick={() => onResolve(item.id, "separate")}
        >
          {separateLabel}
        </Button>
      </div>
      {decisionHint ? <p className="hint">{decisionHint}</p> : null}
    </div>
  );
}

export function ImportDialog({
  open,
  onOpenChange,
  items,
  busy,
  onFiles,
  onRemove,
  onNameChange,
  onResolve,
  onImport,
}: ImportDialogProps) {
  const [dragging, setDragging] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const summary = summarizeImportQueue(items);
  const importLabel = `Import ${summary.newSets} set${summary.newSets === 1 ? "" : "s"}`;

  const takeFiles = (list: FileList | null | undefined) => {
    if (busy) return;
    const files = Array.from(list ?? []);
    if (files.length > 0) onFiles(files);
  };

  const handleOpenChange = (next: boolean) => {
    if (busy) return;
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        size="lg"
        className="vocab-import-dialog"
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <DialogTitle>Import vocabulary files</DialogTitle>
        <DialogDescription>
          Drop CSV or XLSX files up to 8 MiB. Files are checked first; review set names and duplicate
          choices before confirming.
        </DialogDescription>

        <div className="vocab-import stack">
          <div className="row space-between wrap">
            <span className="hint">CSV or XLSX up to 8 MiB. Files are processed one at a time.</span>
            <a className="hint vocab-template-link" href={VOCABULARY_TEMPLATE_HREF} download={VOCABULARY_TEMPLATE_FILENAME}>
              Download CSV template
            </a>
          </div>

          <div
            className={`vocab-dropzone${dragging ? " dragging" : ""}`}
            role="region"
            aria-label="Drop vocabulary files"
            onDragOver={(event) => {
              event.preventDefault();
              if (!busy) setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault();
              setDragging(false);
              takeFiles(event.dataTransfer?.files);
            }}
          >
            <span>Drop CSV or XLSX files here or</span>
            <Button
              type="button"
              size="sm"
              className="vocab-browse-button"
              aria-controls={inputId}
              disabled={busy}
              style={
                inputFocused
                  ? { outline: "2px solid var(--accent)", outlineOffset: 1 }
                  : undefined
              }
              onClick={() => inputRef.current?.click()}
            >
              Browse files
            </Button>
            <label htmlFor={inputId} className="sr-only">
              Vocabulary files
            </label>
            <Input
              ref={inputRef}
              id={inputId}
              type="file"
              multiple
              accept={VOCABULARY_ACCEPT}
              disabled={busy}
              aria-label="Vocabulary files"
              className="sr-only vocab-file-input"
              style={{
                position: "absolute",
                width: 1,
                height: 1,
                padding: 0,
                margin: -1,
                overflow: "hidden",
                clip: "rect(0 0 0 0)",
                whiteSpace: "nowrap",
                border: 0,
              }}
              onFocus={() => setInputFocused(true)}
              onBlur={() => setInputFocused(false)}
              onChange={(event) => {
                const input = event.currentTarget;
                takeFiles(input.files);
                input.value = "";
              }}
            />
          </div>

          {items.length > 0 ? (
            <>
              <p
                className="vocab-import-summary"
                role="status"
                aria-live="polite"
                data-tone={
                  summary.failed > 0 || summary.invalid > 0 || summary.needsChoice > 0
                    ? "warn"
                    : "good"
                }
              >
                {summary.text}
              </p>
              <ul className="vocab-queue" aria-label="Import queue">
                {items.map((item) => {
                  const final = item.status === "imported" || item.status === "reused";
                  const nameRequired = !final && item.name.trim() === "";
                  const editable = !final;
                  const showChoice =
                    Boolean(item.duplicate) &&
                    (item.status === "needs-choice" ||
                      (item.status === "ready" && Boolean(item.hadChoice)));
                  return (
                    <li key={item.id} className={`vocab-queue-item status-${item.status}`}>
                      <div className="row space-between wrap">
                        <span className="vocab-queue-heading">
                          <strong className="vocab-file-name">{item.fileName}</strong>
                          <span className="hint"> · {statusLine(item)}</span>
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy || item.status === "importing"}
                          aria-label={`Remove ${item.fileName}`}
                          onClick={() => onRemove(item.id)}
                        >
                          Remove
                        </Button>
                      </div>

                      {editable ? (
                        <div className="vocab-queue-name row wrap">
                          <Input
                            type="text"
                            value={item.name}
                            maxLength={MAX_SET_NAME_LENGTH}
                            disabled={busy || item.status === "importing"}
                            aria-label={`Set name for ${item.fileName}`}
                            aria-invalid={nameRequired ? "true" : undefined}
                            placeholder="Set name"
                            onChange={(event) => onNameChange(item.id, event.target.value)}
                          />
                          {nameRequired ? (
                            <span className="hint vocab-name-error" role="alert">
                              Set name is required.
                            </span>
                          ) : null}
                        </div>
                      ) : null}

                      {item.issues.length > 0 ? (
                        <details className="vocab-row-details">
                          <summary>
                            View issues ({item.issues.length})
                          </summary>
                          <ul className="vocab-issues">
                            {item.issues.map((issue, index) => (
                              <li key={`${issue.row}-${issue.field}-${index}`}>
                                Row {issue.row} · {issue.field}: {issue.message}
                                {issue.severity === "warning" ? " (warning)" : ""}
                              </li>
                            ))}
                          </ul>
                        </details>
                      ) : null}

                      {item.error ? (
                        <details className="vocab-row-details">
                          <summary>View error details</summary>
                          <p className="hint vocab-error-detail">{item.error}</p>
                        </details>
                      ) : null}

                      {showChoice ? (
                        <ChoiceGroup item={item} busy={busy} onResolve={onResolve} />
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </>
          ) : null}
        </div>

        <div className="ui-dialog-actions">
          <DialogClose asChild>
            <Button type="button" size="sm" disabled={busy}>
              Cancel
            </Button>
          </DialogClose>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={busy || summary.newSets === 0}
            onClick={onImport}
          >
            {importLabel}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
