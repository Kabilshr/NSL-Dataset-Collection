import type { SessionDetail } from "@nsl/contracts";

export interface RepetitionPlan {
  labels: { ordinal: number; signId: string; labelNe: string; labelEn: string; repetitions: number }[];
  totalRepetitions: number;
  completedRepetitions: number;
}

export function sessionPlan(session: SessionDetail | null | undefined): RepetitionPlan {
  const labels = (session?.labels ?? []).map((label) => ({
    ordinal: label.ordinal,
    signId: label.signId,
    labelNe: label.labelNe,
    labelEn: label.labelEn ?? "",
    repetitions: Math.max(1, label.repetitions),
    completed: Math.max(0, label.completedRepetitions ?? 0),
  }));
  return {
    labels,
    totalRepetitions: labels.reduce((sum, label) => sum + label.repetitions, 0),
    completedRepetitions: labels.reduce((sum, label) => sum + label.completed, 0),
  };
}

/** Average seconds a signer needs per repetition (empirical planning value). */
export const SECONDS_PER_REPETITION = 12;

export function estimateDurationMs(plan: Pick<RepetitionPlan, "totalRepetitions">): number {
  return plan.totalRepetitions * SECONDS_PER_REPETITION * 1000;
}

export function estimateRemainingMs(
  plan: Pick<RepetitionPlan, "totalRepetitions" | "completedRepetitions">,
  elapsedMs: number,
): number {
  const remaining = Math.max(0, plan.totalRepetitions - plan.completedRepetitions);
  if (remaining === 0) return 0;
  const done = Math.max(1, plan.completedRepetitions);
  const measuredAvg = elapsedMs / done;
  const avg = plan.completedRepetitions > 0 ? Math.min(90_000, Math.max(4_000, measuredAvg)) : SECONDS_PER_REPETITION * 1000;
  return remaining * avg;
}

export function progressPercent(plan: Pick<RepetitionPlan, "totalRepetitions" | "completedRepetitions">): number {
  if (plan.totalRepetitions === 0) return 0;
  return Math.min(100, Math.round((plan.completedRepetitions / plan.totalRepetitions) * 100));
}

/** Position of the next repetition to perform: first label below its target. */
export function nextPosition(
  session: SessionDetail | null | undefined,
): { labelIndex: number; repetitionIndex: number; done: boolean } {
  const labels = session?.labels ?? [];
  for (let index = 0; index < labels.length; index += 1) {
    const label = labels[index];
    if (!label) continue;
    const completed = Math.max(0, label.completedRepetitions ?? 0);
    const target = Math.max(1, label.repetitions);
    if (completed < target) return { labelIndex: index, repetitionIndex: completed, done: false };
  }
  return { labelIndex: labels.length, repetitionIndex: 0, done: labels.length > 0 };
}
