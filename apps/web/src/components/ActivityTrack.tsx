import { useMemo, useState } from "react";
import { Button } from "./ui/button";

export type ActivityPoints = Array<{ tMs: number; left: number | null; right: number | null; arms: number | null; face: number | null }>;
type Channel = "left" | "right" | "arms" | "face";

const CHANNELS: Array<{ key: Channel; label: string; color: string }> = [
  { key: "left", label: "Left hand", color: "#4f8cff" },
  { key: "right", label: "Right hand", color: "#3fb96f" },
  { key: "arms", label: "Arms", color: "#e6a23c" },
  { key: "face", label: "Face", color: "#c77dff" },
];

export function ActivityTrack({ points, zoom, expanded, onToggle }: {
  points: ActivityPoints;
  zoom: { start: number; end: number };
  expanded: boolean;
  onToggle(): void;
}) {
  const [enabled, setEnabled] = useState<Record<Channel, boolean>>({ left: true, right: true, arms: true, face: true });
  const span = Math.max(1, zoom.end - zoom.start);
  const width = 1000;
  const height = 46;

  const paths = useMemo(() => {
    const out: Record<Channel, string> = { left: "", right: "", arms: "", face: "" };
    if (!expanded) return out;
    for (const ch of CHANNELS) {
      if (!enabled[ch.key]) continue;
      let d = "";
      let drawing = false;
      for (const p of points) {
        if (p.tMs < zoom.start - 500 || p.tMs > zoom.end + 500) continue;
        const value = p[ch.key];
        if (value == null) {
          drawing = false; // tracking gap: break the line, never fabricate motion
          continue;
        }
        const x = ((p.tMs - zoom.start) / span) * width;
        const y = height - 3 - value * (height - 8);
        d += `${drawing ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)} `;
        drawing = true;
      }
      out[ch.key] = d.trim();
    }
    return out;
  }, [points, zoom, expanded, enabled, span]);

  const gaps = useMemo(() => {
    if (!expanded) return [] as Array<{ x: number; w: number }>;
    const res: Array<{ x: number; w: number }> = [];
    let gapStart: number | null = null;
    for (const p of points) {
      if (p.tMs < zoom.start || p.tMs > zoom.end) continue;
      const untracked = p.left == null && p.right == null && p.arms == null && p.face == null;
      if (untracked && gapStart == null) gapStart = p.tMs;
      if (!untracked && gapStart != null) {
        res.push({ x: ((gapStart - zoom.start) / span) * width, w: ((p.tMs - gapStart) / span) * width });
        gapStart = null;
      }
    }
    return res;
  }, [points, zoom, expanded, span]);

  return (
    <div className="activity">
      <div className="row space-between" style={{ padding: "2px 6px" }}>
        <div className="row" style={{ gap: 8 }}>
          <Button type="button" size="sm" onClick={onToggle} aria-expanded={expanded}>
            {expanded ? "▾ Activity" : "▸ Activity"}
          </Button>
          {expanded ? CHANNELS.map((ch) => (
            <label key={ch.key} className="row" style={{ gap: 4, fontSize: 11 }}>
              <input type="checkbox" checked={enabled[ch.key]} onChange={(e) => setEnabled((prev) => ({ ...prev, [ch.key]: e.target.checked }))} />
              <span style={{ color: ch.color }}>●</span>{ch.label}
            </label>
          )) : null}
        </div>
        {expanded ? <span className="hint">gaps = tracking unavailable · normalized, not sign confidence</span> : null}
      </div>
      {expanded ? (
        <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="activity-svg" role="img" aria-label="Movement activity">
          {gaps.map((g, i) => <rect key={i} x={g.x} y={0} width={Math.max(0.5, g.w)} height={height} className="activity-gap" />)}
          {CHANNELS.map((ch) => paths[ch.key] ? <path key={ch.key} d={paths[ch.key]} fill="none" stroke={ch.color} strokeWidth={1.5} /> : null)}
        </svg>
      ) : null}
    </div>
  );
}
