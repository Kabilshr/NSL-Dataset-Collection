import { useEffect, useRef, useState } from "react";
import type { SessionDetail } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { Banner } from "../components/Banner";
import { StatusBadge } from "../components/StatusBadge";
import { formatBytes, formatDuration } from "../lib/format";
import {
  cameraErrorMessage,
  createRecorderFactory,
  isMimeSupported,
  openCamera,
  stopStream,
} from "../recording/browser";
import { RecordingEngine } from "../recording/engine";
import { negotiateMimeType } from "../recording/mime";
import type { RecordingSnapshot } from "../recording/types";
import { useApp } from "../state/AppProvider";

interface Position {
  labelIndex: number;
  repetitionIndex: number;
}

function firstPosition(session: SessionDetail): Position {
  const labels = session.labels ?? [];
  for (let index = 0; index < labels.length; index += 1) {
    const label = labels[index];
    if (!label) continue;
    const completed = Math.max(0, label.completedRepetitions ?? 0);
    if (completed < Math.max(1, label.repetitions)) {
      return { labelIndex: index, repetitionIndex: completed };
    }
  }
  return { labelIndex: labels.length, repetitionIndex: 0 };
}

export function SessionScreen() {
  const {
    api,
    settings,
    health,
    volumes,
    participants,
    selectedParticipantId,
    selectedImportId,
    selectedVolumeId,
    deviceId,
    setView,
    notify,
    setRecordingActive,
    setReviewSessionId,
    refreshStats,
    refreshHealth,
  } = useApp();

  const engineRef = useRef<RecordingEngine | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const draftRef = useRef<SessionDetail | null>(null);
  const [session, setSession] = useState<SessionDetail | null>(null);
  const [snapshot, setSnapshot] = useState<RecordingSnapshot | null>(null);
  const [position, setPosition] = useState<Position>({ labelIndex: 0, repetitionIndex: 0 });
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const [trackInfo, setTrackInfo] = useState<string | null>(null);
  const [mimeInfo, setMimeInfo] = useState<string | null>(null);
  const [, setTick] = useState(0);

  const participant = participants.find((candidate) => candidate.id === selectedParticipantId) ?? null;
  const consent = participant?.activeConsent && !participant.activeConsent.revokedAtMs ? participant.activeConsent : null;
  const selectedVolume = volumes.find((volume) => volume.id === selectedVolumeId) ?? null;
  const volumeReady = !selectedVolume || (selectedVolume.writable && !selectedVolume.lowSpace);
  const storageReady = Boolean(
    health && health.ok && health.storage && health.storage.writable && !health.storage.lowSpace && volumeReady,
  );
  const labels = session?.labels ?? [];
  const currentLabel = labels[position.labelIndex] ?? null;
  const allComplete = labels.length > 0 && position.labelIndex >= labels.length;
  const live = engineRef.current;
  const elapsed = live ? live.snapshot().recordedMs : snapshot?.recordedMs ?? 0;
  const engineState = snapshot?.state ?? "idle";
  const sessionBusy = engineState === "recording" || engineState === "paused" || engineState === "backpressured" || engineState === "finishing";
  const engineTone: "neutral" | "good" | "warn" | "bad" | "info" =
    engineState === "recording"
      ? "good"
      : engineState === "paused"
        ? "warn"
        : engineState === "backpressured" || engineState === "error"
          ? "bad"
          : engineState === "finishing"
            ? "info"
            : "neutral";

  useEffect(() => {
    return () => {
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      engineRef.current?.dispose();
      engineRef.current = null;
      stopStream(streamRef.current);
      streamRef.current = null;
      setRecordingActive(false);
    };
  }, [setRecordingActive]);

  useEffect(() => {
    if (!sessionBusy) return;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [sessionBusy]);

  useEffect(() => {
    if (!sessionBusy) return;
    const timer = window.setInterval(() => setTick((value) => value + 1), 250);
    return () => window.clearInterval(timer);
  }, [sessionBusy]);

  function advancePosition() {
    setPosition((previous) => {
      const current = labels[previous.labelIndex];
      if (!current) return previous;
      const target = Math.max(1, current.repetitions);
      let repetition = previous.repetitionIndex + 1;
      let labelIndex = previous.labelIndex;
      if (repetition >= target) {
        labelIndex += 1;
        repetition = 0;
      }
      return { labelIndex, repetitionIndex: repetition };
    });
  }

  function emitLabelEvent(type: "next" | "repeat" | "skip") {
    const engine = engineRef.current;
    if (!engine || !session) return;
    const label = labels[position.labelIndex];
    if (!label) {
      notify("All repetitions are complete. Finish the session.", "info");
      return;
    }
    const current = engine.snapshot();
    if (current.state !== "recording") {
      notify("Recording is not active; resume or wait for uploads before marking a sample.", "error");
      return;
    }
    engine.recordEvent(type, {
      labelOrdinal: label.ordinal,
      repetitionIndex: position.repetitionIndex + 1,
    });
    if (type !== "repeat") advancePosition();
  }

  async function handleStart() {
    if (starting) return;
    setStartError(null);
    setServerError(null);
    setFinishError(null);

    if (!participant) {
      setStartError("Select or create a participant in Setup.");
      return;
    }
    if (!consent || !consent.scopeTraining) {
      setStartError("An active consent with training scope is required before capture.");
      return;
    }
    if (!selectedImportId) {
      setStartError("Import and select an ordered vocabulary before recording.");
      return;
    }
    if (!storageReady) {
      setStartError("Recording storage is not ready. Check the active volume and free space.");
      return;
    }
    if (typeof MediaRecorder === "undefined") {
      setStartError("This browser does not expose MediaRecorder.");
      return;
    }

    setStarting(true);
    setRecordingActive(true);
    try {
      const mime = negotiateMimeType(isMimeSupported);
      if (!mime) {
        throw new Error(
          "This browser does not support WebM recording (vp9/vp8). The mp4 path is unverified and is not enabled.",
        );
      }

      const stream = await openCamera(settings.recordingProfile, deviceId || undefined);
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => undefined);
      }
      const trackSettings = stream.getVideoTracks()[0]?.getSettings();
      setTrackInfo(
        trackSettings
          ? `${trackSettings.width ?? "?"}×${trackSettings.height ?? "?"} @ ${Math.round(trackSettings.frameRate ?? 0)} fps`
          : null,
      );
      setMimeInfo(mime.mimeType);
      const actualProfile = {
        ...settings.recordingProfile,
        ...(trackSettings?.width ? { width: trackSettings.width } : {}),
        ...(trackSettings?.height ? { height: trackSettings.height } : {}),
        ...(trackSettings?.frameRate ? { fps: Math.round(trackSettings.frameRate) } : {}),
        container: mime.container,
        mimeType: mime.mimeType,
      };

      let detail = draftRef.current;
      if (!detail) {
        detail = await api.createSession({
          participantId: participant.id,
          vocabularyImportId: selectedImportId,
          ...(selectedVolumeId ? { volumeId: selectedVolumeId } : {}),
          targetRepetitions: settings.targetRepetitions,
          profile: actualProfile,
        });
        draftRef.current = detail;
      }

      const started = await api.startSession(detail.id);
      draftRef.current = started;
      setSession(started);
      setPosition(firstPosition(started));

      const engine = new RecordingEngine({
        sessionId: started.id,
        mimeType: mime.mimeType,
        container: mime.container,
        timesliceMs: 1000,
        recorderFactory: createRecorderFactory(stream, settings.recordingProfile.videoBitsPerSecond),
        transport: {
          uploadChunk: (input) => api.uploadChunk(started.id, input, started.ingestToken),
          postEvent: (_sessionId, event) => api.recordEvent(started.id, event, started.ingestToken),
        },
      });
      engineRef.current = engine;
      unsubscribeRef.current = engine.subscribe((next) => setSnapshot(next));
      engine.start();
      setSnapshot(engine.snapshot());
      setRecordingActive(true);
      notify("Recording started. Labels advance only via your Next/Repeat/Skip events.", "success");
    } catch (error) {
      const name =
        typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
      const cameraFailure =
        typeof name === "string" &&
        [
          "NotAllowedError",
          "SecurityError",
          "NotFoundError",
          "DevicesNotFoundError",
          "NotReadableError",
          "TrackStartError",
          "OverconstrainedError",
          "AbortError",
        ].includes(name);
      setStartError(cameraFailure ? cameraErrorMessage(error) : errorMessage(error));
      setRecordingActive(false);
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      engineRef.current?.dispose();
      engineRef.current = null;
      stopStream(streamRef.current);
      streamRef.current = null;
      if (videoRef.current) videoRef.current.srcObject = null;
      setSnapshot(null);
    } finally {
      setStarting(false);
    }
  }

  async function handlePause() {
    const engine = engineRef.current;
    if (!engine || !session) return;
    const state = engine.snapshot().state;
    if (state !== "recording" && state !== "backpressured") return;
    setServerError(null);
    try {
      await api.pauseSession(session.id);
      engine.pause();
    } catch (error) {
      setServerError(`Could not pause on the server: ${errorMessage(error)}`);
    }
  }

  async function handleResume() {
    const engine = engineRef.current;
    if (!engine || !session) return;
    if (engine.snapshot().state !== "paused") return;
    setServerError(null);
    try {
      await api.resumeSession(session.id);
      engine.resume();
    } catch (error) {
      setServerError(`Could not resume on the server: ${errorMessage(error)}`);
    }
  }

  async function handleFinish() {
    const engine = engineRef.current;
    if (!engine || !session || finishing) return;
    if (!window.confirm("Finish this session? Recording stops and queued chunks must finish uploading before the server finalizes.")) {
      return;
    }
    setFinishing(true);
    setFinishError(null);
    setServerError(null);
    try {
      await engine.finish();
      await api.finishSession(session.id);
      const finishedId = session.id;

      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      engine.dispose();
      engineRef.current = null;
      stopStream(streamRef.current);
      streamRef.current = null;
      if (videoRef.current) videoRef.current.srcObject = null;

      setRecordingActive(false);
      setTrackInfo(null);
      setMimeInfo(null);
      setSession(null);
      setSnapshot(null);
      setPosition({ labelIndex: 0, repetitionIndex: 0 });
      draftRef.current = null;
      setReviewSessionId(finishedId);
      await Promise.all([refreshStats(), refreshHealth()]);
      notify("Session finalized. It appears in Review once processing has produced samples.", "success");
      setView("review");
    } catch (error) {
      setFinishError(errorMessage(error));
    } finally {
      setFinishing(false);
    }
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (!session || !engineRef.current) return;
      const state = engineRef.current.snapshot().state;
      switch (event.key.toLowerCase()) {
        case "n":
          if (state === "recording" && !finishing) {
            event.preventDefault();
            emitLabelEvent("next");
          }
          break;
        case "r":
          if (state === "recording" && !finishing) {
            event.preventDefault();
            emitLabelEvent("repeat");
          }
          break;
        case "s":
          if (state === "recording" && !finishing) {
            event.preventDefault();
            emitLabelEvent("skip");
          }
          break;
        case "p":
          if (!finishing) {
            event.preventDefault();
            if (state === "paused") void handleResume();
            else if (state === "recording" || state === "backpressured") void handlePause();
          }
          break;
        case " ":
          if (!finishing) {
            event.preventDefault();
            if (state === "paused") void handleResume();
            else if (state === "recording" || state === "backpressured") void handlePause();
          }
          break;
        case "f":
          if (!finishing) {
            event.preventDefault();
            void handleFinish();
          }
          break;
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  if (!session) {
    return (
      <div className="stack">
        <header className="page-header">
          <div>
            <h1>Session</h1>
            <p className="hint">
              One continuous capture, event-based boundaries. Each repetition becomes a separate sample.
            </p>
          </div>
          <button type="button" className="button" onClick={() => setView("setup")}>
            Go to Setup
          </button>
        </header>

        {!participant ? (
          <Banner tone="warn" title="No participant selected">
            Select or create a participant in Setup before starting.
          </Banner>
        ) : null}
        {participant && (!consent || !consent.scopeTraining) ? (
          <Banner tone="error" title="Training consent required">
            Participant {participant.code} has no active consent covering training. Record consent in Setup.
          </Banner>
        ) : null}
        {!selectedImportId ? (
          <Banner tone="warn" title="No vocabulary selected">
            Import an ordered CSV/XLSX and select it in Setup.
          </Banner>
        ) : null}
        {!storageReady ? (
          <Banner tone="error" title="Storage not ready">
            The active volume is unhealthy, read-only, or below the free-space threshold.
            {selectedVolume ? ` Selected volume: ${selectedVolume.label} (${selectedVolume.writable ? "writable" : "read-only"}${selectedVolume.lowSpace ? ", low space" : ""}).` : ""}
          </Banner>
        ) : null}
        {startError ? (
          <Banner tone="error" title="Cannot start recording">
            {startError}
          </Banner>
        ) : null}

        <section className="card">
          <header className="card-header">
            <h2>Start a recording</h2>
            <p className="hint">
              No audio. Chunks stream to the local service with SHA-256 and durable acknowledgement; nothing is
              kept as a whole-session blob.
            </p>
          </header>

          <dl className="facts">
            <div>
              <dt>Participant</dt>
              <dd>{participant ? `${participant.code} (${participant.id})` : "—"}</dd>
            </div>
            <div>
              <dt>Vocabulary</dt>
              <dd>{selectedImportId || "—"}</dd>
            </div>
            <div>
              <dt>Volume</dt>
              <dd>{selectedVolumeId || "default"}</dd>
            </div>
            <div>
              <dt>Profile</dt>
              <dd>
                {settings.recordingProfile.width}×{settings.recordingProfile.height} @{" "}
                {settings.recordingProfile.fps} fps · {Math.round(settings.recordingProfile.videoBitsPerSecond / 1000)} kbps
              </dd>
            </div>
            <div>
              <dt>Free space</dt>
              <dd>{formatBytes(selectedVolume?.freeBytes ?? health?.storage?.freeBytes)}</dd>
            </div>
            <div>
              <dt>Target repetitions</dt>
              <dd>{settings.targetRepetitions} per label</dd>
            </div>
          </dl>

          <div className="row">
            <button type="button" className="button primary large" onClick={() => void handleStart()} disabled={starting}>
              {starting ? "Starting camera and session…" : "Start recording"}
            </button>
          </div>
        </section>
      </div>
    );
  }

  const repetitionTarget = currentLabel ? Math.max(1, currentLabel.repetitions) : 0;

  return (
    <div className="stack session-screen">
      <header className="page-header">
        <div>
          <h1>Recording</h1>
          <p className="hint">
            Session {session.id} · participant {session.participantCode ?? participant?.code ?? session.participantId}
          </p>
        </div>
        <div className="row gap align-center">
          <StatusBadge label={engineState.toUpperCase()} tone={engineTone} />
          <span className="timer" aria-label="Recorded duration">
            {formatDuration(elapsed)}
          </span>
        </div>
      </header>

      {snapshot?.backpressure ? (
        <Banner tone="error" title="Upload backpressure — recording is paused">
          The bounded queue is full ({snapshot.queueDepth}/{snapshot.maxQueueChunks} chunks,{" "}
          {formatBytes(snapshot.queueBytes)} of {formatBytes(snapshot.maxQueueBytes)}). No fragment has been
          dropped: one fragment is held and the current segment was stopped. Recording resumes automatically when
          uploads catch up. Keep this window open; use Finish only after the queue drains.
        </Banner>
      ) : null}

      {snapshot?.state === "error" ? (
        <Banner
          tone="error"
          title="Recording stopped: delivery failure"
          action={
            <button type="button" className="button small" onClick={() => engineRef.current?.retryUploads()}>
              Retry uploads
            </button>
          }
        >
          {snapshot.lastError?.message ?? "An upload or recorder error stopped recording."} The failing chunk stays
          at the head of the queue; later chunks are never sent ahead of it.
        </Banner>
      ) : null}

      {finishError ? (
        <Banner tone="error" title="Finish did not complete">
          {finishError} Retry failed uploads first if shown above, then press Finish again.
        </Banner>
      ) : null}

      {serverError ? (
        <Banner tone="error" title="Server state mismatch">
          {serverError}
        </Banner>
      ) : null}

      <div className="grid session-grid">
        <section className="card session-main">
          <div className="camera-frame session-frame">
            <video ref={videoRef} muted playsInline className="camera-video" aria-label="Recording camera preview" />
            <span className={`recording-dot ${engineState === "recording" ? "live" : ""}`} aria-hidden="true" />
            <span className="segment-label">Segment {snapshot?.segmentIndex ?? 0}</span>
          </div>
          <p className="hint">
            {trackInfo ? `Live track ${trackInfo}` : "Live track pending"} · {mimeInfo ?? "codec pending"} · audio
            disabled · preview is local only
          </p>

          <div className="label-panel" aria-live="polite">
            {currentLabel ? (
              <>
                <div className="row wrap gap align-center">
                  <StatusBadge label={`Label ${currentLabel.ordinal} of ${labels.length}`} tone="info" />
                  <StatusBadge label={`Rep ${position.repetitionIndex + 1} of ${repetitionTarget}`} tone="warn" />
                  {currentLabel.kind ? <StatusBadge label={currentLabel.kind} tone="neutral" /> : null}
                </div>
                <p className="label-ne" lang="ne">
                  {currentLabel.labelNe}
                </p>
                <p className="label-en">
                  {currentLabel.labelEn ?? "—"} · <span className="mono">{currentLabel.signId}</span>
                </p>
              </>
            ) : (
              <>
                <h2>{allComplete ? "All repetitions complete" : "No labels in this session"}</h2>
                <p className="hint">
                  {allComplete
                    ? "Finish the session to let the server create provisional samples. Review every automatic boundary."
                    : "The vocabulary snapshot is empty; finish and check the import."}
                </p>
              </>
            )}
          </div>

          <div className="controls" role="group" aria-label="Recording controls">
            <button
              type="button"
              className="button primary"
              onClick={() => emitLabelEvent("next")}
              disabled={!currentLabel || finishing || engineState !== "recording"}
              title="N"
            >
              Next <kbd>N</kbd>
            </button>
            <button
              type="button"
              className="button"
              onClick={() => emitLabelEvent("repeat")}
              disabled={!currentLabel || finishing || engineState !== "recording"}
              title="R"
            >
              Repeat <kbd>R</kbd>
            </button>
            <button
              type="button"
              className="button"
              onClick={() => emitLabelEvent("skip")}
              disabled={!currentLabel || finishing || engineState !== "recording"}
              title="S"
            >
              Skip <kbd>S</kbd>
            </button>
            {engineState === "paused" ? (
              <button
                type="button"
                className="button warn"
                onClick={() => void handleResume()}
                disabled={finishing}
                title="P or Space"
              >
                Resume <kbd>P</kbd>
              </button>
            ) : (
              <button
                type="button"
                className="button"
                onClick={() => void handlePause()}
                disabled={finishing || (engineState !== "recording" && engineState !== "backpressured")}
                title="P or Space"
              >
                Pause <kbd>P</kbd>
              </button>
            )}
            <button
              type="button"
              className="button danger"
              onClick={() => void handleFinish()}
              disabled={finishing}
              title="F"
            >
              {finishing ? "Finishing…" : "Finish"} <kbd>F</kbd>
            </button>
          </div>

          <p className="hint">
            Next/Repeat/Skip record weak anchors, not exact cuts. Spacebar toggles pause; keyboard shortcuts are
            ignored while typing in a field.
          </p>
        </section>

        <aside className="stack">
          <section className="card">
            <header className="card-header">
              <h2>Upload queue</h2>
              <p className="hint">Bounded FIFO: 8 chunks / 16 MiB. One upload at a time, order preserved.</p>
            </header>
            <div className="queue-meter">
              <div className="row space-between">
                <span>
                  Queue {snapshot?.queueDepth ?? 0}/{snapshot?.maxQueueChunks ?? 8} chunks
                </span>
                <span>{formatBytes(snapshot?.queueBytes ?? 0)}</span>
              </div>
              <div
                className="progress"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={snapshot?.maxQueueBytes ?? 1}
                aria-valuenow={snapshot?.queueBytes ?? 0}
                aria-label="Upload queue bytes"
              >
                <span
                  style={{
                    width: `${Math.min(100, ((snapshot?.queueBytes ?? 0) / Math.max(1, snapshot?.maxQueueBytes ?? 1)) * 100)}%`,
                  }}
                />
              </div>
              <dl className="facts">
                <div>
                  <dt>In flight</dt>
                  <dd>{snapshot?.inFlight ? "Yes" : "No"}</dd>
                </div>
                <div>
                  <dt>Overflow held</dt>
                  <dd>{formatBytes(snapshot?.pendingBytes ?? 0)}</dd>
                </div>
                <div>
                  <dt>Uploaded</dt>
                  <dd>
                    {snapshot?.uploadedChunks ?? 0} chunks · {formatBytes(snapshot?.uploadedBytes ?? 0)}
                  </dd>
                </div>
                <div>
                  <dt>Events queued</dt>
                  <dd>{snapshot?.eventsQueued ?? 0}</dd>
                </div>
                <div>
                  <dt>Retry</dt>
                  <dd>
                    {snapshot?.retry ? `${snapshot.retry.attempt}/${snapshot.retry.maxAttempts}` : "—"}
                  </dd>
                </div>
              </dl>
            </div>
          </section>

          <section className="card">
            <header className="card-header">
              <h2>Ordered labels</h2>
              <p className="hint">Snapshot for this session. UTF-8 Nepali labels.</p>
            </header>
            <ol className="label-list">
              {labels.map((label, index) => {
                const target = Math.max(1, label.repetitions);
                const completed =
                  index < position.labelIndex
                    ? target
                    : index === position.labelIndex
                      ? Math.max(label.completedRepetitions ?? 0, position.repetitionIndex)
                      : Math.max(0, label.completedRepetitions ?? 0);
                const isCurrent = index === position.labelIndex && currentLabel !== null;
                return (
                  <li key={`${label.ordinal}-${label.signId}`} className={isCurrent ? "current" : ""}>
                    <div className="row space-between gap">
                      <span className="mono">{label.ordinal.toString().padStart(2, "0")}</span>
                      <span lang="ne" className="nepali grow">
                        {label.labelNe}
                      </span>
                      <span className="hint">
                        {completed}/{target}
                      </span>
                    </div>
                    <div className="hint mono">{label.signId}</div>
                  </li>
                );
              })}
            </ol>
          </section>

          {snapshot && snapshot.errors.length > 0 ? (
            <section className="card">
              <header className="card-header">
                <h2>Errors</h2>
                <p className="hint">Newest last. Shown until the page is reloaded.</p>
              </header>
              <ul className="issue-list">
                {snapshot.errors.slice(-5).map((error, index) => (
                  <li key={`${error.code}-${error.at}-${index}`}>
                    <strong>{error.code}</strong> {error.message}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </aside>
      </div>
    </div>
  );
}
