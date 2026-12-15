import { useMemo, useRef, useState } from "react";
import type { Sample, TimelineChunk } from "@nsl/contracts";
import { Ban, CheckCircle2, CircleDashed } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";
import { formatTimestamp } from "../lib/format";
import {
  chunkBoundaries,
  effectiveOverviewSample,
  overviewAriaLabel,
  overviewDetail,
  overviewPlacement,
  overviewSeekMs,
  signTones,
  type OverviewDraftBounds,
} from "../lib/review-overview";

export interface ReviewOverviewProps {
  durationMs: number;
  samples: Sample[];
  activeId: string | null;
  /** Live draft for the active sample; omit/null to show persisted geometry. */
  draftBounds?: OverviewDraftBounds | null;
  chunks?: ReadonlyArray<TimelineChunk>;
  playheadMs?: number;
  onSelect(id: string): void;
  onSeek(ms: number): void;
}

/**
 * Passive full-source overview. It never edits bounds and never mounts a
 * player: a label segment selects the annotation, an UNKNOWN segment seeks,
 * and the empty axis is source inspection. Chunk ticks are capture markers.
 */
export function ReviewOverview({
  durationMs, samples, activeId, draftBounds = null, chunks = [], playheadMs = 0, onSelect, onSeek,
}: ReviewOverviewProps) {
  const axisRef = useRef<HTMLDivElement>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const tones = useMemo(() => signTones(samples), [samples]);
  const boundaries = useMemo(() => chunkBoundaries(chunks, durationMs), [chunks, durationMs]);
  const rows = useMemo(() => samples
    .filter((sample) => sample.state !== "invalid" && sample.state !== "skipped")
    .map((persisted) => {
      const sample = effectiveOverviewSample(persisted, draftBounds);
      return {
        sample,
        persistedStartMs: persisted.startMs,
        placement: overviewPlacement(sample.startMs, sample.endMs, durationMs),
      };
    })
    .filter((row): row is { sample: Sample; persistedStartMs: number | undefined; placement: { left: number; width: number } } => row.placement != null)
    .sort((a, b) => (a.persistedStartMs ?? 0) - (b.persistedStartMs ?? 0)), [samples, durationMs, draftBounds]);
  const activeSample = rows.find(({ sample }) => sample.id === activeId)?.sample ?? null;
  const focusedSample = rows.find(({ sample }) => sample.id === focusedId)?.sample ?? null;
  const detailSample = focusedSample ?? activeSample;
  const detail = detailSample ? overviewDetail(detailSample) : null;
  const hasDuration = Number.isFinite(durationMs) && durationMs > 0;
  const playheadPct = hasDuration ? Math.max(0, Math.min(100, (playheadMs / durationMs) * 100)) : 0;

  function axisClick(event: React.MouseEvent<HTMLDivElement>) {
    if (!hasDuration || (event.target as Element).closest("button")) return;
    const rect = axisRef.current?.getBoundingClientRect();
    if (!rect) return;
    const ms = overviewSeekMs(event.clientX, rect.left, rect.width, durationMs);
    if (ms != null) onSeek(ms);
  }

  return (
    <TooltipProvider delayDuration={250}>
      <section className="review-overview" aria-label="Source overview">
        <div className="review-overview-head">
          <span className="review-overview-title">Source overview</span>
          <span className="hint mono">{hasDuration ? formatTimestamp(durationMs) : "Duration unavailable"}</span>
        </div>

        <div
          ref={axisRef}
          className="review-overview-axis"
          data-empty={hasDuration ? undefined : "true"}
          onClick={axisClick}
          title={hasDuration ? "Click the axis to inspect the source" : undefined}
        >
          {boundaries.map((ms) => (
            <span
              key={`chunk-${ms}`}
              className="review-overview-chunk"
              style={{ left: `${(ms / Math.max(1, durationMs)) * 100}%` }}
              aria-hidden="true"
            />
          ))}

          {rows.map(({ sample, placement }) => {
            const negative = sample.labelOrdinal <= 0;
            const active = sample.id === activeId;
            const wide = placement.width >= 5;
            const Icon = sample.state === "reviewed" || sample.state === "exported"
              ? CheckCircle2
              : sample.state === "invalid" || sample.state === "skipped" ? Ban : CircleDashed;
            const tone = negative ? 0 : tones.get(sample.effectiveSignId || sample.signId) ?? 0;
            const label = overviewAriaLabel(sample);
            const stateTint = sample.state === "reviewed" || sample.state === "exported"
              ? "var(--good)"
              : sample.state === "invalid" || sample.state === "skipped"
                ? "var(--bad)"
                : "var(--text-dim)";
            return (
              <Tooltip key={sample.id}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="review-overview-segment"
                    data-kind={negative ? "unknown" : "label"}
                    data-state={sample.state}
                    data-tone={tone}
                    data-active={active ? "true" : undefined}
                    data-wide={wide ? "true" : undefined}
                    aria-label={label}
                    aria-current={active ? "true" : undefined}
                    style={{ left: `${placement.left}%`, width: `${placement.width}%`, overflow: "visible" }}
                    onFocus={(event) => {
                      // A pointer focus must not re-render mid-gesture; the click
                      // updates the detail after mouseup. Keyboard focus does.
                      if (event.currentTarget.matches(":focus-visible")) setFocusedId(sample.id);
                    }}
                    onBlur={() => setFocusedId((current) => current === sample.id ? null : current)}
                    onClick={(event) => {
                      event.stopPropagation();
                      setFocusedId(sample.id);
                      if (negative) onSeek(sample.startMs ?? 0);
                      else onSelect(sample.id);
                    }}
                  >
                    {wide ? (
                      <span
                        className="review-overview-segment-label"
                        style={negative ? undefined : { paddingLeft: 14, maxWidth: "calc(100% - 14px)" }}
                      >
                        {negative ? "No sign" : `Rep ${sample.repetitionIndex}`}
                      </span>
                    ) : null}
                    {!negative ? (
                      <span
                        className="review-overview-segment-state review-overview-segment-icon"
                        aria-hidden="true"
                        style={{ color: stateTint, pointerEvents: "none" }}
                      >
                        <Icon size={11} aria-hidden="true" />
                      </span>
                    ) : null}
                  </button>
                </TooltipTrigger>
                <TooltipContent className="review-overview-tooltip">{label}</TooltipContent>
              </Tooltip>
            );
          })}

          {hasDuration ? (
            <span className="review-overview-playhead" style={{ left: `${playheadPct}%` }} aria-hidden="true" />
          ) : null}
        </div>

        <p className="review-overview-detail" role="status" aria-live="polite">
          {detail ? (
            <>
              <span lang="ne" className="review-overview-detail-ne">{detail.labelNe}</span>
              {detail.labelEn ? <span className="review-overview-detail-en" lang="en">{detail.labelEn}</span> : null}
              {detail.repetitionIndex != null ? <span>Rep {detail.repetitionIndex}</span> : null}
              <span className="mono">
                {formatTimestamp(detail.startMs)}–{formatTimestamp(detail.endMs)}
              </span>
              <span>{detail.durationMs == null ? "—" : formatTimestamp(detail.durationMs)}</span>
              <span>{detail.stateLabel}</span>
            </>
          ) : (
            <span className="hint">
              {hasDuration ? "Click a segment or the axis to inspect; labels select, no-sign seeks." : "No verified source duration."}
            </span>
          )}
        </p>
      </section>
    </TooltipProvider>
  );
}
