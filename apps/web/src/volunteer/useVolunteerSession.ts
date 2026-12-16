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
  /** True when durable prior recording data blocks starting a new recorder. */
  startBlocked: boolean;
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

export function priorRecordingBlockReason(priorChunkCount: number, priorEventCount = 0): string | null {
  const chunks = Number.isFinite(priorChunkCount) && priorChunkCount > 0 ? Math.floor(priorChunkCount) : 0;
  const events = Number.isFinite(priorEventCount) && priorEventCount > 0 ? Math.floor(priorEventCount) : 0;
  if (chunks <= 0 && events <= 0) return null;
  if (chunks > 0) {
    return (
      `This session already has ${chunks} saved recording ${chunks === 1 ? "chunk" : "chunks"}. ` +
      "Starting a new camera recording would append a second video container and break the recording timeline. " +
      "Existing data is preserved; finish or recover this session from Recordings, then start a new session to record again."
    );
  }
  return (
    `This session already has ${events} saved recording ${events === 1 ? "event" : "events"} from an earlier recorder with no saved media. ` +
    "Starting a new camera recording would reuse capture time from zero and mix incompatible event timebases. " +
    "Existing data is preserved; finish or recover this session from Recordings, then start a new session to record again."
  );
}

class RecordingStartError extends Error {}

export function controllerErrorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return errorMessage(error);
}

export function sessionStartBlockReason(
  sessionState: SessionDetail["state"] | string,
  priorChunkCount: number,
  priorEventCount = 0,
): string | null {
  const prior = priorRecordingBlockReason(priorChunkCount, priorEventCount);
  if (prior) return prior;
  if (sessionState === "paused") {
    return (
      "This session is paused and cannot be resumed with a new recorder without losing continuity. " +
      "Finish or recover the existing session from Recordings, then start a new session to record again."
    );
  }
  if (sessionState === "finalizing") {
    return (
      "This session is already finalizing. Wait for finalization to finish or recover it from Recordings " +
      "before starting another recording."
    );
  }
  return null;
}

export interface FinalizationState {
  serverFinished: boolean;
}

export interface FinalizationClient {
  finishSession(sessionId: string): Promise<unknown>;
  getSession(sessionId: string): Promise<SessionDetail>;
}

/** Completes engine drain and server finish at most once across retries. */
export async function finalizeRecordingSession(
  sessionId: string,
  finishEngine: () => Promise<void>,
  client: FinalizationClient,
  state: FinalizationState,
): Promise<SessionDetail> {
  await finishEngine();
  if (!state.serverFinished) {
    const current = await client.getSession(sessionId).catch(() => null);
    if (current && (current.state === "finalizing" || current.state === "completed")) {
      state.serverFinished = true;
    } else {
      await client.finishSession(sessionId);
      state.serverFinished = true;
    }
  }
  return client.getSession(sessionId);
}

export interface PauseTransitionEngine {
  snapshot(): { state: string; lastError?: { message?: string } | null };
  pause(): void;
  resume(): void;
}

export interface PauseTransitionClient {
  pauseSession(sessionId: string): Promise<unknown>;
  resumeSession(sessionId: string): Promise<unknown>;
  getSession(sessionId: string): Promise<SessionDetail>;
}

export type PauseTarget = "paused" | "recording";

export interface PauseTransitionOutcome {
  nextState: SessionDetail["state"] | null;
  detail: SessionDetail | null;
  error: unknown | null;
}

function stateAsPauseState(state: string): PauseTarget | null {
  if (state === "paused") return "paused";
  if (state === "recording" || state === "backpressured") return "recording";
  return null;
}

function nextPauseTarget(state: string): PauseTarget | null {
  const current = stateAsPauseState(state);
  if (!current) return null;
  return current === "paused" ? "recording" : "paused";
}

/** Captures the explicit target for a click, accounting for a still-pending request. */
export function requestedPauseTarget(state: string, pendingTarget: PauseTarget | null): PauseTarget | null {
  const current = pendingTarget ?? stateAsPauseState(state);
  if (!current) return null;
  return current === "paused" ? "recording" : "paused";
}

