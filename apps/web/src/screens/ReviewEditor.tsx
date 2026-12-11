import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Sample, SampleDetail, SampleState, SessionDetail } from "@nsl/contracts";
import { errorMessage } from "../api/client";
import { SourcePreview, type SourcePreviewHandle } from "../components/SourcePreview";
import { Timeline } from "../components/Timeline";
import { BulkTrimPanel } from "../components/BulkTrimPanel";
import { ActivityTrack, type ActivityPoints } from "../components/ActivityTrack";
import { NEGATIVE_CLASSES, NegativePanel } from "../components/NegativePanel";
import { ProcessPanel } from "../components/ProcessPanel";
import { useApp } from "../state/AppProvider";

type SaveState = "idle" | "saving" | "saved" | "failed";

const STATE_FILTERS: Array<{ value: SampleState | ""; label: string }> = [
  { value: "proposed", label: "Proposed" },
  { value: "", label: "All states" },
  { value: "reviewed", label: "Approved" },
  { value: "invalid", label: "Rejected" },
  { value: "skipped", label: "Skipped" },
  { value: "pending", label: "Pending" },
];

function fmt(ms: number | null | undefined): string {
  if (ms == null) return "—";
  const total = Math.max(0, ms) / 1000;
  const m = Math.floor(total / 60);
  return `${m}:${(total - m * 60).toFixed(2).padStart(5, "0")}`;
}

