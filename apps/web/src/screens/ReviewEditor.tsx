import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Ellipsis, ListChecks } from "lucide-react";
import type { Sample, SampleDetail, SampleState, SessionDetail } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { SourcePreview, type SourcePreviewHandle } from "../components/SourcePreview";
import { playbackDiagnosticRuntime } from "../lib/playback-diagnostics";
import { Timeline } from "../components/Timeline";
import { TimelineAnnotationMenu, type AnnotationMenuAction } from "../components/TimelineAnnotationMenu";
import { BulkTrimPanel } from "../components/BulkTrimPanel";
import { ActivityTrack, type ActivityPoints } from "../components/ActivityTrack";
import { NEGATIVE_CLASSES, NegativePanel } from "../components/NegativePanel";
import { ProcessPanel } from "../components/ProcessPanel";
import { SampleBrowser } from "../components/SampleBrowser";
import { SampleOverview, AnnotationDetails } from "../components/SampleOverview";
import { ReviewProgress } from "../components/ReviewProgress";
import { reviewProgress } from "../lib/review-progress";
import { rejectedAttemptRanges, timelineSelectionRange } from "../lib/review-timeline";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { Input, Textarea } from "../components/ui/input";
import { Select } from "../components/ui/select";
import { Toggle } from "../components/ui/toggle";
import { Sheet, SheetContent } from "../components/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../components/ui/tooltip";
import { useApp } from "../state/AppProvider";

type SaveState = "idle" | "saving" | "saved" | "failed";

const STATE_FILTERS: Array<{ value: SampleState | ""; label: string }> = [
  { value: "proposed", label: "Proposed" },
  { value: "", label: "All" },
  { value: "reviewed", label: "Approved" },
  { value: "invalid", label: "Rejected" },
  { value: "skipped", label: "Skipped" },
  { value: "pending", label: "Pending" },
];

const INSPECTOR_ACTIONS = ["Trim", "Relabel", "Details"] as const;
type InspectorAction = typeof INSPECTOR_ACTIONS[number];
const ReviewSampleBrowser = memo(SampleBrowser);

