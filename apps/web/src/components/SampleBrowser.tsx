import { useEffect, useMemo, useState } from "react";
import type { Sample, SessionDetail } from "@nsl/contracts";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "./ui/accordion";

export interface SampleBrowserProps {
  samples: Sample[];
  detail: SessionDetail | null;
  selectedIds: string[];
  activeId: string | null;
  onSelect(id: string, add: boolean): void;
  onSelectMany(ids: string[], add: boolean): void;
}

function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || ms <= 0) return "—";
  const total = ms / 1000;
  const m = Math.floor(total / 60);
  return `${m}:${(total - m * 60).toFixed(1).padStart(4, "0")}`;
}

function usable(sample: Sample): boolean {
  return sample.state !== "invalid" && sample.state !== "skipped";
}

interface Group {
  key: string;
  labelNe: string;
  labelEn: string;
  expected: number;
  rows: Sample[];
  missing: number[];
}

/**
 * Groups positive repetitions under their effective sign while keeping rejected
 * rows visible. Repetition numbers are the session's original ordinals: they are
 * never renumbered after rejection or filtering, and the header reports how many
 * repetitions are expected, available and missing.
 */
export function SampleBrowser({ samples, detail, selectedIds, activeId, onSelect, onSelectMany }: SampleBrowserProps) {
  const { groups, negatives } = useMemo(() => {
    const labels = new Map((detail?.labels ?? []).map((label) => [label.signId, label]));
    const positives = new Map<string, Group>();
    const negativeRows: Sample[] = [];
    for (const sample of samples) {
      if (sample.labelOrdinal === 0) {
        negativeRows.push(sample);
        continue;
      }
      const key = sample.effectiveSignId ?? sample.signId;
      const snapshot = labels.get(sample.signId);
      const group =
        positives.get(key) ??
        {
          key,
          labelNe: sample.effectiveLabelNe ?? sample.labelNe,
          labelEn: sample.effectiveLabelEn ?? sample.labelEn ?? "",
          expected: snapshot?.repetitions ?? detail?.targetRepetitions ?? 0,
          rows: [],
          missing: [],
        };
      group.rows.push(sample);
      positives.set(key, group);
    }
    const ordered = [...positives.values()].map((group) => {
      group.rows.sort((a, b) => a.repetitionIndex - b.repetitionIndex);
      const present = new Set(group.rows.filter(usable).map((sample) => sample.repetitionIndex));
      const expected = Math.max(group.expected, ...group.rows.map((sample) => sample.repetitionIndex));
      const missing: number[] = [];
      for (let repetition = 1; repetition <= expected; repetition++) {
        if (!present.has(repetition)) missing.push(repetition);
      }
      return { ...group, expected, missing };
    });
    ordered.sort((a, b) => a.key.localeCompare(b.key));
    negativeRows.sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
    return { groups: ordered, negatives: negativeRows };
  }, [samples, detail]);

  const groupKeys = useMemo(
    () => [...groups.map((group) => `sign:${group.key}`), ...(negatives.length > 0 ? ["negatives"] : [])],
    [groups, negatives.length],
  );
  const [openGroups, setOpenGroups] = useState<string[]>(groupKeys);

  // New groups (first load, relabelled sign, new negative interval) open by
  // default; a researcher's explicit collapse is preserved across refetches.
  useEffect(() => {
    setOpenGroups((current) => [...new Set([...current, ...groupKeys])]);
  }, [groupKeys]);

  function row(sample: Sample) {
    const selected = selectedIds.includes(sample.id);
    const available = usable(sample);
    return (
      <li key={sample.id} role="presentation">
        <button
          type="button"
          aria-pressed={selected}
          className={`editor-item${activeId === sample.id ? " active" : ""}${selected ? " selected" : ""} state-${sample.state}`}
          onClick={(event) => onSelect(sample.id, event.metaKey || event.ctrlKey || event.shiftKey)}
        >
          <span lang="ne" className="editor-item-ne">
            {sample.labelOrdinal > 0 ? `rep ${sample.repetitionIndex}` : `− ${sample.negativeClass}`}
          </span>
          <span className="editor-item-meta">
            {sample.labelOrdinal > 0
              ? `${sample.effectiveLabelEn || sample.labelEn || sample.signId} · ${fmtDuration((sample.endMs ?? 0) - (sample.startMs ?? 0))}`
              : `negative · ${fmtDuration((sample.endMs ?? 0) - (sample.startMs ?? 0))}`}
          </span>
          <span className="editor-item-state">
            {available ? sample.state : `${sample.state} · not available`}
            {sample.editSource && sample.editSource !== "automatic" ? ` · ${sample.editSource}` : ""}
          </span>
        </button>
      </li>
    );
  }

  return (
    <div className="sample-groups">
      <Accordion
        type="multiple"
        className="sample-groups"
        value={openGroups}
        onValueChange={setOpenGroups}
      >
        {groups.map((group) => {
          const available = group.rows.filter(usable).length;
          const selectable = group.rows.filter(usable).map((sample) => sample.id);
          const allSelected = selectable.length > 0 && selectable.every((id) => selectedIds.includes(id));
          return (
            <AccordionItem key={group.key} value={`sign:${group.key}`}>
              <AccordionTrigger>
                <span className="sample-group-labels">
                  <span lang="ne" className="sample-group-ne">{group.labelNe}</span>
                  <span className="sample-group-en">{group.labelEn || group.key}</span>
                </span>
                <span className="sample-group-meta">
                  {group.key} · {available}/{group.expected} reps
                  {group.missing.length > 0 ? ` · missing ${group.missing.join(", ")}` : ""}
                </span>
              </AccordionTrigger>
              <AccordionContent>
                <div className="sample-group-actions">
                  <label className="row" style={{ gap: 6, fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={allSelected}
                      aria-label={`Select all ${group.key} repetitions`}
                      onChange={() => onSelectMany(selectable, !allSelected)}
                    />
                    select group ({selectable.length})
                  </label>
                </div>
                <ul className="editor-list" role="listbox" aria-label="Samples">
                  {group.rows.map(row)}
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
              <span className="sample-group-meta">{negatives.length} rows</span>
            </AccordionTrigger>
            <AccordionContent>
              <div className="sample-group-actions">
                <label className="row" style={{ gap: 6, fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={negatives.every((sample) => selectedIds.includes(sample.id))}
                    aria-label="Select all negative samples"
                    onChange={() =>
                      onSelectMany(
                        negatives.map((sample) => sample.id),
                        !negatives.every((sample) => selectedIds.includes(sample.id)),
                      )}
                  />
                  select negatives ({negatives.length})
                </label>
              </div>
              <ul className="editor-list" role="listbox" aria-label="Samples">
                {negatives.map(row)}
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
