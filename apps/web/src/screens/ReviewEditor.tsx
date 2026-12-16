import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Sample, SampleDetail, SessionDetail, TimelineChunk } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { Banner } from "../components/Banner";
import { BulkTrimPanel } from "../components/BulkTrimPanel";
import { ExportApprovedClips } from "../components/ExportApprovedClips";
import { ReviewOverview } from "../components/ReviewOverview";
import { ReviewSampleList } from "../components/ReviewSampleList";
import { ReviewSourcePlayer, type ReviewSourcePlayerHandle } from "../components/ReviewSourcePlayer";
import { TimelineAnnotationMenu, type AnnotationMenuAction } from "../components/TimelineAnnotationMenu";
import {
  AlertDialog, AlertDialogActions, AlertDialogCancel, AlertDialogConfirm, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Slider } from "../components/ui/slider";
import { approveSample, ApproveSampleError, type PendingReview } from "../lib/approve-sample";
import { parseMilliseconds, trustedSourceDurationMs } from "../lib/review-bounds";
import {
  resolveEffectiveInterval,
  reviewIntervalAuthority,
  type LastValidDraft,
} from "../lib/review-effective-bounds";
import {
  applySliderRange,
  endFieldEdit,
  initialDraftForSample,
  sliderRangeValues,
  startFieldEdit,
  type Draft,
} from "../lib/review-editor-draft";
import {
  isVersionConflictError,
  ReviewSaveCoordinator,
  type BoundsCommitSnapshot,
  type SaveOutcome,
} from "../lib/review-save-coordinator";
import { reviewProgress } from "../lib/review-progress";
import type { OverviewDraftBounds } from "../lib/review-overview";
import { initialReviewSampleId, nextReviewSampleId } from "../lib/review-selection";
import {
  sampleEditWindow,
  selectionValidInWindow,
  windowFeedback,
  windowLimits,
} from "../lib/sample-window";
import {
  hasValidSavedBounds,
  isTerminalState,
  statusActions,
  type ManualStatus,
} from "../lib/sample-status";
import {
  bulkRefreshSelectionId,
  bulkTrimAllowed,
  mergeSampleDetail,
  reviewEditControls,
  selectionStartPlan,
  shouldApplyLoadedDraft,
  type EditorCommitCapture,
} from "../lib/review-editor-sync";
import { useApp } from "../state/AppProvider";

type RetryAction = "load" | "select" | "approve" | "save" | null;

interface MenuState {
  sampleId: string;
  x: number;
  y: number;
}

interface ConflictState {
  sampleId: string;
  intent: "bounds" | "approval";
}

/**
 * Form-side feedback only. The selected duration lives in the playback toolbar
 * and overview detail; a valid selection keeps a screen-reader description but
 * no duplicated visible duration.
 */
export function boundsFeedback(
  active: boolean,
  selectionValid: boolean,
  trustedWindow: boolean,
  options: { editable?: boolean; durationTrusted?: boolean } = {},
): { text: string; srOnly: boolean } {
  if (!active) return { text: "Select a sample to review.", srOnly: false };
  if (selectionValid) {
    return {
      text: "Selection bounds are valid and inside the verified edit window.",
      srOnly: true,
    };
  }
  if (options.durationTrusted === false) {
    return {
      text: "No verified source duration; bounds cannot be edited or approved.",
      srOnly: false,
    };
  }
  if (trustedWindow && options.editable === false) {
    return {
      text: "Saved bounds do not intersect the verified edit window. Source inspection remains available; editing and approval are disabled.",
      srOnly: false,
    };
  }
  return {
    text: trustedWindow
      ? "Enter whole-millisecond Start and End inside the verified window."
      : "No verified editable window for this sample.",
    srOnly: false,
  };
}

/**
 * Primary review path: pick a sign repetition, inspect the immutable source in
 * one native video, adjust the verified selection, and approve once. The
 * overview is navigation-only; bulk trim is an explicit, preview-scoped panel.
 */