/**
 * Transitions the MediaRecorder immediately so pause/resume event wall and
 * media clocks match the actual recording transition, then persists to the
 * server and reconciles only if the request failed. The explicit requested
 * target is never recomputed from a previous reconciliation.
 */
export async function togglePauseTransition(
  sessionId: string,
  engine: PauseTransitionEngine,
  client: PauseTransitionClient,
  requestedTarget?: PauseTarget,
): Promise<PauseTransitionOutcome> {
  const target = requestedTarget ?? nextPauseTarget(engine.snapshot().state);
  if (!target) return { nextState: null, detail: null, error: null };
  if (engine.snapshot().state === target) {
    return { nextState: target, detail: null, error: null };
  }
  if (target === "recording") engine.resume();
  else engine.pause();
  const after = engine.snapshot();
  const transitioned =
    after.state === target || (target === "recording" && after.state === "backpressured");
  if (after.state === "error" || !transitioned) {
    return {
      nextState: null,
      detail: null,
      error: {
        code: "recorder",
        message:
          after.lastError?.message ??
          `Recording engine could not complete the local transition to ${target}; the server state was not changed.`,
      },
    };
  }
  try {
    if (target === "recording") await client.resumeSession(sessionId);
    else await client.pauseSession(sessionId);
    return { nextState: target, detail: null, error: null };
  } catch (err) {
    const current = await client.getSession(sessionId).catch(() => null);
    if (current?.state === "paused") engine.pause();
    else if (current?.state === "recording") engine.resume();
    const targetReached = current?.state === target;
    const nextState = targetReached
      ? target
      : current?.state === "paused" || current?.state === "recording"
        ? current.state
        : null;
    return { nextState, detail: current, error: targetReached ? null : err };
  }
}

export interface PauseQueueOptions {
  sessionId: string;
  getEngine: () => PauseTransitionEngine | null;
  client: PauseTransitionClient;
  currentGeneration: () => number;
  onOutcome: (outcome: PauseTransitionOutcome) => void;
}

/** Serializes explicit click targets and drops stale session continuations. */
export class PauseQueue {
  private chain: Promise<void> = Promise.resolve();
  private requested: PauseTarget | null = null;
  private clickSeq = 0;

  constructor(private readonly options: PauseQueueOptions) {}

  reset(): void {
    this.clickSeq += 1;
    this.chain = Promise.resolve();
    this.requested = null;
  }

  enqueueClick(): Promise<void> {
    const engine = this.options.getEngine();
    const generation = this.options.currentGeneration();
    if (!engine) return Promise.resolve();
    const currentState = engine.snapshot().state;
    if (currentState !== "recording" && currentState !== "paused" && currentState !== "backpressured") {
      return Promise.resolve();
    }
    const target = requestedPauseTarget(currentState, this.requested);
    if (!target) return Promise.resolve();
    this.requested = target;
    const clickId = ++this.clickSeq;
    const run = async () => {
      if (this.options.currentGeneration() !== generation) return;
      const outcome = await togglePauseTransition(this.options.sessionId, engine, this.options.client, target);
      if (this.options.currentGeneration() !== generation) return;
      // A completed earlier click must not overwrite the captured target of a
      // later pending click.
      if (clickId === this.clickSeq) {
        if (outcome.nextState === "paused" || outcome.nextState === "recording") {
          this.requested = outcome.nextState;
        } else if (outcome.nextState === null) {
          this.requested = null;
        }
      }
      this.options.onOutcome(outcome);
    };
    const next = this.chain.then(run, run);
    this.chain = next;
    return next;
  }
}

export interface GuardedFinalizationHooks {
  onFinished(detail: SessionDetail): void;
  onError(error: unknown): void;
  onFinally?(): void;
}

export interface GuardedFinalizationResult {
  stale: boolean;
  ok: boolean;
  error?: unknown;
}

