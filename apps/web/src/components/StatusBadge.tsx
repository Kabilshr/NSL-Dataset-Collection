export type BadgeTone = "neutral" | "good" | "warn" | "bad" | "info";

export function StatusBadge({ label, tone = "neutral" }: { label: string; tone?: BadgeTone }) {
  return <span className={`badge badge-${tone}`}>{label}</span>;
}
