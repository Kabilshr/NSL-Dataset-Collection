import { useEffect, useRef, useState } from "react";
import type { SessionDetail, SessionLabel } from "@nsl/contracts";
import { formatBytes, formatDuration } from "../lib/format";
import { estimateRemainingMs, progressPercent, sessionPlan } from "../lib/session-math";
import { LandmarkCanvas, LandmarkStatus, LandmarkToggle, useLandmarkGuide } from "./LandmarkControl";
import { QualityWarningLine, useQualityMonitor } from "./QualityPanel";
import type { VolunteerController } from "./useVolunteerSession";
import { Button } from "../components/ui/button";
import { Select } from "../components/ui/select";

export function RecordingView({ controller }: { controller: VolunteerController }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const nextButtonRef = useRef<HTMLButtonElement | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [landmarksOn, setLandmarksOn] = useState(false);
  const attached = useRef<MediaStream | null>(null);

  const { detail, position, currentLabel, presentationLabel, restCue, recordedMs, samplesRecorded, snapshot, stream, engineState, error } =
    controller;
  const liveStream = stream ?? null;
  const quality = useQualityMonitor(videoRef, Boolean(liveStream));
  const landmark = useLandmarkGuide(videoRef, landmarksOn && Boolean(liveStream));

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !liveStream || attached.current === liveStream) return;
    video.srcObject = liveStream;
    void video.play().catch(() => undefined);
    attached.current = liveStream;
  }, [liveStream]);

  useEffect(() => {
    if (!presentationLabel) {
      nextButtonRef.current?.focus();
      return;
    }
    const focusable = document.querySelector<HTMLButtonElement>("[data-presentation-continue]");
    focusable?.focus();
  }, [presentationLabel]);

  const labels = detail?.labels ?? [];
  const plan = sessionPlan(detail);
  const optimisticPlan = { totalRepetitions: plan.totalRepetitions, completedRepetitions: samplesRecorded };
  const remainingMs = estimateRemainingMs(optimisticPlan, recordedMs);
  const progress = progressPercent(optimisticPlan);
  const target = currentLabel ? Math.max(1, currentLabel.repetitions) : 0;
  const recording = engineState === "recording";
  const paused = engineState === "paused";
  const degraded = engineState === "error" || engineState === "backpressured";
  const engineError =
    engineState === "error" ? (snapshot?.lastError?.message ?? "Recording stopped because of an error.") : null;
  const controllerError = error && error !== engineError ? error : null;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
      const key = event.key.toLowerCase();
      // Space/Enter on a focused button must use the native button action only;
      // otherwise the global shortcut would also fire (e.g. toggling the
      // landmark guide while advancing a repetition).
      const control = target?.closest?.("button, a, [role='button']");
      if (control && (key === " " || key === "enter")) return;
      if (presentationLabel) {
        if (key === " " || key === "enter") {
          event.preventDefault();
          controller.dismissPresentation();
        }
        return;
      }
      if (key === " ") {
        event.preventDefault();
        controller.completeRepetition();
      } else if (key === "b") {
        event.preventDefault();
        controller.tryAgain();
      } else if (key === "v" || key === "p") {
        event.preventDefault();
        void controller.togglePause();
      } else if (key === "e") {
        event.preventDefault();
        setConfirmOpen(true);
      } else if (key === "d") {
        // Operator diagnostics; harmless during recording, never a control.
        setDiagnosticsOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [controller, presentationLabel]);

  const pauseLabel = paused ? "जारी / Resume" : "रोक्नुहोस् / Pause";

  return (
    <div className="volunteer">
      <div className="volunteer-stage">
        <video ref={videoRef} className="mirrored" muted playsInline autoPlay aria-label="Recording camera" />
        <LandmarkCanvas canvasRef={landmark.canvasRef} enabled={landmarksOn && Boolean(liveStream)} />

        {currentLabel && !presentationLabel ? (
          <div className="rep-banner" role="status">
            <span className="rep-instruction" lang="ne">
              {controller.lastAttemptRejected
                ? "अघिल्लो प्रयास अस्वीकृत — फेरि उही संकेत गर्नुहोस्"
                : position.repetitionIndex === 0
                  ? "पहिलो पटक संकेत गर्नुहोस्"
                  : "फेरि उही संकेत गर्नुहोस्"}
            </span>
            <span className="rep-word" lang="ne">{currentLabel.labelNe}</span>
            <span className="quality-en">{currentLabel.labelEn || currentLabel.signId}</span>
            <span className="rep-count">
              {position.repetitionIndex + 1} / {target}
            </span>
            {controller.lastAttemptRejected ? (
              <span className="rep-rejected" lang="ne">अघिल्लो प्रयास सुरक्षित राखियो, तालिममा प्रयोग हुँदैन</span>
            ) : null}
          </div>
        ) : null}

        <div className="volunteer-topbar">
          <div className="overlay-card overlay-label" aria-live="polite">
            {currentLabel ? (
              <>
                <span className="overlay-ne" lang="ne">
                  {currentLabel.labelNe}
                </span>
                <span className="overlay-en">
                  {currentLabel.labelEn || currentLabel.signId} · {position.repetitionIndex + 1} / {target}
                </span>
              </>
            ) : (
              <span className="overlay-ne" lang="ne">
                सम्पन्न — समाप्त गर्नुहोस्
              </span>
            )}

          </div>
          <div className="overlay-card overlay-meta">
            <span className="rec-dot">{paused ? "रोकिएको · Paused" : "रेकर्डिङ · Recording"}</span>
            <span>
              <strong>{progress}%</strong> · {samplesRecorded}/{optimisticPlan.totalRepetitions} ·{" "}
              {formatDuration(recordedMs)}
            </span>
            <span>बाँकी ≈ {formatDuration(remainingMs)}</span>
          </div>
        </div>

        <div className="volunteer-side">
          <QualityWarningLine snapshot={quality} />
          <LandmarkStatus status={landmark.status} reason={landmark.reason} enabled={landmarksOn} />
        </div>

        {degraded ? (
          <div className="banner banner-error" style={{ position: "absolute", bottom: 0, left: 0, right: 0, borderRadius: 0 }}>
            <span>
              {engineState === "error"
                ? (engineError ?? "Recording stopped because an upload failed.")
                : "अपलोड ढिलो — रेकर्डिङ स्वतः फेरि सुरु हुन्छ / Upload backlog full — recording resumes automatically."}
            </span>
            {engineState === "error" ? (
              <Button type="button" size="sm" onClick={controller.retryUploads}>
                पुनः प्रयास / Retry
              </Button>
            ) : null}
          </div>
        ) : null}



        {presentationLabel ? (
          <div className="presentation-backdrop">
            <div className="presentation" role="dialog" aria-modal="true" aria-label="Sign presentation">
              <p className="presentation-kicker">
                संकेत {presentationLabel.ordinal}/{labels.length} · Sign {presentationLabel.ordinal}/
                {labels.length}
              </p>
              <p className="presentation-ne" lang="ne">
                {presentationLabel.labelNe}
              </p>
              <p className="presentation-en">{presentationLabel.labelEn || presentationLabel.signId}</p>
              <Button
                type="button"
                data-presentation-continue
                variant="primary" size="lg"
                onClick={controller.dismissPresentation}
              >
                तयार / Continue
              </Button>
              <p className="hint" lang="en">
                The camera keeps recording behind this screen.
              </p>
            </div>
          </div>
        ) : null}

        {confirmOpen ? (
          <div className="presentation-backdrop">
            <div className="presentation" role="dialog" aria-modal="true" aria-label="End session confirmation">
              <p className="presentation-ne" style={{ fontSize: 28 }} lang="en">
                End the session early?
              </p>
              <p className="presentation-en" lang="ne">
                रेकर्डिङ रोकिनेछ र अपलोडहरू सुरक्षित गरिनेछन्।
              </p>
              <div className="row">
                <Button
                  type="button"
                  variant="danger"
                  onClick={() => {
                    setConfirmOpen(false);
                    void controller.confirmFinish();
                  }}
                  disabled={controller.finishing}
                >
                  समाप्त / End session
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  autoFocus
                  onClick={() => setConfirmOpen(false)}
                >
                  जारी / Keep recording
                </Button>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      {controllerError ? (
        <div className="banner banner-error" role="alert" style={{ borderRadius: 0, margin: 0 }}>
          <span>{controllerError}</span>
        </div>
      ) : null}

      {diagnosticsOpen && snapshot ? (
        <div className="diagnostics" role="dialog" aria-label="Operator diagnostics">
          <div className="row space-between">
            <h3>Operator diagnostics</h3>
            <Button type="button" size="sm" onClick={() => setDiagnosticsOpen(false)}>
              Close (D)
            </Button>
          </div>
          <table>
            <tbody>
              <tr><th>Engine state</th><td>{snapshot.state}</td></tr>
              <tr><th>Segment / chunk seq</th><td>{snapshot.segmentIndex} / {snapshot.seq}</td></tr>
              <tr><th>Queue</th><td>{snapshot.queueDepth}/{snapshot.maxQueueChunks} chunks · {formatBytes(snapshot.queueBytes)} of {formatBytes(snapshot.maxQueueBytes)}</td></tr>
              <tr><th>Held overflow</th><td>{formatBytes(snapshot.pendingBytes)}</td></tr>
              <tr><th>Uploaded</th><td>{snapshot.uploadedChunks} chunks · {formatBytes(snapshot.uploadedBytes)}</td></tr>
              <tr><th>Events queued</th><td>{snapshot.eventsQueued}</td></tr>
              <tr><th>Upload retry</th><td>{snapshot.retry ? `${snapshot.retry.attempt}/${snapshot.retry.maxAttempts}` : "—"}</td></tr>
              <tr><th>Recorded</th><td>{formatDuration(snapshot.recordedMs)}</td></tr>
              <tr><th>Quality</th><td>{quality.status}{quality.metrics.lastSampleAtMs ? ` · last sample ${new Date(quality.metrics.lastSampleAtMs).toLocaleTimeString()}` : ""}</td></tr>
              <tr><th>Landmark guide</th><td>{landmarksOn ? `${landmark.status} · ${landmark.frames} frames` : "off"}</td></tr>
              <tr><th>Errors</th><td>{snapshot.errors.length === 0 ? "none" : snapshot.errors.slice(-3).map((e) => `${e.code}: ${e.message}`).join(" | ")}</td></tr>
            </tbody>
          </table>
          <p className="hint">Authentication: token held in memory only; never displayed. Press D to close.</p>
        </div>
      ) : null}

      <div className="volunteer-controls" style={{ flexWrap: "wrap" }}>
        <Button
          ref={nextButtonRef}
          type="button"
          variant="primary" className="next"
          onClick={controller.completeRepetition}
          disabled={!currentLabel || !recording || Boolean(presentationLabel) || controller.finishing}
          aria-keyshortcuts="Space"
        >
          अर्को / Next <kbd>Space</kbd>
        </Button>
        <Button
          type="button"
          onClick={controller.tryAgain}
          disabled={!currentLabel || !recording || Boolean(presentationLabel) || controller.finishing}
          title="B"
          aria-keyshortcuts="B"
        >
          फेरि प्रयास / Try Again <kbd>B</kbd>
        </Button>
        <Button
          type="button"
          size="sm"
          onClick={() => void controller.togglePause()}
          disabled={controller.finishing || (!recording && !paused)}
          aria-keyshortcuts="V"
        >
          {pauseLabel} <kbd>V</kbd>
        </Button>
        <LandmarkToggle enabled={landmarksOn} onChange={setLandmarksOn} status={landmark.status} />
        <Button
          type="button"
          size="sm" variant="danger"
          onClick={() => setConfirmOpen(true)}
          disabled={controller.finishing}
          aria-keyshortcuts="E"
        >
          समाप्त / End <kbd>E</kbd>
        </Button>
      </div>
    </div>
  );
}

export function VolunteerSummary({ detail, onDone }: { detail: SessionDetail | null; onDone: () => void }) {
  const plan = sessionPlan(detail);
  const attention = plan.totalRepetitions - plan.completedRepetitions;
  return (
    <div className="center-screen">
      <div className="center-card card stack">
        <h1>धन्यवाद! / Thank you</h1>
        <p className="intro-en" lang="ne">
          सत्र समाप्त भयो। रेकर्डिङ सुरक्षित भयो।
        </p>
        <div className="completion-stats">
          <div>
            <dt className="stat-label">संकेत / Signs</dt>
            <dd className="stat-value">{plan.labels.length}</dd>
          </div>
          <div>
            <dt className="stat-label">दोहोर्याएको / Recorded</dt>
            <dd className="stat-value">{plan.completedRepetitions}</dd>
          </div>
          <div>
            <dt className="stat-label">ध्यान चाहिने / Needs attention</dt>
            <dd className="stat-value" style={{ color: attention > 0 ? "var(--warn)" : "var(--good)" }}>
              {attention}
            </dd>
          </div>
        </div>
        <p className="hint" lang="en">
          Recordings are saved durably and processed after the session. The research team reviews every sample before
          it is approved.
        </p>
        <Button type="button" variant="primary" onClick={onDone}>
          अर्को सहभागी / Next volunteer
        </Button>
      </div>
    </div>
  );
}
