import type { NegativeClass, SampleDetail, SampleState } from "@nsl/contracts";

const REVIEW_STATUS: Record<SampleState, string> = {
  pending: "Pending",
  provisional: "Provisional",
  proposed: "Proposed",
  reviewed: "Approved",
  exported: "Exported",
  invalid: "Rejected",
  skipped: "Skipped",
};

const NEGATIVE_LABEL: Record<NegativeClass, string> = {
  idle: "Idle",
  transition: "Transition",
  button_reach: "Button reach",
  unrelated_movement: "Unrelated movement",
  no_signer: "No signer",
  other: "Other",
  unknown: "UNKNOWN",
};

function duration(start: number | undefined, end: number | undefined) {
  if (start == null || end == null || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
    || start < 0 || end <= start) return null;
  return `${Number(((end - start) / 1000).toFixed(3))} s`;
}

function draftMs(value: string) {
  return value.trim() === "" ? undefined : Number(value);
}

export function SampleOverview({ sample, draft }: {
  sample: SampleDetail;
  draft: { start: string; end: string };
}) {
  const positive = sample.labelOrdinal > 0;
  const corrected = positive ? sample.correctedLabel : undefined;
  const signId = corrected || sample.effectiveSignId || sample.signId;
  const nepali = sample.effectiveLabelNe || (corrected ? undefined : sample.labelNe);
  const expectedEnglish = sample.expectedLabelEn || sample.labelEn;
  const english = sample.effectiveLabelEn || (corrected ? undefined : expectedEnglish);
  const negativeLabel = sample.negativeClass ? NEGATIVE_LABEL[sample.negativeClass] : undefined;
  const start = draftMs(draft.start);
  const end = draftMs(draft.end);
  const currentDuration = duration(start, end);
  const proposedDuration = duration(sample.autoStartMs, sample.autoEndMs);
  const hasDraft = start !== sample.startMs || end !== sample.endMs;
  const differsFromProposal = start !== sample.autoStartMs || end !== sample.autoEndMs;
  const missingFeatures = positive && proposedDuration && sample.provenance?.algorithmVersion === "boundary-v1"
    && !sample.featuresPath;

  return (
    <div className="sample-overview">
      <h2 lang={positive && nepali ? "ne" : undefined}>
        {positive ? nepali || english || signId || "Positive sample" : negativeLabel || "Negative sample"}
      </h2>
      {positive && nepali && english ? <p className="hint" lang="en">{english}</p> : null}
      <dl className="sample-facts">
        <dt>Type</dt><dd>{positive ? "Positive" : "Negative"}</dd>
        {positive && sample.state === "invalid" && negativeLabel ? (
          <><dt>Rejection class</dt><dd>{negativeLabel}</dd></>
        ) : null}
        {sample.repetitionIndex > 0 && positive ? <><dt>Repetition</dt><dd>{sample.repetitionIndex}</dd></> : null}
        <dt>Status</dt><dd>{REVIEW_STATUS[sample.state]}</dd>
        <dt>{differsFromProposal && proposedDuration ? "Edited duration" : hasDraft ? "Draft duration" : "Duration"}</dt>
        <dd>{currentDuration ?? (start == null && end == null ? "Not set" : "Invalid bounds")}</dd>
        {differsFromProposal && proposedDuration ? <><dt>Proposal duration</dt><dd>{proposedDuration}</dd></> : null}
      </dl>
      {corrected ? (
        <dl className="sample-label-context">
          <dt>Corrected label</dt><dd>{signId}</dd>
          <dt>Expected label</dt>
          <dd>
            {sample.labelNe ? <span lang="ne">{sample.labelNe}</span> : null}
            {expectedEnglish ? <span lang="en">{expectedEnglish}</span> : null}
            <span className="hint">Original sign: {sample.signId}</span>
          </dd>
        </dl>
      ) : null}
      {missingFeatures ? <p className="sample-overview-warning">No landmark features registered for this session.</p> : null}
      {sample.processingState === "failed" ? <p className="sample-overview-warning">Clip processing failed.</p> : null}
    </div>
  );
}

function bounds(start: number | undefined, end: number | undefined) {
  return start != null && end != null ? `${start}–${end} ms` : undefined;
}

export function AnnotationDetails({ sample }: { sample: SampleDetail }) {
  const provenance = sample.provenance;
  const rows: [string, string | number | undefined][] = [
    ["Revision", sample.version],
    ["Saved bounds", bounds(sample.startMs, sample.endMs)],
    ["Proposal bounds", bounds(sample.autoStartMs, sample.autoEndMs)],
    ["Attempt window", bounds(sample.attemptStartMs, sample.attemptEndMs)],
    ["Annotation ID", sample.id],
    ["Session ID", sample.sessionId],
    ["Edit source", sample.editSource],
    ["Start source", sample.startSource?.replaceAll("_", " ")],
    ["End source", sample.endSource?.replaceAll("_", " ")],
    ["Processing", sample.processingState],
    ["Algorithm", provenance?.algorithmVersion],
    ["Anchor event", provenance?.anchorEventId],
    ["Anchor time", provenance?.anchorMs != null ? `${provenance.anchorMs} ms` : undefined],
    ["Proposal notes", provenance?.notes],
    ["Proposal confidence", sample.confidence],
    ["Uncertainty", sample.uncertaintyMs != null ? `${sample.uncertaintyMs} ms` : undefined],
    ["Model", sample.model],
    ["Feature version", sample.featuresVersion],
    ["Registered features path", sample.featuresPath],
    ["Latest registered clip path", sample.clipPath],
  ];

  return (
    <dl className="sample-technical-details">
      {rows.map(([label, value]) => value != null && value !== "" ? (
        <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
      ) : null)}
    </dl>
  );
}
