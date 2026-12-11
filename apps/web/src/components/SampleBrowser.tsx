import { useEffect, useMemo, useRef, useState } from "react";
import type { Sample, SampleState, SessionDetail } from "@nsl/contracts";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "./ui/accordion";
import { Checkbox } from "./ui/checkbox";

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
  const total = ms / 1000;
  const m = Math.floor(total / 60);
  return `${m}:${(total - m * 60).toFixed(1).padStart(4, "0")}`;
}

const selectable = (sample: Sample) => sample.state !== "invalid" && sample.state !== "skipped";

const isApproved = (state: SampleState) => state === "reviewed" || state === "exported";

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
    const selectionLabel = positive
      ? `${label}, repetition ${sample.repetitionIndex}`
      : `${sample.negativeClass} negative at ${fmtDuration(sample.startMs)}`;
    return (
      <li key={sample.id} className="editor-sample-row">
        <button
          type="button"
          aria-current={current ? "true" : undefined}
          className={`editor-item${current ? " active" : ""}${selected ? " selected" : ""} state-${sample.state}`}
          onClick={(event) => onSelect(sample.id, event.metaKey || event.ctrlKey || event.shiftKey)}
        >
          <span className="editor-item-title">
            {positive ? `rep ${sample.repetitionIndex}` : `− ${sample.negativeClass}`}
            {current ? <span className="editor-item-current" aria-hidden="true">Current</span> : null}
          </span>
          <span className="editor-item-meta">
            {positive
              ? fmtDuration((sample.endMs ?? 0) - (sample.startMs ?? 0))
              : `negative · ${fmtDuration((sample.endMs ?? 0) - (sample.startMs ?? 0))}`}
          </span>
          <span className="editor-item-state">
            {available ? sample.state : `${sample.state} · not available`}
            {sample.editSource && sample.editSource !== "automatic" ? ` · ${sample.editSource}` : ""}
          </span>
        </button>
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

  function groupSelection(ids: string[], name: string, text: string) {
    const picked = ids.filter((id) => selectedSet.has(id)).length;
    const allSelected = ids.length > 0 && picked === ids.length;
    return (
      <div className="sample-group-actions">
        <label className="row" style={{ gap: 6, fontSize: 12 }}>
          <Checkbox
            checked={allSelected}
            disabled={ids.length === 0}
            ref={(input) => { if (input) input.indeterminate = picked > 0 && !allSelected; }}
            aria-label={name}
            onChange={(event) => onSelectMany(ids, event.currentTarget.checked)}
          />
          {text} ({ids.length})
        </label>
      </div>
    );
  }

  function coverage(group: Group) {
    const parts = [`${group.rows.length}/${group.expected} captured`];
    if (group.approved > 0) parts.push(`${group.approved} approved`);
    if (group.proposed > 0) parts.push(`${group.proposed} proposed`);
    if (group.rejected > 0) parts.push(`${group.rejected} rejected`);
    if (group.excluded > 0) parts.push(`${group.excluded} excluded`);
    if (group.provenance.length > 1 && group.missingCount > 0) parts.push(`missing ${group.missingCount}`);
    else if (group.missing.length > 0) parts.push(`missing ${group.missing.join(", ")}`);
    return parts.join(" · ");
  }

  return (
    <div className="sample-groups">
      <Accordion
        type="multiple"
        className="sample-accordion"
        value={openGroups}
        onValueChange={setOpenGroups}
      >
        {groups.map((group) => {
          const pickable = group.rows.filter(selectable).map((sample) => sample.id);
          return (
            <AccordionItem key={group.key} value={`sign:${group.key}`}>
              <AccordionTrigger>
                <span className="sample-group-labels">
                  <span lang="ne" className="sample-group-ne">{group.labelNe}</span>
                  <span className="sample-group-en">{group.labelEn || group.key}</span>
                </span>
                <span className="sample-group-meta">
                  {group.key} · {coverage(group)}
                  {group.provenance.some((signId) => signId !== group.key)
                    ? ` · from ${group.provenance.join(", ")}`
                    : ""}
                </span>
              </AccordionTrigger>
              <AccordionContent>
                {groupSelection(pickable, `Select all ${group.key} repetitions`, "Select group")}
                <ul className="editor-list" aria-label="Samples">
                  {group.visible.map(row)}
                  {group.visible.length === 0 ? (
                    <li className="hint" style={{ padding: "6px 8px" }}>No rows match the current filter.</li>
                  ) : null}
                </ul>
              </AccordionContent>
            </AccordionItem>
          );
        })}

        {negatives.length > 0 ? (
          <AccordionItem value="negatives">
            <AccordionTrigger>
              <span className="sample-group-labels">
                <span className="sample-group-ne">Negative</span>
                <span className="sample-group-en">not a sign · kept separate</span>
              </span>
              <span className="sample-group-meta">
                {negatives.length} rows · {negatives.filter(selectable).length} available
              </span>
            </AccordionTrigger>
            <AccordionContent>
              {groupSelection(negatives.map((sample) => sample.id), "Select all negative samples", "Select negatives")}
              <ul className="editor-list" aria-label="Samples">
                {visibleNegatives.map(row)}
                {visibleNegatives.length === 0 ? (
                  <li className="hint" style={{ padding: "6px 8px" }}>No rows match the current filter.</li>
                ) : null}
              </ul>
            </AccordionContent>
          </AccordionItem>
        ) : null}
      </Accordion>

      {groups.length === 0 && negatives.length === 0 ? (
        <p className="hint" style={{ padding: 8 }}>No samples match this filter.</p>
      ) : null}
    </div>
  );
}
