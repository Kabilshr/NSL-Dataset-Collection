import { useEffect, useRef, useState } from "react";
import type { Health, Settings } from "@nsl/contracts";
import { cameraErrorMessage, listVideoDevices, openCamera, stopStream, type VideoDevice } from "../recording/browser";
import { LandmarkCanvas, LandmarkStatus, LandmarkToggle, useLandmarkGuide } from "./LandmarkControl";
import { QualityChecklist, useLightingCheck, useQualityMonitor } from "./QualityPanel";
import { INITIAL_START_GATE_MEMORY, evaluateStartGate, storageReadiness } from "./quality-gate";
import { Button } from "../components/ui/button";
import { Select } from "../components/ui/select";

export function CameraPrep({
  settings,
  health,
  onCancel,
  onReady,
}: {
  settings: Settings;
  /** Backend health; storage readiness is a hard prerequisite for Start. */
  health?: Health | null;
  onCancel: () => void;
  onReady: (stream: MediaStream) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const transferredRef = useRef(false);
  const [devices, setDevices] = useState<VideoDevice[]>([]);
  const [deviceId, setDeviceId] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [camerasChecked, setCamerasChecked] = useState(false);
  const [attached, setAttached] = useState(false);
  const [landmarksOn, setLandmarksOn] = useState(false);

  async function attach(device?: string) {
    setError(null);
    setOpening(true);
    try {
      const stream = await openCamera(settings.recordingProfile, device || undefined);
      if (streamRef.current) stopStream(streamRef.current);
      transferredRef.current = false;
      streamRef.current = stream;
      setAttached(true);
      // A physically disconnected camera must drop the hard readiness gate.
      stream.getVideoTracks()[0]?.addEventListener("ended", () => {
        if (streamRef.current !== stream) return;
        stopStream(stream);
        streamRef.current = null;
        if (videoRef.current) videoRef.current.srcObject = null;
        setAttached(false);
        setError("Camera disconnected. Reconnect it and try again.");
      }, { once: true });
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => undefined);
      }
      setDevices(await listVideoDevices());
      setDeviceId(device ?? stream.getVideoTracks()[0]?.getSettings().deviceId ?? "");
      setCamerasChecked(true);
    } catch (err) {
      setError(cameraErrorMessage(err));
      setAttached(false);
      setCamerasChecked(true);
    } finally {
      setOpening(false);
    }
  }

  useEffect(() => {
    void attach();
    return () => {
      // Once the stream is handed to the recording engine it belongs to the
      // session; only unmounts without a transfer may stop the tracks.
      if (!transferredRef.current) stopStream(streamRef.current);
      streamRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const stream = streamRef.current;
  const quality = useQualityMonitor(videoRef, Boolean(stream));
  const lighting = useLightingCheck(videoRef, Boolean(stream));
  const landmark = useLandmarkGuide(videoRef, landmarksOn && Boolean(stream));

  // Fold detector snapshots into a stable gate. Advisory warnings arrive every
  // ~2 s; brief framing/tracking loss must not make Start flicker. Only a
  // missing stream, an in-flight reopen or blocked storage disables it.
  const gateMemory = useRef(INITIAL_START_GATE_MEMORY);
  const storage = storageReadiness(health);
  const gate = evaluateStartGate(gateMemory.current, {
    hasStream: attached && Boolean(stream),
    opening,
    storage,
    qualityStatus: quality.status,
    warning: quality.warning,
    lastSampleAtMs: quality.metrics.lastSampleAtMs,
  });
  useEffect(() => {
    gateMemory.current = gate.memory;
  }, [gate.memory]);

  return (
    <div className="volunteer">
      <div className="volunteer-stage">
        <video ref={videoRef} className="mirrored" muted playsInline autoPlay aria-label="Camera check" />
        <LandmarkCanvas canvasRef={landmark.canvasRef} enabled={landmarksOn && Boolean(stream)} />
        <div className="volunteer-topbar">
          <div className="overlay-card overlay-label">
            <span className="overlay-ne" lang="ne">
              क्यामेरा जाँच
            </span>
            <span className="overlay-en">Camera check — you are not being recorded yet</span>
          </div>
        </div>
      </div>
      <div className="volunteer-side">
        <div id="camera-quality-checklist">
          <QualityChecklist
            snapshot={quality}
            videoRef={videoRef}
            lighting={lighting}
            advisory={gate.advisory}
            storage={storage}
          />
        </div>
        <LandmarkStatus status={landmark.status} reason={landmark.reason} enabled={landmarksOn} />
      </div>
      <div className="volunteer-controls" style={{ flexWrap: "wrap" }}>
        {devices.length > 1 ? (
          <Select
            aria-label="Camera"
            value={deviceId}
            onChange={(event) => void attach(event.target.value)}
            disabled={opening}
          >
            {devices.map((device) => (
              <option key={device.deviceId} value={device.deviceId}>
                {device.label || "Camera"}
              </option>
            ))}
          </Select>
        ) : null}
        <LandmarkToggle enabled={landmarksOn} onChange={setLandmarksOn} status={landmark.status} />
        <Button type="button"  onClick={onCancel} disabled={opening}>
          पछाडि / Back
        </Button>
        <Button
          type="button"
          variant="primary" size="lg"
          onClick={() => {
            if (!streamRef.current) return;
            transferredRef.current = true; // ownership moves to the recording engine
            onReady(streamRef.current);
          }}
          disabled={!gate.startEnabled}
          aria-describedby="camera-quality-checklist"
        >
          सुरु / Start
        </Button>
      </div>
      {error ? (
        <div className="center-screen" style={{ position: "absolute", inset: 0, zIndex: 20 }}>
          <div className="center-card card stack" role="alert">
            <h2 lang="en">Camera problem</h2>
            <p>{error}</p>
            <div className="row">
              <Button type="button" variant="primary" onClick={() => void attach(deviceId)}>
                पुनः प्रयास / Retry
              </Button>
              <Button type="button"  onClick={onCancel}>
                पछाडि / Back
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {camerasChecked && !error && !streamRef.current ? null : null}
    </div>
  );
}
