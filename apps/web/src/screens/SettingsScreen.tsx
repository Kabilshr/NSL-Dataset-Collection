import { useEffect, useState } from "react";
import type { Volume } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { formatBytes } from "../lib/format";
import { useApp } from "../state/AppProvider";
import { Button, buttonClass } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Checkbox } from "../components/ui/checkbox";
import { Select } from "../components/ui/select";
import { Table, TBody, TD, TH, THead, TR } from "../components/ui/table";
import { frontendBuild } from "../lib/build";

export function SettingsScreen() {
  const { api, settings, volumes, setSettings, notify, refreshVolumes } = useApp();
  const [reps, setReps] = useState(String(settings.targetRepetitions));
  const [contact, setContact] = useState(settings.contactEmail ?? "");
  const [profile, setProfile] = useState({
    width: String(settings.recordingProfile.width),
    height: String(settings.recordingProfile.height),
    fps: String(settings.recordingProfile.fps),
    bitrate: String(settings.recordingProfile.videoBitsPerSecond),
  });
  const [autoProvisional, setAutoProvisional] = useState(settings.autoProvisional);
  const [busy, setBusy] = useState(false);
  const [volumeLabel, setVolumeLabel] = useState("");
  const [volumePath, setVolumePath] = useState("");

  useEffect(() => {
    setReps(String(settings.targetRepetitions));
    setContact(settings.contactEmail ?? "");
    setProfile({
      width: String(settings.recordingProfile.width),
      height: String(settings.recordingProfile.height),
      fps: String(settings.recordingProfile.fps),
      bitrate: String(settings.recordingProfile.videoBitsPerSecond),
    });
    setAutoProvisional(settings.autoProvisional);
  }, [settings]);

  async function save() {
    setBusy(true);
    try {
      const next = await api.putSettings({
        ...settings,
        targetRepetitions: clampInt(reps, 1, 20, settings.targetRepetitions),
        contactEmail: contact.trim(),
        autoProvisional,
        recordingProfile: {
          ...settings.recordingProfile,
          width: clampInt(profile.width, 320, 3840, settings.recordingProfile.width),
          height: clampInt(profile.height, 240, 2160, settings.recordingProfile.height),
          fps: clampInt(profile.fps, 10, 60, settings.recordingProfile.fps),
          videoBitsPerSecond: clampInt(profile.bitrate, 500_000, 20_000_000, settings.recordingProfile.videoBitsPerSecond),
        },
      });
      setSettings(next);
      notify("Settings saved", "success");
    } catch (error) {
      notify(errorMessage(error), "error");
    } finally {
      setBusy(false);
    }
  }

  async function registerVolume() {
    if (!volumeLabel.trim() || !volumePath.trim()) return;
    try {
      await api.createVolume({ label: volumeLabel.trim(), rootPath: volumePath.trim(), mode: "external" });
      setVolumeLabel("");
      setVolumePath("");
      await refreshVolumes();
      notify("Volume registered", "success");
    } catch (error) {
      notify(errorMessage(error), "error");
    }
  }

  async function copyPath(path: string) {
    try {
      await navigator.clipboard.writeText(path);
      notify("Path copied", "success");
    } catch {
      notify("Could not copy path. Select it in Details and copy manually.", "error");
    }
  }

  return (
    <div className="stack">
      <div className="page-heading"><h1>Settings</h1></div>
      <div className="card">
        <h2 style={{ marginBottom: 12 }}>Recording</h2>
        <div className="row wrap" style={{ gap: 12 }}>
          <label className="field" style={{ marginBottom: 0 }}>
            <span className="field-label">Repetitions per label</span>
            <Input type="number" min={1} max={20} value={reps} onChange={(event) => setReps(event.target.value)} style={{ width: 80 }} />
          </label>
          <label className="field" style={{ marginBottom: 0 }}>
            <span className="field-label">Width</span>
            <Input type="number" value={profile.width} onChange={(event) => setProfile({ ...profile, width: event.target.value })} style={{ width: 90 }} />
          </label>
          <label className="field" style={{ marginBottom: 0 }}>
            <span className="field-label">Height</span>
            <Input type="number" value={profile.height} onChange={(event) => setProfile({ ...profile, height: event.target.value })} style={{ width: 90 }} />
          </label>
          <label className="field" style={{ marginBottom: 0 }}>
            <span className="field-label">FPS</span>
            <Input type="number" value={profile.fps} onChange={(event) => setProfile({ ...profile, fps: event.target.value })} style={{ width: 80 }} />
          </label>
          <label className="field" style={{ marginBottom: 0 }}>
            <span className="field-label">Bitrate (bit/s)</span>
            <Input type="number" value={profile.bitrate} onChange={(event) => setProfile({ ...profile, bitrate: event.target.value })} style={{ width: 120 }} />
          </label>
          <label className="row" style={{ gap: 6 }}>
            <Checkbox type="checkbox" checked={autoProvisional} onChange={(event) => setAutoProvisional(event.target.checked)} />
            Automatic boundary proposals
          </label>
        </div>
        <label className="field" style={{ marginTop: 12 }}>
          <span className="field-label">Research contact email (shown to volunteers)</span>
          <Input type="email" value={contact} onChange={(event) => setContact(event.target.value)} placeholder="leave empty to hide" />
        </label>
        <Button type="button" variant="primary" onClick={() => void save()} disabled={busy}>
          {busy ? "Saving…" : "Save settings"}
        </Button>
      </div>

      <div className="card">
        <h2 style={{ marginBottom: 12 }}>Storage volumes</h2>
        <Table>
          <THead>
            <TR>
              <TH>Label</TH>
              <TH>Details</TH>
              <TH>Free</TH>
              <TH>Status</TH>
              <TH aria-label="Actions" />
            </TR>
          </THead>
          <TBody>
            {volumes.map((volume: Volume) => (
              <TR key={volume.id}>
                <TD>{volume.label}</TD>
                <TD>
                  <details className="settings-path">
                    <summary>Path</summary>
                    <div className="row wrap">
                      <code className="mono">{volume.rootPath}</code>
                      <Button type="button" size="sm" onClick={() => void copyPath(volume.rootPath)}>Copy path</Button>
                    </div>
                  </details>
                </TD>
                <TD>{formatBytes(volume.freeBytes)}</TD>
                <TD>
                  {!volume.writable ? <span className="badge badge-bad">read-only</span> : volume.lowSpace ? <span className="badge badge-warn">low space</span> : <span className="badge badge-good">ok</span>}
                </TD>
                <TD>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() =>
                      void api
                        .checkVolume(volume.id)
                        .then(() => refreshVolumes())
                        .catch((error) => notify(errorMessage(error), "error"))
                    }
                  >
                    Check
                  </Button>
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
        <div className="row wrap" style={{ marginTop: 12 }}>
          <Input type="text" placeholder="Label" value={volumeLabel} onChange={(event) => setVolumeLabel(event.target.value)} aria-label="Volume label" />
          <Input type="text" placeholder="External directory path" value={volumePath} onChange={(event) => setVolumePath(event.target.value)} aria-label="External directory path" className="grow" />
          <Button type="button"  disabled={busy} onClick={() => void registerVolume()}>
            Register external volume
          </Button>
        </div>
        <p className="hint" style={{ marginTop: 8 }}>
          Session storage re-checks free space every 10 s while recording.
        </p>
      </div>

      <StorageCard />
    </div>
  );
}

function StorageCard() {
  const { health } = useApp();
  const frontend = frontendBuild();
  const backend = health?.commit || "unknown";
  const mismatch = backend !== "unknown" && frontend.commit !== backend;
  return (
    <section className="settings-advanced">
      <h2>Advanced</h2>
      {mismatch ? (
        <p className="hint" role="alert" data-testid="build-mismatch" style={{ color: "var(--warn)", marginTop: 6 }}>
          The browser is running frontend {frontend.commit} while the server is {backend}. Run <span className="mono">bun run start</span> from the checkout you are testing.
        </p>
      ) : null}
      <details>
        <summary>Build identity and diagnostics</summary>
        <div className="row wrap" style={{ gap: 24, marginTop: 8 }}>
          <span className="hint">FFmpeg: {health?.ffmpeg?.available ? health.ffmpeg.version?.split(" ").slice(0, 2).join(" ") : "missing"}</span>
          <span className="hint">Landmark worker: {health?.worker?.available ? "ready" : (health?.worker?.note ?? "not installed")}</span>
          <span className="hint">Data directory: {health?.dataDir}</span>
        </div>
        <div className="row wrap" style={{ gap: 24, marginTop: 6 }}>
          <span className="hint mono" data-testid="build-frontend">Frontend {frontend.commit}{frontend.builtAt ? ` · ${frontend.builtAt.replace("T", " ").slice(0, 16)}` : ""}</span>
          <span className="hint mono" data-testid="build-backend">Backend {backend}{health?.branch ? ` · ${health.branch}` : ""}</span>
          <span className="hint mono" data-testid="build-served-ui">Served UI {health?.web?.main || "unknown"}</span>
        </div>
      </details>
    </section>
  );
}

function clampInt(value: string, min: number, max: number, fallback: number): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}
