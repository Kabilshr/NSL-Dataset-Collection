import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Sample, SampleDetail, SessionDetail } from "@nsl/contracts";
import { errorMessage, isApiError } from "../api/client";
import { Banner } from "../components/Banner";
import { ExportApprovedClips } from "../components/ExportApprovedClips";
import { ReviewSampleList } from "../components/ReviewSampleList";
import { ReviewSourcePlayer, type ReviewSourcePlayerHandle } from "../components/ReviewSourcePlayer";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Slider } from "../components/ui/slider";
import { approveSample, ApproveSampleError, type PendingReview } from "../lib/approve-sample";
import { formatTimestamp } from "../lib/format";
import { parseMilliseconds, validSelection } from "../lib/review-bounds";
import { reviewProgress } from "../lib/review-progress";
import { initialReviewSampleId, nextReviewSampleId } from "../lib/review-selection";
import { useApp } from "../state/AppProvider";

type RetryAction = "load" | "select" | "approve" | null;

interface Draft {
  start: string;
  end: string;
}

/**
 * Primary review path: pick a sign repetition, inspect the immutable source in
 * one native video, adjust the selection, and approve once. Advanced timeline
 * editing stays in the preserved domain components but is not rendered here.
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
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [retryAction, setRetryAction] = useState<RetryAction>(null);
  const [conflict, setConflict] = useState(false);
  const pendingReview = useRef<PendingReview | null>(null);
  const activeThumb = useRef(0);
  const previousSlider = useRef<[number, number] | null>(null);
  const samplesRef = useRef<Sample[]>([]);
  const listRequest = useRef(0);
  const selectionRequest = useRef(0);
  const requestedSample = useRef<string | null>(null);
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

  const selectSample = useCallback(async (id: string) => {
    const request = ++selectionRequest.current;
    requestedSample.current = id;
    pendingReview.current = null;
    previousSlider.current = null;
    setActiveId(id);
    setSaveError(null);
    setRetryAction(null);
    setConflict(false);
    const row = samplesRef.current.find((sample) => sample.id === id);
    if (row) {
      setDraft({ start: String(row.startMs ?? ""), end: String(row.endMs ?? "") });
    }
    try {
      let sample = await api.getSample(id);
      if (request !== selectionRequest.current) return;
      if (samplesRef.current.some((candidate) => candidate.id === id && candidate.version > sample.version)) {
        sample = await api.getSample(id);
        if (request !== selectionRequest.current) return;
      }
      setLoadedAnnotation(sample);
      setDraft({ start: String(sample.startMs ?? ""), end: String(sample.endMs ?? "") });
    } catch (err) {
      if (request !== selectionRequest.current) return;
      setSaveError(`Could not load this annotation: ${errorMessage(err)}`);
      setRetryAction("select");
    }
  }, [api]);

  const mergeDetail = useCallback((next: SampleDetail) => {
    if (requestedSample.current === next.id) setLoadedAnnotation(next);
    const replace = (list: Sample[]) => list.map((sample) => (sample.id === next.id ? next : sample));
    samplesRef.current = replace(samplesRef.current);
    setSamples(replace);
  }, []);

  useEffect(() => {
    if (!loaded || savingRef.current) return;
    if (activeId && samples.some((sample) => sample.id === activeId)) return;
    const first = initialReviewSampleId(samples);
    if (first) void selectSample(first);
  }, [activeId, loaded, samples, selectSample]);

  const durationMs = detail?.durationMs || mediaDurationMs;
  const startMs = parseMilliseconds(draft.start);
  const endMs = parseMilliseconds(draft.end);
  const selectionValid = validSelection(startMs, endMs, durationMs);
  const sliderMax = Math.max(1, durationMs || (endMs ?? 0) || 1);
  const sliderStart = Math.min(Math.max(0, startMs ?? 0), sliderMax);
  const sliderEnd = Math.min(Math.max(sliderStart, endMs ?? 0), sliderMax);
  const progress = useMemo(() => reviewProgress(samples), [samples]);

  const approve = useCallback(async () => {
    if (!active || active.labelOrdinal <= 0 || savingRef.current) return;
    const start = parseMilliseconds(draft.start);
    const end = parseMilliseconds(draft.end);
    if (start === null || end === null || !validSelection(start, end, durationMs)) {
      setSaveError("Enter whole-millisecond Start and End values with Start before End and End within the source duration.");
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
  }, [active, api, draft, durationMs, mergeDetail, notify, refreshStats, selectSample]);

  const retry = useCallback(() => {
    const action = retryAction;
    setSaveError(null);
    setRetryAction(null);
    setConflict(false);
    if (action === "approve") void approve();
    else if (action === "select" && activeId) void selectSample(activeId);
    else void loadSamples();
  }, [activeId, approve, loadSamples, retryAction, selectSample]);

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
          <span className={`editor-save editor-save-${saving ? "saving" : saveError ? "failed" : "idle"}`}>
            {saving ? "Saving…" : saveError ? "Action failed" : ""}
          </span>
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
              onSelect={(id) => { if (!savingRef.current) void selectSample(id); }}
            />
          ) : null}
        </aside>

        <main className="review-main">
          <div className="review-player">
            <ReviewSourcePlayer
              ref={playerRef}
              src={api.sourceUrl(sessionId)}
              sampleId={activeId}
              startMs={startMs}
              endMs={endMs}
              durationHintMs={detail?.durationMs ?? 0}
              onDurationChange={setMediaDurationMs}
            />
          </div>

          <section className="review-edit" aria-label="Selection bounds">
            <div className="review-edit-fields">
              <label className="field">
                <span className="field-label">Start (ms)</span>
                <Input
                  type="number"
                  min={0}
                  inputMode="numeric"
                  value={draft.start}
                  onChange={(event) => setDraft((current) => ({ ...current, start: event.target.value }))}
                  onBlur={() => {
                    const start = parseMilliseconds(draft.start);
                    if (start !== null) playerRef.current?.seekTo(start);
                  }}
                  disabled={!active || saving}
                />
              </label>
              <label className="field">
                <span className="field-label">End (ms)</span>
                <Input
                  type="number"
                  min={0}
                  inputMode="numeric"
                  value={draft.end}
                  onChange={(event) => setDraft((current) => ({ ...current, end: event.target.value }))}
                  onBlur={() => {
                    const end = parseMilliseconds(draft.end);
                    if (end !== null) playerRef.current?.seekTo(end);
                  }}
                  disabled={!active || saving}
                />
              </label>
              <span className={selectionValid ? "hint" : "form-error"} role={selectionValid ? undefined : "status"}>
                {!active
                  ? "Select a sample to review."
                  : selectionValid
                    ? `Selection ${formatTimestamp(endMs! - startMs!)}`
                    : "Enter whole-millisecond Start and End with Start before End."}
              </span>
            </div>
            <Slider
              className="review-range"
              min={0}
              max={sliderMax}
              step={10}
              value={[sliderStart, sliderEnd]}
              disabled={!active || !selectionValid || durationMs <= 0 || saving}
              aria-label="Selection bounds"
              thumbAriaLabel={(index) => index === 0 ? "Selection start" : "Selection end"}
              thumbAriaText={(_index, value) => `${value} milliseconds`}
              onThumbActivate={(index) => { activeThumb.current = index; }}
              onValueChange={(values) => {
                const next: [number, number] = [Math.round(values[0] ?? 0), Math.round(values[1] ?? 0)];
                const previous = previousSlider.current ?? [sliderStart, sliderEnd];
                const startDelta = Math.abs(next[0] - previous[0]);
                const endDelta = Math.abs(next[1] - previous[1]);
                if (endDelta > startDelta) activeThumb.current = 1;
                else if (startDelta > endDelta) activeThumb.current = 0;
                previousSlider.current = next;
                setDraft({ start: String(next[0]), end: String(next[1]) });
              }}
              onValueCommit={(values) => {
                const index = activeThumb.current;
                const target = Math.round(values[index] ?? values[0] ?? 0);
                if (Number.isSafeInteger(target)) playerRef.current?.seekTo(target);
              }}
            />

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
          </section>
        </main>
      </div>

      <footer className="editor-actions review-actions">
        <Button
          variant="primary"
          aria-busy={saving}
          disabled={!active || active.labelOrdinal <= 0 || saving}
          onClick={() => void approve()}
        >
          Approve &amp; Next
        </Button>
      </footer>
    </div>
  );
}
