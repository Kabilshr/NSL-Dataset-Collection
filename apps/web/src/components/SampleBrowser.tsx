import { useEffect, useMemo, useRef, useState } from "react";
import type { Sample, SampleState, SessionDetail } from "@nsl/contracts";
import {
  Ban,
  CheckCircle2,
  Circle,
  CircleAlert,
  CircleDashed,
  CircleDot,
  Clock,
  Pencil,
  Tag,
  Video,
  XCircle,
} from "lucide-react";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "./ui/accordion";
import { Checkbox } from "./ui/checkbox";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";

export interface SampleBrowserProps {
  /** Every sample in the session; coverage is always computed from this list. */
  samples: Sample[];
  /** Samples passing the current search/state/class filter; only these render. */
  visible: Sample[];
  detail: SessionDetail | null;
  selectedIds: string[];
  activeId: string | null;
  onSelect(id: string, add: boolean): void;
  onSelectMany(ids: string[], add: boolean): void;
}

function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return "—";
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const m = Math.floor(seconds / 60);
  return `${m}:${(seconds - m * 60).toFixed(0).padStart(2, "0")}`;
}

const selectable = (sample: Sample) => sample.state !== "invalid" && sample.state !== "skipped";

const isApproved = (state: SampleState) => state === "reviewed" || state === "exported";

