import { useEffect, useRef, useState } from "react";
import type {
  Consent,
  Settings,
  VocabularyImportDetail,
  VocabularyPreview,
  Volume,
} from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { Banner } from "../components/Banner";
import { CameraPreview } from "../components/CameraPreview";
import { StatusBadge } from "../components/StatusBadge";
import { Toggle } from "../components/Toggle";
import { formatBytes, formatDate, formatDateTime, shortSha } from "../lib/format";
import { normalizeSettings, useApp } from "../state/AppProvider";

interface SettingsDraft {
  targetRepetitions: string;
  autoProvisional: boolean;
  width: string;
  height: string;
  fps: string;
  bitrate: string;
  retentionDays: string;
}

function draftFromSettings(settings: Settings): SettingsDraft {
  return {
    targetRepetitions: String(settings.targetRepetitions),
    autoProvisional: settings.autoProvisional,
    width: String(settings.recordingProfile.width),
    height: String(settings.recordingProfile.height),
    fps: String(settings.recordingProfile.fps),
    bitrate: String(settings.recordingProfile.videoBitsPerSecond),
    retentionDays: settings.retentionDays ? String(settings.retentionDays) : "",
  };
}

function clampInt(value: string, min: number, max: number, fallback: number): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function activeConsentOf(participants: { id: string; activeConsent?: Consent | null }[], id: string): Consent | null {
  const participant = participants.find((candidate) => candidate.id === id);
  const consent = participant?.activeConsent ?? null;
  if (!consent || consent.revokedAtMs) return null;
  return consent;
}

