import type {
  VocabularyPreview,
  VocabularySetDetail,
  VocabularySetVersion,
} from "@nsl/contracts";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "../components/ui/dialog";
import { Input } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { formatDateTime, shortSha } from "../lib/format";
import { displaySetName } from "./presentation";
import { UpdateImportPreview, VersionHistoryTable } from "./views";

const ACCEPT =
  ".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export interface RenameSetDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  name: string;
  onNameChange(value: string): void;
  busy: boolean;
  error: string | null;
  onSubmit(): void;
}

export function RenameSetDialog({
  open,
  onOpenChange,
  name,
  onNameChange,
  busy,
  error,
  onSubmit,
}: RenameSetDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy && !next) return;
        onOpenChange(next);
      }}
    >
      <DialogContent size="sm" className="vocab-dialog">
        <DialogTitle>Rename set</DialogTitle>
        <DialogDescription>Update the display name for this vocabulary set.</DialogDescription>
        <form
          className="vocab-dialog-form stack"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && name.trim()) onSubmit();
          }}
        >
          <label className="field">
            <span className="field-label">Set name</span>
            <Input
              type="text"
              value={name}
              maxLength={120}
              disabled={busy}
              onChange={(event) => onNameChange(event.target.value)}
              aria-label="Set name"
            />
          </label>
          {error ? (
            <p className="hint vocab-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="ui-dialog-actions">
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              disabled={busy || name.trim() === ""}
            >
              Rename
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface DuplicateSetDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  name: string;
  onNameChange(value: string): void;
  versionId: string;
  onVersionChange(value: string): void;
  versions: readonly VocabularySetVersion[];
  currentVersionId: string;
  busy: boolean;
  error: string | null;
  onSubmit(): void;
}

export function DuplicateSetDialog({
  open,
  onOpenChange,
  name,
  onNameChange,
  versionId,
  onVersionChange,
  versions,
  currentVersionId,
  busy,
  error,
  onSubmit,
}: DuplicateSetDialogProps) {
  const ordered = [...versions].sort((a, b) => b.versionNo - a.versionNo);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy && !next) return;
        onOpenChange(next);
      }}
    >
      <DialogContent size="md" className="vocab-dialog">
        <DialogTitle>Duplicate set</DialogTitle>
        <DialogDescription>
          Create a new set from any immutable source version. The original set is not changed.
        </DialogDescription>
        <form
          className="vocab-dialog-form stack"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && name.trim() && versionId) onSubmit();
          }}
        >
          <label className="field">
            <span className="field-label">New set name</span>
            <Input
              type="text"
              value={name}
              maxLength={120}
              disabled={busy}
              onChange={(event) => onNameChange(event.target.value)}
              aria-label="New set name"
              placeholder="New set name"
            />
          </label>
          <label className="field">
            <span className="field-label">Source version</span>
            <Select
              value={versionId}
              disabled={busy}
              onChange={(event) => onVersionChange(event.target.value)}
              aria-label="Duplicate source version"
            >
              {ordered.map((version) => (
                <option key={version.id} value={version.id}>
                  v{version.versionNo}
                  {version.id === currentVersionId ? " (current)" : ""} ·{" "}
                  {version.selectedSignCount}/{version.signCount} signs
                </option>
              ))}
            </Select>
          </label>
          {error ? (
            <p className="hint vocab-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="ui-dialog-actions">
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              disabled={busy || name.trim() === "" || versionId === ""}
            >
              Duplicate
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface UpdateImportDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  file: File | null;
  onFileChange(file: File | null): void;
  preview: VocabularyPreview | null;
  error: string | null;
  busy: boolean;
  archived: boolean;
  onSubmit(): void;
}

export function UpdateImportDialog({
  open,
  onOpenChange,
  file,
  onFileChange,
  preview,
  error,
  busy,
  archived,
  onSubmit,
}: UpdateImportDialogProps) {
  const disabled = busy || archived;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy && !next) return;
        onOpenChange(next);
      }}
    >
      <DialogContent size="md" className="vocab-dialog">
        <DialogTitle>Update import</DialogTitle>
        <DialogDescription>
          Import a new CSV or XLSX file as a new immutable version of this set. Same sign IDs must
          keep the same labels.
        </DialogDescription>
        <div className="vocab-dialog-form stack">
          <label className="field">
            <span className="field-label">New source file</span>
            <Input
              type="file"
              accept={ACCEPT}
              disabled={disabled}
              aria-label="Update import file"
              onChange={(event) => onFileChange(event.target.files?.[0] ?? null)}
            />
          </label>
          {archived ? (
            <p className="hint">Archived sets cannot receive new versions.</p>
          ) : null}
          <UpdateImportPreview preview={preview} />
          {error ? (
            <p className="hint vocab-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="ui-dialog-actions">
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={disabled || !file}
              onClick={onSubmit}
            >
              Update import
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface VersionHistoryDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  versions: readonly VocabularySetVersion[];
  currentVersionId: string;
}

export function VersionHistoryDialog({
  open,
  onOpenChange,
  versions,
  currentVersionId,
}: VersionHistoryDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg" className="vocab-dialog">
        <DialogTitle>Version history</DialogTitle>
        <DialogDescription>
          Versions are immutable snapshots; saving edits creates a new version.
        </DialogDescription>
        <div className="vocab-dialog-body">
          <VersionHistoryTable versions={versions} currentVersionId={currentVersionId} />
        </div>
        <div className="ui-dialog-actions">
          <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface DetailsDialogProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  detail: VocabularySetDetail;
}

export function DetailsDialog({ open, onOpenChange, detail }: DetailsDialogProps) {
  const entry = detail.set;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md" className="vocab-dialog">
        <DialogTitle>Set details</DialogTitle>
        <DialogDescription>
          Provenance and immutable version metadata for this vocabulary set.
        </DialogDescription>
        <dl className="vocab-details-list">
          <dt>Name</dt>
          <dd>{displaySetName(entry)}</dd>
          <dt>Source file</dt>
          <dd>{entry.sourceName}</dd>
          <dt>Format</dt>
          <dd>{entry.format.toUpperCase()}</dd>
          <dt>SHA-256</dt>
          <dd className="mono">{entry.sha256}</dd>
          <dt>Set ID</dt>
          <dd className="mono">{entry.id}</dd>
          <dt>Current version</dt>
          <dd>
            v{entry.versionNo}
            <span className="hint"> · {shortSha(entry.currentVersionId)}</span>
          </dd>
          <dt>Created</dt>
          <dd>{formatDateTime(entry.createdAtMs)}</dd>
          <dt>Updated</dt>
          <dd>{formatDateTime(entry.updatedAtMs)}</dd>
          <dt>State</dt>
          <dd>{entry.archivedAtMs ? "Archived" : "Active"}</dd>
        </dl>
        <div className="ui-dialog-actions">
          <Button type="button" size="sm" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