function capitalise(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

const STATUS: Record<SampleState, { label: string; icon: typeof CircleDashed }> = {
  pending: { label: "Pending", icon: Circle },
  provisional: { label: "Provisional", icon: CircleDot },
  proposed: { label: "Proposed", icon: CircleDashed },
  reviewed: { label: "Approved", icon: CheckCircle2 },
  exported: { label: "Exported", icon: CheckCircle2 },
  invalid: { label: "Rejected", icon: XCircle },
  skipped: { label: "Excluded", icon: Ban },
};

interface Group {
  key: string;
  labelNe: string;
  labelEn: string;
  /** Expected repetitions summed over the ORIGINAL sign plans in this group. */
  expected: number;
  rows: Sample[];
  visible: Sample[];
  missing: number[];
  missingCount: number;
  approved: number;
  proposed: number;
  rejected: number;
  excluded: number;
  provenance: string[];
}

/**
 * Icon-and-number statistic. It is a button so a touch tap can show the same
 * explanation as hover/focus on pointer and keyboard devices.
 */
function Stat({ icon: Icon, value, tip, tone, onExplain }: {
  icon: typeof CircleDashed;
  value: string;
  tip: string;
  tone?: "good" | "warn" | "bad";
  onExplain(text: string): void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" className={`sample-stat${tone ? ` is-${tone}` : ""}`}
          aria-label={tip} onClick={() => onExplain(tip)}>
          <Icon size={12} aria-hidden="true" />
          <span aria-hidden="true">{value}</span>
        </button>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}

function Flag({ icon: Icon, tip, onExplain }: { icon: typeof Pencil; tip: string; onExplain(text: string): void }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" className="editor-flag" aria-label={tip} onClick={() => onExplain(tip)}>
          <Icon size={11} aria-hidden="true" />
        </button>
      </TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Repetition coverage is derived from the whole session, never from the filtered
 * view. A rejected repetition stays counted as captured (and rejected); only a
 * repetition with no sample row at all is missing. Original repetition numbers
 * and original sign plan provenance are preserved even when the effective
 * (corrected) label groups several source signs together.
 */
export function SampleBrowser({ samples, visible, detail, selectedIds, activeId, onSelect, onSelectMany }: SampleBrowserProps) {
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const { groups, negatives, visibleNegatives } = useMemo(() => {
    const labels = new Map((detail?.labels ?? []).map((label) => [label.signId, label]));
    const positives = new Map<string, Group>();
    const negativeRows: Sample[] = [];
    const visibleIds = new Set(visible.map((sample) => sample.id));

    for (const sample of samples) {
      if (sample.labelOrdinal === 0) {
        negativeRows.push(sample);
        continue;
      }
      const key = sample.effectiveSignId ?? sample.signId;
      let group = positives.get(key);
      if (!group) {
        group = {
          key,
          labelNe: sample.effectiveLabelNe ?? sample.labelNe,
          labelEn: sample.effectiveLabelEn ?? sample.labelEn ?? "",
          expected: 0,
          rows: [],
          visible: [],
          missing: [],
          missingCount: 0,
          approved: 0,
          proposed: 0,
          rejected: 0,
          excluded: 0,
          provenance: [],
        };
        positives.set(key, group);
      }
      group.rows.push(sample);
      if (visibleIds.has(sample.id)) group.visible.push(sample);
      if (!group.provenance.includes(sample.signId)) group.provenance.push(sample.signId);
      if (isApproved(sample.state)) group.approved += 1;
      else if (sample.state === "invalid") group.rejected += 1;
      else if (sample.state === "skipped") group.excluded += 1;
      else group.proposed += 1;
    }

    const ordered = [...positives.values()].map((group) => {
      group.rows.sort((a, b) => a.repetitionIndex - b.repetitionIndex);
      group.visible.sort((a, b) => a.repetitionIndex - b.repetitionIndex);
      // Expected count comes from each ORIGINAL sign's session snapshot, so a
      // corrected label merging two signs does not inherit one plan's count.
      const expected = group.provenance.reduce(
        (sum, signId) => sum + (labels.get(signId)?.repetitions ?? detail?.targetRepetitions ?? 0),
        0,
      );
      const present = new Set(group.rows.map((sample) => sample.repetitionIndex));
      const missing: number[] = [];
      if (group.provenance.length === 1) {
        // A single source plan: report the exact repetition numbers that have
        // no sample at all (a rejected repetition is still present).
        for (let repetition = 1; repetition <= expected; repetition++) {
          if (!present.has(repetition)) missing.push(repetition);
        }
      }
      // Corrected labels can merge several source plans; numbers are per plan,
      // so only the shortfall count is meaningful there.
      const missingCount = Math.max(0, expected - group.rows.length);
      return { ...group, expected, missing, missingCount };
    });
    ordered.sort((a, b) => a.key.localeCompare(b.key));
    negativeRows.sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
    return {
      groups: ordered,
      negatives: negativeRows,
      visibleNegatives: negativeRows.filter((sample) => visibleIds.has(sample.id)),
    };
  }, [samples, visible, detail]);

  const groupKeys = useMemo(
    () => [...groups.map((group) => `sign:${group.key}`), ...(negatives.length > 0 ? ["negatives"] : [])],
    [groups, negatives.length],
  );
  const [openGroups, setOpenGroups] = useState<string[]>(groupKeys);
  const [explanation, setExplanation] = useState<string | null>(null);
  const explain = (text: string) => setExplanation((current) => (current === text ? null : text));
  const knownGroups = useRef(new Set(groupKeys));

  useEffect(() => {
    const newGroups = groupKeys.filter((key) => !knownGroups.current.has(key));
    knownGroups.current = new Set(groupKeys);
    if (newGroups.length > 0) setOpenGroups((current) => [...new Set([...current, ...newGroups])]);
  }, [groupKeys]);

  function row(sample: Sample) {
    const selected = selectedSet.has(sample.id);
    const current = activeId === sample.id;
    const available = selectable(sample);
    const positive = sample.labelOrdinal > 0;
    const label = sample.effectiveLabelEn || sample.labelEn || sample.effectiveSignId || sample.signId;
    const status = STATUS[sample.state];
    const corrected = Boolean(sample.correctedLabel) && positive;
    const manual = sample.editSource === "manual";
    const negativeName = capitalise((sample.negativeClass ?? "negative").replaceAll("_", " "));
    const selectionLabel = positive
      ? `${label}, repetition ${sample.repetitionIndex}`
      : `${negativeName} negative at ${fmtDuration(sample.startMs)}`;
    return (
      <li key={sample.id}
        className={`editor-sample-row${current ? " is-current" : ""}${selected ? " is-selected" : ""} state-${sample.state}`}>
        <div className="editor-item-body" onClick={(event) => {
          // The title is its own button; flags are buttons too. Anywhere else on
          // the two-line row activates the sample so the whole row is actionable.
          if ((event.target as HTMLElement).closest("button")) return;
          onSelect(sample.id, event.metaKey || event.ctrlKey || event.shiftKey);
        }}>
          <button
            type="button"
            aria-current={current ? "true" : undefined}
            className="editor-item"
            onClick={(event) => onSelect(sample.id, event.metaKey || event.ctrlKey || event.shiftKey)}
          >
            <span className="editor-item-title">
              <span className="editor-item-rep">
                {positive
                  ? `Rep ${sample.repetitionIndex}`
                  : negativeName}
              </span>
              <span className={`editor-item-status state-${sample.state}`}>
                <status.icon size={13} aria-hidden="true" />
                <span className="sr-only">{available ? status.label : `${status.label}, not available`}</span>
              </span>
            </span>
          </button>
          <span className="editor-item-sub">
            <Clock size={11} aria-hidden="true" />
            <span>{fmtDuration((sample.endMs ?? 0) - (sample.startMs ?? 0))}</span>
            {manual ? <Flag icon={Pencil} tip="Manually edited annotation" onExplain={explain} /> : null}
            {corrected
              ? <Flag icon={Tag} tip={`Corrected label · originally ${sample.signId}`} onExplain={explain} />
              : null}
          </span>
        </div>
        <label className="editor-bulk-checkbox" title="Bulk selection">
          <Checkbox
            checked={selected}
            disabled={!available && !selected}
            aria-label={`Bulk selection: ${selectionLabel}`}
            onChange={(event) => onSelectMany([sample.id], event.currentTarget.checked)}
          />
        </label>
      </li>
    );
  }

  function groupSelection(ids: string[], name: string) {
    const picked = ids.filter((id) => selectedSet.has(id)).length;
    const allSelected = ids.length > 0 && picked === ids.length;
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <label className="sample-group-check">
            <Checkbox
              className="sample-group-select"
              checked={allSelected}
              disabled={ids.length === 0}
              ref={(input) => { if (input) input.indeterminate = picked > 0 && !allSelected; }}
              aria-label={name}
              onChange={(event) => onSelectMany(ids, event.currentTarget.checked)}
            />
          </label>
        </TooltipTrigger>
        <TooltipContent>{name} ({ids.length})</TooltipContent>
      </Tooltip>
    );
  }

  function groupStats(group: Group) {
    const missing = group.provenance.length > 1 ? group.missingCount : group.missing.length;
    const missingTip = group.provenance.length > 1
      ? `${missing} expected repetition${missing === 1 ? "" : "s"} missing`
      : `Missing repetitions ${group.missing.join(", ")}`;
    return (
      <span className="sample-group-stats">
        <Stat icon={Video} value={`${group.rows.length}/${group.expected}`} onExplain={explain}
          tip={`${group.rows.length} of ${group.expected} expected repetitions captured`} />
        {group.proposed > 0 ? <Stat icon={CircleDashed} value={String(group.proposed)} onExplain={explain}
          tip={`${group.proposed} sample${group.proposed === 1 ? "" : "s"} awaiting review`} /> : null}
        {group.approved > 0 ? <Stat icon={CheckCircle2} value={String(group.approved)} tone="good" onExplain={explain}
          tip={`${group.approved} approved`} /> : null}
        {group.rejected > 0 ? <Stat icon={XCircle} value={String(group.rejected)} tone="bad" onExplain={explain}
          tip={`${group.rejected} rejected`} /> : null}
        {group.excluded > 0 ? <Stat icon={Ban} value={String(group.excluded)} onExplain={explain}
          tip={`${group.excluded} excluded`} /> : null}
        {missing > 0 ? <Stat icon={CircleAlert} value={String(missing)} tone="warn" tip={missingTip} onExplain={explain} /> : null}
      </span>
    );
  }

  function negativeStats() {
    const approved = negatives.filter((sample) => isApproved(sample.state)).length;
    const proposed = negatives.length - approved - negatives.filter((sample) => !selectable(sample)).length;
    return (
      <span className="sample-group-stats">
        <Stat icon={Video} value={String(negatives.length)} onExplain={explain}
          tip={`${negatives.length} negative annotations`} />
        {proposed > 0 ? <Stat icon={CircleDashed} value={String(proposed)} onExplain={explain}
          tip={`${proposed} awaiting review`} /> : null}
        {approved > 0 ? <Stat icon={CheckCircle2} value={String(approved)} tone="good" onExplain={explain}
          tip={`${approved} approved`} /> : null}
      </span>
    );
  }

  return (
    <TooltipProvider delayDuration={300}>
    <div className="sample-groups">
      {explanation ? <p className="sample-explanation" role="status">{explanation}</p> : null}
      <Accordion
        type="multiple"
        className="sample-accordion"
        value={openGroups}
        onValueChange={setOpenGroups}
      >
        {groups.map((group) => {
          const fromOtherSigns = group.provenance.some((signId) => signId !== group.key);
          return (
            <AccordionItem key={group.key} value={`sign:${group.key}`}>
              <div className="sample-group-head">
                <AccordionTrigger className="sample-group-trigger">
                  <span className="sample-group-labels">
                    <span lang="ne" className="sample-group-ne">{group.labelNe}</span>
                    {group.labelEn
                      ? <span className="sample-group-en" lang="en" title={group.labelEn}>{group.labelEn}</span>
                      : null}
                  </span>
                </AccordionTrigger>
                <div className="sample-group-meta">
                  {groupStats(group)}
                  <span className="sample-group-id" aria-label={`Sign ID ${group.key}`}>{group.key}</span>
                  {fromOtherSigns ? <span className="sample-group-from">from {group.provenance.join(", ")}</span> : null}
                  {groupSelection(group.visible.filter(selectable).map((sample) => sample.id), `Select all ${group.key} repetitions`)}
                </div>
              </div>
              <AccordionContent>
                <ul className="editor-list" aria-label="Samples">
                  {group.visible.map(row)}
                  {group.visible.length === 0 ? (
                    <li className="hint sample-row-empty">No rows match the current filter.</li>
                  ) : null}
                </ul>
              </AccordionContent>
            </AccordionItem>
          );
        })}

        {negatives.length > 0 ? (
          <AccordionItem value="negatives">
            <div className="sample-group-head">
              <AccordionTrigger className="sample-group-trigger">
                <span className="sample-group-labels">
                  <span className="sample-group-ne">Negative</span>
                  <span className="sample-group-en">not a sign · kept separate</span>
                </span>
              </AccordionTrigger>
              <div className="sample-group-meta">
                {negativeStats()}
                {groupSelection(visibleNegatives.filter(selectable).map((sample) => sample.id), "Select all negative samples")}
              </div>
            </div>
            <AccordionContent>
              <ul className="editor-list" aria-label="Samples">
                {visibleNegatives.map(row)}
                {visibleNegatives.length === 0 ? (
                  <li className="hint sample-row-empty">No rows match the current filter.</li>
                ) : null}
              </ul>
            </AccordionContent>
          </AccordionItem>
        ) : null}
      </Accordion>

      {groups.length === 0 && negatives.length === 0 ? (
        <p className="hint sample-row-empty">No samples match this filter.</p>
      ) : null}
    </div>
    </TooltipProvider>
  );
}
