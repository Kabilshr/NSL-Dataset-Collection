import { useMemo } from "react";
import type { Sample, SessionDetail } from "@nsl/contracts";
import { CheckCircle2, CircleDashed, XCircle } from "lucide-react";

export interface ReviewSampleListProps {
  samples: Sample[];
  detail: SessionDetail | null;
  activeId: string | null;
  onSelect(id: string): void;
}

interface Group {
  key: string;
  labelNe: string;
  labelEn: string;
  rows: Sample[];
  approved: number;
}

const APPROVED_STATES = new Set<Sample["state"]>(["reviewed", "exported"]);

const STATUS: Record<Sample["state"], string> = {
  pending: "Pending",
  provisional: "Provisional",
  proposed: "Proposed",
  reviewed: "Approved",
  exported: "Exported",
  invalid: "Rejected",
  skipped: "Excluded",
};

function statusIcon(state: Sample["state"]) {
  if (APPROVED_STATES.has(state)) return CheckCircle2;
  if (state === "invalid") return XCircle;
  return CircleDashed;
}

/**
 * Compact review list: one group per effective sign, one button per positive
 * repetition, in the session snapshot's sample order. Approved rows stay listed
 * and selectable so annotations can be corrected. Negative records are not
 * reviewable here and never appear in the primary list.
 */
export function ReviewSampleList({ samples, detail, activeId, onSelect }: ReviewSampleListProps) {
  const groups = useMemo(() => {
    const labels = new Map((detail?.labels ?? []).map((label) => [label.signId, label]));
    const bySign = new Map<string, Group>();

    for (const sample of samples) {
      if (sample.labelOrdinal <= 0) continue;
      const key = sample.effectiveSignId ?? sample.signId;
      let group = bySign.get(key);
      if (!group) {
        const label = labels.get(sample.signId);
        group = {
          key,
          labelNe: sample.effectiveLabelNe ?? label?.labelNe ?? sample.labelNe,
          labelEn: sample.effectiveLabelEn ?? label?.labelEn ?? sample.labelEn ?? "",
          rows: [],
          approved: 0,
        };
        bySign.set(key, group);
      }
      group.rows.push(sample);
      if (APPROVED_STATES.has(sample.state)) group.approved += 1;
    }

    // Keep the server/session snapshot order. Sorting by sign id here would
    // diverge from the flat sample order used by initial/next selection.
    const ordered = [...bySign.values()];
    for (const group of ordered) {
      group.rows.sort((a, b) => a.repetitionIndex - b.repetitionIndex);
    }
    return ordered;
  }, [samples, detail]);

  if (groups.length === 0) {
    return <p className="hint">No positive samples loaded.</p>;
  }

  function row(sample: Sample, groupLabel: string) {
    const current = activeId === sample.id;
    const status = STATUS[sample.state];
    const Icon = statusIcon(sample.state);
    return (
      <li key={sample.id}>
        <button
          type="button"
          className="review-sample-row"
          aria-current={current ? "true" : undefined}
          aria-label={`${groupLabel} Rep ${sample.repetitionIndex}, ${status}`}
          onClick={() => onSelect(sample.id)}
        >
          <span className="review-sample-row-name">Rep {sample.repetitionIndex}</span>
          <span className={`review-sample-row-status state-${sample.state}`}>
            <Icon size={13} aria-hidden="true" />
            <span>{status}</span>
          </span>
        </button>
      </li>
    );
  }

  return (
    <ul className="review-sample-list" role="list" aria-label="Samples">
      {groups.map((group) => (
        <li key={group.key} className="review-sample-group">
          <div className="review-sample-group-head">
            <span className="review-sample-group-labels">
              <span lang="ne">{group.labelNe}</span>
              {group.labelEn ? <span className="review-sample-group-en" lang="en">{group.labelEn}</span> : null}
            </span>
            <span className="review-sample-group-progress">
              {group.approved} of {group.rows.length} approved
            </span>
          </div>
          <ul className="review-sample-rows" aria-label={`${group.labelNe} repetitions`}>
            {group.rows.map((sample) => row(sample, group.labelNe))}
          </ul>
        </li>
      ))}
    </ul>
  );
}