export function ReviewEditor({ sessionId, onBack }: { sessionId: string; onBack: () => void }) {
  const { api, notify, refreshStats } = useApp();
  const playerRef = useRef<ReviewSourcePlayerHandle | null>(null);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const detailRef = useRef<SessionDetail | null>(null);
  const [samples, setSamples] = useState<Sample[]>([]);
  const samplesRef = useRef<Sample[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loadedAnnotation, setLoadedAnnotation] = useState<SampleDetail | null>(null);
  const activeDetailRef = useRef<SampleDetail | null>(null);
  const [provisionalSample, setProvisionalSample] = useState<Sample | null>(null);
  const provisionalRef = useRef<Sample | null>(null);
  const active = loadedAnnotation?.id === activeId && loadedAnnotation.sessionId === sessionId
    ? loadedAnnotation
    : null;
  const [draft, setDraft] = useState<Draft>({ start: "", end: "" });
  const draftRef = useRef<Draft>({ start: "", end: "" });
  const [saving, setSaving] = useState(false);
  const [pendingSaves, setPendingSaves] = useState(0);
  const [mediaDurationMs, setMediaDurationMs] = useState(0);
  const mediaDurationRef = useRef(0);
  const [playheadMs, setPlayheadMs] = useState(0);
  const [, setPlaying] = useState(false);
  const [chunks, setChunks] = useState<TimelineChunk[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusFailedId, setStatusFailedId] = useState<string | null>(null);
  const [retryAction, setRetryAction] = useState<RetryAction>(null);
  const [conflict, setConflict] = useState(false);
  const conflictRef = useRef<ConflictState | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [pendingExclude, setPendingExclude] = useState<Sample | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const pendingReview = useRef<PendingReview | null>(null);
  const activeThumb = useRef(0);
  const previousSlider = useRef<[number, number] | null>(null);
  const listRequest = useRef(0);
  const selectionRequest = useRef(0);
  const requestedSample = useRef<string | null>(null);
  const activeIdRef = useRef<string | null>(null);
  const draftEdits = useRef(0);
  const lastValidDraft = useRef<LastValidDraft | null>(null);
  const userEdited = useRef(false);
  const needsInitialization = useRef(false);
  const savingRef = useRef(false);
  const adminAction = useRef(0);
  const navigationSeq = useRef(0);
  const bulkLaunchCapture = useRef<EditorCommitCapture | null>(null);
  const commitCaptureRef = useRef<EditorCommitCapture>({ dirty: false, pending: true, failed: false });

  const applyDraft = useCallback((next: Draft) => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  const setProvisional = useCallback((sample: Sample | null) => {
    provisionalRef.current = sample;
    setProvisionalSample(sample);
  }, []);

  const currentResolution = useCallback(() => {
    const detailSample = activeDetailRef.current?.id === activeIdRef.current
      ? activeDetailRef.current
      : null;
    const provisional = provisionalRef.current?.id === activeIdRef.current
      ? provisionalRef.current
      : null;
    const sample = detailSample ?? provisional;
    const duration = trustedSourceDurationMs(detailRef.current?.durationMs);
    const inspectionDurationMs = trustedSourceDurationMs(mediaDurationRef.current);
    const editWindow = sample ? sampleEditWindow(sample, duration ?? 0) : null;
    const draftNow = draftRef.current;
    const rawStartMs = parseMilliseconds(draftNow.start);
    const rawEndMs = parseMilliseconds(draftNow.end);
    const authority = reviewIntervalAuthority({
      sample,
      durationMs: duration ?? 0,
      editWindow,
      inspectionDurationMs,
    });
    const interval = resolveEffectiveInterval({
      active: sample,
      draftStartMs: rawStartMs,
      draftEndMs: rawEndMs,
      durationMs: duration ?? 0,
      editWindow,
      lastValidDraft: lastValidDraft.current,
      inspectionDurationMs,
    });
    const rawDraftValid = !!detailSample && duration !== null &&
      editWindow?.kind === "window" &&
      selectionValidInWindow(editWindow, rawStartMs, rawEndMs, duration);
    return {
      sample, detailSample, duration, editWindow, draft: draftNow,
      rawStartMs, rawEndMs, interval, rawDraftValid, authority,
      inspectionDurationMs: authority.inspectionDurationMs,
    };
  }, []);

  const loadSamples = useCallback(async () => {
    const request = ++listRequest.current;
    try {
      const [session, first] = await Promise.all([
        api.getSession(sessionId),
        api.listSamples({ sessionId, limit: 500, offset: 0 }),
      ]);
      const rows = first.samples.slice();
      let total = first.total;
      while (rows.length < total) {
        const page = await api.listSamples({ sessionId, limit: 500, offset: rows.length });
        if (!page.samples.length || request !== listRequest.current) break;
        rows.push(...page.samples);
        total = page.total;
      }
      if (request !== listRequest.current) return;
      const vocabulary = new Map(session.labels.map((label) => [label.signId, label]));
      const next = rows.map((row) => {
        if (row.labelOrdinal === 0) return row;
        const signId = row.correctedLabel || row.signId;
        const label = vocabulary.get(signId);
        return {
          ...row,
          effectiveSignId: signId,
          effectiveLabelNe: label?.labelNe ?? row.effectiveLabelNe,
          effectiveLabelEn: label?.labelEn ?? row.effectiveLabelEn,
        };
      });
      detailRef.current = session;
      setDetail(session);
      samplesRef.current = next;
      setSamples(next);
      setLoaded(true);
      setLoadError(null);
    } catch (err) {
      if (request !== listRequest.current) return;
      setLoadError(errorMessage(err));
    }
  }, [api, sessionId]);

  useEffect(() => {
    void loadSamples();
    return () => { listRequest.current++; selectionRequest.current++; };
  }, [loadSamples]);

  useEffect(() => {
    let cancelled = false;
    void api.getTimeline(sessionId).then((timeline) => {
      if (!cancelled) setChunks(timeline.chunks);
    }).catch(() => {
      // Chunk ticks are optional; samples still render on the axis.
    });
    return () => { cancelled = true; };
  }, [api, sessionId]);

  const mergeDetail = useCallback((next: SampleDetail) => {
    if (requestedSample.current === next.id) {
      activeDetailRef.current = next;
      setLoadedAnnotation(next);
    }
    const replace = (list: Sample[]) => mergeSampleDetail(list, next);
    samplesRef.current = replace(samplesRef.current);
    setSamples(replace);
  }, []);

  const coordinator = useMemo(() => new ReviewSaveCoordinator(
    { updateSample: (sampleId, patch) => api.updateSample(sampleId, patch) },
    {
      activeSampleId: () => activeIdRef.current,
      latestSample: (sampleId) => {
        const activeDetail = activeDetailRef.current;
        if (activeDetail?.id === sampleId) return activeDetail;
        return samplesRef.current.find((sample) => sample.id === sampleId) ?? null;
      },
      authoritativeDurationMs: () => trustedSourceDurationMs(detailRef.current?.durationMs),
      currentEditMark: () => draftEdits.current,
      currentCommit: () => {
        const res = currentResolution();
        if (!res.detailSample || res.sample?.id !== activeIdRef.current) return { kind: "none" };
        if (!userEdited.current) return { kind: "none" };
        if (res.duration === null || res.editWindow?.kind !== "window" || !res.authority.editable) {
          return { kind: "blocked" };
        }
        if (!res.rawDraftValid || res.rawStartMs === null || res.rawEndMs === null) {
          return { kind: "invalid" };
        }
        return {
          kind: "snapshot",
          snapshot: {
            sampleId: res.sample.id,
            startMs: res.rawStartMs,
            endMs: res.rawEndMs,
            editMark: draftEdits.current,
          },
        };
      },
      onPendingChange: (pending) => setPendingSaves(pending ? 1 : 0),
      onSaved: (saved) => {
        mergeDetail(saved);
        conflictRef.current = null;
        setConflict(false);
        setSaveError(null);
        setRetryAction((current) => current === "save" || current === "select" ? null : current);
      },
      onConflict: (sampleId) => {
        conflictRef.current = { sampleId, intent: "bounds" };
        setConflict(true);
        setRetryAction("select");
        setSaveError("This annotation changed elsewhere. Reload the latest version or reconcile your values.");
      },
      onError: (_sampleId, error) => {
        setRetryAction("save");
        setSaveError(`Saving bounds failed: ${errorMessage(error)}. Your draft is preserved.`);
      },
    },
  ), [api, currentResolution, mergeDetail]);

  const selectSample = useCallback(async (id: string) => {
    const request = ++selectionRequest.current;
    const plan = selectionStartPlan(activeIdRef.current, id);
    const editMark = draftEdits.current;
    const previousActive = activeDetailRef.current;
    activeIdRef.current = id;
    requestedSample.current = id;
    pendingReview.current = null;
    previousSlider.current = null;
    setActiveId(id);
    setLoadedAnnotation(null);
    activeDetailRef.current = null;
    if (plan.resetDraftFromRow) {
      lastValidDraft.current = null;
      userEdited.current = false;
      coordinator.clearConflict();
      coordinator.clearFailure();
      const row = samplesRef.current.find((sample) => sample.id === id) ?? null;
      setProvisional(row);
      if (row) {
        const duration = trustedSourceDurationMs(detailRef.current?.durationMs);
        const raw = { start: String(row.startMs ?? ""), end: String(row.endMs ?? "") };
        const init = duration !== null ? initialDraftForSample(row, duration) : null;
        applyDraft(init ?? raw);
        needsInitialization.current = true;
      } else {
        needsInitialization.current = true;
      }
      setSaveError(null);
      setStatusError(null);
      setRetryAction(null);
      setConflict(false);
      conflictRef.current = null;
      setStatusFailedId(null);
    } else {
      // Same-id reload keeps the current draft, last-valid fallback,
      // coordinator failure/conflict and visible error marker until fresh
      // detail succeeds. Active is cleared above so stale bounds stay disabled
      // (visible unavailability) while loading; provisional keeps geometry.
      setProvisional(previousActive);
      needsInitialization.current = false;
    }
    try {
      let sample = await api.getSample(id);
      if (request !== selectionRequest.current) return;
      if (samplesRef.current.some((candidate) => candidate.id === id && candidate.version > sample.version)) {
        sample = await api.getSample(id);
        if (request !== selectionRequest.current) return;
      }
      // Keep sidebar/overview geometry in sync with the authoritative detail.
      setProvisional(null);
      mergeDetail(sample);
      if (shouldApplyLoadedDraft(editMark, draftEdits.current)) {
        const duration = trustedSourceDurationMs(detailRef.current?.durationMs);
        const raw = { start: String(sample.startMs ?? ""), end: String(sample.endMs ?? "") };
        const init = duration !== null ? initialDraftForSample(sample, duration) : null;
        applyDraft(init ?? raw);
        lastValidDraft.current = null;
        userEdited.current = false;
        needsInitialization.current = duration === null;
      } else {
        needsInitialization.current = false;
      }
      // Only a successful explicit load clears prior error/failure markers.
      coordinator.clearConflict();
      coordinator.clearFailure();
      conflictRef.current = null;
      setConflict(false);
      setSaveError(null);
      setStatusError(null);
      setRetryAction(null);
      setStatusFailedId(null);
    } catch (err) {
      if (request !== selectionRequest.current) return;
      if (plan.resetDraftFromRow) {
        setSaveError(`Could not load this annotation: ${errorMessage(err)}`);
      } else {
        // A failed explicit reload restores the last authoritative detail so
        // the retained draft remains actionable and navigation flush can save
        // or block on it; while the reload was pending, active stayed cleared.
        if (previousActive) {
          activeDetailRef.current = previousActive;
          setLoadedAnnotation(previousActive);
          setProvisional(null);
        }
        setSaveError((previous) => previous
          ? `${previous} Reload failed: ${errorMessage(err)}`
          : `Could not load this annotation: ${errorMessage(err)}`);
      }
      setRetryAction("select");
    }
  }, [api, applyDraft, coordinator, mergeDetail, setProvisional]);

  useEffect(() => {
    if (!loaded || savingRef.current) return;
    if (activeId && samples.some((sample) => sample.id === activeId)) return;
    const first = initialReviewSampleId(samples);
    if (first) void selectSample(first);
  }, [activeId, loaded, samples, selectSample]);

  // Local initialization waits for the authoritative duration/window to arrive
  // in any order and never overwrites a user edit or writes to the server.
  useEffect(() => {
    if (!active || active.id !== activeId) return;
    if (!needsInitialization.current) return;
    if (userEdited.current) {
      needsInitialization.current = false;
      return;
    }
    const duration = trustedSourceDurationMs(detailRef.current?.durationMs);
    if (duration === null) return;
    const raw = { start: String(active.startMs ?? ""), end: String(active.endMs ?? "") };
    const init = initialDraftForSample(active, duration);
    const next = init ?? raw;
    if (next.start !== draftRef.current.start || next.end !== draftRef.current.end) {
      applyDraft(next);
    }
    lastValidDraft.current = null;
    needsInitialization.current = false;
  }, [active, activeId, detail, applyDraft]);

  const resolution = currentResolution();
  const durationMs = trustedSourceDurationMs(detail?.durationMs);
  const editWindow = resolution.editWindow;
  const effectiveInterval = resolution.interval;
  const effectiveStartMs = effectiveInterval?.startMs ?? null;
  const effectiveEndMs = effectiveInterval?.endMs ?? null;
  const trustedWindow = editWindow?.kind === "window";
  const limits = trustedWindow ? windowLimits(editWindow) : null;
  const rawDraftValid = resolution.rawDraftValid;
  const editableInterval = resolution.authority.editable;
  const selectionValid = rawDraftValid && editableInterval;
  const { editDisabled, sliderDisabled, approveDisabled } = reviewEditControls(active, {
    saving,
    trustedWindow,
    hasLimits: limits !== null,
    selectionValid,
    durationMs: durationMs ?? 0,
    editable: editableInterval,
  });
  const sliderMin = limits?.start ?? 0;
  const sliderMax = Math.max(sliderMin + 1, limits?.end ?? durationMs ?? 0);
  const sliderStart = Math.min(
    Math.max(sliderMin, effectiveStartMs ?? resolution.rawStartMs ?? sliderMin),
    sliderMax,
  );
  const sliderEnd = Math.min(Math.max(sliderStart, effectiveEndMs ?? resolution.rawEndMs ?? sliderMin), sliderMax);
  const progress = useMemo(() => reviewProgress(samples), [samples]);
  const nextId = useMemo(() => nextReviewSampleId(samples, activeId), [samples, activeId]);
  const dirty = !!active && userEdited.current && (
    resolution.rawStartMs !== (active.startMs ?? null) ||
    resolution.rawEndMs !== (active.endMs ?? null)
  );
  const currentCommitCapture: EditorCommitCapture = {
    dirty,
    pending: !active || saving || pendingSaves > 0 || savingRef.current || coordinator.hasPending(),
    failed: !!saveError || !!statusError || conflict ||
      (activeId != null && coordinator.hasFailure(activeId)),
  };
  commitCaptureRef.current = currentCommitCapture;
  const overviewDraft = useMemo<OverviewDraftBounds | null>(() => {
    const displaySample = resolution.sample;
    if (!displaySample || !activeId || displaySample.id !== activeId) return null;
    if (effectiveStartMs === null || effectiveEndMs === null) return null;
    return { id: displaySample.id, startMs: effectiveStartMs, endMs: effectiveEndMs };
  }, [activeId, effectiveEndMs, effectiveStartMs, resolution.sample]);
  const feedback = boundsFeedback(!!resolution.sample, selectionValid, trustedWindow, {
    editable: editableInterval,
    durationTrusted: durationMs !== null,
  });

  const buildCommitSnapshot = useCallback((): BoundsCommitSnapshot | null => {
    const res = currentResolution();
    if (!res.detailSample || res.sample?.id !== activeIdRef.current) return null;
    if (res.duration === null || res.editWindow?.kind !== "window" || !res.authority.editable) return null;
    if (!res.rawDraftValid || res.rawStartMs === null || res.rawEndMs === null) return null;
    return {
      sampleId: res.sample.id,
      startMs: res.rawStartMs,
      endMs: res.rawEndMs,
      editMark: draftEdits.current,
    };
  }, [currentResolution]);

  const scheduleAutoSave = useCallback((): Promise<SaveOutcome> => {
    if (!userEdited.current) return Promise.resolve({ status: "none" });
    if (conflictRef.current) return Promise.resolve({ status: "conflict" });
    const snapshot = buildCommitSnapshot();
    if (!snapshot) return Promise.resolve({ status: "blocked" });
    // Capture the committed release snapshot now; execution resolves only the
    // latest persisted version and never reads the next in-progress draft.
    return coordinator.enqueueRelease(snapshot);
  }, [buildCommitSnapshot, coordinator]);

  const flushPendingUserEdit = useCallback(async (editMark: number): Promise<SaveOutcome> => {
    if (conflictRef.current) return { status: "conflict" };
    const outcome = await coordinator.flushPending(editMark);
    if (outcome.status === "invalid") {
      setSaveError("Correct the Start and End values before leaving this sign.");
      setRetryAction(null);
      setConflict(false);
    } else if (outcome.status === "blocked") {
      setSaveError("This sign cannot be saved until a verified source duration, window and valid bounds are available.");
      setRetryAction(null);
      setConflict(false);
    }
    return outcome;
  }, [coordinator]);

  const requestSelect = useCallback(async (id: string) => {
    if (!id) return;
    if (id === activeIdRef.current) {
      // Re-clicking the current overview/interval seeks without reselecting or
      // discarding the local draft; never seek from a gated reload's provisional
      // snapshot without authoritative detail.
      const res = currentResolution();
      if (res.detailSample && res.interval) playerRef.current?.seekTo(res.interval.startMs);
      return;
    }
    const seq = ++navigationSeq.current;
    adminAction.current += 1;
    const editMark = draftEdits.current;
    const outcome = await flushPendingUserEdit(editMark);
    if (seq !== navigationSeq.current) return;
    if (outcome.status !== "saved" && outcome.status !== "none") return;
    // A newer local edit owns the editor; do not discard it by navigating.
    if (draftEdits.current !== editMark) return;
    void selectSample(id);
  }, [currentResolution, flushPendingUserEdit, selectSample]);

  const requestBack = useCallback(async () => {
    const seq = ++navigationSeq.current;
    adminAction.current += 1;
    const editMark = draftEdits.current;
    const outcome = await flushPendingUserEdit(editMark);
    if (seq !== navigationSeq.current) return;
    if (outcome.status !== "saved" && outcome.status !== "none") return;
    if (draftEdits.current !== editMark) return;
    onBack();
  }, [flushPendingUserEdit, onBack]);

  const reloadSample = useCallback(async (id: string, preservePendingEdit: boolean) => {
    if (!id) return;
    if (id !== activeIdRef.current) {
      await requestSelect(id);
      return;
    }
    const seq = ++navigationSeq.current;
    adminAction.current += 1;
    const editMark = draftEdits.current;
    if (preservePendingEdit) {
      const outcome = await flushPendingUserEdit(editMark);
      if (seq !== navigationSeq.current || activeIdRef.current !== id) return;
      if (outcome.status !== "saved" && outcome.status !== "none") return;
      if (draftEdits.current !== editMark) return;
    } else {
      // Explicit conflict reload may discard the local draft, but only after
      // queued writes settle and no newer user edit has superseded the click.
      await coordinator.waitForIdle();
      if (seq !== navigationSeq.current || activeIdRef.current !== id ||
        draftEdits.current !== editMark) return;
    }
    await selectSample(id);
  }, [coordinator, flushPendingUserEdit, requestSelect, selectSample]);

  const approve = useCallback(async (): Promise<void> => {
    if (savingRef.current) return;
    const approveSeq = ++adminAction.current;
    const res = currentResolution();
    const sample = res.detailSample;
    if (!sample || sample.id !== activeIdRef.current || sample.labelOrdinal <= 0 ||
      isTerminalState(sample.state)) return;
    if (res.duration === null || res.editWindow?.kind !== "window" ||
      !res.authority.editable || !res.interval) {
      setSaveError(res.duration === null
        ? "No verified source duration; approval is disabled."
        : res.editWindow?.kind === "window"
          ? "Saved bounds do not intersect the verified edit window; approval is disabled."
          : "No verified edit window; approval cannot be confirmed.");
      setRetryAction(null);
      setConflict(false);
      return;
    }
    if (!res.rawDraftValid) {
      setSaveError("Enter whole-millisecond Start and End values inside the verified edit window before approving.");
      setRetryAction(null);
      setConflict(false);
      return;
    }
    if (conflictRef.current?.sampleId === sample.id) return;
    // A failed bounds save stays visible and blocks approval until corrected or
    // retried; approval must not silently replay the same bounds write.
    if (coordinator.hasFailure(sample.id)) return;
    const start = res.interval.startMs;
    const end = res.interval.endMs;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    setRetryAction(null);
    setConflict(false);
    try {
      type ApprovalOutcome =
        | { kind: "done"; reviewed: SampleDetail }
        | { kind: "canceled" }
        | { kind: "conflict" }
        | { kind: "failed"; error: unknown };
      const outcome = await coordinator.runExclusive(async (): Promise<ApprovalOutcome> => {
        if (approveSeq !== adminAction.current) return { kind: "canceled" };
        const latestRes = currentResolution();
        const latestSample = latestRes.detailSample;
        if (!latestSample || latestSample.id !== sample.id) return { kind: "canceled" };
        if (conflictRef.current?.sampleId === sample.id) return { kind: "conflict" };
        if (coordinator.hasFailure(latestSample.id)) return { kind: "canceled" };
        if (latestRes.duration === null || latestRes.editWindow?.kind !== "window" ||
          !latestRes.authority.editable || !latestRes.interval || !latestRes.rawDraftValid) {
          return { kind: "canceled" };
        }
        const effectiveStart = latestRes.interval.startMs;
        const effectiveEnd = latestRes.interval.endMs;
        try {
          const result = await approveSample({
            api,
            active: latestSample,
            start: effectiveStart,
            end: effectiveEnd,
            pending: pendingReview.current,
            onBoundsSaved: (saved) => {
              pendingReview.current = {
                id: saved.id,
                version: saved.version,
                start: effectiveStart,
                end: effectiveEnd,
              };
              mergeDetail(saved);
            },
          });
          return { kind: "done", reviewed: result.reviewed };
        } catch (err) {
          if (err instanceof ApproveSampleError && isVersionConflictError(err.cause)) {
            return { kind: "conflict" };
          }
          return { kind: "failed", error: err };
        }
      });
      if (outcome.kind === "canceled") return;
      if (outcome.kind === "conflict") {
        conflictRef.current = { sampleId: sample.id, intent: "approval" };
        setConflict(true);
        setRetryAction("select");
        setSaveError("This annotation changed elsewhere. Reload the latest version or reconcile your values before approving.");
        return;
      }
      if (outcome.kind === "failed") {
        const err = outcome.error;
        if (err instanceof ApproveSampleError) {
          pendingReview.current = err.pending;
          setSaveError(`${err.message}. Your draft is preserved; retry or reload.`);
          setRetryAction("approve");
        } else {
          setSaveError(`Approval did not complete: ${errorMessage(err)}. Your draft is preserved; retry or reload.`);
          setRetryAction("approve");
        }
        setConflict(false);
        return;
      }
      pendingReview.current = null;
      mergeDetail(outcome.reviewed);
      if (approveSeq !== adminAction.current) return;
      if (requestedSample.current === outcome.reviewed.id) {
        applyDraft({
          start: String(outcome.reviewed.startMs ?? start),
          end: String(outcome.reviewed.endMs ?? end),
        });
        userEdited.current = false;
        lastValidDraft.current = null;
      }
      notify("Approved", "success");
      void refreshStats();
      savingRef.current = false;
      setSaving(false);
      const following = nextReviewSampleId(samplesRef.current, outcome.reviewed.id);
      if (following && following !== outcome.reviewed.id) await selectSample(following);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [api, applyDraft, coordinator, currentResolution, mergeDetail, notify, refreshStats, selectSample]);

  const reconcileConflict = useCallback(async () => {
    const info = conflictRef.current;
    if (!info || info.sampleId !== activeIdRef.current || savingRef.current) return;
    const sampleId = info.sampleId;
    const seq = ++adminAction.current;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    setRetryAction(null);
    try {
      await coordinator.waitForIdle();
      if (seq !== adminAction.current || activeIdRef.current !== sampleId) return;
      const latest = await api.getSample(sampleId);
      if (seq !== adminAction.current || activeIdRef.current !== sampleId) return;
      mergeDetail(latest);
      conflictRef.current = null;
      coordinator.clearConflict();
      coordinator.clearFailure(sampleId);
      setConflict(false);
      // Preserve the draft values; validate them against the refreshed window.
      const res = currentResolution();
      if (!res.rawDraftValid || res.duration === null || res.editWindow?.kind !== "window" ||
        !res.authority.editable || !res.interval) {
        conflictRef.current = info;
        setConflict(true);
        setSaveError("The latest version cannot accept the local bounds. Reload to inspect it.");
        setRetryAction("select");
        return;
      }
      if (info.intent === "approval") {
        savingRef.current = false;
        setSaving(false);
        await approve();
        return;
      }
      const snapshot = buildCommitSnapshot();
      if (!snapshot) {
        setRetryAction(null);
        return;
      }
      const outcome = await coordinator.enqueueRelease(snapshot);
      if (outcome.status === "conflict") {
        conflictRef.current = { sampleId, intent: info.intent };
      } else if (outcome.status === "error") {
        setRetryAction("save");
      } else if (outcome.status === "blocked" || outcome.status === "invalid") {
        conflictRef.current = info;
        setConflict(true);
        setSaveError("The latest version cannot accept the local bounds. Reload to inspect it.");
        setRetryAction("select");
      } else {
        setRetryAction(null);
      }
    } catch (err) {
      if (isVersionConflictError(err)) {
        conflictRef.current = { sampleId, intent: info.intent };
        setConflict(true);
        setRetryAction("select");
        setSaveError("This annotation changed again. Reload the latest version or reconcile your values.");
      } else {
        setRetryAction(info.intent === "approval" ? "approve" : "save");
        setSaveError(`Reconciliation failed: ${errorMessage(err)}. Your draft is preserved.`);
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [api, approve, buildCommitSnapshot, coordinator, currentResolution, mergeDetail]);

  const retry = useCallback(() => {
    const action = retryAction;
    if (action === "select" && activeId) {
      // Explicit reload keeps the prior draft/error/failure marker visible
      // until the refreshed detail succeeds; selection clears them on success.
      void reloadSample(activeId, false);
      return;
    }
    setSaveError(null);
    setRetryAction(null);
    setConflict(false);
    conflictRef.current = null;
    if (action === "approve") void approve();
    else if (action === "save") {
      if (activeIdRef.current) coordinator.clearFailure(activeIdRef.current);
      void scheduleAutoSave();
    } else {
      void loadSamples();
    }
  }, [activeId, approve, coordinator, loadSamples, reloadSample, retryAction, scheduleAutoSave]);

  const applyStatus = useCallback(async (sample: Sample, state: ManualStatus) => {
    if (savingRef.current || coordinator.hasPending()) return;
    const persisted = activeDetailRef.current?.id === sample.id
      ? activeDetailRef.current
      : samplesRef.current.find((candidate) => candidate.id === sample.id) ?? sample;
    const duration = trustedSourceDurationMs(detailRef.current?.durationMs) ?? 0;
    if (state === "reviewed") {
      const window = sampleEditWindow(persisted, duration);
      if (window.kind !== "window" || !hasValidSavedBounds(persisted, duration, windowLimits(window))) {
        setStatusError(window.kind === "window"
          ? "The saved bounds are not a valid interval inside the verified window."
          : window.kind === "unavailable" && duration <= 0
            ? "No verified source duration; this sample cannot be marked reviewed."
            : "No verified edit window; this sample cannot be marked reviewed.");
        return;
      }
    }
    savingRef.current = true;
    setSaving(true);
    setStatusError(null);
    setStatusFailedId(null);
    setMenu(null);
    const statusSeq = ++adminAction.current;
    try {
      const updated = await coordinator.runExclusive(async () => {
        if (statusSeq !== adminAction.current) return null;
        const current = activeDetailRef.current?.id === sample.id
          ? activeDetailRef.current
          : samplesRef.current.find((candidate) => candidate.id === sample.id) ?? persisted;
        return api.updateSample(current.id, {
          expectedVersion: current.version,
          state,
        });
      });
      if (!updated) return;
      // Status changes never reset or discard the current local draft.
      mergeDetail(updated);
      notify(state === "reviewed" ? "Marked reviewed" : state === "skipped" ? "Excluded" : "Approval removed", "success");
      void refreshStats();
    } catch (err) {
      setStatusFailedId(persisted.id);
      if (isVersionConflictError(err)) {
        setStatusError("This sample changed elsewhere. Reload it before changing its status.");
      } else {
        setStatusError(`Status change failed: ${errorMessage(err)}`);
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [api, coordinator, mergeDetail, notify, refreshStats]);

  const menuSample = menu ? samples.find((sample) => sample.id === menu.sampleId) ?? null : null;
  const menuActions = useMemo<AnnotationMenuAction[]>(() => {
    if (!menuSample) return [];
    const isActive = active?.id === menuSample.id;
    const current = isActive ? activeDetailRef.current ?? menuSample : menuSample;
    const window = sampleEditWindow(current, durationMs ?? 0);
    return statusActions(isActive ? active ?? menuSample : menuSample, {
      dirty: isActive && dirty,
      saving: saving || pendingSaves > 0,
      durationMs: durationMs ?? 0,
      window: windowLimits(window),
      windowTrusted: window.kind === "window",
    }).map((action) => ({
      label: action.label,
      hint: action.hint,
      unavailable: action.disabledReason,
      run: () => {
        if (action.key === "terminal") return;
        if (action.state === "skipped") setPendingExclude(isActive ? activeDetailRef.current ?? menuSample : menuSample);
        else if (action.state) void applyStatus(menuSample, action.state);
      },
    }));
  }, [active, applyStatus, dirty, durationMs, menuSample, pendingSaves, saving]);

  function openMenu(sample: Sample, anchor: DOMRect) {
    setMenu({ sampleId: sample.id, x: anchor.left, y: anchor.bottom });
  }

  function recordUserEdit(markDraft: () => void) {
    userEdited.current = true;
    adminAction.current += 1;
    draftEdits.current += 1;
    if (activeIdRef.current) coordinator.clearFailureForEdit(activeIdRef.current, draftEdits.current);
    markDraft();
  }

  function applySliderValues(values: number[]): void {
    const next = sliderRangeValues(values, sliderMin, sliderEnd);
    const res = currentResolution();
    const edited = applySliderRange(
      { draft: draftRef.current, lastValidDraft: lastValidDraft.current },
      next,
      {
        active: res.detailSample ?? res.sample,
        durationMs: res.duration ?? 0,
        editWindow: res.editWindow,
      },
    );
    if (!edited.changed) return;
    const previous = previousSlider.current ?? [sliderStart, sliderEnd];
    const startDelta = Math.abs(next[0] - previous[0]);
    const endDelta = Math.abs(next[1] - previous[1]);
    if (endDelta > startDelta) activeThumb.current = 1;
    else if (startDelta > endDelta) activeThumb.current = 0;
    previousSlider.current = next;
    recordUserEdit(() => {
      lastValidDraft.current = edited.state.lastValidDraft;
      applyDraft(edited.state.draft);
    });
  }

  function onSliderChange(values: number[]) {
    applySliderValues(values);
  }

  function onSliderCommit(values: number[]) {
    // Radix fires onValueCommit before onValueChange for keyboard commits
    // (step keys, Home/End): apply the committed values before snapshotting.
    applySliderValues(values);
    const index = activeThumb.current;
    const target = Math.round(values[index] ?? values[0] ?? sliderMin);
    if (Number.isSafeInteger(target)) playerRef.current?.seekTo(target);
    // Slider release persists a changed valid user interval without approval.
    if (currentResolution().rawDraftValid && userEdited.current) void scheduleAutoSave();
  }

  function onFieldBlur(which: "start" | "end") {
    const res = currentResolution();
    if (res.interval) {
      const target = which === "start" ? res.interval.startMs : res.interval.endMs;
      playerRef.current?.seekTo(target);
    }
    // A valid blur saves a changed user interval; invalid raw input remains
    // available for correction and never writes or seeks with the raw value.
    if (res.rawDraftValid && userEdited.current) void scheduleAutoSave();
  }

  function handleOverviewSelect(id: string) {
    if (savingRef.current) return;
    if (id === activeIdRef.current) {
      void requestSelect(id);
      return;
    }
    void requestSelect(id);
  }

  const savingIndicator = saving || pendingSaves > 0;
  const canReconcile = conflict && conflictRef.current?.intent != null;

  return (
    <div className="editor review-editor">
      <h1 className="sr-only">Review {detail?.participantCode ?? sessionId.slice(0, 10)}</h1>
      <header className="editor-header review-editor-header">
        <div className="row" style={{ gap: 8 }}>
          <Button size="sm" onClick={() => void requestBack()}>← Recordings</Button>
          <strong>{detail?.participantCode ?? sessionId.slice(0, 10)}</strong>
          <span className="review-progress" role="status" aria-label="Review progress">
            {progress.positive.reviewed} of {progress.positive.total} approved
          </span>
          <span className={`editor-save editor-save-${savingIndicator ? "saving" : saveError || statusError ? "failed" : "idle"}`}>
            {savingIndicator ? "Saving…" : saveError || statusError ? "Action failed" : ""}
          </span>
          <Button
            size="sm"
            onClick={() => {
              const liveCapture: EditorCommitCapture = {
                ...commitCaptureRef.current,
                pending: commitCaptureRef.current.pending || coordinator.hasPending() || savingRef.current,
              };
              if (!bulkTrimAllowed(liveCapture)) return;
              bulkLaunchCapture.current = liveCapture;
              setBulkOpen(true);
            }}
            disabled={!loaded || !bulkTrimAllowed(currentCommitCapture)}
            title={bulkTrimAllowed(currentCommitCapture)
              ? undefined
              : "Resolve the current draft, pending save or failed action before bulk trimming."}
          >
            Bulk trim…
          </Button>
        </div>
        <ExportApprovedClips
          api={api}
          sessionId={sessionId}
          participantCode={detail?.participantCode}
        />
      </header>

      <div className="review-layout">
        <aside className="review-samples" aria-label="Samples">
          {!loaded && !loadError ? <p className="hint">Loading samples…</p> : null}
          {loadError ? (
            <Banner
              tone="error"
              title="Samples did not load"
              action={<Button size="sm" onClick={() => void loadSamples()}>Retry</Button>}
            >
              {loadError}
            </Banner>
          ) : null}
          {loaded ? (
            <ReviewSampleList
              samples={samples}
              detail={detail}
              activeId={activeId}
              onSelect={(id) => {
                if (!savingRef.current && id !== activeIdRef.current) void requestSelect(id);
              }}
              onOpenMenu={openMenu}
              menuOpenId={menu?.sampleId ?? null}
            />
          ) : null}
        </aside>

        <main className="review-main">
          <div className="review-player">
            <ReviewSourcePlayer
              ref={playerRef}
              src={api.sourceUrl(sessionId)}
              sampleId={activeId}
              startMs={effectiveStartMs}
              endMs={effectiveEndMs}
              sampleReady={!!active}
              boundsEditVersion={draftEdits.current}
              durationHintMs={durationMs ?? 0}
              onDurationChange={(ms) => {
                const normalized = Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
                mediaDurationRef.current = normalized;
                setMediaDurationMs(normalized);
              }}
              onPositionChange={setPlayheadMs}
              onPlayingChange={setPlaying}
              onNext={nextId && nextId !== activeId
                ? () => { if (!savingRef.current) void requestSelect(nextId); }
                : undefined}
              nextDisabled={saving}
            />
          </div>

          <ReviewOverview
            durationMs={resolution.inspectionDurationMs ?? trustedSourceDurationMs(mediaDurationMs) ?? 0}
            samples={samples}
            activeId={activeId}
            draftBounds={overviewDraft}
            chunks={chunks}
            playheadMs={playheadMs}
            onSelect={handleOverviewSelect}
            onSeek={(ms) => {
              // Overview inspection is read-only and never saves.
              playerRef.current?.seekTo(ms);
            }}
          />

          <section className="review-edit" aria-label="Selection bounds">
            <div className="review-edit-fields">
              <label className="field">
                <span className="field-label">Start (ms)</span>
                <Input
                  type="number"
                  min={limits?.start ?? 0}
                  max={limits?.end}
                  inputMode="numeric"
                  value={draft.start}
                  onChange={(event) => {
                    const raw = event.target.value;
                    if (raw === draftRef.current.start) return;
                    recordUserEdit(() => {
                      const res = currentResolution();
                      const edited = startFieldEdit(
                        { draft: draftRef.current, lastValidDraft: lastValidDraft.current },
                        raw,
                        {
                          active: res.detailSample ?? res.sample,
                          durationMs: res.duration ?? 0,
                          editWindow: res.editWindow,
                        },
                      );
                      lastValidDraft.current = edited.lastValidDraft;
                      applyDraft(edited.draft);
                    });
                  }}
                  onBlur={() => onFieldBlur("start")}
                  disabled={editDisabled}
                />
              </label>
              <label className="field">
                <span className="field-label">End (ms)</span>
                <Input
                  type="number"
                  min={limits?.start ?? 0}
                  max={limits?.end}
                  inputMode="numeric"
                  value={draft.end}
                  onChange={(event) => {
                    const raw = event.target.value;
                    if (raw === draftRef.current.end) return;
                    recordUserEdit(() => {
                      const res = currentResolution();
                      const edited = endFieldEdit(
                        { draft: draftRef.current, lastValidDraft: lastValidDraft.current },
                        raw,
                        {
                          active: res.detailSample ?? res.sample,
                          durationMs: res.duration ?? 0,
                          editWindow: res.editWindow,
                        },
                      );
                      lastValidDraft.current = edited.lastValidDraft;
                      applyDraft(edited.draft);
                    });
                  }}
                  onBlur={() => onFieldBlur("end")}
                  disabled={editDisabled}
                />
              </label>
              <span className={feedback.srOnly ? "sr-only" : "form-error"} role={feedback.srOnly ? undefined : "status"}>
                {feedback.text}
              </span>
            </div>
            <Slider
              className="review-range"
              min={sliderMin}
              max={sliderMax}
              step={10}
              value={[sliderStart, sliderEnd]}
              disabled={sliderDisabled}
              aria-label="Selection bounds"
              thumbAriaLabel={(index) => index === 0 ? "Selection start" : "Selection end"}
              thumbAriaText={(_index, value) => `${value} milliseconds`}
              onThumbActivate={(index) => { activeThumb.current = index; }}
              onValueChange={onSliderChange}
              onValueCommit={onSliderCommit}
            />
            {editWindow ? <p className="hint review-window-feedback">{windowFeedback(editWindow)}</p> : null}

            {saveError ? (
              <Banner
                tone="error"
                title="Review action failed"
                action={(retryAction || canReconcile) ? (
                  <div className="row" style={{ gap: 6 }}>
                    {retryAction ? (
                      <Button size="sm" onClick={retry}>{conflict ? "Reload" : "Retry"}</Button>
                    ) : null}
                    {canReconcile ? (
                      <Button size="sm" onClick={() => void reconcileConflict()}>Reconcile</Button>
                    ) : null}
                  </div>
                ) : undefined}
              >
                {saveError}
              </Banner>
            ) : null}
            {statusError ? (
              <Banner
                tone="error"
                title="Status change failed"
                action={statusFailedId ? (
                  <Button
                    size="sm"
                    disabled={saving || pendingSaves > 0}
                    onClick={() => {
                      if (!statusFailedId || savingRef.current) return;
                      if (statusFailedId === activeIdRef.current) void reloadSample(statusFailedId, true);
                      else void requestSelect(statusFailedId);
                    }}
                  >
                    Reload
                  </Button>
                ) : undefined}
              >
                {statusError}
              </Banner>
            ) : null}
          </section>
        </main>
      </div>

      <footer className="editor-actions review-actions">
        <Button
          variant="primary"
          aria-busy={saving}
          disabled={approveDisabled}
          onClick={() => void approve()}
        >
          Approve &amp; Next
        </Button>
      </footer>

      {menu && menuSample ? (
        <TimelineAnnotationMenu
          x={menu.x}
          y={menu.y}
          label={menuSample.effectiveLabelNe || menuSample.labelNe || menuSample.negativeClass || "Sample"}
          actions={menuActions}
          onDismiss={() => setMenu(null)}
        />
      ) : null}

      <AlertDialog open={pendingExclude != null} onOpenChange={(open) => { if (!open) setPendingExclude(null); }}>
        <AlertDialogContent>
          <AlertDialogTitle>Exclude this sample?</AlertDialogTitle>
          <AlertDialogDescription>
            Excluding is terminal: the record stays visible but cannot be reviewed or reactivated from this editor.
          </AlertDialogDescription>
          <AlertDialogActions>
            <AlertDialogCancel>Keep sample</AlertDialogCancel>
            <AlertDialogConfirm onClick={() => {
              const sample = pendingExclude;
              setPendingExclude(null);
              if (sample) void applyStatus(sample, "skipped");
            }}>Exclude</AlertDialogConfirm>
          </AlertDialogActions>
        </AlertDialogContent>
      </AlertDialog>

      {bulkOpen ? (
        <BulkTrimPanel
          api={api}
          sessionId={sessionId}
          samples={samples}
          onApplied={(affectedIds) => {
            setBulkOpen(false);
            const launchCapture = bulkLaunchCapture.current;
            bulkLaunchCapture.current = null;
            const applyCapture = commitCaptureRef.current;
            const guard: EditorCommitCapture = {
              dirty: launchCapture?.dirty === true || applyCapture.dirty,
              pending: launchCapture?.pending === true || applyCapture.pending || coordinator.hasPending(),
              failed: launchCapture?.failed === true || applyCapture.failed ||
                (activeIdRef.current != null && coordinator.hasFailure(activeIdRef.current)),
            };
            notify(`Bulk trim applied to ${affectedIds.length} sample${affectedIds.length === 1 ? "" : "s"}`, "success");
            const selectedId = activeIdRef.current;
            const selectionToken = selectionRequest.current;
            const editMark = draftEdits.current;
            void loadSamples().then(() => {
              const afterCapture = commitCaptureRef.current;
              const target = bulkRefreshSelectionId(
                selectedId,
                activeIdRef.current,
                selectionToken,
                selectionRequest.current,
                editMark,
                draftEdits.current,
                {
                  dirty: guard.dirty || afterCapture.dirty,
                  pending: guard.pending || afterCapture.pending || coordinator.hasPending(),
                  failed: guard.failed || afterCapture.failed ||
                    (selectedId != null && coordinator.hasFailure(selectedId)),
                },
              );
              // A clean same-id selection reloads authoritative detail without
              // writing; any local draft/pending/failed state stays untouched.
              if (target) void selectSample(target);
            });
          }}
          onClose={() => {
            bulkLaunchCapture.current = null;
            setBulkOpen(false);
          }}
        />
      ) : null}
    </div>
  );
}
