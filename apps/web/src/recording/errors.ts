import type { EngineError, EngineErrorCode } from "./types";

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function engineFailure(code: EngineErrorCode, error: unknown, detail?: unknown): EngineError {
  const failure: EngineError = { code, message: describeError(error), at: Date.now() };
  if (detail !== undefined) failure.detail = detail;
  return failure;
}

/**
 * Upload retry policy. The API client marks network, 408/429/5xx and
 * storage_unavailable as retryable; anything else (409 chunk_conflict,
 * 413 too_large, 422 chunk_gap) must fail loudly instead of looping.
 */
export function isRetryableTransportError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const candidate = error as { retryable?: unknown; status?: unknown; name?: unknown };
    if (typeof candidate.retryable === "boolean") return candidate.retryable;
    if (typeof candidate.status === "number") {
      const status = candidate.status;
      return status === 0 || status === 408 || status === 429 || status >= 500;
    }
    if (candidate.name === "TimeoutError" || candidate.name === "AbortError") return true;
  }
  // fetch() rejects with TypeError on connection failures.
  return error instanceof TypeError;
}