export function ReviewEditor({ sessionId, onBack }: { sessionId: string; onBack: () => void }) {
  const { api, health, notify, refreshStats } = useApp();
  const previewRef = useRef<SourcePreviewHandle | null>(null);
  const diagnosticRuntime = useMemo(() => playbackDiagnosticRuntime(health), [health]);
  const samplesToggle = useRef<HTMLButtonElement | null>(null);
  const inspectorToggle = useRef<HTMLButtonElement | null>(null);
  const inspectorTools = useRef<HTMLDivElement | null>(null);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [samples, setSamples] = useState<Sample[]>([]);
  const [search, setSearch] = useState("");
  const [stateFilter, setStateFilter] = useState<SampleState | "">("proposed");
  const [classFilter, setClassFilter] = useState<"all" | "positive" | "negative">("all");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loadedAnnotation, setActive] = useState<SampleDetail | null>(null);
  const active = loadedAnnotation?.id === activeId && loadedAnnotation.sessionId === sessionId ? loadedAnnotation : null;
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [draft, setDraft] = useState<{ start: string; end: string; note: string }>({ start: "", end: "", note: "" });
  const [gestureDraft, setGestureDraft] = useState<{ id: string; start: string; end: string } | null>(null);
  const [annotationMenu, setAnnotationMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [playheadMs, setPlayheadMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [seekRequest, setSeekRequest] = useState<number | null>(null);
  const [zoom, setZoom] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [thumbCount, setThumbCount] = useState(40);
  const [showBulk, setShowBulk] = useState(false);
  const [showNegative, setShowNegative] = useState(false);
  const [showProcess, setShowProcess] = useState(false);
  const [showActivity, setShowActivity] = useState(false);
  const [activity, setActivity] = useState<ActivityPoints>([]);
  const [protectedRanges, setProtectedRanges] = useState<Array<{ start: number; end: number }>>([]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [labelChoice, setLabelChoice] = useState("");
  const [inspectorAction, setInspectorAction] = useState<InspectorAction | null>(null);
  const requestedSample = useRef<string | null>(null);
  const selectionRequest = useRef(0);
  const previousFilter = useRef("");
  const selectionAnchor = useRef<string | null>(null);
  const listRequest = useRef(0);
  const timelineEditing = useRef(false);
  const samplesRef = useRef<Sample[]>([]);
  const commitQueue = useRef<Promise<unknown>>(Promise.resolve());
  const [narrow, setNarrow] = useState(false);
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const [timelineHeight, setTimelineHeight] = useState(() => {
    if (typeof window === "undefined") return 190;
    const saved = Number(window.localStorage.getItem("nsl.editor.timelineHeight"));
    return Number.isFinite(saved) && saved >= 140 && saved <= 420 ? saved : 190;
  });
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const timelineResize = useRef<{ y0: number; h0: number; pointerId: number } | null>(null);

  const durationMs = useMemo(() => {
    if (detail?.durationMs) return detail.durationMs;
    return samples.length ? samples.reduce((end, sample) => Math.max(end, sample.endMs ?? 0), 0) + 1000 : 0;
  }, [detail, samples]);
  const verifiedDuration = detail?.durationMs ?? 0;
  const timelineView = useMemo(() => zoom.end > zoom.start ? zoom : (
    { start: 0, end: Math.max(1000, durationMs) }
  ), [durationMs, zoom]);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return samples.filter((s) => {
      if (stateFilter && s.state !== stateFilter) return false;
      if (classFilter === "positive" && s.labelOrdinal === 0) return false;
      if (classFilter === "negative" && s.labelOrdinal !== 0) return false;
      if (!query) return true;
      return (
        (s.labelNe ?? "").toLowerCase().includes(query) ||
        (s.signId ?? "").toLowerCase().includes(query) ||
        (s.expectedLabelEn ?? s.labelEn ?? "").toLowerCase().includes(query) ||
        (s.effectiveSignId ?? "").toLowerCase().includes(query) ||
        (s.effectiveLabelNe ?? "").toLowerCase().includes(query) ||
        (s.effectiveLabelEn ?? "").toLowerCase().includes(query)
      );
    });
  }, [samples, search, stateFilter, classFilter]);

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
      setDetail(session);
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
      samplesRef.current = next;
      setSamples(next);
      setZoom((z) => (z.end > z.start ? z : { start: 0, end: session.durationMs ?? 0 }));
    } catch (err) {
      if (request === listRequest.current) setError(errorMessage(err));
    }
  }, [api, sessionId]);

  useEffect(() => {
    void loadSamples();
    return () => { listRequest.current++; };
  }, [loadSamples]);

  useEffect(() => {
    let cancelled = false;
    void api.getTimeline(sessionId).then(({ events }) => {
      if (!cancelled) setProtectedRanges(rejectedAttemptRanges(events ?? []));
    }).catch((error: unknown) => {
      if (!cancelled) setError(`Could not load protected attempts: ${errorMessage(error)}`);
    });
    return () => { cancelled = true; };
  }, [api, sessionId]);

  useEffect(() => {
    window.localStorage.setItem("nsl.editor.timelineHeight", String(timelineHeight));
  }, [timelineHeight]);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 960px)");
    const apply = () => {
      setNarrow(query.matches);
      if (query.matches) {
        setLeftOpen(false);
        setRightOpen(false);
      }
    };
    apply();
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, []);

  const clampTimeline = useCallback((height: number) => {
    const available = layoutRef.current?.clientHeight ?? 700;
    return Math.round(Math.max(140, Math.min(Math.min(420, available - 200), height)));
  }, []);

  const beginTimelineResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    timelineResize.current = { y0: event.clientY, h0: timelineHeight, pointerId: event.pointerId };
  }, [timelineHeight]);

  const moveTimelineResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const drag = timelineResize.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setTimelineHeight(clampTimeline(drag.h0 - (event.clientY - drag.y0)));
  }, [clampTimeline]);

  const endTimelineResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const drag = timelineResize.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    timelineResize.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  }, []);

  const selectSample = useCallback(async (id: string, replaceSelection = true, seek = true) => {
    const request = ++selectionRequest.current;
    requestedSample.current = id;
    setSeekRequest(null);
    setActiveId(id);
    if (replaceSelection) setSelectedIds([id]);
    setSaveState("idle");
    try {
      let sample = await api.getSample(id);
      if (request !== selectionRequest.current) return;
      if (samplesRef.current.some((row) => row.id === id && row.version > sample.version)) {
        sample = await api.getSample(id);
        if (request !== selectionRequest.current) return;
      }
      setActive(sample);
      setInspectorAction((action) => action === "Details" ? null : action);
      setDraft({ start: String(sample.startMs ?? ""), end: String(sample.endMs ?? ""), note: sample.note ?? "" });
      setLabelChoice(sample.effectiveSignId ?? sample.signId ?? "");
      if (seek && sample.startMs != null) {
        setSeekRequest(sample.startMs);
        setPlayheadMs(sample.startMs);
      } else {
        setSeekRequest(null);
      }
    } catch (err) {
      if (request === selectionRequest.current) setError(errorMessage(err));
    }
  }, [api]);

  // A filter change should move the inspector into the new list. A click in
  // the timeline can subsequently inspect an annotation outside that list.
  useEffect(() => {
    const filter = JSON.stringify([stateFilter, classFilter, search]);
    const filterChanged = filter !== previousFilter.current;
    previousFilter.current = filter;
    if (activeId && (filterChanged ? filtered : samples).some((sample) => sample.id === activeId)) return;
    const first = filtered[0];
    if (first) void selectSample(first.id, activeId === null);
  }, [activeId, classFilter, filtered, samples, search, selectSample, stateFilter]);

  const mergeDetail = useCallback((next: SampleDetail) => {
    listRequest.current++;
    if (requestedSample.current === next.id) setActive(next);
    const replace = (list: Sample[]) => list.map((s) => (s.id === next.id ? next : s));
    // The next queued gesture can begin before React renders this update.
    samplesRef.current = replace(samplesRef.current);
    setSamples(replace);
  }, []);

  const isDirty = useCallback(() => {
    if (!active) return false;
    const s = Number.parseInt(draft.start, 10);
    const e = Number.parseInt(draft.end, 10);
    return (Number.isFinite(s) && s !== active.startMs) || (Number.isFinite(e) && e !== active.endMs) || draft.note !== (active.note ?? "");
  }, [active, draft]);

  const save = useCallback(async (
    overrides?: { state?: SampleState; negativeClass?: string },
    base = active,
  ): Promise<SampleDetail | null> => {
    if (!base || requestedSample.current !== base.id || timelineEditing.current) return null;
    const start = Number.parseInt(draft.start, 10);
    const end = Number.parseInt(draft.end, 10);
    const patch: Record<string, unknown> = { expectedVersion: base.version };
    if (Number.isFinite(start) && start !== base.startMs) patch.startMs = start;
    if (Number.isFinite(end) && end !== base.endMs) patch.endMs = end;
    if (draft.note !== (base.note ?? "")) patch.note = draft.note;
    if (overrides?.state) patch.state = overrides.state;
    if (overrides?.negativeClass) patch.negativeClass = overrides.negativeClass;
    if (Object.keys(patch).length === 1) return base;
    setSaveState("saving");
    setError(null);
    try {
      const next = await api.updateSample(base.id, patch as never);
      mergeDetail(next);
      if (requestedSample.current === base.id) {
        setDraft({ start: String(next.startMs ?? ""), end: String(next.endMs ?? ""), note: next.note ?? "" });
        setSaveState("saved");
      }
      if (patch.startMs !== undefined || patch.endMs !== undefined || patch.state || patch.negativeClass) {
        await loadSamples();
      }
      void refreshStats();
      return next;
    } catch (err) {
      if (requestedSample.current === base.id) {
        setSaveState("failed");
        setError(errorMessage(err));
      }
      return null;
    }
  }, [active, api, draft, loadSamples, mergeDetail, refreshStats]);

  const advance = useCallback((fromId: string) => {
    const index = filtered.findIndex((s) => s.id === fromId);
    const next = filtered.slice(index + 1).find((s) => s.state !== "reviewed" && s.state !== "invalid") ?? filtered[index + 1];
    if (next) void selectSample(next.id);
  }, [filtered, selectSample]);

  const approve = useCallback(async () => {
    if (!active || saveState === "saving") return;
    const saved = isDirty() ? await save() : active;
    if (!saved) return;
    const next = await save({ state: "reviewed" }, saved);
    if (!next) return;
    notify("Approved", "success");
    if (requestedSample.current === next.id) advance(next.id);
  }, [active, advance, isDirty, notify, save, saveState]);

  const reject = useCallback(async () => {
    if (!active || saveState === "saving") return;
    const next = await save({ state: "invalid" });
    if (!next) return;
    notify("Rejected", "success");
    if (requestedSample.current === next.id) advance(next.id);
  }, [active, advance, notify, save, saveState]);

  // Commits are serialized: a second drag can begin before the first PATCH
  // resolves, and it must use the version produced by that first commit rather
  // than a stale closure value.
  const persistDraft = useCallback((id: string, start: number, end: number, note?: string) => {
    const run = async (): Promise<{ ok: true; unchanged?: boolean } | { ok: false; message: string }> => {
      const target = samplesRef.current.find((s) => s.id === id);
      if (!target || target.sessionId !== sessionId) return { ok: false, message: "This annotation is no longer loaded." };
      const noteChanged = note !== undefined && note !== (target.note ?? "");
      const boundsChanged = target.startMs !== start || target.endMs !== end;
      // Committing identical bounds and note is a no-op: no revision, no flicker.
      if (!boundsChanged && !noteChanged) {
        if (requestedSample.current === id) {
          setDraft((current) => ({ ...current, start: String(start), end: String(end) }));
        }
        return { ok: true, unchanged: true };
      }
      if (boundsChanged && verifiedDuration <= 0) {
        return { ok: false, message: "Source duration is not yet verified." };
      }
      setSaveState("saving");
      setError(null);
      try {
        const patch: Record<string, unknown> = { expectedVersion: target.version };
        if (boundsChanged || noteChanged) { patch.startMs = start; patch.endMs = end; }
        if (noteChanged) patch.note = note;
        const next = await api.updateSample(id, patch as never);
        mergeDetail(next);
        if (requestedSample.current === id) {
          // Keep an in-progress note draft; this action only changes bounds.
          setDraft((current) => ({ ...current, start: String(next.startMs ?? ""), end: String(next.endMs ?? "") }));
        }
        // The PATCH returns the edited sample; the same transaction may have
        // changed automatic coverage rows. Read the authoritative lane again.
        if (boundsChanged) await loadSamples();
        setSaveState("saved");
        void refreshStats();
        return { ok: true };
      } catch (err) {
        const message = errorMessage(err);
        setSaveState("failed");
        setError(message);
        return { ok: false, message };
      }
    };
    const next = commitQueue.current.then(run, run);
    commitQueue.current = next.then(() => undefined, () => undefined);
    return next;
  }, [api, loadSamples, mergeDetail, refreshStats, sessionId, verifiedDuration]);

  const applyProposal = useCallback(async () => {
    if (!active || active.autoStartMs == null || active.autoEndMs == null) return;
    const start = active.autoStartMs;
    const end = active.autoEndMs;
    // The click may arrive while an input still holds focus. Commit any dirty
    // note with the proposal in one revision instead of letting blur save the
    // manual bounds first and swallow the action.
    const note = draft.note;
    setDraft((current) => ({ ...current, start: String(start), end: String(end) }));
    const result = await persistDraft(active.id, start, end, note);
    if (!result.ok) {
      // The displayed draft must not imply a saved state that failed.
      const saved = samplesRef.current.find((sample) => sample.id === active.id);
      if (saved && requestedSample.current === saved.id) {
        // Restore only the bounds this action changed; keep a typed note.
        setDraft((current) => ({
          ...current,
          start: String(saved.startMs ?? ""),
          end: String(saved.endMs ?? ""),
        }));
      }
      notify(result.message, "error");
    }
  }, [active, draft.note, notify, persistDraft]);

  const undo = useCallback(async () => {
    try {
      await commitQueue.current;
      await api.undo(sessionId);
      await loadSamples();
      if (activeId && requestedSample.current === activeId) await selectSample(activeId, false);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [activeId, api, loadSamples, selectSample, sessionId]);

  const redo = useCallback(async () => {
    try {
      await commitQueue.current;
      await api.redo(sessionId);
      await loadSamples();
      if (activeId && requestedSample.current === activeId) await selectSample(activeId, false);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [activeId, api, loadSamples, selectSample, sessionId]);

  const applyLabel = useCallback(async (signId: string) => {
    if (!active) return;
    setSaveState("saving");
    setError(null);
    try {
      const next = await api.correctLabel(active.id, signId, active.version);
      mergeDetail(next);
      if (requestedSample.current === next.id) {
        setLabelChoice(next.effectiveSignId ?? next.signId);
        setSaveState("saved");
      }
      notify(signId === active.signId ? "Expected label restored" : "Label corrected", "success");
    } catch (err) {
      setSaveState("failed");
      setError(errorMessage(err));
    }
  }, [active, api, mergeDetail, notify]);

  const reset = useCallback(async () => {
    if (!active) return;
    setSaveState("saving");
    setError(null);
    try {
      const next = await api.resetSample(active.id, active.version);
      mergeDetail(next);
      if (requestedSample.current === next.id) {
        setDraft({ start: String(next.startMs ?? ""), end: String(next.endMs ?? ""), note: next.note ?? "" });
        setSaveState("saved");
      }
      await loadSamples();
    } catch (err) {
      setSaveState("failed");
      setError(errorMessage(err));
    }
  }, [active, api, loadSamples, mergeDetail]);

  // Workspace shortcuts.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || timelineEditing.current) return;
      const target = event.target as HTMLElement | null;
      if (target && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable)) return;
      const meta = event.metaKey || event.ctrlKey;
      if (meta && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) void redo(); else void undo();
        return;
      }
      if (meta || event.altKey) return;
      switch (event.key) {
        case " ":
          if (target?.closest("button, a[href], [role=button]")) break;
          event.preventDefault();
          previewRef.current?.togglePlay();
          break;
        case "j": void advance(activeId ?? ""); break;
        case "k": {
          const index = filtered.findIndex((s) => s.id === activeId);
          const prev = filtered[Math.max(0, index - 1)];
          if (prev && prev.id !== activeId) void selectSample(prev.id);
          break;
        }
        case "a": void approve(); break;
        case "r": void reject(); break;
        case "i": if (active) { setDraft((d) => ({ ...d, start: String(Math.round(playheadMs)) })); } break;
        case "o": if (active) { setDraft((d) => ({ ...d, end: String(Math.round(playheadMs)) })); } break;
        case "l":
          event.preventDefault();
          previewRef.current?.toggleLoop(); break;
        case "ArrowLeft":
          if (target?.closest("[role=slider], [role=separator]")) break;
          event.preventDefault();
          previewRef.current?.seekTo(Math.max(0, (previewRef.current?.positionMs() ?? 0) - (event.shiftKey ? 1000 : 33)));
          break;
        case "ArrowRight":
          if (target?.closest("[role=slider], [role=separator]")) break;
          event.preventDefault();
          previewRef.current?.seekTo((previewRef.current?.positionMs() ?? 0) + (event.shiftKey ? 1000 : 33));
          break;
        case "Escape":
          setShortcutsOpen(false);
          if (active) {
            setDraft({ start: String(active.startMs ?? ""), end: String(active.endMs ?? ""), note: active.note ?? "" });
          }
          break;
        default: break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, activeId, advance, approve, filtered, playheadMs, redo, reject, selectSample, undo]);

  const selectMany = useCallback((ids: string[], add: boolean) => {
    setSelectedIds((prev) => (add ? [...new Set([...prev, ...ids])] : prev.filter((id) => !ids.includes(id))));
  }, []);

  const toggleSelect = useCallback((id: string, add: boolean) => {
    if (add) {
      setSelectedIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
    }
    if (id !== requestedSample.current || !add) void selectSample(id, !add);
  }, [selectSample]);

  const selectTimelineSample = useCallback((id: string, add: boolean, range = false) => {
    if (range) {
      const ids = timelineSelectionRange(samplesRef.current, selectionAnchor.current ?? requestedSample.current, id);
      setSelectedIds((previous) => [...new Set([...previous, ...ids])]);
    } else {
      selectionAnchor.current = id;
      if (add) {
        setSelectedIds((previous) => previous.includes(id) ? previous.filter((selected) => selected !== id) : [...previous, id]);
      }
    }
    if (!add || range) {
      if (requestedSample.current !== id) void selectSample(id, false);
    }
  }, [selectSample]);

  const openAnnotationMenu = useCallback((id: string, x: number, y: number) => {
    selectTimelineSample(id, false);
    setAnnotationMenu({ id, x, y });
  }, [selectTimelineSample]);

  const seekTimeline = useCallback((ms: number) => {
    setPlayheadMs(ms);
    previewRef.current?.seekTo(ms);
  }, []);

  const startTimelineGesture = useCallback((id: string, kind: "start" | "end" | "move" | "playhead") => {
    timelineEditing.current = kind !== "playhead";
    previewRef.current?.beginScrub(kind === "playhead" ? "playhead" : "trim", kind === "playhead" ? null : id);
    if (kind === "move" && requestedSample.current !== id) void selectSample(id, false, false);
  }, [selectSample]);

  const previewTimelineGesture = useCallback((id: string, start: number, end: number, previewMs?: number) => {
    if (requestedSample.current === id) {
      setGestureDraft({ id, start: String(start), end: String(end) });
    }
    if (previewMs !== undefined) seekTimeline(previewMs);
  }, [seekTimeline]);

  const endTimelineGesture = useCallback((id: string, cancelled: boolean) => {
    timelineEditing.current = false;
    previewRef.current?.endScrub(cancelled, id || null);
    setGestureDraft(null);
  }, []);

  // Progress comes from every sample in the session, never the active filter.
  const progress = useMemo(() => reviewProgress(samples), [samples]);

  const signOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of samples) if (s.signId) map.set(s.signId, s.labelNe ?? s.signId);
    for (const label of detail?.labels ?? []) map.set(label.signId, label.labelNe);
    return [...map.entries()];
  }, [detail, samples]);

  useEffect(() => {
    if (!showActivity || zoom.end <= zoom.start) return () => undefined;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .sessionActivity(sessionId, zoom.start, zoom.end, 240)
        .then((r) => { if (!cancelled) setActivity(r.points); })
        .catch(() => { if (!cancelled) setActivity([]); });
    }, 200);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [api, sessionId, showActivity, zoom]);

  const activityTrack = useMemo(() => (
    <ActivityTrack points={activity} zoom={timelineView} expanded={showActivity}
      onToggle={() => setShowActivity((value) => !value)} />
  ), [activity, showActivity, timelineView]);

  const loadThumbs = useCallback(async (count: number) => {
    const response = await api.sessionThumbs(sessionId, count);
    return response.tiles;
  }, [api, sessionId]);

  const activePosition = filtered.findIndex((s) => s.id === activeId);
  const visibleSelected = filtered.filter((s) => selectedIds.includes(s.id)).length;
  // Only available annotations can be bulk-selected; rejected/skipped rows keep
  // their disabled checkboxes and the header control stays disabled for them.
  const selectableVisible = filtered.filter((s) => s.state !== "invalid" && s.state !== "skipped");
  const overview = active;
  const hasProposal = overview?.autoStartMs != null && overview.autoEndMs != null;
  const liveDraft = gestureDraft?.id === activeId ? gestureDraft : null;
  const displayedBounds = liveDraft ?? draft;
  const menuSample = annotationMenu && samples.find((sample) => sample.id === annotationMenu.id);
  const menuActions: AnnotationMenuAction[] = [];
  if (menuSample) {
    const unavailable = active?.id !== menuSample.id ? "Loading annotation"
      : saveState === "saving" ? "Wait for the current save" : undefined;
    if (menuSample.startMs != null && menuSample.endMs != null) {
      menuActions.push({ label: "Play interval", unavailable, run: () => previewRef.current?.playEdited() });
    }
    if (menuSample.state !== "invalid" && menuSample.state !== "skipped") {
      if (menuSample.autoStartMs != null && menuSample.autoEndMs != null) {
        menuActions.push({ label: "Use proposal", unavailable, run: () => void applyProposal() });
      }
      menuActions.push(
        { label: menuSample.labelOrdinal === 0 ? "Change negative class" : "Correct label",
          unavailable, run: () => { setRightOpen(true); setInspectorAction("Relabel"); } },
      );
      if (menuSample.state !== "reviewed" && menuSample.state !== "exported") {
        menuActions.push({ label: "Approve & next", shortcut: "A", unavailable, run: () => void approve() });
      }
      menuActions.push({ label: "Reject", shortcut: "R", unavailable, run: () => void reject() });
    }
    menuActions.push({ label: "Annotation details", unavailable, run: () => { setRightOpen(true); setInspectorAction("Details"); } });
  }
  const closeInspectorAction = () => {
    inspectorTools.current?.querySelector<HTMLButtonElement>("[aria-expanded=true]")?.focus();
    setInspectorAction(null);
  };
  const onBulkApplied = async (affectedIds: string[]) => {
    setShowBulk(false);
    notify("Bulk trim applied", "success");
    void loadSamples();
    const id = requestedSample.current;
    if (!id || !affectedIds.includes(id)) return;
    setSaveState("saving");
    try {
      const next = await api.getSample(id);
      if (requestedSample.current !== id) return;
      mergeDetail(next);
      setDraft((current) => ({ ...current, start: String(next.startMs ?? ""), end: String(next.endMs ?? "") }));
      setSaveState("saved");
    } catch (err) {
      if (requestedSample.current !== id) return;
      setSaveState("failed");
      setError(errorMessage(err));
    }
  };

  const samplesPanel = (
    <div className="editor-sample-panel">
      <Input type="search" placeholder="Search labels…" value={search}
        onChange={(e) => setSearch(e.target.value)} aria-label="Search samples" />
      <div className="editor-filters">
        <Select value={stateFilter} onChange={(e) => setStateFilter(e.target.value as SampleState | "")} aria-label="Filter by status">
          {STATE_FILTERS.map((f) => <option key={f.value} value={f.value}>Status: {f.label}</option>)}
        </Select>
        <Select value={classFilter} onChange={(e) => setClassFilter(e.target.value as typeof classFilter)} aria-label="Filter by sample type">
          <option value="all">Type: All</option>
          <option value="positive">Type: Positive</option>
          <option value="negative">Type: Negative</option>
        </Select>
      </div>
      <div className="editor-selection">
        <Tooltip>
          <TooltipTrigger asChild>
            <label className="editor-select-all">
              <Checkbox
                checked={selectableVisible.length > 0
                  && selectableVisible.every((sample) => selectedIds.includes(sample.id))}
                disabled={selectableVisible.length === 0}
                ref={(input) => {
                  if (input) input.indeterminate = selectableVisible.some((sample) => selectedIds.includes(sample.id))
                    && !selectableVisible.every((sample) => selectedIds.includes(sample.id));
                }}
                aria-label={`Select all ${selectableVisible.length} selectable samples`}
                onChange={(event) => selectMany(selectableVisible.map((sample) => sample.id), event.currentTarget.checked)}
              />
              <ListChecks size={12} aria-hidden="true" />
              <span aria-hidden="true">All {selectableVisible.length}</span>
            </label>
          </TooltipTrigger>
          <TooltipContent>Select all {selectableVisible.length} selectable samples in the current filter</TooltipContent>
        </Tooltip>
        {selectedIds.length > 0 ? (
          <span className="editor-selection-count" role="status">
            {selectedIds.length} selected
            {visibleSelected < selectedIds.length ? ` (${selectedIds.length - visibleSelected} outside filter)` : ""}
          </span>
        ) : null}
      </div>
      <ReviewSampleBrowser
        samples={samples}
        visible={filtered}
        detail={detail}
        selectedIds={selectedIds}
        activeId={activeId}
        onSelect={toggleSelect}
        onSelectMany={selectMany}
      />
    </div>
  );

  const inspectorPanel = (
    <div className="editor-inspector-panel">
      <div className="editor-inspector-overview">
        {overview ? (
          <>
            <SampleOverview sample={overview} draft={displayedBounds} />
            <label className="field">
              <span className="field-label">Note</span>
              <Textarea rows={2} placeholder="Add a review note" value={draft.note}
                onChange={(e) => setDraft({ ...draft, note: e.target.value })} onBlur={() => void save()} />
            </label>
          </>
        ) : <p className="hint">{activeId ? "Loading annotation…" : "Select a sample."}</p>}
        {error ? <p role="alert" className="form-error">{error}</p> : null}
      </div>
      {overview ? (
        <div className="editor-inspector-tools" ref={inspectorTools} onKeyDown={(event) => {
          if (event.key !== "Escape" || !inspectorAction || event.defaultPrevented) return;
          event.preventDefault();
          closeInspectorAction();
        }}>
          <div className="editor-inspector-buttons">
            {INSPECTOR_ACTIONS.map((action) => (
              <Button key={action} size="sm" aria-expanded={inspectorAction === action}
                aria-controls={`annotation-${action.toLowerCase()}`}
                onClick={() => setInspectorAction((current) => current === action ? null : action)}>
                {action}
              </Button>
            ))}
          </div>
          <div className="editor-inspector-tool" id="annotation-trim" hidden={inspectorAction !== "Trim"}>
            <div className="editor-trim-fields">
              <label className="field">
                <span className="field-label">Start (ms)</span>
                <Input type="number" value={displayedBounds.start} readOnly={!!liveDraft}
                  onChange={(e) => setDraft({ ...draft, start: e.target.value })} onBlur={() => void save()} />
              </label>
              <label className="field">
                <span className="field-label">End (ms)</span>
                <Input type="number" value={displayedBounds.end} readOnly={!!liveDraft}
                  onChange={(e) => setDraft({ ...draft, end: e.target.value })} onBlur={() => void save()} />
              </label>
            </div>
            {hasProposal ? <Button size="sm" onClick={() => void reset()} disabled={saveState === "saving"}>Reset bounds</Button> : null}
          </div>
          <div className="editor-inspector-tool" id="annotation-relabel" hidden={inspectorAction !== "Relabel"}>
            {overview.labelOrdinal === 0 ? (
              <label className="field">
                <span className="field-label">Negative class</span>
                <Select value={overview.negativeClass ?? ""} disabled={saveState === "saving" || overview.state === "invalid"}
                  onChange={(event) => void save({ negativeClass: event.target.value })}>
                  <option value="" disabled>Select class</option>
                  {NEGATIVE_CLASSES.map((cls) => <option key={cls} value={cls}>{cls}</option>)}
                </Select>
              </label>
            ) : (
              <>
                <div className="field">
                  <label className="field-label" htmlFor="annotation-corrected-label">Corrected label</label>
                  <Select id="annotation-corrected-label" value={labelChoice} onChange={(e) => setLabelChoice(e.target.value)}>
                    {signOptions.map(([id, ne]) => <option key={id} value={id} lang="ne">{id} — {ne}</option>)}
                  </Select>
                </div>
                <Button size="sm" onClick={() => void applyLabel(labelChoice)} disabled={
                  saveState === "saving" || !labelChoice || labelChoice === (overview.effectiveSignId ?? overview.signId)
                }>Apply</Button>
                {overview.correctedLabel ? (
                  <Button size="sm" onClick={() => void applyLabel(overview.signId)} disabled={saveState === "saving"}>
                    Restore expected label
                  </Button>
                ) : null}
              </>
            )}
          </div>
          <div className="editor-inspector-tool" id="annotation-details" role="region" aria-label="Annotation details"
            tabIndex={0} hidden={inspectorAction !== "Details"}>
            {inspectorAction === "Details" ? <AnnotationDetails sample={overview} /> : null}
          </div>
        </div>
      ) : null}
    </div>
  );

  return (
    <div className="editor">
      <TooltipProvider delayDuration={400}>
      <header className="editor-header">
        <div className="row" style={{ gap: 8 }}>
          <Button size="sm" onClick={onBack}>← Recordings</Button>
          <strong>{detail?.participantCode ?? sessionId.slice(0, 10)}</strong>
          <ReviewProgress progress={progress} />
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Tooltip>
            <TooltipTrigger asChild>
              <Toggle ref={samplesToggle} className="editor-panel-toggle" pressed={leftOpen} aria-controls="editor-samples"
                onPressedChange={setLeftOpen} aria-label="Toggle samples panel">Samples</Toggle>
            </TooltipTrigger>
            <TooltipContent>Show or hide the repetition browser</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Toggle ref={inspectorToggle} className="editor-panel-toggle" pressed={rightOpen} aria-controls="editor-inspector"
                onPressedChange={(open) => { setRightOpen(open); if (!open) setInspectorAction(null); }}
                aria-label="Toggle annotation inspector">Inspector</Toggle>
            </TooltipTrigger>
            <TooltipContent>Show or hide annotation details</TooltipContent>
          </Tooltip>
          <span className={`editor-save editor-save-${saveState}`}>
            {saveState === "saving" ? "Saving…" : saveState === "saved" ? "Saved" : saveState === "failed" ? "Save failed" : ""}
          </span>
          <Button size="sm" onClick={() => setShortcutsOpen((v) => !v)}>Shortcuts</Button>
        </div>
      </header>

      {shortcutsOpen ? (
        <div className="editor-shortcuts">
          Space play/pause · ←/→ ≈33 ms · Shift+←/→ 1 s · I/O draft start/end · J next · K previous · L loop ·
          A approve · R reject · Cmd/Ctrl+Z undo · Cmd/Ctrl+Shift+Z redo · Esc cancel
        </div>
      ) : null}

      <div
        className={`editor-main${leftOpen ? "" : " is-left-collapsed"}${rightOpen ? "" : " is-right-collapsed"}`}
        ref={layoutRef}
      >
        {narrow ? null : (
          <aside className="editor-sidebar" id="editor-samples" aria-label="Samples">
            {samplesPanel}
          </aside>
        )}

        <section className="editor-center">
          <div className="editor-preview">
            <SourcePreview
              ref={previewRef}
              key={sessionId}
              sampleId={active?.id}
              src={api.sourceUrl(sessionId)}
              startMs={Number.isFinite(Number.parseInt(displayedBounds.start, 10)) ? Number.parseInt(displayedBounds.start, 10) : active?.startMs ?? null}
              endMs={Number.isFinite(Number.parseInt(displayedBounds.end, 10)) ? Number.parseInt(displayedBounds.end, 10) : active?.endMs ?? null}
              autoStartMs={active?.autoStartMs ?? null}
              autoEndMs={active?.autoEndMs ?? null}
              seekRequestMs={seekRequest}
              diagnosticRuntime={diagnosticRuntime}
              onPlayheadChange={setPlayheadMs}
              onPlayingChange={setPlaying}
            />
          </div>
        </section>

        {narrow ? null : (
          <aside className="editor-inspector" id="editor-inspector" aria-label="Annotation inspector">
            {inspectorPanel}
          </aside>
        )}
      </div>

      {narrow ? (
        <>
          <Sheet open={leftOpen} onOpenChange={setLeftOpen}>
            <SheetContent id="editor-samples" side="left" label="Samples" className="editor-sample-sheet"
              onCloseAutoFocus={(event) => { event.preventDefault(); samplesToggle.current?.focus(); }}>
              {samplesPanel}
            </SheetContent>
          </Sheet>
          <Sheet open={rightOpen} onOpenChange={(open) => { setRightOpen(open); if (!open) setInspectorAction(null); }}>
            <SheetContent id="editor-inspector" side="right" label="Annotation inspector" className="editor-inspector-sheet"
              onCloseAutoFocus={(event) => { event.preventDefault(); inspectorToggle.current?.focus(); }}
              onEscapeKeyDown={(event) => {
                if (!inspectorAction || !inspectorTools.current?.contains(event.target as Node)) return;
                event.preventDefault();
                closeInspectorAction();
              }}>
              {inspectorPanel}
            </SheetContent>
          </Sheet>
        </>
      ) : null}

      <div
        className="timeline-resizer"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize timeline"
        aria-valuemin={140}
        aria-valuemax={420}
        aria-valuenow={timelineHeight}
        tabIndex={0}
        onPointerDown={beginTimelineResize}
        onPointerMove={moveTimelineResize}
        onPointerUp={endTimelineResize}
        onPointerCancel={endTimelineResize}
        onKeyDown={(event) => {
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          event.preventDefault();
          setTimelineHeight((height) => clampTimeline(height + (event.key === "ArrowUp" ? 20 : -20)));
        }}
      />

      <Timeline
        heightPx={timelineHeight}
        sessionId={sessionId}
        durationMs={durationMs}
        samples={samples}
        selectedIds={selectedIds}
        activeId={activeId}
        playheadMs={playheadMs}
        playing={playing}
        editable={verifiedDuration > 0 && saveState !== "saving"}
        protectedRanges={protectedRanges}
        zoom={timelineView}
        onZoomChange={setZoom}
        onSeek={seekTimeline}
        onSelect={selectTimelineSample}
        onContextMenu={openAnnotationMenu}
        onGestureStart={startTimelineGesture}
        onGestureEnd={endTimelineGesture}
        onDraftChange={previewTimelineGesture}
        onCommit={persistDraft}
        onThumbs={loadThumbs}
        thumbCount={thumbCount}
        onThumbCountChange={setThumbCount}
        actions={
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="Annotation actions" aria-haspopup="dialog"
                disabled={!active} onClick={(event) => {
                  if (!active) return;
                  const rect = event.currentTarget.getBoundingClientRect();
                  openAnnotationMenu(active.id, rect.left, rect.bottom);
                }}>
                <Ellipsis size={16} aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Annotation actions</TooltipContent>
          </Tooltip>
        }
        activity={activityTrack}
      />

      {annotationMenu && menuSample ? (
        <TimelineAnnotationMenu x={annotationMenu.x} y={annotationMenu.y}
          label={menuSample.effectiveLabelNe || menuSample.labelNe || menuSample.negativeClass || "Sample"}
          actions={menuActions} onDismiss={() => setAnnotationMenu(null)} />
      ) : null}

      {showProcess ? (
        <ProcessPanel
          selectedIds={selectedIds}
          api={api}
          sessionId={sessionId}
          onClose={() => setShowProcess(false)}
          onChanged={() => { void loadSamples(); }}
        />
      ) : null}

      {showNegative ? (
        <NegativePanel
          api={api}
          sessionId={sessionId}
          playheadMs={playheadMs}
          onCoverage={() => void loadSamples()}
          onCreated={(created) => {
            setShowNegative(false);
            const next = [...samplesRef.current, created];
            samplesRef.current = next;
            setSamples(next);
            void loadSamples();
            void selectSample(created.id);
            notify("Negative annotation created (proposed)", "success");
          }}
          onClose={() => setShowNegative(false)}
        />
      ) : null}

      {showBulk ? (
        <BulkTrimPanel
          api={api}
          sessionId={sessionId}
          samples={samples}
          filtered={filtered}
          selectedIds={selectedIds}
          onApplied={(ids) => void onBulkApplied(ids)}
          onClose={() => setShowBulk(false)}
        />
      ) : null}

      <footer className="editor-actions">
        <div className="row" style={{ gap: 6 }}>
          <Button size="sm" disabled={activePosition <= 0} onClick={() => {
            const prev = filtered[activePosition - 1];
            if (prev) void selectSample(prev.id);
          }}>← Prev</Button>
          <Button size="sm" disabled={activePosition < 0 || activePosition >= filtered.length - 1} onClick={() => {
            const next = filtered[activePosition + 1];
            if (next) void selectSample(next.id);
          }}>Next →</Button>
          <span className="hint">{activePosition + 1}/{filtered.length}</span>
          <Button size="sm" onClick={() => void undo()}>Undo</Button>
          <Button size="sm" onClick={() => void redo()}>Redo</Button>
          <Button size="sm" onClick={() => setShowBulk(true)}>Bulk trim…</Button>
          <Button size="sm" onClick={() => setShowProcess(true)}>Process…</Button>
          <Button size="sm" onClick={() => setShowNegative(true)}>+ Negative</Button>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Button size="sm"
            // Keep focus in the dirty field: a blur-save must not disable this
            // explicit action before its click is delivered.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => void applyProposal()} disabled={!hasProposal}>
            Use proposal
          </Button>
          <Button onClick={() => void reject()} disabled={!active || saveState === "saving"}>Reject</Button>
          <Button variant="primary" onClick={() => void approve()} disabled={!active || saveState === "saving"}>
            Approve &amp; next
          </Button>
        </div>
      </footer>
      </TooltipProvider>
    </div>
  );
}
