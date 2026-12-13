import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import type { Sample } from "@nsl/contracts";
import { LocateFixed, Magnet } from "lucide-react";
import { Button } from "./ui/button";
import { Slider } from "./ui/slider";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import {
  annotationEditRange, annotationSnapTargets, coverageDraft, projectRange, thumbnailCells, zoomAround,
  type AnnotationEditKind, type TimeRange,
} from "./timeline/geometry";
import { useTimelineDrag, type CommitResult, type EditLimits, type TimelineDragKind } from "./timeline/useTimelineDrag";

export interface TimelineProps {
  sessionId: string;
  /** Rendered height in CSS pixels; the editor resizer owns the value. */
  heightPx?: number;
  durationMs: number;
  samples: Sample[];
  selectedIds: string[];
  activeId: string | null;
  playheadMs: number;
  playing?: boolean;
  editable?: boolean;
  protectedRanges?: Array<TimeRange>;
  activity?: ReactNode;
  actions?: ReactNode;
  zoom: TimeRange;
  onZoomChange(next: TimeRange): void;
  onSeek(ms: number): void;
  onSelect(id: string, add: boolean, range?: boolean): void;
  onContextMenu?(id: string, clientX: number, clientY: number): void;
  onGestureStart?(id: string, kind: TimelineDragKind): void;
  onGestureEnd?(id: string, cancelled: boolean): void;
  onDraftChange(id: string, start: number, end: number, previewMs?: number): void;
  onCommit(id: string, start: number, end: number): Promise<CommitResult>;
  onThumbs(count: number): Promise<Array<{ tMs: number; url: string }>>;
  onThumbCountChange(count: number): void;
  thumbCount: number;
}

const NO_RANGES: TimeRange[] = [];
const MIN_ZOOM_MS = 1500;
const ACTIVE_CLAIM_STATES = new Set<Sample["state"]>(["pending", "provisional", "proposed", "reviewed", "exported"]);
const FOLLOW_KEY = "nsl.editor.timelineFollow";
const SNAP_KEY = "nsl.editor.timelineSnap";
const historical = (sample: Sample) => sample.state === "invalid" || sample.state === "skipped";
const reconcilable = (sample: Sample) => sample.labelOrdinal === 0 && sample.state === "proposed" &&
  sample.editSource === "automatic" && sample.algorithmVersion === "negative-coverage-v1";

function readPreference(key: string, fallback: boolean): boolean {
  try {
    const value = window.localStorage.getItem(key);
    return value === "true" ? true : value === "false" ? false : fallback;
  } catch {
    return fallback;
  }
}

function savePreference(key: string, value: boolean) {
  try { window.localStorage.setItem(key, String(value)); } catch { /* optional browser storage */ }
}

function sampleBounds(sample: Sample): TimeRange | null {
  return sample.startMs == null || sample.endMs == null || sample.endMs <= sample.startMs
    ? null
    : { start: sample.startMs, end: sample.endMs };
}

function msToPct(ms: number, view: TimeRange): number {
  return ((ms - view.start) / Math.max(1, view.end - view.start)) * 100;
}

function fmt(ms: number): string {
  const hundredths = Math.max(0, Math.round(ms / 10));
  const minutes = Math.floor(hundredths / 6000);
  return `${minutes}:${((hundredths % 6000) / 100).toFixed(2).padStart(5, "0")}`;
}

function ticksFor(view: TimeRange, width: number): number[] {
  const span = view.end - view.start;
  const target = Math.max(100, span / Math.max(2, Math.floor(width / 78)));
  const magnitude = 10 ** Math.floor(Math.log10(target));
  const step = ([1, 2, 5, 10].find((multiplier) => multiplier * magnitude >= target) ?? 10) * magnitude;
  const ticks: number[] = [];
  for (let ms = Math.ceil(view.start / step) * step; ms <= view.end; ms += step) ticks.push(ms);
  return ticks;
}

function stateClass(sample: Sample) {
  if (sample.state === "invalid") return "tl-invalid";
  if (sample.state === "skipped") return "tl-skipped";
  const approved = sample.state === "reviewed" || sample.state === "exported";
  if (sample.labelOrdinal === 0) return approved ? "tl-neg-approved" : "tl-negative";
  return approved ? "tl-approved" : "tl-pending";
}

