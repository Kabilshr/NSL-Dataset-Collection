import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionDetail, SessionLabel } from "@nsl/contracts";
import { api, errorMessage } from "../api/client";
import { isMimeSupported } from "../recording/browser";
import type { RecordingEngine } from "../recording/engine";
import type { RecordingSnapshot } from "../recording/types";
import { nextPosition } from "../lib/session-math";

export type VolunteerPhase =
  | "loading"
  | "missing"
  | "intro"
  | "camera"
  | "recording"
  | "finishing"
  | "summary"
  | "error";

export interface VolunteerController {
  phase: VolunteerPhase;
  error: string | null;
  session: SessionDetail | null;
  detail: SessionDetail | null;
  position: { labelIndex: number; repetitionIndex: number };
  currentLabel: SessionLabel | null;
  presentationLabel: SessionLabel | null;
  showPresentation: boolean;
  restCue: boolean;
  recordedMs: number;
  samplesRecorded: number;
  snapshot: RecordingSnapshot | null;
  stream: MediaStream | null;
  engineState: string;
  /** Call from CameraPrep once the user accepted the camera check. */
  beginRecording(stream: MediaStream): Promise<void>;
  /** Dismiss the focused sign presentation and record the event. */
  dismissPresentation(): void;
  /** Advance to the next repetition (Next button). */
  completeRepetition(): void;
  /** Reject the current attempt and retry the same sign/repetition. */
  tryAgain(): void;
  attemptNumber: number;
  lastAttemptRejected: boolean;
  togglePause(): Promise<void>;
  requestFinish(): void;
  confirmFinish(): Promise<void>;
  abortFinishConfirm(): void;
  finishRequested: boolean;
  finishing: boolean;
  retryUploads(): void;
  resetToCamera(): void;
}

