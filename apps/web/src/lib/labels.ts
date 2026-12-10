import type { JobState, NegativeClass, SampleState, SessionState } from "@nsl/contracts";

export const SAMPLE_STATE_LABELS: Record<SampleState, string> = {
  pending: "Pending",
  provisional: "Provisional",
  proposed: "Proposed",
  reviewed: "Reviewed",
  exported: "Exported",
  skipped: "Skipped",
  invalid: "Invalid",
};

export const SAMPLE_STATE_ORDER: SampleState[] = [
  "pending",
  "provisional",
  "proposed",
  "reviewed",
  "exported",
  "skipped",
  "invalid",
];

export const NEGATIVE_CLASS_LABELS: Record<NegativeClass, string> = {
  idle: "Idle / no sign",
  transition: "Transition",
  button_reach: "Button reach",
  unrelated_movement: "Unrelated movement",
  no_signer: "No signer",
  other: "Other",
  unknown: "Unrecognized",
};

export const NEGATIVE_CLASS_ORDER: NegativeClass[] = [
  "idle",
  "transition",
  "button_reach",
  "unrelated_movement",
  "no_signer",
  "other",
  "unknown",
];

export const SESSION_STATE_LABELS: Record<SessionState, string> = {
  draft: "Draft",
  recording: "Recording",
  paused: "Paused",
  finalizing: "Finalizing",
  completed: "Completed",
  interrupted: "Interrupted",
  failed: "Failed",
};

export const JOB_STATE_LABELS: Record<JobState, string> = {
  queued: "Queued",
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
};

export function stateTone(state: string | undefined): "neutral" | "good" | "warn" | "bad" | "info" {
  switch (state) {
    case "reviewed":
    case "completed":
    case "succeeded":
    case "exported":
      return "good";
    case "proposed":
    case "provisional":
    case "pending":
    case "draft":
    case "queued":
    case "finalizing":
    case "running":
      return "info";
    case "recording":
    case "paused":
    case "interrupted":
    case "skipped":
      return "warn";
    case "failed":
    case "invalid":
    case "cancelled":
      return "bad";
    default:
      return "neutral";
  }
}
