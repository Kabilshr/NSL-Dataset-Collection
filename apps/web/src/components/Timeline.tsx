import { useEffect, useMemo, useRef, useState } from "react";
import type { Sample } from "@nsl/contracts";

export interface TimelineProps {
  sessionId: string;
  /** Rendered height in CSS pixels; the editor resizer owns the value. */
  heightPx?: number;
  durationMs: number;
  samples: Sample[];
  selectedIds: string[];
  activeId: string | null;
  playheadMs: number;
  zoom: { start: number; end: number };
  onZoomChange(next: { start: number; end: number }): void;
  onSeek(ms: number): void;
  onSelect(id: string, add: boolean): void;
  onDraftChange(id: string, start: number, end: number): void;
  onCommit(id: string, start: number, end: number): void;
  onThumbs(count: number): Promise<Array<{ tMs: number; url: string }>>;
  onThumbCountChange(count: number): void;
  thumbCount: number;
}

type DragKind = "start" | "end" | "move";

function msToPct(ms: number, zoom: { start: number; end: number }): number {
  const span = Math.max(1, zoom.end - zoom.start);
  return ((ms - zoom.start) / span) * 100;
}

function fmt(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(2).padStart(5, "0")}`;
}

export function Timeline(props: TimelineProps) {
  const { sessionId, heightPx = 190, durationMs, samples, selectedIds, activeId, playheadMs, zoom, onZoomChange, onSeek, onSelect, onDraftChange, onCommit, thumbCount, onThumbCountChange, onThumbs } = props;
  const laneRef = useRef<HTMLDivElement | null>(null);
  const [tiles, setTiles] = useState<Array<{ tMs: number; url: string }>>([]);
  const [thumbsReady, setThumbsReady] = useState(false);
  const dragRef = useRef<{ kind: DragKind; id: string; start0: number; end0: number; x0: number; pointerId: number } | null>(null);

  useEffect(() => {
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !dragRef.current) return;
      const drag = dragRef.current;
      dragRef.current = null;
      onDraftChange(drag.id, drag.start0, drag.end0);
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [onDraftChange]);

  const active = useMemo(() => samples.find((s) => s.id === activeId) ?? null, [samples, activeId]);

  // Thumbnails: load for the zoom window; poll while generating.
  useEffect(() => {
    let cancelled = false;
    let timer = 0;
    const load = async () => {
      try {
        const list = await onThumbs(thumbCount);
        if (cancelled) return;
        setTiles(list);
        setThumbsReady(list.length > 0);
        if (list.length === 0) timer = window.setTimeout(load, 1500);
      } catch {
        if (!cancelled) {
          setThumbsReady(false);
          timer = window.setTimeout(load, 4000);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sessionId, thumbCount, onThumbs]);

  const visible = samples.filter((s) => {
    if (s.startMs == null || s.endMs == null) return false;
    return s.endMs >= zoom.start && s.startMs <= zoom.end;
  });

  function pctFromClientX(x: number): number {
    const lane = laneRef.current;
    if (!lane) return zoom.start;
    const rect = lane.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (x - rect.left) / rect.width));
    return Math.round(zoom.start + ratio * (zoom.end - zoom.start));
  }

  function beginDrag(e: React.PointerEvent, kind: DragKind, sample: Sample) {
    if (e.button !== 0 || dragRef.current || sample.startMs == null || sample.endMs == null) return;
    e.preventDefault();
    e.stopPropagation();
    (e.target as Element).setPointerCapture?.(e.pointerId);
    dragRef.current = { kind, id: sample.id, start0: sample.startMs, end0: sample.endMs, x0: e.clientX, pointerId: e.pointerId };
  }

  function dragBounds(e: React.PointerEvent) {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const delta = pctFromClientX(e.clientX) - pctFromClientX(d.x0);
    const dur = d.end0 - d.start0;
    let start = d.start0;
    let end = d.end0;
    if (d.kind === "start") start = Math.min(d.end0 - 100, Math.max(0, d.start0 + delta));
    if (d.kind === "end") end = Math.max(d.start0 + 100, Math.min(durationMs, d.end0 + delta));
    if (d.kind === "move") {
      start = Math.max(0, Math.min(durationMs - dur, d.start0 + delta));
      end = start + dur;
    }
    return { ...d, start: Math.round(start), end: Math.round(end) };
  }

  function moveDrag(e: React.PointerEvent) {
    const bounds = dragBounds(e);
    if (bounds) onDraftChange(bounds.id, bounds.start, bounds.end);
  }

  function endDrag(e: React.PointerEvent) {
    const bounds = dragBounds(e);
    if (!bounds) return;
    dragRef.current = null;
    onDraftChange(bounds.id, bounds.start, bounds.end);
    if (bounds.start !== bounds.start0 || bounds.end !== bounds.end0) {
      onCommit(bounds.id, bounds.start, bounds.end);
    }
  }

  function cancelDrag(e: React.PointerEvent) {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    onDraftChange(d.id, d.start0, d.end0);
  }

  const stateClass = (s: Sample) => {
    if (s.state === "invalid") return "tl-invalid";
    if (s.state === "skipped") return "tl-skipped";
    if (s.labelOrdinal === 0) return s.state === "reviewed" ? "tl-neg-approved" : "tl-negative";
    if (s.state === "reviewed") return "tl-approved";
    if (s.state === "proposed" || s.state === "pending" || s.state === "provisional") return "tl-pending";
    return "tl-pending";
  };

  const ticks = useMemo(() => {
    const span = zoom.end - zoom.start;
    const step = span > 300000 ? 60000 : span > 120000 ? 30000 : span > 60000 ? 10000 : span > 20000 ? 5000 : 1000;
    const out: number[] = [];
    for (let t = Math.ceil(zoom.start / step) * step; t <= zoom.end; t += step) out.push(t);
    return out;
  }, [zoom]);

  return (
    <div className="timeline" style={{ flexBasis: heightPx }}>
      <div className="timeline-toolbar row space-between">
        <div className="row" style={{ gap: 4 }}>
          <button type="button" className="button small" onClick={() => onZoomChange({ start: 0, end: durationMs })}>Fit</button>
          <button
            type="button"
            className="button small"
            disabled={!active || active.startMs == null || active.endMs == null}
            onClick={() => {
              if (!active || active.startMs == null || active.endMs == null) return;
              const pad = Math.max(1000, (active.endMs - active.startMs) * 0.5);
              onZoomChange({ start: Math.max(0, active.startMs - pad), end: Math.min(durationMs, active.endMs + pad) });
            }}
          >Zoom sample</button>
          <button type="button" className="button small" onClick={() => {
            const span = zoom.end - zoom.start;
            const center = (zoom.start + zoom.end) / 2;
            const next = Math.max(1500, span / 2);
            onZoomChange({ start: Math.max(0, center - next / 2), end: Math.min(durationMs, center + next / 2) });
          }}>Zoom in</button>
          <button type="button" className="button small" onClick={() => {
            const span = zoom.end - zoom.start;
            const center = (zoom.start + zoom.end) / 2;
            const next = span * 2;
            onZoomChange({ start: Math.max(0, center - next / 2), end: Math.min(durationMs, center + next / 2) });
          }}>Zoom out</button>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <span className="hint mono">{fmt(playheadMs)} / {fmt(durationMs)}</span>
          <select value={thumbCount} onChange={(e) => onThumbCountChange(Number(e.target.value))} aria-label="Thumbnail density">
            {[20, 40, 80, 160].map((n) => <option key={n} value={n}>{n} tiles</option>)}
          </select>
        </div>
      </div>

      <div className="timeline-body" ref={laneRef}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={cancelDrag}
        onClick={(e) => onSeek(pctFromClientX(e.clientX))}
      >
        <div className="timeline-thumbs">
          {tiles.length > 0
            ? tiles.filter((t) => t.tMs >= zoom.start - 2000 && t.tMs <= zoom.end + 2000).map((t) => {
                const span = Math.max(1, zoom.end - zoom.start);
                const left = ((t.tMs - zoom.start) / span) * 100;
                const width = Math.max(1.2, (span / Math.max(1, tiles.length)) / span * 100);
                return <img key={t.url} src={t.url} alt="" className="timeline-thumb" style={{ left: `${left}%`, width: `${width}%` }} loading="lazy" />;
              })
            : <span className="hint" style={{ padding: "0 6px" }}>{thumbsReady ? "No tiles in view" : "Preparing timeline thumbnails…"}</span>}
        </div>

        <div className="timeline-ruler">
          {ticks.map((t) => (
            <span key={t} className="timeline-tick" style={{ left: `${msToPct(t, zoom)}%` }}>{fmt(t)}</span>
          ))}
        </div>

        <div className="timeline-lane">
          {visible.map((s) => {
            const left = msToPct(s.startMs!, zoom);
            const width = Math.max(0.4, msToPct(s.endMs!, zoom) - left);
            const selected = selectedIds.includes(s.id);
            return (
              <div
                key={s.id}
                className={`timeline-interval ${stateClass(s)}${selected ? " selected" : ""}${activeId === s.id ? " active" : ""}`}
                style={{ left: `${left}%`, width: `${width}%` }}
                onPointerDown={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey) onSelect(s.id, true);
                  else onSelect(s.id, false);
                }}
                title={`${s.labelNe || s.negativeClass} · ${s.state}`}
              >
                {activeId === s.id ? (
                  <>
                    <span className="tl-handle tl-handle-start" onPointerDown={(e) => beginDrag(e, "start", s)} aria-label="Drag start" />
                    <span className="tl-handle tl-handle-end" onPointerDown={(e) => beginDrag(e, "end", s)} aria-label="Drag end" />
                    <span className="tl-move" onPointerDown={(e) => beginDrag(e, "move", s)} aria-hidden="true" />
                  </>
                ) : null}
                <span className="tl-label">{s.labelOrdinal > 0 ? s.labelNe || s.signId : s.negativeClass}</span>
              </div>
            );
          })}
        </div>

        <div className="timeline-playhead" style={{ left: `${msToPct(playheadMs, zoom)}%` }} aria-hidden="true" />
      </div>
    </div>
  );
}
