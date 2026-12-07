import { useEffect, useRef, useState } from "react";
import type { SessionDetail, SessionLabel } from "@nsl/contracts";
import { formatBytes, formatDuration } from "../lib/format";
import { estimateRemainingMs, progressPercent, sessionPlan } from "../lib/session-math";
import type { QualitySnapshot } from "./QualityPanel";
import { QualityPanel, useQualityMonitor } from "./QualityPanel";
import type { VolunteerController } from "./useVolunteerSession";

export function RecordingView({ controller }: { controller: VolunteerController }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const nextButtonRef = useRef<HTMLButtonElement | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const attached = useRef<MediaStream | null>(null);

  const { detail, position, currentLabel, presentationLabel, restCue, recordedMs, samplesRecorded, snapshot, stream, engineState } =
    controller;
  const liveStream = stream ?? null;
  const quality = useQualityMonitor(videoRef, Boolean(liveStream));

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

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) return;
      const key = event.key.toLowerCase();
      if (presentationLabel) {
        if (key === "enter" || key === "n") {
          event.preventDefault();
          controller.dismissPresentation();
        }
        return;
      }
      if (key === "n") {
        event.preventDefault();
        controller.completeRepetition();
      } else if (key === "p" || key === " ") {
        event.preventDefault();
        void controller.togglePause();
      } else if (key === "e") {
        event.preventDefault();
        setConfirmOpen(true);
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

        <div className="volunteer-topbar">
          <div className="overlay-card overlay-label" aria-live="polite">
            {currentLabel ? (
              <>
                <span className="overlay-ne" lang="ne">
                  {currentLabel.labelNe}
                </span>
                <span className="overlay-en">
                  {currentLabel.labelEn || currentLabel.signId} · दोहोरो {position.repetitionIndex + 1}/{target}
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
          <QualityPanel snapshot={quality as QualitySnapshot} />
          {snapshot ? (
            <div className="quality-card">
              <span>
                अपलोड {snapshot.uploadedChunks} · कतार {snapshot.queueDepth}/{snapshot.maxQueueChunks} ·{" "}
                {formatBytes(snapshot.queueBytes)}
              </span>
            </div>
          ) : null}
        </div>

        {degraded ? (
          <div className="banner banner-error" style={{ position: "absolute", bottom: 0, left: 0, right: 0, borderRadius: 0 }}>
            <span>
              {engineState === "error"
                ? (snapshot?.lastError?.message ?? "Recording stopped because an upload failed.")
                : "अपलोड ढिलो — रेकर्डिङ स्वतः फेरि सुरु हुन्छ / Upload backlog full — recording resumes automatically."}
            </span>
            {engineState === "error" ? (
              <button type="button" className="button small" onClick={controller.retryUploads}>
                पुनः प्रयास / Retry
              </button>
            ) : null}
          </div>
        ) : null}

        {restCue && !presentationLabel ? (
          <div className="rest-cue" role="status" lang="ne">
            आराम / Relax
          </div>
        ) : null}

        {presentationLabel ? (
          <div className="presentation-backdrop">
            <div className="presentation">
              <p className="presentation-kicker">
                संकेत {presentationLabel.ordinal}/{labels.length} · Sign {presentationLabel.ordinal}/
                {labels.length}
              </p>
              <p className="presentation-ne" lang="ne">
                {presentationLabel.labelNe}
              </p>
              <p className="presentation-en">{presentationLabel.labelEn || presentationLabel.signId}</p>
              <button
                type="button"
                data-presentation-continue
                className="button primary large"
                onClick={controller.dismissPresentation}
              >
                तयार / Continue
              </button>
              <p className="hint" lang="en">
                The camera keeps recording behind this screen.
              </p>
            </div>
          </div>
        ) : null}

        {confirmOpen ? (
          <div className="presentation-backdrop">
            <div className="presentation">
              <p className="presentation-ne" style={{ fontSize: 28 }} lang="en">
                End the session early?
              </p>
              <p className="presentation-en" lang="ne">
                रेकर्डिङ रोकिनेछ र अपलोडहरू सुरक्षित गरिनेछन्।
              </p>
              <div className="row">
                <button
                  type="button"
                  className="button danger"
                  onClick={() => {
                    setConfirmOpen(false);
                    void controller.confirmFinish();
                  }}
                  disabled={controller.finishing}
                >
                  समाप्त / End session
                </button>
                <button
                  type="button"
                  className="button primary"
                  onClick={() => setConfirmOpen(false)}
                >
                  जारी / Keep recording
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <div className="volunteer-controls">
        <button
          ref={nextButtonRef}
          type="button"
          className="button primary next"
          onClick={controller.completeRepetition}
          disabled={!currentLabel || !recording || Boolean(presentationLabel) || controller.finishing}
        >
          अर्को / Next <kbd>N</kbd>
        </button>
        <button
          type="button"
          className="button small"
          onClick={() => void controller.togglePause()}
          disabled={controller.finishing || (!recording && !paused)}
        >
          {pauseLabel} <kbd>P</kbd>
        </button>
        <button
          type="button"
          className="button small danger"
          onClick={() => setConfirmOpen(true)}
          disabled={controller.finishing}
        >
          समाप्त / End <kbd>E</kbd>
        </button>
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
        <button type="button" className="button primary" onClick={onDone}>
          बन्द / Close
        </button>
      </div>
    </div>
  );
}