export async function finalizeSessionGuarded(
  sessionId: string,
  finishEngine: () => Promise<void>,
  client: FinalizationClient,
  state: FinalizationState,
  isCurrent: () => boolean,
  hooks: GuardedFinalizationHooks,
): Promise<GuardedFinalizationResult> {
  try {
    const detail = await finalizeRecordingSession(sessionId, finishEngine, client, state);
    if (!isCurrent()) return { stale: true, ok: false };
    hooks.onFinished(detail);
    hooks.onFinally?.();
    return { stale: false, ok: true };
  } catch (error) {
    if (!isCurrent()) return { stale: true, ok: false, error };
    hooks.onError(error);
    hooks.onFinally?.();
    return { stale: false, ok: false, error };
  }
}

export async function retryAndFinalizeGuarded<
  EngineT extends { retryUploads(): Promise<void>; snapshot(): { state: string } },
>(
  generation: number,
  currentGeneration: () => number,
  engine: EngineT,
  finalize: (engine: EngineT) => Promise<void>,
): Promise<{ stale: boolean; finalized: boolean }> {
  if (currentGeneration() !== generation) return { stale: true, finalized: false };
  await engine.retryUploads();
  if (currentGeneration() !== generation) return { stale: true, finalized: false };
  if (engine.snapshot().state === "finished") {
    await finalize(engine);
    return { stale: false, finalized: true };
  }
  return { stale: false, finalized: false };
}

export interface RecordingTimelineSummary {
  maxChunkSeq: number;
  maxEventSeq: number;
  priorChunks: number;
  priorEvents: number;
}

