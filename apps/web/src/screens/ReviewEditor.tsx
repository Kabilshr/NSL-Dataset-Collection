import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Sample, SampleDetail, SessionDetail, TimelineChunk } from "@nsl/contracts";
import { errorMessage, isApiError } from "../api/client";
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
import { parseMilliseconds, validSelection } from "../lib/review-bounds";
import type { LastValidDraft } from "../lib/review-effective-bounds";
import {
  effectiveDraftInterval,
  endFieldEdit,
  sliderRangeEdit,
  startFieldEdit,
  type Draft,
} from "../lib/review-editor-draft";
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
  mergeSampleDetail,
  reviewEditControls,
  selectionStartPlan,
  shouldApplyLoadedDraft,
} from "../lib/review-editor-sync";
import { useApp } from "../state/AppProvider";

type RetryAction = "load" | "select" | "approve" | null;

interface MenuState {
  sampleId: string;
  x: number;
  y: number;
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
): { text: string; srOnly: boolean } {
  if (!active) return { text: "Select a sample to review.", srOnly: false };
  if (selectionValid) {
    return {
      text: "Selection bounds are valid and inside the verified edit window.",
      srOnly: true,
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
  const [samples, setSamples] = useState<Sample[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loadedAnnotation, setLoadedAnnotation] = useState<SampleDetail | null>(null);
  const active = loadedAnnotation?.id === activeId && loadedAnnotation.sessionId === sessionId
    ? loadedAnnotation
    : null;
  const [draft, setDraft] = useState<Draft>({ start: "", end: "" });
  const [saving, setSaving] = useState(false);
  const [mediaDurationMs, setMediaDurationMs] = useState(0);
  const [playheadMs, setPlayheadMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [chunks, setChunks] = useState<TimelineChunk[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusFailedId, setStatusFailedId] = useState<string | null>(null);
  const [retryAction, setRetryAction] = useState<RetryAction>(null);
  const [conflict, setConflict] = useState(false);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [pendingExclude, setPendingExclude] = useState<Sample | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const pendingReview = useRef<PendingReview | null>(null);
  const activeThumb = useRef(0);
  const previousSlider = useRef<[number, number] | null>(null);
  const samplesRef = useRef<Sample[]>([]);
  const listRequest = useRef(0);
  const selectionRequest = useRef(0);
  const requestedSample = useRef<string | null>(null);
  const activeIdRef = useRef<string | null>(null);
  const draftEdits = useRef(0);
  const lastValidDraft = useRef<LastValidDraft | null>(null);
  const savingRef = useRef(false);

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
    if (requestedSample.current === next.id) setLoadedAnnotation(next);
    const replace = (list: Sample[]) => mergeSampleDetail(list, next);
    samplesRef.current = replace(samplesRef.current);
    setSamples(replace);
  }, []);

  const selectSample = useCallback(async (id: string) => {
    const request = ++selectionRequest.current;
    const plan = selectionStartPlan(activeIdRef.current, id);
    const editMark = draftEdits.current;
    activeIdRef.current = id;
    requestedSample.current = id;
    pendingReview.current = null;
    previousSlider.current = null;
    setActiveId(id);
    // A same-id reload must not leave the prior annotation actionable while the
    // fresh detail is in flight, nor replace the current draft until it loads.
    setLoadedAnnotation(null);
    lastValidDraft.current = null;
    setSaveError(null);
    setStatusError(null);
    setRetryAction(null);
    setConflict(false);
    if (plan.resetDraftFromRow) {
      const row = samplesRef.current.find((sample) => sample.id === id);
      if (row) {
        setDraft({ start: String(row.startMs ?? ""), end: String(row.endMs ?? "") });
      }
    }
    try {
      let sample = await api.getSample(id);
      if (request !== selectionRequest.current) return;
      if (samplesRef.current.some((candidate) => candidate.id === id && candidate.version > sample.version)) {
        sample = await api.getSample(id);
        if (request !== selectionRequest.current) return;
      }
      // Keep sidebar/overview geometry in sync with the authoritative detail.
      mergeDetail(sample);
      if (shouldApplyLoadedDraft(editMark, draftEdits.current)) {
        setDraft({ start: String(sample.startMs ?? ""), end: String(sample.endMs ?? "") });
      }
    } catch (err) {
      if (request !== selectionRequest.current) return;
      setSaveError(`Could not load this annotation: ${errorMessage(err)}`);
      setRetryAction("select");
    }
  }, [api, mergeDetail]);

  useEffect(() => {
    if (!loaded || savingRef.current) return;
    if (activeId && samples.some((sample) => sample.id === activeId)) return;
    const first = initialReviewSampleId(samples);
    if (first) void selectSample(first);
  }, [activeId, loaded, samples, selectSample]);

  const durationMs = detail?.durationMs || mediaDurationMs;
  const startMs = parseMilliseconds(draft.start);
  const endMs = parseMilliseconds(draft.end);
  const editWindow = useMemo(
    () => active ? sampleEditWindow(active, durationMs) : null,
    [active, durationMs],
  );
  const trustedWindow = editWindow?.kind === "window";
  const limits = trustedWindow ? windowLimits(editWindow) : null;
  const selectionValid = trustedWindow && editWindow
    ? selectionValidInWindow(editWindow, startMs, endMs, durationMs)
    : false;
  const { editDisabled, sliderDisabled, approveDisabled } = reviewEditControls(active, {
    saving,
    trustedWindow,
    hasLimits: limits !== null,
    selectionValid,
    durationMs,
  });
  const draftEditContext = { active, durationMs, editWindow };
  const effectiveInterval = effectiveDraftInterval(
    { draft, lastValidDraft: lastValidDraft.current },
    draftEditContext,
  );
  const effectiveStartMs = effectiveInterval?.startMs ?? null;
  const effectiveEndMs = effectiveInterval?.endMs ?? null;
  const sliderMin = limits?.start ?? 0;
  const sliderMax = Math.max(sliderMin + 1, (limits?.end ?? durationMs) || 1);
  const sliderStart = Math.min(Math.max(sliderMin, effectiveStartMs ?? startMs ?? sliderMin), sliderMax);
  const sliderEnd = Math.min(Math.max(sliderStart, effectiveEndMs ?? endMs ?? sliderMin), sliderMax);
  const progress = useMemo(() => reviewProgress(samples), [samples]);
  const nextId = useMemo(() => nextReviewSampleId(samples, activeId), [samples, activeId]);
  const dirty = useMemo(() => {
    if (!active) return false;
    const savedStart = active.startMs ?? null;
    const savedEnd = active.endMs ?? null;
    return startMs !== savedStart || endMs !== savedEnd;
  }, [active, startMs, endMs]);
  const overviewDraft = useMemo<OverviewDraftBounds | null>(() => {
    if (!active || !activeId || active.id !== activeId) return null;
    if (effectiveStartMs === null || effectiveEndMs === null) return null;
    return { id: active.id, startMs: effectiveStartMs, endMs: effectiveEndMs };
  }, [active, activeId, effectiveStartMs, effectiveEndMs]);
  const feedback = boundsFeedback(!!active, selectionValid, trustedWindow);

  const approve = useCallback(async () => {
    if (!active || active.labelOrdinal <= 0 || isTerminalState(active.state) || savingRef.current) return;
    const start = parseMilliseconds(draft.start);
    const end = parseMilliseconds(draft.end);
    if (start === null || end === null || !validSelection(start, end, durationMs)) {
      setSaveError("Enter whole-millisecond Start and End values with Start before End and End within the source duration.");
      setRetryAction(null);
      setConflict(false);
      return;
    }
    if (!trustedWindow || !editWindow) {
      setSaveError(editWindow
        ? windowFeedback(editWindow)
        : "No verified edit window; approval cannot be confirmed.");
      setRetryAction(null);
      setConflict(false);
      return;
    }
    if (!selectionValidInWindow(editWindow, start, end, durationMs)) {
      setSaveError(`Keep the selection inside the verified window ${editWindow.start}–${editWindow.end} ms.`);
      setRetryAction(null);
      setConflict(false);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    setRetryAction(null);
    setConflict(false);
    try {
      const result = await approveSample({
        api,
        active,
        start,
        end,
        pending: pendingReview.current,
        onBoundsSaved: (saved) => {
          pendingReview.current = { id: saved.id, version: saved.version, start, end };
          mergeDetail(saved);
          if (requestedSample.current === saved.id) {
            setDraft({ start: String(saved.startMs ?? start), end: String(saved.endMs ?? end) });
          }
        },
      });
      pendingReview.current = null;
      mergeDetail(result.reviewed);
      if (requestedSample.current === result.reviewed.id) {
        setDraft({
          start: String(result.reviewed.startMs ?? start),
          end: String(result.reviewed.endMs ?? end),
        });
      }
      notify("Approved", "success");
      void refreshStats();
      savingRef.current = false;
      setSaving(false);
      const following = nextReviewSampleId(samplesRef.current, result.reviewed.id);
      if (following && following !== result.reviewed.id) await selectSample(following);
    } catch (err) {
      if (err instanceof ApproveSampleError) {
        pendingReview.current = err.pending;
        const cause = err.cause;
        if (isApiError(cause) && (cause.code === "version_conflict" || cause.code === "conflict")) {
          setSaveError("This annotation changed elsewhere. Reload the latest version before approving.");
          setRetryAction("select");
          setConflict(true);
        } else {
          setSaveError(`${err.message}. Your draft is preserved; retry or reload.`);
          setRetryAction("approve");
          setConflict(false);
        }
      } else {
        setSaveError(`Approval did not complete: ${errorMessage(err)}. Your draft is preserved; retry or reload.`);
        setRetryAction("approve");
        setConflict(false);
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [active, api, draft, durationMs, editWindow, mergeDetail, notify, refreshStats, selectSample, trustedWindow]);

  const retry = useCallback(() => {
    const action = retryAction;
    setSaveError(null);
    setRetryAction(null);
    setConflict(false);
    if (action === "approve") void approve();
    else if (action === "select" && activeId) void selectSample(activeId);
    else void loadSamples();
  }, [activeId, approve, loadSamples, retryAction, selectSample]);

  const applyStatus = useCallback(async (sample: Sample, state: ManualStatus) => {
    if (savingRef.current) return;
    const persisted = active?.id === sample.id
      ? active
      : samplesRef.current.find((candidate) => candidate.id === sample.id) ?? sample;
    if (state === "reviewed") {
      const window = sampleEditWindow(persisted, durationMs);
      if (window.kind !== "window" || !hasValidSavedBounds(persisted, durationMs, windowLimits(window))) {
        setStatusError(window.kind === "window"
          ? "The saved bounds are not a valid interval inside the verified window."
          : "No verified edit window; this sample cannot be marked reviewed.");
        return;
      }
    }
    savingRef.current = true;
    setSaving(true);
    setStatusError(null);
    setStatusFailedId(null);
    setMenu(null);
    try {
      const updated = await api.updateSample(persisted.id, {
        expectedVersion: persisted.version,
        state,
      });
      mergeDetail(updated);
      if (active?.id === updated.id) {
        setDraft({ start: String(updated.startMs ?? ""), end: String(updated.endMs ?? "") });
      }
      notify(state === "reviewed" ? "Marked reviewed" : state === "skipped" ? "Excluded" : "Approval removed", "success");
      void refreshStats();
    } catch (err) {
      setStatusFailedId(persisted.id);
      if (isApiError(err) && (err.code === "version_conflict" || err.code === "conflict")) {
        setStatusError("This sample changed elsewhere. Reload it before changing its status.");
      } else {
        setStatusError(`Status change failed: ${errorMessage(err)}`);
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [active, api, durationMs, mergeDetail, notify, refreshStats]);

  const menuSample = menu ? samples.find((sample) => sample.id === menu.sampleId) ?? null : null;
  const menuActions = useMemo<AnnotationMenuAction[]>(() => {
    if (!menuSample) return [];
    const isActive = active?.id === menuSample.id;
    const window = sampleEditWindow(isActive ? active ?? menuSample : menuSample, durationMs);
    return statusActions(isActive ? active ?? menuSample : menuSample, {
      dirty: isActive && dirty,
      saving,
      durationMs,
      window: windowLimits(window),
      windowTrusted: window.kind === "window",
    }).map((action) => ({
      label: action.label,
      hint: action.hint,
      unavailable: action.disabledReason,
      run: () => {
        if (action.key === "terminal") return;
        if (action.state === "skipped") setPendingExclude(isActive ? active ?? menuSample : menuSample);
        else if (action.state) void applyStatus(menuSample, action.state);
      },
    }));
  }, [active, applyStatus, dirty, durationMs, menuSample, saving]);

  function openMenu(sample: Sample, anchor: DOMRect) {
    setMenu({ sampleId: sample.id, x: anchor.left, y: anchor.bottom });
  }

  function onSliderChange(values: number[]) {
    const next: [number, number] = [Math.round(values[0] ?? sliderMin), Math.round(values[1] ?? sliderEnd)];
    const previous = previousSlider.current ?? [sliderStart, sliderEnd];
    const startDelta = Math.abs(next[0] - previous[0]);
    const endDelta = Math.abs(next[1] - previous[1]);
    if (endDelta > startDelta) activeThumb.current = 1;
    else if (startDelta > endDelta) activeThumb.current = 0;
    previousSlider.current = next;
    draftEdits.current += 1;
    const edited = sliderRangeEdit(
      { draft, lastValidDraft: lastValidDraft.current },
      next,
      draftEditContext,
    );
    lastValidDraft.current = edited.lastValidDraft;
    setDraft(edited.draft);
  }

  function onSliderCommit(values: number[]) {
    const index = activeThumb.current;
    const target = Math.round(values[index] ?? values[0] ?? sliderMin);
    if (Number.isSafeInteger(target)) playerRef.current?.seekTo(target);
  }

  return (
    <div className="editor review-editor">
      <h1 className="sr-only">Review {detail?.participantCode ?? sessionId.slice(0, 10)}</h1>
      <header className="editor-header review-editor-header">
        <div className="row" style={{ gap: 8 }}>
          <Button size="sm" onClick={onBack}>← Recordings</Button>
          <strong>{detail?.participantCode ?? sessionId.slice(0, 10)}</strong>
          <span className="review-progress" role="status" aria-label="Review progress">
            {progress.positive.reviewed} of {progress.positive.total} approved
          </span>
          <span className={`editor-save editor-save-${saving ? "saving" : saveError || statusError ? "failed" : "idle"}`}>
            {saving ? "Saving…" : saveError || statusError ? "Action failed" : ""}
          </span>
          <Button size="sm" onClick={() => setBulkOpen(true)} disabled={!loaded}>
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
                if (!savingRef.current && id !== activeIdRef.current) void selectSample(id);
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
              boundsEditVersion={draftEdits.current}
              durationHintMs={detail?.durationMs ?? 0}
              onDurationChange={setMediaDurationMs}
              onPositionChange={setPlayheadMs}
              onPlayingChange={setPlaying}
              onNext={nextId && nextId !== activeId
                ? () => { if (!savingRef.current) void selectSample(nextId); }
                : undefined}
              nextDisabled={saving}
            />
          </div>

          <ReviewOverview
            durationMs={durationMs}
            samples={samples}
            activeId={activeId}
            draftBounds={overviewDraft}
            chunks={chunks}
            playheadMs={playheadMs}
            onSelect={(id) => {
              if (!savingRef.current && id !== activeIdRef.current) void selectSample(id);
            }}
            onSeek={(ms) => playerRef.current?.seekTo(ms)}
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
                    draftEdits.current += 1;
                    const edited = startFieldEdit(
                      { draft, lastValidDraft: lastValidDraft.current },
                      event.target.value,
                      draftEditContext,
                    );
                    lastValidDraft.current = edited.lastValidDraft;
                    setDraft(edited.draft);
                  }}
                  onBlur={() => {
                    if (effectiveStartMs !== null) playerRef.current?.seekTo(effectiveStartMs);
                  }}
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
                    draftEdits.current += 1;
                    const edited = endFieldEdit(
                      { draft, lastValidDraft: lastValidDraft.current },
                      event.target.value,
                      draftEditContext,
                    );
                    lastValidDraft.current = edited.lastValidDraft;
                    setDraft(edited.draft);
                  }}
                  onBlur={() => {
                    if (effectiveEndMs !== null) playerRef.current?.seekTo(effectiveEndMs);
                  }}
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
                action={retryAction
                  ? <Button size="sm" onClick={retry}>{conflict ? "Reload" : "Retry"}</Button>
                  : undefined}
              >
                {saveError}
              </Banner>
            ) : null}
            {statusError ? (
              <Banner
                tone="error"
                title="Status change failed"
                action={statusFailedId ? <Button size="sm" onClick={() => void selectSample(statusFailedId)}>Reload</Button> : undefined}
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
            notify(`Bulk trim applied to ${affectedIds.length} sample${affectedIds.length === 1 ? "" : "s"}`, "success");
            const selectedId = activeIdRef.current;
            const selectionToken = selectionRequest.current;
            const editMark = draftEdits.current;
            void loadSamples().then(() => {
              // A newer selection, or edits made while the list refreshed, own
              // the current detail; an old captured selection must not override them.
              const target = bulkRefreshSelectionId(
                selectedId,
                activeIdRef.current,
                selectionToken,
                selectionRequest.current,
                editMark,
                draftEdits.current,
              );
              if (target) void selectSample(target);
            });
          }}
          onClose={() => setBulkOpen(false)}
        />
      ) : null}
    </div>
  );
}
