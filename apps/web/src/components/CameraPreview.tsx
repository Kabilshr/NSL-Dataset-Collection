import { useCallback, useEffect, useRef, useState } from "react";
import type { RecordingProfile } from "@nsl/contracts";
import {
  cameraErrorMessage,
  listVideoDevices,
  openCamera,
  stopStream,
  type VideoDevice,
} from "../recording/browser";
import { Banner } from "./Banner";

export interface CameraPreviewProps {
  profile: RecordingProfile;
  deviceId: string;
  onDeviceChange(deviceId: string): void;
}

/**
 * Local preview only: the stream is never uploaded. Starting the preview is
 * the explicit permission gesture that also reveals device labels.
 */
export function CameraPreview({ profile, deviceId, onDeviceChange }: CameraPreviewProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [devices, setDevices] = useState<VideoDevice[]>([]);
  const [active, setActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [trackInfo, setTrackInfo] = useState<string | null>(null);
  const [deviceError, setDeviceError] = useState<string | null>(null);

  const refreshDevices = useCallback(async () => {
    try {
      const next = await listVideoDevices();
      setDevices(next);
      setDeviceError(null);
    } catch (caught) {
      setDeviceError(cameraErrorMessage(caught));
    }
  }, []);

  useEffect(() => {
    void refreshDevices();
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices) return () => stopStream(streamRef.current);
    const onChange = () => {
      void refreshDevices();
    };
    mediaDevices.addEventListener("devicechange", onChange);
    return () => {
      mediaDevices.removeEventListener("devicechange", onChange);
      stopStream(streamRef.current);
      streamRef.current = null;
    };
  }, [refreshDevices]);

  const stop = useCallback(() => {
    stopStream(streamRef.current);
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setActive(false);
    setTrackInfo(null);
  }, []);

  async function start() {
    setBusy(true);
    setError(null);
    stop();
    try {
      const stream = await openCamera(profile, deviceId || undefined);
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => undefined);
      }
      const track = stream.getVideoTracks()[0];
      const settings = track?.getSettings();
      setTrackInfo(
        settings
          ? `${settings.width ?? "?"}×${settings.height ?? "?"} @ ${Math.round(settings.frameRate ?? 0)} fps`
          : null,
      );
      setActive(true);
      await refreshDevices();
    } catch (caught) {
      setError(cameraErrorMessage(caught));
      setActive(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="camera-preview">
      <div className="camera-frame">
        <video ref={videoRef} muted playsInline className="camera-video" aria-label="Local camera preview" />
        {!active ? <div className="camera-placeholder">Camera preview is off</div> : null}
        {active ? <span className="recording-dot" aria-hidden="true" /> : null}
      </div>

      <div className="row wrap gap">
        <label className="field grow">
          <span className="field-label">Camera</span>
          <select
            value={deviceId}
            onChange={(event) => onDeviceChange(event.target.value)}
            disabled={active || busy}
          >
            <option value="">Default camera</option>
            {devices.map((device) => (
              <option key={device.deviceId} value={device.deviceId}>
                {device.label}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="button primary" onClick={() => void start()} disabled={busy || active}>
          {busy ? "Starting…" : "Start preview"}
        </button>
        <button type="button" className="button" onClick={stop} disabled={!active}>
          Stop preview
        </button>
      </div>

      <p className="hint">
        Preview is local only, audio is never requested, and text labels (sign IDs) are rendered in UTF-8.
        {trackInfo ? ` Live track: ${trackInfo}.` : ""}
      </p>

      {devices.length === 0 && !deviceError ? (
        <p className="hint">No camera is listed yet. Grant permission with “Start preview”.</p>
      ) : null}
      {deviceError ? <Banner tone="warn" title="Camera list unavailable">{deviceError}</Banner> : null}
      {error ? (
        <Banner tone="error" title="Camera error">
          {error}
        </Banner>
      ) : null}
    </div>
  );
}