export function summarizeRecordingTimeline(timeline: {
  chunks: ReadonlyArray<{ seq: number }>;
  events: ReadonlyArray<{ seq: number }>;
}): RecordingTimelineSummary {
  return {
    maxChunkSeq: timeline.chunks.reduce((max, chunk) => Math.max(max, chunk.seq), 0),
    maxEventSeq: timeline.events.reduce((max, event) => Math.max(max, event.seq), 0),
    priorChunks: timeline.chunks.length,
    priorEvents: timeline.events.length,
  };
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
  const [startBlocked, setStartBlocked] = useState(false);

  const engineRef = useRef<RecordingEngine | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const streamGenerationRef = useRef<number | null>(null);
  const nextLockRef = useRef(false);
  const restTimerRef = useRef<number | null>(null);
  const presentedRef = useRef<Set<number>>(new Set());
  const priorChunksRef = useRef(0);
  const priorEventsRef = useRef(0);
  const engineOffsetsRef = useRef({ chunk: 0, event: 0 });
  const sessionStateRef = useRef<string>("");
  const sessionGenerationRef = useRef(0);
  const pauseQueueRef = useRef<PauseQueue | null>(null);
  const finalizeRef = useRef<Promise<void> | null>(null);
  const serverFinalizationRef = useRef<FinalizationState>({ serverFinished: false });
  const summaryRef = useRef(onSummary);
  summaryRef.current = onSummary;

  const load = useCallback(async () => {
    const token = ++sessionGenerationRef.current;
    setPhase("loading");
    setError(null);
    setStartBlocked(false);
    setFinishing(false);
    setFinishRequested(false);
    setSnapshot(null);
    setRecordedMs(0);
    priorChunksRef.current = 0;
    priorEventsRef.current = 0;
    engineOffsetsRef.current = { chunk: 0, event: 0 };
    sessionStateRef.current = "";
    finalizeRef.current = null;
    serverFinalizationRef.current = { serverFinished: false };
    pauseQueueRef.current = new PauseQueue({
      sessionId,
      getEngine: () => engineRef.current,
      client: api,
      currentGeneration: () => sessionGenerationRef.current,
      onOutcome: (outcome) => {
        if (outcome.detail) setDetail(outcome.detail);
        else if (outcome.nextState) {
          setDetail((current) => (current ? { ...current, state: outcome.nextState! } : current));
        }
        if (outcome.error) setError(controllerErrorMessage(outcome.error));
        else if (outcome.nextState === "paused" || outcome.nextState === "recording") setError(null);
      },
    });
    try {
      const detail = await api.getSession(sessionId);
      if (token !== sessionGenerationRef.current) return;
      if (detail.state === "completed" || detail.state === "failed") {
        setDetail(detail);
        setPhase("summary");
        return;
      }
      let priorChunks = 0;
      let priorEvents = 0;
      // A page reload mid-session must not append a fresh MediaRecorder
      // container/event timebase to durable data from the previous recorder.
      if (detail.state === "recording" || detail.state === "paused" || detail.state === "interrupted") {
        const timeline = await api.getTimeline(sessionId);
        if (token !== sessionGenerationRef.current) return;
        const summary = summarizeRecordingTimeline(timeline);
        engineOffsetsRef.current = { chunk: summary.maxChunkSeq, event: summary.maxEventSeq };
        priorChunksRef.current = summary.priorChunks;
        priorEventsRef.current = summary.priorEvents;
        priorChunks = summary.priorChunks;
        priorEvents = summary.priorEvents;
      }
      const blocked = sessionStartBlockReason(detail.state, priorChunks, priorEvents);
      sessionStateRef.current = detail.state;
      setDetail(detail);
      setError(blocked);
      setStartBlocked(blocked !== null);
      setPhase("intro");
    } catch (err) {
      if (token !== sessionGenerationRef.current) return;
      setError(controllerErrorMessage(err));
      setPhase(detailExists(err) ? "error" : "missing");
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
    return () => {
      sessionGenerationRef.current += 1;
      finalizeRef.current = null;
      pauseQueueRef.current?.reset();
      pauseQueueRef.current = null;
      serverFinalizationRef.current = { serverFinished: false };
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
      engineRef.current?.dispose();
      engineRef.current = null;
      stopStreamSafe(streamRef.current);
      streamRef.current = null;
      streamGenerationRef.current = null;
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
      const generation = sessionGenerationRef.current;
      const isCurrent = () => sessionGenerationRef.current === generation;
      let engine: RecordingEngine | null = null;
      try {
        const priorChunks = priorChunksRef.current || (engineOffsetsRef.current.chunk > 0 ? 1 : 0);
        const priorEvents = priorEventsRef.current || (engineOffsetsRef.current.event > 0 ? 1 : 0);
        const blocked = sessionStartBlockReason(sessionStateRef.current, priorChunks, priorEvents);
        if (blocked) {
          throw new RecordingStartError(blocked);
        }
        // startSession is idempotent and is the only endpoint that re-issues the
        // ingest token after a reload; getSession deliberately omits it.
        const detail = await api.startSession(sessionId);
        if (!isCurrent()) {
          stopStreamSafe(stream);
          return;
        }
        if (!detail.ingestToken) {
          throw new Error("The service did not issue a recording token for this session.");
        }
        const mime = await import("../recording/mime").then((m) => m.negotiateMimeType(isMimeSupported));
        if (!isCurrent()) {
          stopStreamSafe(stream);
          return;
        }
        if (!mime) {
          throw new Error(
            "This browser cannot record WebM (vp9/vp8). Use Chrome, Edge or Firefox on this computer.",
          );
        }
        const { createRecorderFactory } = await import("../recording/browser");
        const { RecordingEngine } = await import("../recording/engine");
        if (!isCurrent()) {
          stopStreamSafe(stream);
          return;
        }
        engine = new RecordingEngine({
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
        await api.startSession(sessionId);
        if (!isCurrent()) {
          engine.dispose();
          stopStreamSafe(stream);
          return;
        }
        engineRef.current = engine;
        unsubscribeRef.current?.();
        unsubscribeRef.current = engine.subscribe(setSnapshot);
        streamRef.current = stream;
        streamGenerationRef.current = generation;
        engine.start();
        const started = engine.snapshot();
        if (started.state === "error") {
          throw new Error(started.lastError?.message ?? "Recording could not start.");
        }
        sessionStateRef.current = detail.state;
        setDetail(detail);
        presentedRef.current = new Set();
        const pos = nextPosition(detail);
        setPosition({ labelIndex: pos.labelIndex, repetitionIndex: pos.repetitionIndex });
        setSamplesRecorded(detail.labels?.reduce((sum, l) => sum + Math.max(0, l.completedRepetitions ?? 0), 0) ?? 0);
        setError(null);
        setPhase("recording");
      } catch (err) {
        if (!isCurrent()) {
          if (engine) {
            try {
              engine.dispose();
            } catch {
              /* cleanup must continue */
            }
          }
          stopStreamSafe(stream);
          return;
        }
        if (engine && engineRef.current === engine) {
          unsubscribeRef.current?.();
          unsubscribeRef.current = null;
          engineRef.current = null;
        }
        if (engine) {
          try {
            engine.dispose();
          } catch {
            /* cleanup must continue */
          }
        }
        if (streamRef.current === stream) {
          streamRef.current = null;
          streamGenerationRef.current = null;
        }
        stopStreamSafe(stream);
        if (err instanceof RecordingStartError) {
          setError(err.message);
          setStartBlocked(true);
          setPhase("intro");
        } else {
          setError(controllerErrorMessage(err));
          setPhase("error");
        }
      }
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

  // Pause/resume click targets are captured when clicked and processed by the
  // session-scoped queue; stale session generations are ignored.
  const togglePause = useCallback(async () => {
    const queue = pauseQueueRef.current;
    if (!queue) return;
    await queue.enqueueClick();
  }, []);

  const requestFinish = useCallback(() => setFinishRequested(true), []);
  const abortFinishConfirm = useCallback(() => setFinishRequested(false), []);

  const finalizeSession = useCallback(
    (engine: RecordingEngine): Promise<void> => {
      if (finalizeRef.current) return finalizeRef.current;
      const generation = sessionGenerationRef.current;
      const stream = streamRef.current;
      const isCurrent = () => sessionGenerationRef.current === generation;
      const run = (async () => {
        if (!isCurrent()) return;
        setFinishing(true);
        setError(null);
        setPhase("finishing");
        await finalizeSessionGuarded(
          sessionId,
          () => engine.finish(),
          api,
          serverFinalizationRef.current,
          isCurrent,
          {
            onFinished: (final) => {
              setDetail(final);
              sessionStateRef.current = final.state;
              if (engineRef.current === engine) {
                unsubscribeRef.current?.();
                unsubscribeRef.current = null;
                engineRef.current = null;
              }
              engine.dispose();
              if (stream) stopStreamSafe(stream);
              if (streamRef.current === stream) {
                streamRef.current = null;
                streamGenerationRef.current = null;
              }
              setPhase("summary");
              summaryRef.current();
            },
            onError: (err) => {
              setError(controllerErrorMessage(err));
              setPhase("recording");
            },
            onFinally: () => {
              setFinishing(false);
            },
          },
        );
      })();
      finalizeRef.current = run;
      void run.then(
        () => {
          if (finalizeRef.current === run) finalizeRef.current = null;
        },
        () => {
          if (finalizeRef.current === run) finalizeRef.current = null;
        },
      );
      return run;
    },
    [sessionId],
  );

  const confirmFinish = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine || finalizeRef.current) return;
    setFinishRequested(false);
    await finalizeSession(engine);
  }, [finalizeSession]);

  const retryUploads = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    const generation = sessionGenerationRef.current;
    setError(null);
    void retryAndFinalizeGuarded(
      generation,
      () => sessionGenerationRef.current,
      engine,
      finalizeSession,
    ).catch((err: unknown) => {
      if (sessionGenerationRef.current !== generation) return;
      setError(controllerErrorMessage(err));
      setPhase("recording");
    });
  }, [finalizeSession]);

  const resetToCamera = useCallback(() => {
    // Back to the camera check (e.g. a device error occurred before recording).
    setError(null);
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
      startBlocked,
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
    samplesRecorded, snapshot, startBlocked, beginRecording, dismissPresentation, completeRepetition,
    togglePause, requestFinish, confirmFinish, abortFinishConfirm, finishRequested, finishing,
    retryUploads, resetToCamera, tryAgain, attemptNumber, lastAttemptRejected,
  ]);

  return controller;
}

function stopStreamSafe(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      /* cleanup must continue */
    }
  }
}

function detailExists(error: unknown): boolean {
  return String((error as { code?: string })?.code ?? "") !== "not_found";
}