export function Timeline(props: TimelineProps) {
  const {
    sessionId, heightPx = 190, durationMs, samples, selectedIds, activeId, playheadMs, zoom, playing = false, editable = true,
    protectedRanges = NO_RANGES, activity, actions, onZoomChange, onSeek, onSelect, onContextMenu, onGestureStart, onGestureEnd,
    onDraftChange, onCommit, thumbCount, onThumbCountChange, onThumbs,
  } = props;
  const laneRef = useRef<HTMLDivElement | null>(null);
  const wasPlaying = useRef(playing);
  const [trackWidth, setTrackWidth] = useState(0);
  const [follow, setFollow] = useState(() => readPreference(FOLLOW_KEY, false));
  const [followSuspended, setFollowSuspended] = useState(false);
  const [snap, setSnap] = useState(() => readPreference(SNAP_KEY, true));
  const [thumbs, setThumbs] = useState<{ session: string; tiles: Array<{ tMs: number; url: string }> }>();

  const view = useMemo(() => {
    if (durationMs <= 0) return { start: 0, end: 0 };
    if (zoom.end <= zoom.start) return { start: 0, end: durationMs };
    return zoomAround(zoom, zoom.start, zoom.end - zoom.start, durationMs);
  }, [zoom.start, zoom.end, durationMs]);
  const span = view.end - view.start;
  const ticks = useMemo(() => ticksFor(view, trackWidth), [view, trackWidth]);
  const active = useMemo(() => samples.find((sample) => sample.id === activeId), [samples, activeId]);
  const selected = useMemo(() => new Set(selectedIds), [selectedIds]);
  const claims = useMemo(() => samples.flatMap((sample) => {
    if (!ACTIVE_CLAIM_STATES.has(sample.state) || reconcilable(sample)) return [];
    const bounds = sampleBounds(sample);
    return bounds ? [{ id: sample.id, bounds }] : [];
  }), [samples]);

  function editLimits(sample: Sample, kind: AnnotationEditKind, origin: TimeRange, includeSnapTargets = true): EditLimits {
    const hasAttempt = sample.labelOrdinal > 0 && (sample.attemptStartMs != null || sample.attemptEndMs != null);
    const window = {
      start: Math.max(0, hasAttempt ? sample.attemptStartMs ?? 0 : 0),
      end: Math.min(durationMs, hasAttempt ? sample.attemptEndMs ?? durationMs : durationMs),
    };
    const blockers = [
      ...protectedRanges,
      ...claims.filter((claim) => claim.id !== sample.id).map((claim) => claim.bounds),
    ];
    const legal = annotationEditRange(kind, origin, window, blockers);
    return {
      legal,
      unconstrained: annotationEditRange(kind, origin, window),
      window,
      attempt: hasAttempt,
      targets: includeSnapTargets ? annotationSnapTargets({
        duration: durationMs,
        playhead: playheadMs,
        proposal: { start: sample.autoStartMs, end: sample.autoEndMs },
        attempt: hasAttempt ? { start: sample.attemptStartMs, end: sample.attemptEndMs } : {},
        blockers,
        ticks,
      }) : [],
    };
  }

  const drag = useTimelineDrag({
    sessionId, laneRef, zoom: view, durationMs, playheadMs, editable, snap, getLimits: editLimits,
    onGestureStart, onGestureEnd, onPreview: onDraftChange, onCommit, onPlayhead: onSeek,
  });

  useEffect(() => {
    const track = laneRef.current;
    if (!track) return;
    setTrackWidth(track.clientWidth);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setTrackWidth(entry.contentRect.width);
    });
    observer.observe(track);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer = 0;
    const load = async () => {
      try {
        const tiles = await onThumbs(thumbCount);
        if (cancelled) return;
        if (tiles.length > 0) setThumbs({ session: sessionId, tiles });
        else timer = window.setTimeout(load, 1500);
      } catch {
        if (!cancelled) timer = window.setTimeout(load, 4000);
      }
    };
    void load();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [sessionId, thumbCount, onThumbs]);

  useEffect(() => {
    savePreference(FOLLOW_KEY, follow);
  }, [follow]);
  useEffect(() => {
    savePreference(SNAP_KEY, snap);
  }, [snap]);
  useEffect(() => {
    if (playing && !wasPlaying.current) setFollowSuspended(false);
    wasPlaying.current = playing;
  }, [playing]);
  useEffect(() => { setFollowSuspended(false); }, [sessionId]);

  useEffect(() => {
    if (!follow || followSuspended || !playing || drag.dragging || span <= 0 || span >= durationMs) return;
    if (playheadMs >= view.start && playheadMs <= view.start + span * 0.85) return;
    const start = Math.max(0, Math.min(durationMs - span, Math.round(playheadMs - span * 0.2)));
    if (start !== view.start) onZoomChange({ start, end: start + span });
  }, [follow, followSuspended, playing, drag.dragging, durationMs, playheadMs, span, view.start, onZoomChange]);

  function nav(next: TimeRange, manualPan = false) {
    if (drag.dragging || next.end <= next.start) return;
    if (next.start !== view.start || next.end !== view.end) {
      if (manualPan) setFollowSuspended(true);
      onZoomChange(next);
    }
  }

  function toggleFollow() {
    if (!followSuspended || !follow) setFollow(!follow);
    setFollowSuspended(false);
  }

  function panBy(ms: number) {
    const start = Math.max(0, Math.min(durationMs - span, Math.round(view.start + ms)));
    nav({ start, end: start + span }, true);
  }

  function zoomBy(factor: number, anchor: number) {
    const nextSpan = Math.max(Math.min(MIN_ZOOM_MS, durationMs), span * factor);
    nav(zoomAround(view, anchor, nextSpan, durationMs));
  }

  useEffect(() => {
    const track = laneRef.current;
    if (!track) return;
    const wheel = (event: WheelEvent) => {
      if (drag.dragging || span <= 0) return;
      if (event.ctrlKey || event.metaKey) {
        if (!event.deltaY) return;
        const rect = track.getBoundingClientRect();
        if (track.clientWidth <= 0) return;
        event.preventDefault();
        const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / track.clientWidth));
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? track.clientHeight : 1;
        const exponent = Math.max(-0.7, Math.min(0.7, event.deltaY * unit * 0.003));
        zoomBy(Math.exp(exponent), view.start + ratio * span);
      } else if ((event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) && span < durationMs) {
        const delta = event.deltaX || event.deltaY;
        if (!delta) return;
        event.preventDefault();
        const width = track.clientWidth;
        if (width > 0) panBy(delta * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? width : 1) * span / width);
      }
    };
    track.addEventListener("wheel", wheel, { passive: false });
    return () => track.removeEventListener("wheel", wheel);
  }, [drag.dragging, view, span, durationMs, onZoomChange]);

  const shownTiles = useMemo(() => {
    if (thumbs?.session !== sessionId) return [];
    return thumbnailCells(thumbs.tiles, durationMs).flatMap((tile) => {
      const bounds = projectRange(tile, view);
      return bounds ? [{ ...tile, style: { left: `${bounds.left}%`, width: `${bounds.width}%` } }] : [];
    });
  }, [thumbs, sessionId, view, durationMs]);

  const visible = useMemo(() => samples.flatMap((sample) => {
    const range = drag.preview?.id === sample.id ? drag.preview : sampleBounds(sample);
    if (!range) return [];
    const box = projectRange(range, view);
    return box ? [{ sample, range, box }] : [];
  }), [samples, drag.preview, view]);

  const unknownChanges = useMemo(() => {
    if (!drag.preview || !durationMs) return null;
    const edited = drag.preview.sample;
    const fixed = [...protectedRanges, ...claims.filter((claim) => claim.id !== edited.id).map((claim) => claim.bounds)];
    return coverageDraft(durationMs, fixed, reconcilable(edited) ? null : drag.preview.origin, drag.preview);
  }, [drag.preview, claims, protectedRanges, durationMs]);

  const activeRange = active && sampleBounds(active);
  const activeLimits = useMemo(() => {
    if (!active || !activeRange || historical(active)) return null;
    const origin = drag.preview?.id === active.id ? drag.preview : activeRange;
    return {
      start: editLimits(active, "start", origin, false).legal,
      end: editLimits(active, "end", origin, false).legal,
      move: editLimits(active, "move", origin, false).legal,
    };
  }, [active, activeRange?.start, activeRange?.end, drag.preview, durationMs, claims, protectedRanges, ticks]);

  const invokeContext = (event: KeyboardEvent<HTMLElement>, id: string) => {
    if (!onContextMenu || (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))) return false;
    event.preventDefault();
    event.stopPropagation();
    const rect = (event.target as HTMLElement).getBoundingClientRect();
    onContextMenu(id, rect.left, rect.bottom);
    return true;
  };

  function interval({ sample, range, box }: (typeof visible)[number]) {
    const isActive = activeId === sample.id;
    const isHistorical = historical(sample);
    const label = sample.labelOrdinal > 0
      ? `${sample.effectiveLabelNe || sample.labelNe || sample.signId} · rep ${sample.repetitionIndex}`
      : sample.negativeClass || "No sign";
    const select = (event: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => {
      onSelect(sample.id, event.metaKey || event.ctrlKey, event.shiftKey);
    };

    const slider = (kind: AnnotationEditKind, label: string, className: string) => {
      const limits = activeLimits?.[kind];
      const value = kind === "end" ? range.end : range.start;
      const disabled = !editable || !limits;
      if ((kind === "start" && range.start < view.start) || (kind === "end" && range.end > view.end)) return null;
      return (
        <span
          className={className}
          role="slider"
          tabIndex={disabled ? -1 : 0}
          aria-disabled={disabled || undefined}
          aria-label={label}
          aria-valuemin={Math.min(value, limits?.start ?? value)}
          aria-valuemax={Math.max(value, limits?.end ?? value)}
          aria-valuenow={value}
          aria-valuetext={fmt(value)}
          onPointerDown={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey) return;
            if (drag.startDrag(kind, sample, event, kind === "move" ? () => select(event) : undefined)) return;
            if (kind !== "move") event.stopPropagation();
          }}
          onKeyDown={(event) => {
            if (!invokeContext(event, sample.id)) drag.nudge(sample, kind, event);
          }}
        />
      );
    };

    return (
      <div
        key={sample.id}
        data-sample-id={sample.id}
        data-lane={sample.labelOrdinal > 0 ? "positive" : "negative"}
        data-state={sample.state}
        data-preview={drag.preview?.id === sample.id || undefined}
        className={`timeline-interval ${stateClass(sample)}${selected.has(sample.id) ? " selected" : ""}${isActive ? " active" : ""}${isHistorical ? " tl-historical" : ""}`}
        style={{ left: `${box.left}%`, width: `${box.width}%` }}
        role={!isHistorical && !isActive ? "button" : undefined}
        tabIndex={!isHistorical && !isActive ? 0 : undefined}
        aria-label={!isHistorical && !isActive ? label : undefined}
        onPointerDown={isHistorical ? undefined : (event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || !editable) return;
          drag.startDrag("move", sample, event, () => select(event));
        }}
        onClick={isHistorical ? undefined : select}
        onKeyDown={isHistorical ? undefined : (event) => {
          if (event.target !== event.currentTarget || invokeContext(event, sample.id)) return;
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          select(event);
        }}
        onContextMenu={isHistorical || !onContextMenu ? undefined : (event) => {
          event.preventDefault();
          onContextMenu(sample.id, event.clientX, event.clientY);
        }}
        title={`${label} · ${sample.state}`}
      >
        {isActive && !isHistorical ? (
          <>
            {slider("start", "Drag start", "tl-handle tl-handle-start")}
            {slider("end", "Drag end", "tl-handle tl-handle-end")}
            {slider("move", "Move interval", "tl-move")}
          </>
        ) : null}
        <span className="tl-label" lang={/[\u0900-\u097f]/.test(label) ? "ne" : undefined}>{label}</span>
      </div>
    );
  }

  function seekAt(clientX: number) {
    const track = laneRef.current;
    if (!track?.clientWidth || span <= 0 || drag.dragging) return;
    const ratio = Math.max(0, Math.min(1, (clientX - track.getBoundingClientRect().left) / track.clientWidth));
    onGestureStart?.("", "playhead");
    onSeek(Math.round(view.start + ratio * span));
    onGestureEnd?.("", false);
  }

  const zoomAnchor = playheadMs >= view.start && playheadMs <= view.end ? playheadMs : view.start + span / 2;
  const zoomScale = Math.log(Math.max(1, durationMs / MIN_ZOOM_MS));
  const zoomPosition = zoomScale && span > 0
    ? Math.max(0, Math.min(100, Math.round(100 * Math.log(durationMs / span) / zoomScale))) : 0;
  const playheadVisible = span > 0 && playheadMs >= view.start && playheadMs <= view.end;
  const playheadNow = Math.max(0, Math.min(durationMs, Math.round(playheadMs)));
  const adjustment = drag.preview && (() => {
    const edge = drag.preview.kind === "end" ? "end" : "start";
    const timestamp = drag.preview[edge];
    return { timestamp, delta: timestamp - drag.preview.origin[edge], duration: drag.preview.end - drag.preview.start };
  })();

  return (
    <div className="timeline" style={{ flexBasis: heightPx }}>
      <div className="timeline-toolbar row space-between">
        <div className="timeline-navigation row">
          <Button type="button" size="sm" disabled={drag.dragging || durationMs <= 0}
            onClick={() => nav({ start: 0, end: durationMs })}>Fit</Button>
          <Button type="button" size="sm" disabled={!activeRange || drag.dragging || durationMs <= 0}
            onClick={() => {
              if (!activeRange) return;
              const sampleSpan = activeRange.end - activeRange.start;
              const center = (activeRange.start + activeRange.end) / 2;
              nav(zoomAround(activeRange, center, sampleSpan + 2 * Math.max(1000, sampleSpan / 2), durationMs));
            }}>Zoom sample</Button>
          <Button type="button" size="sm" disabled={drag.dragging || span <= MIN_ZOOM_MS}
            onClick={() => zoomBy(0.5, zoomAnchor)}>Zoom in</Button>
          <Button type="button" size="sm" disabled={drag.dragging || span >= durationMs}
            onClick={() => zoomBy(2, zoomAnchor)}>Zoom out</Button>
          <Slider className="timeline-zoom-level" disabled={drag.dragging || !zoomScale} value={[zoomPosition]}
            max={100} thumbAriaLabel={() => "Timeline zoom"}
            thumbAriaText={() => `${fmt(span)} visible`}
            onValueChange={([value]) => {
              if (value !== undefined) nav(zoomAround(view, zoomAnchor, durationMs * Math.exp(-zoomScale * value / 100), durationMs));
            }} />
          <Button type="button" size="sm" disabled={drag.dragging || view.start === 0}
            aria-label="Pan left" onClick={() => panBy(-span / 2)}>←</Button>
          <Button type="button" size="sm" disabled={drag.dragging || view.end >= durationMs}
            aria-label="Pan right" onClick={() => panBy(span / 2)}>→</Button>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" size="icon" aria-label="Follow playhead" aria-pressed={follow && !followSuspended}
                onClick={toggleFollow}><LocateFixed size={14} aria-hidden="true" /></Button>
            </TooltipTrigger>
            <TooltipContent>{follow && followSuspended ? "Resume following the playhead" : "Follow playhead"}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button type="button" size="icon" aria-label="Snap" aria-pressed={snap} disabled={drag.dragging}
                onClick={() => setSnap(!snap)}><Magnet size={14} aria-hidden="true" /></Button>
            </TooltipTrigger>
            <TooltipContent>Snap to nearby boundaries</TooltipContent>
          </Tooltip>
        </div>
        <div className="timeline-actions row">
          <span className="hint mono">{fmt(playheadMs)} / {fmt(durationMs)}</span>
          <select value={thumbCount} onChange={(event) => onThumbCountChange(Number(event.target.value))} aria-label="Thumbnail density">
            {[20, 40, 80, 160].map((count) => <option key={count} value={count}>{count} tiles</option>)}
          </select>
          {actions}
        </div>
      </div>

      {drag.message ? <p className="timeline-message" role="status">{drag.message}</p> : null}

      <div className="timeline-body" ref={laneRef}>
        <div
          className="timeline-ruler"
          role="slider"
          tabIndex={0}
          aria-label="Seek ruler"
          aria-valuemin={0}
          aria-valuemax={durationMs}
          aria-valuenow={playheadNow}
          aria-valuetext={fmt(playheadNow)}
          onPointerDown={(event) => drag.startPlayhead(event)}
          onKeyDown={drag.seekKeyboard}
        >
          {ticks.map((tick) => (
            <span key={tick} className="timeline-tick" style={{ left: `${msToPct(tick, view)}%` }} aria-hidden="true">{fmt(tick)}</span>
          ))}
        </div>

        <div className="timeline-thumbs" onClick={(event) => seekAt(event.clientX)}>
          {shownTiles.length
            ? shownTiles.map((tile) => <img key={tile.url} src={tile.url} alt="" draggable={false}
              className="timeline-thumb" style={tile.style} loading="lazy" />)
            : <span className="hint" style={{ padding: "0 6px" }}>
                {thumbs?.session === sessionId ? "No tiles in view" : "Preparing timeline thumbnails…"}
              </span>}
        </div>

        <div className="timeline-lanes" onClick={(event) => {
          if (drag.dragging || (event.target as Element).closest(".timeline-interval")) return;
          seekAt(event.clientX);
        }}>
          {protectedRanges.map((range, index) => {
            const box = projectRange(range, view);
            return box && <span key={`${range.start}:${range.end}:${index}`} className="timeline-protected-range"
              role="img" aria-label={`Rejected attempt ${fmt(range.start)}–${fmt(range.end)}`}
              style={{ left: `${box.left}%`, width: `${box.width}%` }} />;
          })}
          <div className="timeline-lane-row" data-lane="positive" aria-label="Positive annotations">
            <span className="timeline-lane-label">Signs</span>
            {visible.filter(({ sample }) => sample.labelOrdinal > 0).map(interval)}
          </div>
          <div className="timeline-lane-row" data-lane="negative" aria-label="Negative and UNKNOWN annotations">
            <span className="timeline-lane-label">
              {unknownChanges && (unknownChanges.released.length || unknownChanges.consumed.length) ? "No sign · UNKNOWN draft" : "No sign"}
            </span>
            {visible.filter(({ sample }) => sample.labelOrdinal === 0).map(interval)}
            {unknownChanges && (["released", "consumed"] as const).flatMap((change) =>
              unknownChanges[change].map((range) => {
                const box = projectRange(range, view);
                if (!box) return null;
                const title = change === "released" ? "UNKNOWN draft: coverage opened" : "UNKNOWN draft: coverage removed";
                return <span key={`${change}:${range.start}:${range.end}`} className="timeline-unknown-draft" data-change={change}
                  role="img" aria-label={`${title}, ${fmt(range.start)}–${fmt(range.end)}`}
                  style={{ left: `${box.left}%`, width: `${box.width}%` }} title={title} />;
              }),
            )}
          </div>
        </div>

        {drag.guideMs !== undefined && drag.guideMs >= view.start && drag.guideMs <= view.end && (
          <span className="timeline-snap-guide" style={{ left: `${msToPct(drag.guideMs, view)}%` }} aria-hidden="true" />
        )}
        {adjustment ? (
          <output className="timeline-trim-feedback" aria-label="Draft interval feedback" aria-live="off">
            {adjustment.timestamp} ms · {adjustment.delta >= 0 ? "+" : "−"}{Math.abs(adjustment.delta)} ms
            {" · "}{adjustment.duration} ms retained
            {drag.guideMs !== undefined ? ` · Snap ${drag.guideMs} ms` : ""}
          </output>
        ) : null}
        <div
          className="timeline-playhead"
          style={{ left: `${msToPct(playheadMs, view)}%`, visibility: playheadVisible ? undefined : "hidden" }}
          role="slider"
          tabIndex={playheadVisible ? 0 : -1}
          aria-label="Playhead"
          aria-valuemin={0}
          aria-valuemax={durationMs}
          aria-valuenow={playheadNow}
          aria-valuetext={fmt(playheadNow)}
          onKeyDown={drag.seekKeyboard}
        >
          <span className="timeline-playhead-grip" onPointerDown={(event) => drag.startPlayhead(event, true)} aria-hidden="true" />
        </div>
      </div>
      {activity && <div className="timeline-activity">{activity}</div>}
    </div>
  );
}