export function SetupScreen() {
  const {
    api,
    health,
    healthError,
    settings,
    volumes,
    participants,
    imports,
    selectedParticipantId,
    setSelectedParticipantId,
    selectedImportId,
    setSelectedImportId,
    selectedVolumeId,
    setSelectedVolumeId,
    deviceId,
    setDeviceId,
    notify,
    refreshParticipants,
    refreshImports,
    refreshVolumes,
    refreshHealth,
    setSettings,
  } = useApp();

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [participantCode, setParticipantCode] = useState("");
  const [participantBusy, setParticipantBusy] = useState(false);
  const [participantError, setParticipantError] = useState<string | null>(null);

  const [consentVersion, setConsentVersion] = useState("v1");
  const [scopeTraining, setScopeTraining] = useState(false);
  const [scopeRetention, setScopeRetention] = useState(false);
  const [scopeSharing, setScopeSharing] = useState(false);
  const [retentionUntil, setRetentionUntil] = useState("");
  const [consentBusy, setConsentBusy] = useState(false);
  const [consentError, setConsentError] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState("");
  const [revokeBusy, setRevokeBusy] = useState(false);

  const [vocabularyFile, setVocabularyFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<VocabularyPreview | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importDetail, setImportDetail] = useState<VocabularyImportDetail | null>(null);
  const [importDetailError, setImportDetailError] = useState<string | null>(null);

  const [volumeLabel, setVolumeLabel] = useState("");
  const [volumeRoot, setVolumeRoot] = useState("");
  const [volumeMode, setVolumeMode] = useState<"local" | "external">("local");
  const [volumeBusy, setVolumeBusy] = useState(false);
  const [volumeError, setVolumeError] = useState<string | null>(null);
  const [checkingVolumeId, setCheckingVolumeId] = useState<string | null>(null);

  const [draft, setDraft] = useState<SettingsDraft>(() => draftFromSettings(settings));
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [settingsMessage, setSettingsMessage] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(draftFromSettings(settings));
  }, [settings]);

  const participant = participants.find((candidate) => candidate.id === selectedParticipantId) ?? null;
  const activeConsent = activeConsentOf(participants, selectedParticipantId);
  const storage = health?.storage;
  const storageBlocked = !health || health.ok === false || !storage || !storage.writable || storage.lowSpace;

  async function createParticipant() {
    setParticipantBusy(true);
    setParticipantError(null);
    try {
      const code = participantCode.trim();
      const created = await api.createParticipant(code ? { code } : {});
      await refreshParticipants();
      setSelectedParticipantId(created.id);
      setParticipantCode("");
      notify(`Participant ${created.code} created.`, "success");
    } catch (error) {
      setParticipantError(errorMessage(error));
    } finally {
      setParticipantBusy(false);
    }
  }

  async function recordConsent() {
    if (!participant) {
      setConsentError("Select or create a participant first.");
      return;
    }
    setConsentBusy(true);
    setConsentError(null);
    try {
      const retentionUntilMs = retentionUntil
        ? new Date(`${retentionUntil}T23:59:59`).getTime()
        : undefined;
      await api.createConsent(participant.id, {
        version: consentVersion.trim() || "v1",
        scopeTraining,
        scopeRetention,
        scopeSharing,
        ...(retentionUntilMs ? { retentionUntilMs } : {}),
      });
      await refreshParticipants();
      setScopeTraining(false);
      setScopeRetention(false);
      setScopeSharing(false);
      setRetentionUntil("");
      notify("Consent recorded.", "success");
    } catch (error) {
      setConsentError(errorMessage(error));
    } finally {
      setConsentBusy(false);
    }
  }

  async function revokeConsent() {
    if (!activeConsent) return;
    if (!window.confirm("Revoke this consent? No new sessions will be allowed for this participant.")) return;
    setRevokeBusy(true);
    setConsentError(null);
    try {
      await api.revokeConsent(activeConsent.id, revokeReason.trim() || undefined);
      await refreshParticipants();
      setRevokeReason("");
      notify("Consent revoked.", "info");
    } catch (error) {
      setConsentError(errorMessage(error));
    } finally {
      setRevokeBusy(false);
    }
  }

  async function previewVocabulary() {
    if (!vocabularyFile) return;
    setPreviewBusy(true);
    setPreviewError(null);
    setPreview(null);
    try {
      const result = await api.previewVocabulary(vocabularyFile);
      setPreview(result);
    } catch (error) {
      setPreviewError(errorMessage(error));
    } finally {
      setPreviewBusy(false);
    }
  }

  async function importVocabulary() {
    if (!vocabularyFile) return;
    if (preview && !preview.valid) {
      setImportError("Fix the preview errors before importing.");
      return;
    }
    setImportBusy(true);
    setImportError(null);
    try {
      const imported = await api.importVocabulary(vocabularyFile);
      await refreshImports();
      setSelectedImportId(imported.id);
      setVocabularyFile(null);
      setPreview(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      notify(`Imported ${imported.rowCount} labels from ${imported.sourceName}.`, "success");
    } catch (error) {
      setImportError(errorMessage(error));
    } finally {
      setImportBusy(false);
    }
  }

  async function showImportRows(importId: string) {
    setImportDetail(null);
    setImportDetailError(null);
    try {
      const detail = await api.getVocabularyImport(importId);
      setImportDetail(detail);
    } catch (error) {
      setImportDetailError(errorMessage(error));
    }
  }

  async function createVolume() {
    setVolumeBusy(true);
    setVolumeError(null);
    try {
      const label = volumeLabel.trim();
      const rootPath = volumeRoot.trim();
      if (!label || !rootPath) throw new Error("A label and a directory path are required.");
      const created = await api.createVolume({ label, rootPath, mode: volumeMode });
      await refreshVolumes();
      setSelectedVolumeId(created.id);
      setVolumeLabel("");
      setVolumeRoot("");
      notify(`Volume ${created.label} registered.`, "success");
    } catch (error) {
      setVolumeError(errorMessage(error));
    } finally {
      setVolumeBusy(false);
    }
  }

  async function checkVolume(volume: Volume) {
    setCheckingVolumeId(volume.id);
    setVolumeError(null);
    try {
      const updated = await api.checkVolume(volume.id);
      await refreshVolumes();
      if (!updated.writable) setVolumeError(`Volume ${updated.label} is not writable.`);
      else if (updated.lowSpace) setVolumeError(`Volume ${updated.label} is low on free space.`);
      else notify(`Volume ${updated.label}: ${formatBytes(updated.freeBytes)} free.`, "success");
    } catch (error) {
      setVolumeError(errorMessage(error));
    } finally {
      setCheckingVolumeId(null);
    }
  }

  async function saveSettings() {
    setSettingsBusy(true);
    setSettingsError(null);
    setSettingsMessage(null);
    try {
      const next: Settings = {
        ...settings,
        targetRepetitions: clampInt(draft.targetRepetitions, 1, 20, settings.targetRepetitions),
        autoProvisional: draft.autoProvisional,
        recordingProfile: {
          ...settings.recordingProfile,
          width: clampInt(draft.width, 320, 3840, settings.recordingProfile.width),
          height: clampInt(draft.height, 240, 2160, settings.recordingProfile.height),
          fps: clampInt(draft.fps, 1, 60, settings.recordingProfile.fps),
          videoBitsPerSecond: clampInt(
            draft.bitrate,
            100_000,
            20_000_000,
            settings.recordingProfile.videoBitsPerSecond,
          ),
        },
      };
      if (selectedVolumeId) next.defaultVolumeId = selectedVolumeId;
      if (draft.retentionDays.trim()) {
        next.retentionDays = clampInt(draft.retentionDays, 1, 3650, settings.retentionDays ?? 90);
      } else {
        delete next.retentionDays;
      }
      const saved = await api.putSettings(next);
      setSettings(normalizeSettings(saved));
      setSettingsMessage("Settings saved.");
      notify("Settings saved.", "success");
    } catch (error) {
      setSettingsError(errorMessage(error));
    } finally {
      setSettingsBusy(false);
    }
  }

  return (
    <div className="stack">
      <header className="page-header">
        <div>
          <h1>Setup</h1>
          <p className="hint">
            Consent, vocabulary, camera and storage for this machine. Nothing leaves the machine.
          </p>
        </div>
        <button
          type="button"
          className="button"
          onClick={() => {
            void refreshHealth();
            void refreshParticipants();
            void refreshImports();
            void refreshVolumes();
          }}
        >
          Refresh all
        </button>
      </header>

      {healthError ? (
        <Banner
          tone="error"
          title="Collector service unavailable"
          action={
            <button type="button" className="button small" onClick={() => void refreshHealth()}>
              Retry
            </button>
          }
        >
          {healthError}
        </Banner>
      ) : null}

      <div className="grid two">
        <section className="card">
          <header className="card-header">
            <h2>Participant &amp; consent</h2>
            <p className="hint">
              Pseudonymous only. Training consent is required before a session can start; retention and
              sharing are separate permissions.
            </p>
          </header>

          <label className="field">
            <span className="field-label">Active participant</span>
            <select
              value={selectedParticipantId}
              onChange={(event) => setSelectedParticipantId(event.target.value)}
            >
              <option value="">Select a participant…</option>
              {participants.map((candidate) => {
                const consent = activeConsentOf(participants, candidate.id);
                return (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.code}
                    {consent?.scopeTraining ? " — training consent" : " — no active consent"}
                  </option>
                );
              })}
            </select>
          </label>

          <div className="row wrap gap align-end">
            <label className="field grow">
              <span className="field-label">New participant code (optional)</span>
              <input
                value={participantCode}
                maxLength={40}
                placeholder="e.g. NSL-014"
                onChange={(event) => setParticipantCode(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="button"
              disabled={participantBusy}
              onClick={() => void createParticipant()}
            >
              {participantBusy ? "Creating…" : "Create participant"}
            </button>
          </div>
          {participantError ? <p className="form-error">{participantError}</p> : null}

          <div className="consent-block">
            <h3>Consent</h3>
            {activeConsent ? (
              <div className="stack tight">
                <div className="row wrap gap">
                  <StatusBadge label="Active" tone="good" />
                  <StatusBadge label={`Version ${activeConsent.version}`} tone="info" />
                  <StatusBadge
                    label={activeConsent.scopeTraining ? "Training" : "No training"}
                    tone={activeConsent.scopeTraining ? "good" : "bad"}
                  />
                  <StatusBadge
                    label={activeConsent.scopeRetention ? "Retention" : "No retention"}
                    tone={activeConsent.scopeRetention ? "info" : "neutral"}
                  />
                  <StatusBadge
                    label={activeConsent.scopeSharing ? "Sharing" : "No sharing"}
                    tone={activeConsent.scopeSharing ? "info" : "neutral"}
                  />
                </div>
                <dl className="facts">
                  <div>
                    <dt>Granted</dt>
                    <dd>{formatDateTime(activeConsent.grantedAtMs)}</dd>
                  </div>
                  <div>
                    <dt>Retention until</dt>
                    <dd>{activeConsent.retentionUntilMs ? formatDate(activeConsent.retentionUntilMs) : "Not set"}</dd>
                  </div>
                </dl>
                <div className="row wrap gap align-end">
                  <label className="field grow">
                    <span className="field-label">Revocation reason (optional)</span>
                    <input
                      value={revokeReason}
                      maxLength={500}
                      onChange={(event) => setRevokeReason(event.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="button danger"
                    disabled={revokeBusy}
                    onClick={() => void revokeConsent()}
                  >
                    {revokeBusy ? "Revoking…" : "Revoke consent"}
                  </button>
                </div>
              </div>
            ) : (
              <div className="stack tight">
                <Banner tone="warn" title="No active consent">
                  Capture is blocked until an active training consent exists for this participant.
                </Banner>
                <div className="grid two compact">
                  <Toggle
                    checked={scopeTraining}
                    onChange={setScopeTraining}
                    label="Training use"
                    hint="Required to start a session."
                  />
                  <Toggle
                    checked={scopeRetention}
                    onChange={setScopeRetention}
                    label="Retention"
                    hint="Keep raw sources under the retention policy."
                  />
                  <Toggle
                    checked={scopeSharing}
                    onChange={setScopeSharing}
                    label="Sharing"
                    hint="Allow explicit export/sharing later."
                  />
                  <label className="field">
                    <span className="field-label">Consent version</span>
                    <input
                      value={consentVersion}
                      onChange={(event) => setConsentVersion(event.target.value)}
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">Retention until (optional)</span>
                    <input
                      type="date"
                      value={retentionUntil}
                      onChange={(event) => setRetentionUntil(event.target.value)}
                    />
                  </label>
                </div>
                <div className="row">
                  <button
                    type="button"
                    className="button primary"
                    disabled={consentBusy || !participant}
                    onClick={() => void recordConsent()}
                  >
                    {consentBusy ? "Recording consent…" : "Record consent"}
                  </button>
                </div>
              </div>
            )}
            {consentError ? <p className="form-error">{consentError}</p> : null}
          </div>
        </section>

        <section className="card">
          <header className="card-header">
            <h2>Vocabulary</h2>
            <p className="hint">
              Ordered CSV/XLSX with sign ID and Nepali label. Arbitrary row count; order and UTF-8 are
              preserved.
            </p>
          </header>

          <label className="field">
            <span className="field-label">Vocabulary file</span>
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              onChange={(event) => {
                const file = event.target.files?.[0] ?? null;
                setVocabularyFile(file);
                setPreview(null);
                setPreviewError(null);
                setImportError(null);
              }}
            />
          </label>

          <div className="row wrap gap">
            <button
              type="button"
              className="button"
              disabled={!vocabularyFile || previewBusy}
              onClick={() => void previewVocabulary()}
            >
              {previewBusy ? "Previewing…" : "Preview"}
            </button>
            <button
              type="button"
              className="button primary"
              disabled={!vocabularyFile || importBusy || previewBusy || (preview !== null && !preview.valid)}
              onClick={() => void importVocabulary()}
            >
              {importBusy ? "Importing…" : "Import vocabulary"}
            </button>
            {!preview && vocabularyFile ? <span className="hint">Preview before importing.</span> : null}
          </div>
          {previewError ? <p className="form-error">{previewError}</p> : null}
          {importError ? <p className="form-error">{importError}</p> : null}

          {preview ? (
            <div className="stack tight">
              <div className="row wrap gap">
                <StatusBadge label={preview.format.toUpperCase()} tone="info" />
                <StatusBadge
                  label={preview.valid ? "Valid" : "Has errors"}
                  tone={preview.valid ? "good" : "bad"}
                />
                <span className="hint">
                  {preview.rows.length} rows · SHA-256 {shortSha(preview.sha256)}
                </span>
              </div>
              {preview.issues.length > 0 ? (
                <Banner tone={preview.valid ? "warn" : "error"} title="Import issues">
                  <ul className="issue-list">
                    {preview.issues.slice(0, 12).map((issue) => (
                      <li key={`${issue.row}-${issue.field}-${issue.message}`}>
                        <strong>{issue.severity}</strong> row {issue.row}, {issue.field}: {issue.message}
                      </li>
                    ))}
                  </ul>
                </Banner>
              ) : null}
              <VocabularyTable rows={preview.rows.slice(0, 50)} />
              {preview.rows.length > 50 ? (
                <p className="hint">Showing the first 50 of {preview.rows.length} rows.</p>
              ) : null}
            </div>
          ) : null}

          <div className="spacer" />
          <label className="field">
            <span className="field-label">Import to use for the next session</span>
            <select
              value={selectedImportId}
              onChange={(event) => {
                setSelectedImportId(event.target.value);
                setImportDetail(null);
              }}
            >
              <option value="">Select an import…</option>
              {imports.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.sourceName} — {item.rowCount} labels — {formatDate(item.createdAtMs)}
                </option>
              ))}
            </select>
          </label>
          {selectedImportId ? (
            <div className="row wrap gap">
              <button
                type="button"
                className="button small"
                onClick={() => void showImportRows(selectedImportId)}
              >
                Show labels
              </button>
              <span className="hint">SHA-256 {shortSha(imports.find((item) => item.id === selectedImportId)?.sha256)}</span>
            </div>
          ) : (
            <p className="hint">No vocabulary imported yet. Import a CSV/XLSX to start a session.</p>
          )}
          {importDetailError ? <p className="form-error">{importDetailError}</p> : null}
          {importDetail ? (
            <VocabularyTable rows={importDetail.rows.slice(0, 80)} />
          ) : null}
        </section>
      </div>

      <div className="grid two">
        <section className="card">
          <header className="card-header">
            <h2>Camera</h2>
            <p className="hint">
              Default profile {settings.recordingProfile.width}×{settings.recordingProfile.height} @{" "}
              {settings.recordingProfile.fps} fps, {Math.round(settings.recordingProfile.videoBitsPerSecond / 1000)} kbps.
            </p>
          </header>
          <CameraPreview profile={settings.recordingProfile} deviceId={deviceId} onDeviceChange={setDeviceId} />
        </section>

        <section className="card">
          <header className="card-header">
            <h2>Storage &amp; volumes</h2>
            <p className="hint">
              Recording is blocked when the destination is not writable or free space is below the configured
              threshold.
            </p>
          </header>

          {storageBlocked ? (
            <Banner
              tone="error"
              title="Recording storage is not ready"
              action={
                <button type="button" className="button small" onClick={() => void refreshHealth()}>
                  Re-check
                </button>
              }
            >
              {!health
                ? "Service health is unknown."
                : !storage
                  ? "No storage status was reported."
                  : !storage.writable
                    ? "The active volume is not writable."
                    : storage.lowSpace
                      ? "Free space is below the configured threshold."
                      : "The service is reporting an unhealthy state."}
            </Banner>
          ) : null}

          <dl className="facts">
            <div>
              <dt>Service</dt>
              <dd>{health ? (health.ok ? `OK · ${health.version}` : "Unhealthy") : "Unknown"}</dd>
            </div>
            <div>
              <dt>Free space</dt>
              <dd>{formatBytes(storage?.freeBytes)}</dd>
            </div>
            <div>
              <dt>Writable</dt>
              <dd>{storage ? (storage.writable ? "Yes" : "No") : "—"}</dd>
            </div>
            <div>
              <dt>Data directory</dt>
              <dd className="mono ellipsis">{health?.dataDir ?? "—"}</dd>
            </div>
            <div>
              <dt>FFmpeg</dt>
              <dd>{health?.ffmpeg ? (health.ffmpeg.available ? health.ffmpeg.version ?? "Available" : "Unavailable") : "Unknown"}</dd>
            </div>
            <div>
              <dt>MediaPipe worker</dt>
              <dd>
                {health?.worker
                  ? health.worker.available
                    ? health.worker.pythonVersion ?? "Available"
                    : health.worker.note ?? "Unavailable"
                  : "Unknown"}
              </dd>
            </div>
          </dl>

          <div className="spacer" />
          <div className="table-scroll">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Use</th>
                <th scope="col">Label</th>
                <th scope="col">Mode</th>
                <th scope="col">Free</th>
                <th scope="col">Status</th>
                <th scope="col">Path</th>
                <th scope="col" className="right">Check</th>
              </tr>
            </thead>
            <tbody>
              {volumes.length === 0 ? (
                <tr>
                  <td colSpan={7} className="empty">
                    No volumes registered yet.
                  </td>
                </tr>
              ) : (
                volumes.map((volume) => (
                  <tr key={volume.id} className={volume.id === selectedVolumeId ? "selected-row" : ""}>
                    <td>
                      <input
                        type="radio"
                        name="active-volume"
                        checked={volume.id === selectedVolumeId}
                        onChange={() => setSelectedVolumeId(volume.id)}
                        aria-label={`Use volume ${volume.label}`}
                      />
                    </td>
                    <td>{volume.label}</td>
                    <td>{volume.mode}</td>
                    <td>{formatBytes(volume.freeBytes)}</td>
                    <td>
                      {volume.writable && !volume.lowSpace ? (
                        <StatusBadge label="Ready" tone="good" />
                      ) : volume.lowSpace ? (
                        <StatusBadge label="Low space" tone="warn" />
                      ) : (
                        <StatusBadge label="Read-only" tone="bad" />
                      )}
                    </td>
                    <td className="mono ellipsis" title={volume.rootPath}>
                      {volume.rootPath}
                    </td>
                    <td className="right">
                      <button
                        type="button"
                        className="button small"
                        disabled={checkingVolumeId === volume.id}
                        onClick={() => void checkVolume(volume)}
                      >
                        {checkingVolumeId === volume.id ? "Checking…" : "Check"}
                      </button>
                    </td>
                  </tr>
                ))
              )}
              </tbody>
            </table>
          </div>

          <div className="spacer" />
          <h3>Register a volume</h3>
          <div className="grid three compact">
            <label className="field">
              <span className="field-label">Label</span>
              <input value={volumeLabel} maxLength={80} onChange={(event) => setVolumeLabel(event.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">Local directory</span>
              <input
                value={volumeRoot}
                placeholder="/Volumes/NSL/recordings"
                onChange={(event) => setVolumeRoot(event.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">Mode</span>
              <select value={volumeMode} onChange={(event) => setVolumeMode(event.target.value as "local" | "external")}>
                <option value="local">Local</option>
                <option value="external">External</option>
              </select>
            </label>
          </div>
          <div className="row">
            <button type="button" className="button" disabled={volumeBusy} onClick={() => void createVolume()}>
              {volumeBusy ? "Registering…" : "Register volume"}
            </button>
          </div>
          {volumeError ? <p className="form-error">{volumeError}</p> : null}
        </section>
      </div>

      <section className="card">
        <header className="card-header">
          <h2>Recording settings</h2>
          <p className="hint">
            Defaults for new sessions. Container and codec are negotiated by the browser (vp9, then vp8).
          </p>
        </header>

        <div className="grid three compact">
          <label className="field">
            <span className="field-label">Target repetitions</span>
            <input
              type="number"
              min={1}
              max={20}
              value={draft.targetRepetitions}
              onChange={(event) => setDraft({ ...draft, targetRepetitions: event.target.value })}
            />
          </label>
          <label className="field">
            <span className="field-label">Width (px)</span>
            <input
              type="number"
              min={320}
              max={3840}
              value={draft.width}
              onChange={(event) => setDraft({ ...draft, width: event.target.value })}
            />
          </label>
          <label className="field">
            <span className="field-label">Height (px)</span>
            <input
              type="number"
              min={240}
              max={2160}
              value={draft.height}
              onChange={(event) => setDraft({ ...draft, height: event.target.value })}
            />
          </label>
          <label className="field">
            <span className="field-label">Frame rate</span>
            <input
              type="number"
              min={1}
              max={60}
              value={draft.fps}
              onChange={(event) => setDraft({ ...draft, fps: event.target.value })}
            />
          </label>
          <label className="field">
            <span className="field-label">Video bitrate (bit/s)</span>
            <input
              type="number"
              min={100000}
              max={20000000}
              step={100000}
              value={draft.bitrate}
              onChange={(event) => setDraft({ ...draft, bitrate: event.target.value })}
            />
          </label>
          <label className="field">
            <span className="field-label">Retention (days, informational)</span>
            <input
              type="number"
              min={1}
              max={3650}
              value={draft.retentionDays}
              onChange={(event) => setDraft({ ...draft, retentionDays: event.target.value })}
            />
          </label>
        </div>

        <div className="row wrap gap align-center">
          <Toggle
            checked={draft.autoProvisional}
            onChange={(next) => setDraft({ ...draft, autoProvisional: next })}
            label="Create provisional sample boundaries automatically"
            hint="Automatic boundaries always require review."
          />
          <button type="button" className="button primary" disabled={settingsBusy} onClick={() => void saveSettings()}>
            {settingsBusy ? "Saving…" : "Save settings"}
          </button>
          <button
            type="button"
            className="button"
            disabled={settingsBusy}
            onClick={() => setDraft(draftFromSettings(settings))}
          >
            Reset
          </button>
        </div>
        {settingsMessage ? <p className="form-success">{settingsMessage}</p> : null}
        {settingsError ? <p className="form-error">{settingsError}</p> : null}
      </section>
    </div>
  );
}

function VocabularyTable({ rows }: { rows: VocabularyPreview["rows"] }) {
  if (rows.length === 0) return <p className="hint">No rows.</p>;
  return (
    <div className="table-scroll">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">#</th>
            <th scope="col">Sign ID</th>
            <th scope="col">Nepali label</th>
            <th scope="col">English</th>
            <th scope="col">Type</th>
            <th scope="col">Reps</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.ordinal}-${row.signId}`}>
              <td>{row.ordinal}</td>
              <td className="mono">{row.signId}</td>
              <td lang="ne" className="nepali">
                {row.labelNe}
              </td>
              <td>{row.labelEn ?? "—"}</td>
              <td>{row.kind ?? "—"}</td>
              <td>{row.repetitions ?? "default"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
