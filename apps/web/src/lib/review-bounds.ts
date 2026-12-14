/** Strict millisecond parsing for review bounds. No decimal truncation. */
export function parseMilliseconds(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function validSelection(start: number | null, end: number | null, durationMs: number): boolean {
  if (start === null || end === null) return false;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return false;
  if (start < 0 || end <= start) return false;
  if (durationMs > 0 && end > durationMs) return false;
  return true;
}
