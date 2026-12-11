import { useMemo, useRef, useState, useEffect } from "react";
import type { Sample } from "@nsl/contracts";
import { Button } from "./ui/button";
import { useTimelineDrag, type CommitResult } from "./timeline/useTimelineDrag";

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
  onCommit(id: string, start: number, end: number): Promise<CommitResult>;
  onThumbs(count: number): Promise<Array<{ tMs: number; url: string }>>;
  onThumbCountChange(count: number): void;
  thumbCount: number;
}

function msToPct(ms: number, zoom: { start: number; end: number }): number {
  const span = Math.max(1, zoom.end - zoom.start);
  return ((ms - zoom.start) / span) * 100;
}

function fmt(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(2).padStart(5, "0")}`;
}

const historical = (sample: Sample) => sample.state === "invalid" || sample.state === "skipped";

export function Timeline(props: TimelineProps) {
  const {
    sessionId, heightPx = 190, durationMs, samples, selectedIds, activeId, playheadMs, zoom,
    onZoomChange, onSeek, onSelect, onDraftChange, onCommit, thumbCount, onThumbCountChange, onThumbs,
  } = props;
  const laneRef = useRef<HTMLDivElement | null>(null);
  const [tiles, setTiles] = useState<Array<{ tMs: number; url: string }>>([]);
  const [thumbsReady, setThumbsReady] = useState(false);

  const drag = useTimelineDrag({
    laneRef,
    zoom,
    durationMs,
    samples,
    onPreview: onDraftChange,
    onCommit,
    onPlayhead: onSeek,
  });

  const active = useMemo(() => samples.find((s) => s.id === activeId) ?? null, [samples, activeId]);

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

  const visible = samples.filter((sample) => {
    if (sample.startMs == null || sample.endMs == null) return false;
    return sample.endMs >= zoom.start && sample.startMs <= zoom.end;
  });
  const positives = visible.filter((sample) => sample.labelOrdinal > 0);
  const negatives = visible.filter((sample) => sample.labelOrdinal === 0);

  /** Geometry follows the live drag preview, so the interval moves while dragging. */
  const boundsOf = (sample: Sample) => {
    if (drag.preview && drag.preview.id === sample.id) {
      return { start: drag.preview.start, end: drag.preview.end };
    }
    return { start: sample.startMs!, end: sample.endMs! };
  };

  const stateClass = (sample: Sample) => {
    if (sample.state === "invalid") return "tl-invalid";
    if (sample.state === "skipped") return "tl-skipped";
    if (sample.labelOrdinal === 0) return sample.state === "reviewed" ? "tl-neg-approved" : "tl-negative";
    if (sample.state === "reviewed") return "tl-approved";
    return "tl-pending";
  };

  const ticks = useMemo(() => {
    const span = zoom.end - zoom.start;
    const step = span > 300000 ? 60000 : span > 120000 ? 30000 : span > 60000 ? 10000 : span > 20000 ? 5000 : 1000;
    const out: number[] = [];
    for (let t = Math.ceil(zoom.start / step) * step; t <= zoom.end; t += step) out.push(t);
    return out;
  }, [zoom]);

  function seekAt(clientX: number) {
    const rect = laneRef.current?.getBoundingClientRect();
    if (!rect) return;
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    onSeek(Math.round(zoom.start + ratio * (zoom.end - zoom.start)));
  }

  function interval(sample: Sample) {
    const { start, end } = boundsOf(sample);
    const left = msToPct(start, zoom);
    const width = Math.max(0.4, msToPct(end, zoom) - left);
    const selected = selectedIds.includes(sample.id);
    const isActive = activeId === sample.id;
    const isHistorical = historical(sample);
    return (
      <div
        key={sample.id}
        data-sample-id={sample.id}
        data-lane={sample.labelOrdinal > 0 ? "positive" : "negative"}
        data-state={sample.state}
        className={`timeline-interval ${stateClass(sample)}${selected ? " selected" : ""}${isActive ? " active" : ""}${isHistorical ? " tl-historical" : ""}`}
        style={{ left: `${left}%`, width: `${width}%` }}
        onPointerDown={(event) => {
          const add = event.metaKey || event.ctrlKey || event.shiftKey;
          onSelect(sample.id, add);
          // A press-and-drag on an inactive interval selects and moves it in one
          // gesture; active intervals use their dedicated move/handle overlays.
          if (!isActive && !isHistorical && !add) drag.startDrag("move", sample, event);
        }}
        title={`${sample.labelNe || sample.negativeClass || "annotation"} · ${sample.state}`}
      >
        {isActive && !isHistorical ? (
          <>
            <span
              className="tl-handle tl-handle-start"
              role="slider"
              tabIndex={0}
              aria-label="Drag start"
              aria-valuemin={0}
              aria-valuemax={boundsOf(sample).end}
              aria-valuenow={start}
              onPointerDown={(event) => drag.startDrag("start", sample, event)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                void drag.nudge(sample, "start", (event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 500 : 50));
              }}
            />
            <span
              className="tl-handle tl-handle-end"
              role="slider"
              tabIndex={0}
              aria-label="Drag end"
              aria-valuemin={boundsOf(sample).start}
              aria-valuemax={durationMs}
              aria-valuenow={end}
              onPointerDown={(event) => drag.startDrag("end", sample, event)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                void drag.nudge(sample, "end", (event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 500 : 50));
              }}
            />
            <span className="tl-move" onPointerDown={(event) => drag.startDrag("move", sample, event)} aria-hidden="true" />
          </>
        ) : null}
        <span className="tl-label">
          {sample.labelOrdinal > 0 ? `${sample.labelNe || sample.signId} · rep ${sample.repetitionIndex}` : sample.negativeClass}
        </span>
      </div>
    );
  }

  return (
    <div className="timeline" style={{ flexBasis: heightPx }}>
      <div className="timeline-toolbar row space-between">
        <div className="row" style={{ gap: 4 }}>
          <Button type="button" size="sm" onClick={() => onZoomChange({ start: 0, end: durationMs })}>Fit</Button>
          <Button
            type="button"
            size="sm"
            disabled={!active || active.startMs == null || active.endMs == null}
            onClick={() => {
              if (!active || active.startMs == null || active.endMs == null) return;
              const pad = Math.max(1000, (active.endMs - active.startMs) * 0.5);
              onZoomChange({ start: Math.max(0, active.startMs - pad), end: Math.min(durationMs, active.endMs + pad) });
            }}
          >Zoom sample</Button>
          <Button type="button" size="sm" onClick={() => {
            const span = zoom.end - zoom.start;
            const center = (zoom.start + zoom.end) / 2;
            const next = Math.max(1500, span / 2);
            onZoomChange({ start: Math.max(0, center - next / 2), end: Math.min(durationMs, center + next / 2) });
          }}>Zoom in</Button>
          <Button type="button" size="sm" onClick={() => {
            const span = zoom.end - zoom.start;
            const center = (zoom.start + zoom.end) / 2;
            const next = span * 2;
            onZoomChange({ start: Math.max(0, center - next / 2), end: Math.min(durationMs, center + next / 2) });
          }}>Zoom out</Button>
        </div>
        <div className="row" style={{ gap: 6 }}>
          <span className="hint mono">{fmt(playheadMs)} / {fmt(durationMs)}</span>
          <select value={thumbCount} onChange={(e) => onThumbCountChange(Number(e.target.value))} aria-label="Thumbnail density">
            {[20, 40, 80, 160].map((n) => <option key={n} value={n}>{n} tiles</option>)}
          </select>
        </div>
      </div>

      {drag.message ? (
        <p className="timeline-message" role="status">{drag.message}</p>
      ) : null}

      <div className="timeline-body" ref={laneRef}>
        <div className="timeline-thumbs" onClick={(event) => seekAt(event.clientX)}>
          {tiles.length > 0
            ? tiles.filter((t) => t.tMs >= zoom.start - 2000 && t.tMs <= zoom.end + 2000).map((t) => {
                const span = Math.max(1, zoom.end - zoom.start);
                const left = ((t.tMs - zoom.start) / span) * 100;
                const width = Math.max(1.2, (span / Math.max(1, tiles.length)) / span * 100);
                return <img key={t.url} src={t.url} alt="" className="timeline-thumb" style={{ left: `${left}%`, width: `${width}%` }} loading="lazy" />;
              })
            : <span className="hint" style={{ padding: "0 6px" }}>{thumbsReady ? "No tiles in view" : "Preparing timeline thumbnails…"}</span>}
        </div>

        <div
          className="timeline-ruler"
          role="slider"
          tabIndex={0}
          aria-label="Seek ruler"
          aria-valuemin={0}
          aria-valuemax={durationMs}
          aria-valuenow={Math.round(playheadMs)}
          onPointerDown={drag.startPlayhead}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            onSeek(Math.max(0, Math.min(durationMs, playheadMs + (event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 1000 : 100))));
          }}
        >
          {ticks.map((t) => (
            <span key={t} className="timeline-tick" style={{ left: `${msToPct(t, zoom)}%` }}>{fmt(t)}</span>
          ))}
        </div>

        <div
          className="timeline-lanes"
          onClick={(event) => {
            if (drag.dragging) return;
            if ((event.target as Element).closest(".timeline-interval")) return;
            seekAt(event.clientX);
          }}
        >
          <div className="timeline-lane-row" data-lane="positive" aria-label="Positive annotations">
            <span className="timeline-lane-label">Signs</span>
            {positives.map(interval)}
          </div>
          <div className="timeline-lane-row" data-lane="negative" aria-label="Negative and UNKNOWN annotations">
            <span className="timeline-lane-label">No sign</span>
            {negatives.map(interval)}
          </div>
        </div>

        <div
          className="timeline-playhead"
          style={{ left: `${msToPct(playheadMs, zoom)}%` }}
          role="slider"
          tabIndex={0}
          aria-label="Playhead"
          aria-valuemin={0}
          aria-valuemax={durationMs}
          aria-valuenow={Math.round(playheadMs)}
        >
          <span className="timeline-playhead-grip" onPointerDown={drag.startPlayhead} aria-hidden="true" />
        </div>
      </div>
    </div>
  );
}
