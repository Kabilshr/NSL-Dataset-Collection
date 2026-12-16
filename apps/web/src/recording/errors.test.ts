import { describe, expect, it } from "bun:test";
import { isRetryableTransportError } from "./errors";

describe("transport retry classification", () => {
  it("treats fetch timeout and abort errors as retryable", () => {
    expect(isRetryableTransportError(new DOMException("signal timed out", "TimeoutError"))).toBe(true);
    expect(isRetryableTransportError(new DOMException("The operation was aborted.", "AbortError"))).toBe(true);
    expect(isRetryableTransportError(new TypeError("fetch failed"))).toBe(true);
  });

  it("keeps explicit non-retryable conflicts and protocol errors permanent", () => {
    expect(isRetryableTransportError(Object.assign(new Error("conflict"), { retryable: false, status: 409 }))).toBe(false);
    expect(isRetryableTransportError(Object.assign(new Error("gap"), { status: 422 }))).toBe(false);
  });
});
