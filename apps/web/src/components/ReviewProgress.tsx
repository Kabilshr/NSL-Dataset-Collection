import type { LucideIcon } from "lucide-react";
import { CircleMinus, Hand } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";
import type { ReviewProgressCount, ReviewProgressSummary } from "../lib/review-progress";

const PARTS: Record<"positive" | "negative", { icon: LucideIcon; label: string; shortLabel: string }> = {
  positive: { icon: Hand, label: "Positive signs", shortLabel: "Signs" },
  negative: { icon: CircleMinus, label: "Negative samples", shortLabel: "Negatives" },
};

/** One icon-and-count statistic. The count is visible; focus exposes the full description. */
export function ReviewProgressPart({
  kind,
  count,
}: {
  kind: "positive" | "negative";
  count: ReviewProgressCount;
}) {
  const { icon: Icon, label, shortLabel } = PARTS[kind];
  const description = `${label} reviewed ${count.reviewed} of ${count.total}`;

  return (
    <TooltipProvider delayDuration={350}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="row" style={{ gap: 4 }} tabIndex={0} role="group" aria-label={description}>
            <Icon size={13} aria-hidden="true" />
            <span className="hint" aria-hidden="true">
              {shortLabel}
            </span>
            <span
              className="mono"
              aria-hidden="true"
              style={{ color: "var(--text)", fontVariantNumeric: "tabular-nums" }}
            >
              {count.reviewed}/{count.total}
            </span>
          </span>
        </TooltipTrigger>
        <TooltipContent>{description}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

/** Compact positive/negative review totals for a session row or editor header. */
export function ReviewProgress({ progress }: { progress: ReviewProgressSummary }) {
  return (
    <span className="row" style={{ gap: 12 }}>
      <ReviewProgressPart kind="positive" count={progress.positive} />
      <ReviewProgressPart kind="negative" count={progress.negative} />
    </span>
  );
}