export function ReviewEditor({ sessionId, onBack }: { sessionId: string; onBack: () => void }) {
  const { api, notify, refreshStats } = useApp();
  const previewRef = useRef<SourcePreviewHandle | null>(null);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [samples, setSamples] = useState<Sample[]>([]);
  const [search, setSearch] = useState("");
  const [stateFilter, setStateFilter] = useState<SampleState | "">("proposed");
  const [classFilter, setClassFilter] = useState<"all" | "positive" | "negative">("all");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [active, setActive] = useState<SampleDetail | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [draft, setDraft] = useState<{ start: string; end: string; note: string }>({ start: "", end: "", note: "" });
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [playheadMs, setPlayheadMs] = useState(0);
  const [seekRequest, setSeekRequest] = useState<number | null>(null);
  const [zoom, setZoom] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [thumbCount, setThumbCount] = useState(40);
  const [showBulk, setShowBulk] = useState(false);
  const [showNegative, setShowNegative] = useState(false);
  const [showProcess, setShowProcess] = useState(false);
  const [showActivity, setShowActivity] = useState(false);
  const [activity, setActivity] = useState<ActivityPoints>([]);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [labelChoice, setLabelChoice] = useState("");

  const durationMs = useMemo(() => {
    if (detail?.durationMs) return detail.durationMs;
    const ends = samples.map((s) => s.endMs ?? 0);
    return ends.length > 0 ? Math.max(...ends) + 1000 : 0;
  }, [detail, samples]);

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
        (s.labelEn ?? "").toLowerCase().includes(query) ||
        (s.effectiveLabelNe ?? "").toLowerCase().includes(query)
      );
    });
  }, [samples, search, stateFilter, classFilter]);

  const loadSamples = useCallback(async () => {
    try {
      const [session, page] = await Promise.all([
        api.getSession(sessionId),
        api.listSamples({ sessionId, limit: 500 }),
      ]);
      setDetail(session);
      setSamples(page.samples);
      setZoom((z) => (z.end > z.start ? z : { start: 0, end: session.durationMs ?? 0 }));
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [api, sessionId]);

  useEffect(() => {
    void loadSamples();
  }, [loadSamples]);

  const selectSample = useCallback(async (id: string) => {
    setActiveId(id);
    setSelectedIds([id]);
    setSaveState("idle");
    try {
      const sample = await api.getSample(id);
      setActive(sample);
      setDraft({ start: String(sample.startMs ?? ""), end: String(sample.endMs ?? ""), note: sample.note ?? "" });
      setLabelChoice(sample.effectiveSignId ?? sample.signId ?? "");
      if (sample.startMs != null) {
        setSeekRequest(sample.startMs);
        setPlayheadMs(sample.startMs);
      }
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [api]);

  // Auto-select the first filtered sample when nothing is active.
  useEffect(() => {
    if (activeId && filtered.some((s) => s.id === activeId)) return;
    const first = filtered[0];
    if (first) void selectSample(first.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered, activeId]);

  const mergeDetail = useCallback((next: SampleDetail) => {
    setActive(next);
    setSamples((list) => list.map((s) => (s.id === next.id ? { ...s, ...next } : s)));
  }, []);

  const isDirty = useCallback(() => {
    if (!active) return false;
    const s = Number.parseInt(draft.start, 10);
    const e = Number.parseInt(draft.end, 10);
    return (Number.isFinite(s) && s !== active.startMs) || (Number.isFinite(e) && e !== active.endMs) || draft.note !== (active.note ?? "");
  }, [active, draft]);

  const save = useCallback(async (overrides?: { state?: SampleState; negativeClass?: string }): Promise<SampleDetail | null> => {
    if (!active) return null;
    const start = Number.parseInt(draft.start, 10);
    const end = Number.parseInt(draft.end, 10);
    const patch: Record<string, unknown> = { expectedVersion: active.version };
    if (Number.isFinite(start) && start !== active.startMs) patch.startMs = start;
    if (Number.isFinite(end) && end !== active.endMs) patch.endMs = end;
    if (draft.note !== (active.note ?? "")) patch.note = draft.note;
    if (overrides?.state) patch.state = overrides.state;
    if (overrides?.negativeClass) patch.negativeClass = overrides.negativeClass;
    if (Object.keys(patch).length === 1 && !overrides?.state) return active;
    setSaveState("saving");
    setError(null);
    try {
      const next = await api.updateSample(active.id, patch as never);
      mergeDetail(next);
      setDraft({ start: String(next.startMs ?? ""), end: String(next.endMs ?? ""), note: next.note ?? "" });
      setSaveState("saved");
      void refreshStats();
      return next;
    } catch (err) {
      setSaveState("failed");
      setError(errorMessage(err));
      return null;
    }
  }, [active, api, draft, mergeDetail, refreshStats]);

  const advance = useCallback((fromId: string) => {
    const index = filtered.findIndex((s) => s.id === fromId);
    const next = filtered.slice(index + 1).find((s) => s.state !== "reviewed" && s.state !== "invalid") ?? filtered[index + 1];
    if (next) void selectSample(next.id);
  }, [filtered, selectSample]);

  const approve = useCallback(async () => {
    if (!active) return;
    const saved = isDirty() ? await save() : active;
    if (!saved) return;
    const next = await save({ state: "reviewed" });
    if (!next) return;
    notify("Approved", "success");
    advance(next.id);
  }, [active, advance, isDirty, notify, save]);

  const reject = useCallback(async () => {
    if (!active) return;
    const next = await save({ state: "invalid" });
    if (!next) return;
    notify("Rejected", "success");
    advance(next.id);
  }, [active, advance, notify, save]);

  const persistDraft = useCallback(async (id: string, start: number, end: number) => {
    const target = samples.find((s) => s.id === id);
    if (!target) return;
    setSaveState("saving");
    try {
      const next = await api.updateSample(id, { expectedVersion: target.version, startMs: start, endMs: end } as never);
      mergeDetail(next);
      setDraft({ start: String(next.startMs ?? ""), end: String(next.endMs ?? ""), note: next.note ?? "" });
      setSaveState("saved");
    } catch (err) {
      setSaveState("failed");
      setError(errorMessage(err));
    }
  }, [api, mergeDetail, samples]);

  const undo = useCallback(async () => {
    try {
      await api.undo(sessionId);
      await loadSamples();
      if (activeId) await selectSample(activeId);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [activeId, api, loadSamples, selectSample, sessionId]);

  const redo = useCallback(async () => {
    try {
      await api.redo(sessionId);
      await loadSamples();
      if (activeId) await selectSample(activeId);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [activeId, api, loadSamples, selectSample, sessionId]);

  const applyLabel = useCallback(async () => {
    if (!active) return;
    const expectedId = active.signId;
    try {
      const next = await api.correctLabel(active.id, labelChoice || expectedId, active.version);
      mergeDetail(next);
      notify(labelChoice === expectedId ? "Expected label restored" : "Label corrected", "success");
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [active, api, labelChoice, mergeDetail, notify]);

  const reset = useCallback(async () => {
    if (!active) return;
    try {
      const next = await api.resetSample(active.id, active.version);
      mergeDetail(next);
      setDraft({ start: String(next.startMs ?? ""), end: String(next.endMs ?? ""), note: next.note ?? "" });
      setSaveState("saved");
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [active, api, mergeDetail]);

  // Workspace shortcuts.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable)) return;
      const meta = event.metaKey || event.ctrlKey;
      if (meta && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) void redo(); else void undo();
        return;
      }
      switch (event.key) {
        case " ":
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
          event.preventDefault();
          previewRef.current?.seekTo(Math.max(0, (previewRef.current?.positionMs() ?? 0) - (event.shiftKey ? 1000 : 33)));
          break;
        case "ArrowRight":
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

  const toggleSelect = useCallback((id: string, add: boolean) => {
    setSelectedIds((prev) => (add ? (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]) : [id]));
    if (!add) void selectSample(id);
    else setActiveId(id);
  }, [selectSample]);

  const progress = useMemo(() => {
    const total = samples.filter((s) => s.labelOrdinal > 0 && s.state !== "invalid" && s.state !== "skipped").length;
    const reviewed = samples.filter((s) => s.state === "reviewed").length;
    return { total, reviewed };
  }, [samples]);

  const signOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of samples) if (s.signId) map.set(s.signId, s.labelNe ?? s.signId);
    return [...map.entries()];
  }, [samples]);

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

  const loadThumbs = useCallback(async (count: number) => {
    const response = await api.sessionThumbs(sessionId, count);
    return response.tiles;
  }, [api, sessionId]);

  const indexed = filtered.length;
  const activePosition = filtered.findIndex((s) => s.id === activeId);

  return (
    <div className="editor">
      <header className="editor-header">
        <div className="row" style={{ gap: 8 }}>
          <button type="button" className="button small" onClick={onBack}>← Recordings</button>
          <strong>{detail?.participantCode ?? sessionId.slice(0, 10)}</strong>
          <span className="hint">{progress.reviewed}/{progress.total} reviewed</span>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <span className={`editor-save editor-save-${saveState}`}>
            {saveState === "saving" ? "Saving…" : saveState === "saved" ? "Saved" : saveState === "failed" ? "Save failed" : ""}
          </span>
          <button type="button" className="button small" onClick={() => setShortcutsOpen((v) => !v)}>Shortcuts</button>
        </div>
      </header>

      {shortcutsOpen ? (
        <div className="editor-shortcuts">
          Space play/pause · I start at playhead · O end at playhead · J/K sample · A approve · R reject ·
          Cmd/Ctrl+Z undo · Cmd/Ctrl+Shift+Z redo · Esc close
        </div>
      ) : null}

      <div className="editor-main">
        <aside className="editor-sidebar">
          <input type="search" placeholder="Search labels" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search samples" />
          <div className="row" style={{ gap: 4 }}>
            <select value={stateFilter} onChange={(e) => setStateFilter(e.target.value as SampleState | "")} aria-label="Filter state">
              {STATE_FILTERS.map((f) => <option key={f.value} value={f.value}>{f.label}</option>)}
            </select>
            <select value={classFilter} onChange={(e) => setClassFilter(e.target.value as typeof classFilter)} aria-label="Filter class">
              <option value="all">All</option>
              <option value="positive">Positive</option>
              <option value="negative">Negative</option>
            </select>
          </div>
          <button type="button" className="button small" onClick={() => setSelectedIds(filtered.map((s) => s.id))}>
            Select all ({filtered.length})
          </button>
          <ul className="editor-list" role="listbox" aria-label="Samples">
            {filtered.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  className={`editor-item${activeId === s.id ? " active" : ""}${selectedIds.includes(s.id) ? " selected" : ""} state-${s.state}`}
                  onClick={(e) => toggleSelect(s.id, e.metaKey || e.ctrlKey || e.shiftKey)}
                >
                  <span lang="ne" className="editor-item-ne">{s.labelOrdinal > 0 ? s.labelNe : `− ${s.negativeClass}`}</span>
                  <span className="editor-item-meta">
                    {s.labelOrdinal > 0 ? `${s.labelEn || s.signId} · rep ${s.repetitionIndex}` : "negative"} · {fmt((s.endMs ?? 0) - (s.startMs ?? 0))}
                  </span>
                  <span className="editor-item-state">{s.state}{s.editSource && s.editSource !== "automatic" ? ` · ${s.editSource}` : ""}</span>
                </button>
              </li>
            ))}
            {indexed === 0 ? <li className="hint" style={{ padding: 8 }}>No samples match this filter.</li> : null}
          </ul>
        </aside>

        <section className="editor-center">
          <div className="editor-preview">
            <SourcePreview
              ref={previewRef}
              key={sessionId}
              src={api.sourceUrl(sessionId)}
              startMs={Number.isFinite(Number.parseInt(draft.start, 10)) ? Number.parseInt(draft.start, 10) : active?.startMs ?? null}
              endMs={Number.isFinite(Number.parseInt(draft.end, 10)) ? Number.parseInt(draft.end, 10) : active?.endMs ?? null}
              autoStartMs={active?.autoStartMs ?? null}
              autoEndMs={active?.autoEndMs ?? null}
              seekRequestMs={seekRequest}
              onPlayheadChange={setPlayheadMs}
            />
          </div>
        </section>

        <aside className="editor-inspector">
          <h2 style={{ fontSize: 13 }}>Annotation</h2>
          {active ? (
            <>
              <div className="hint">
                expected {active.signId} {active.labelEn ? `· ${active.labelEn}` : ""} · rep {active.repetitionIndex}
              </div>
              <label className="field" style={{ marginBottom: 0 }}>
                <span className="field-label">Start (ms)</span>
                <input type="number" value={draft.start} onChange={(e) => setDraft({ ...draft, start: e.target.value })} onBlur={() => void save()} />
              </label>
              <label className="field" style={{ marginBottom: 0 }}>
                <span className="field-label">End (ms)</span>
                <input type="number" value={draft.end} onChange={(e) => setDraft({ ...draft, end: e.target.value })} onBlur={() => void save()} />
              </label>
              <div className="hint">
                edited {fmt((Number(draft.end) || 0) - (Number(draft.start) || 0))} ·
                proposal {active.autoStartMs != null ? fmt((active.autoEndMs ?? 0) - active.autoStartMs) : "n/a"} ·
                v{active.version} · {active.state}
              </div>
              {active.labelOrdinal === 0 ? <label className="field">
                <span className="field-label">Negative class</span>
                <select value={active.negativeClass ?? ""} disabled={saveState === "saving" || active.state === "invalid"}
                  onChange={(event) => void save({ negativeClass: event.target.value })}>
                  <option value="" disabled>Select class</option>
                  {NEGATIVE_CLASSES.map((cls) => <option key={cls} value={cls}>{cls}</option>)}
                </select>
              </label> : <>
              <label className="field" style={{ marginBottom: 0 }}>
                <span className="field-label">Corrected label</span>
                <div className="row" style={{ gap: 4 }}>
                  <select value={labelChoice} onChange={(e) => setLabelChoice(e.target.value)} aria-label="Corrected label">
                    {signOptions.map(([id, ne]) => <option key={id} value={id}>{id} — {ne}</option>)}
                  </select>
                  <button type="button" className="button small" onClick={() => void applyLabel()} disabled={!labelChoice}>Apply</button>
                </div>
              </label>
              <button type="button" className="button small" onClick={() => { setLabelChoice(active.signId); void applyLabel(); }}>
                Restore expected label
              </button>
              </>}
              <label className="field" style={{ marginBottom: 0 }}>
                <span className="field-label">Note</span>
                <textarea rows={2} value={draft.note} onChange={(e) => setDraft({ ...draft, note: e.target.value })} onBlur={() => void save()} />
              </label>
              <div className="row">
                <span className="hint">Changes save when you leave a field; approval saves first.</span>
                <button type="button" className="button small" onClick={() => void reset()}>Reset bounds</button>
              </div>
            </>
          ) : <p className="hint">Select a sample.</p>}
          {error ? <p role="alert" style={{ color: "var(--bad)", fontSize: 12 }}>{error}</p> : null}
        </aside>
      </div>

      <Timeline
        sessionId={sessionId}
        durationMs={durationMs}
        samples={samples}
        selectedIds={selectedIds}
        activeId={activeId}
        playheadMs={playheadMs}
        zoom={zoom.end > zoom.start ? zoom : { start: 0, end: Math.max(1000, durationMs) }}
        onZoomChange={setZoom}
        onSeek={(ms) => { setPlayheadMs(ms); setSeekRequest(ms); }}
        onSelect={toggleSelect}
        onDraftChange={(id, start, end) => { setDraft((d) => ({ ...d, start: String(start), end: String(end) })); void id; }}
        onCommit={(id, start, end) => void persistDraft(id, start, end)}
        onThumbs={loadThumbs}
        thumbCount={thumbCount}
        onThumbCountChange={setThumbCount}
      />

      <ActivityTrack points={activity} zoom={zoom.end > zoom.start ? zoom : { start: 0, end: Math.max(1000, durationMs) }} expanded={showActivity} onToggle={() => setShowActivity((v) => !v)} />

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
            setSamples((list) => [...list, created as unknown as Sample]);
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
          onApplied={() => { setShowBulk(false); void loadSamples(); notify("Bulk trim applied", "success"); }}
          onClose={() => setShowBulk(false)}
        />
      ) : null}

      <footer className="editor-actions">
        <div className="row" style={{ gap: 6 }}>
          <button type="button" className="button small" disabled={activePosition <= 0} onClick={() => {
            const prev = filtered[activePosition - 1];
            if (prev) void selectSample(prev.id);
          }}>← Prev</button>
          <button type="button" className="button small" disabled={activePosition < 0 || activePosition >= filtered.length - 1} onClick={() => {
            const next = filtered[activePosition + 1];
            if (next) void selectSample(next.id);
          }}>Next →</button>
          <span className="hint">{activePosition + 1}/{filtered.length}</span>
          <button type="button" className="button small" onClick={() => void undo()}>Undo</button>
          <button type="button" className="button small" onClick={() => void redo()}>Redo</button>
          <button type="button" className="button small" onClick={() => setShowBulk(true)}>Bulk trim…</button>
          <button type="button" className="button small" onClick={() => setShowProcess(true)}>Process…</button>
          <button type="button" className="button small" onClick={() => setShowNegative(true)}>+ Negative</button>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button type="button" className="button small" onClick={() => setDraft((d) => ({ ...d, start: String(active?.autoStartMs ?? ""), end: String(active?.autoEndMs ?? "") }))} disabled={!active?.autoStartMs}>
            Use proposal
          </button>
          <button type="button" className="button" onClick={() => void reject()} disabled={!active}>Reject</button>
          <button type="button" className="button primary" onClick={() => void approve()} disabled={!active || saveState === "saving"}>
            Approve &amp; next
          </button>
        </div>
      </footer>
    </div>
  );
}