export function useVolunteerSession(sessionId: string, onSummary: () => void): VolunteerController {
  const [phase, setPhase] = useState<VolunteerPhase>("loading");
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [position, setPosition] = useState({ labelIndex: 0, repetitionIndex: 0 });
  const [presentationLabel, setPresentationLabel] = useState<SessionLabel | null>(null);
  const [restCue, setRestCue] = useState(false);
  const [recordedMs, setRecordedMs] = useState(0);
  const [samplesRecorded, setSamplesRecorded] = useState(0);
  const [attemptNumber, setAttemptNumber] = useState(1);
  const [lastAttemptRejected, setLastAttemptRejected] = useState(false);
  const [snapshot, setSnapshot] = useState<RecordingSnapshot | null>(null);
  const [finishRequested, setFinishRequested] = useState(false);
  const [finishing, setFinishing] = useState(false);

  const engineRef = useRef<RecordingEngine | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const nextLockRef = useRef(false);
  const restTimerRef = useRef<number | null>(null);
  const presentedRef = useRef<Set<number>>(new Set());
  const summaryRef = useRef(onSummary);
  summaryRef.current = onSummary;

  const load = useCallback(async () => {
    setPhase("loading");
    setError(null);
    try {
      const detail = await api.getSession(sessionId);
      setDetail(detail);
      if (detail.state === "completed" || detail.state === "failed") {
        setPhase("summary");
        return;
      }
      setPhase("intro");
      // A page reload mid-session must continue numbering, not restart it.
      if (detail.state === "recording" || detail.state === "paused" || detail.state === "interrupted") {
        const timeline = await api.getTimeline(sessionId);
        engineOffsetsRef.current = {
          chunk: timeline.chunks.reduce((max, chunk) => Math.max(max, chunk.seq), 0),
          event: timeline.events.reduce((max, event) => Math.max(max, event.seq), 0),
        };
      }
    } catch (err) {
      setError(errorMessage(err));
      setPhase(detailExists(err) ? "error" : "missing");
    }
  }, [sessionId]);

  const engineOffsetsRef = useRef({ chunk: 0, event: 0 });

  useEffect(() => {
    void load();
    return () => {
      unsubscribeRef.current?.();
      engineRef.current?.dispose();
      stopStreamSafe(streamRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const labels = detail?.labels ?? [];
  const currentLabel = labels[position.labelIndex] ?? null;

  // Show the focused presentation whenever a new label becomes current.
  useEffect(() => {
    if (phase !== "recording" || !currentLabel) return;
    if (presentedRef.current.has(currentLabel.ordinal)) return;
    presentedRef.current.add(currentLabel.ordinal);
    setPresentationLabel(currentLabel);
    engineRef.current?.recordEvent("label_shown", { labelOrdinal: currentLabel.ordinal });
  }, [phase, currentLabel]);

  useEffect(() => {
    if (!engineRef.current || phase !== "recording") return;
    const unsubscribe = engineRef.current.subscribe((next) => {
      setSnapshot(next);
      setRecordedMs(next.recordedMs);
    });
    setSnapshot(engineRef.current.snapshot());
    return unsubscribe;
  }, [phase]);

  useEffect(() => {
    if (phase !== "recording") return () => undefined;
    const timer = window.setInterval(() => {
      setRecordedMs(engineRef.current?.snapshot().recordedMs ?? 0);
    }, 250);
    return () => window.clearInterval(timer);
  }, [phase]);

  const beginRecording = useCallback(
    async (stream: MediaStream) => {
      // startSession is idempotent and is the only endpoint that re-issues the
      // ingest token after a reload; getSession deliberately omits it.
      const detail = await api.startSession(sessionId);
      setDetail(detail);
      if (!detail.ingestToken) {
        throw new Error("The service did not issue a recording token for this session.");
      }
      const mime = await import("../recording/mime").then((m) => m.negotiateMimeType(isMimeSupported));
      if (!mime) {
        stopStreamSafe(stream);
        setError("This browser cannot record WebM (vp9/vp8). Use Chrome, Edge or Firefox on this computer.");
        setPhase("error");
        return;
      }
      const { createRecorderFactory } = await import("../recording/browser");
      const engine = new (
        await import("../recording/engine")
      ).RecordingEngine({
        sessionId,
        mimeType: mime.mimeType,
        container: mime.container,
        timesliceMs: 1000,
        initialChunkSeq: engineOffsetsRef.current.chunk,
        initialEventSeq: engineOffsetsRef.current.event,
        recorderFactory: createRecorderFactory(stream, detail.profile?.videoBitsPerSecond ?? 2_500_000),
        transport: {
          uploadChunk: (input) => api.uploadChunk(sessionId, input, detail.ingestToken),
          postEvent: (_id, event) => api.recordEvent(sessionId, event, detail.ingestToken),
        },
      });
      engineRef.current = engine;
      unsubscribeRef.current?.();
      unsubscribeRef.current = engine.subscribe(setSnapshot);
      streamRef.current = stream;
      await api.startSession(sessionId);
      engine.start();
      presentedRef.current = new Set();
      const pos = nextPosition(detail);
      setPosition({ labelIndex: pos.labelIndex, repetitionIndex: pos.repetitionIndex });
      setSamplesRecorded(detail.labels?.reduce((sum, l) => sum + Math.max(0, l.completedRepetitions ?? 0), 0) ?? 0);
      setPhase("recording");
    },
    [sessionId],
  );

  const dismissPresentation = useCallback(() => {
    const label = presentationLabel;
    setPresentationLabel(null);
    if (label) engineRef.current?.recordEvent("label_dismissed", { labelOrdinal: label.ordinal });
  }, [presentationLabel]);

  const tryAgain = useCallback(() => {
    const engine = engineRef.current;
    if (!engine || nextLockRef.current) return;
    if (engine.snapshot().state !== "recording") return;
    const label = labels[position.labelIndex];
    if (!label) return;
    // Durable rejection marker: no sample is created, the counter does not
    // advance, and post-processing is told this interval is not training data.
    engine.recordEvent("error", {
      labelOrdinal: label.ordinal,
      repetitionIndex: position.repetitionIndex + 1,
      payload: {
        reason: "volunteer_retry",
        attempt: attemptNumber,
        targetRepetitions: Math.max(1, label.repetitions),
      },
    });
    setAttemptNumber((n) => n + 1);
    setLastAttemptRejected(true);
  }, [attemptNumber, labels, position.labelIndex, position.repetitionIndex]);

  const completeRepetition = useCallback(() => {
    const engine = engineRef.current;
    if (!engine || nextLockRef.current) return;
    if (engine.snapshot().state !== "recording") return;
    const label = labels[position.labelIndex];
    if (!label) return;
    nextLockRef.current = true;
    const target = Math.max(1, label.repetitions);
    engine.recordEvent("next", {
      labelOrdinal: label.ordinal,
      repetitionIndex: position.repetitionIndex + 1,
    });
    engine.recordEvent("repetition_done", {
      labelOrdinal: label.ordinal,
      repetitionIndex: position.repetitionIndex + 1,
      payload: { repetitions: target, attempt: attemptNumber }, 
    });
    setSamplesRecorded((count) => count + 1);
    setLastAttemptRejected(false);
    setAttemptNumber(1);
    const nextRep = position.repetitionIndex + 1;
    const advance = nextRep >= target;
    restTimerRef.current = window.setTimeout(() => {
      setRestCue(false);
      setPosition((previous) => {
        const current = labels[previous.labelIndex];
        if (!current) return previous;
        const currentTarget = Math.max(1, current.repetitions);
        const rep = previous.repetitionIndex + 1;
        if (rep < currentTarget) return { labelIndex: previous.labelIndex, repetitionIndex: rep };
        return { labelIndex: previous.labelIndex + 1, repetitionIndex: 0 };
      });
      nextLockRef.current = false;
    }, advance ? 400 : 1200);
    setRestCue(true);
  }, [labels, position.labelIndex, position.repetitionIndex]);

  const pauseQueue = useRef<Promise<void>>(Promise.resolve());

  // Pause/resume commands are serialized. The engine's snapshot is read only
  // after the previous command settles, so a quick "pause then resume" can no
  // longer issue the same request twice and leave the session stuck.
  const togglePause = useCallback(async () => {
    const run = async () => {
      const engine = engineRef.current;
      if (!engine) return;
      const state = engine.snapshot().state;
      try {
        if (state === "paused") {
          await api.resumeSession(sessionId);
          engine.resume();
          setDetail((current) => (current ? { ...current, state: "recording" } : current));
        } else if (state === "recording" || state === "backpressured") {
          await api.pauseSession(sessionId);
          engine.pause();
          setDetail((current) => (current ? { ...current, state: "paused" } : current));
        }
      } catch (err) {
        // A concurrent command already reached the target state: resync the
        // engine instead of surfacing a spurious conflict.
        const current = await api.getSession(sessionId).catch(() => null);
        if (current?.state === "paused") engine.pause();
        else if (current?.state === "recording") engine.resume();
        else setError(errorMessage(err));
        if (current) setDetail(current);
      }
    };
    pauseQueue.current = pauseQueue.current.then(run, run);
    await pauseQueue.current;
  }, [sessionId]);

  const requestFinish = useCallback(() => setFinishRequested(true), []);
  const abortFinishConfirm = useCallback(() => setFinishRequested(false), []);

  const confirmFinish = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || finishing) return;
    setFinishRequested(false);
    setFinishing(true);
    setPhase("finishing");
    try {
      await engine.finish();
      await api.finishSession(sessionId);
      const final = await api.getSession(sessionId);
      setDetail(final);
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      engine.dispose();
      engineRef.current = null;
      stopStreamSafe(streamRef.current);
      streamRef.current = null;
      setPhase("summary");
      summaryRef.current();
    } catch (err) {
      setError(errorMessage(err));
      // Stay in finishing; the volunteer can retry once uploads recover.
      setPhase("recording");
    } finally {
      setFinishing(false);
    }
  }, [finishing, sessionId]);

  const retryUploads = useCallback(() => engineRef.current?.retryUploads(), []);

  const resetToCamera = useCallback(() => {
    // Back to the camera check (e.g. a device error occurred before recording).
    setPhase("camera");
  }, []);

  const controller: VolunteerController = useMemo(() => {
    const engineState = snapshot?.state ?? "idle";
    return {
      phase,
      error,
      session: detail,
      detail,
      position,
      currentLabel,
      presentationLabel,
      tryAgain,
      attemptNumber,
      lastAttemptRejected,
      showPresentation: presentationLabel !== null,
      restCue,
      recordedMs,
      samplesRecorded,
      snapshot,
      stream: streamRef.current,
      engineState,
      beginRecording,
      dismissPresentation,
      completeRepetition,
      togglePause,
      requestFinish,
      confirmFinish,
      abortFinishConfirm,
      finishRequested,
      finishing,
      retryUploads,
      resetToCamera,
    };
  }, [
    phase, error, detail, position, currentLabel, presentationLabel, restCue, recordedMs,
    samplesRecorded, snapshot, beginRecording, dismissPresentation, completeRepetition,
    togglePause, requestFinish, confirmFinish, abortFinishConfirm, finishRequested, finishing,
    retryUploads, resetToCamera, tryAgain, attemptNumber, lastAttemptRejected,
  ]);

  return controller;
}

function stopStreamSafe(stream: MediaStream | null): void {
  stream?.getTracks().forEach((track) => track.stop());
}

function detailExists(error: unknown): boolean {
  return String((error as { code?: string })?.code ?? "") !== "not_found";
}

