/** Strict millisecond parsing for review bounds. No decimal truncation. */
export function parseMilliseconds(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * The only duration accepted for bounds validation or mutations is a stable,
 * positive integer source duration reported by the authoritative API. Browser
 * metadata can transiently be NaN/Infinity/0 and must never authorize writes.
 */
export function trustedSourceDurationMs(durationMs: unknown): number | null {
  return typeof durationMs === "number" && Number.isSafeInteger(durationMs) && durationMs > 0
    ? durationMs
    : null;
}

export function validSelection(start: number | null, end: number | null, durationMs: number): boolean {
  if (start === null || end === null) return false;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return false;
  if (start < 0 || end <= start) return false;
  const duration = trustedSourceDurationMs(durationMs);
  if (duration === null || end > duration) return false;
  return true;
}
