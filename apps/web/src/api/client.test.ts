import { describe, expect, it } from "bun:test";
import { ApiError, createApiClient, isApiError } from "./client";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("API client", () => {
  it("extracts error.code from structured API errors", async () => {
    const fetchImpl = (async () =>
      jsonResponse(
        { error: { code: "consent_required", message: "active training consent is required" } },
        400,
      )) as unknown as typeof fetch;
    const api = createApiClient({ baseUrl: "/api/v1", fetchImpl });

    const error = await api.getHealth().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(isApiError(error)).toBe(true);
    if (!isApiError(error)) throw new Error("expected ApiError");
    expect(error.code).toBe("consent_required");
    expect(error.status).toBe(400);
    expect(error.message).toBe("active training consent is required");
  });

  it("maps connection failures to a retryable network error", async () => {
    const fetchImpl = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const api = createApiClient({ baseUrl: "/api/v1", fetchImpl });

    const error = await api.getStats().catch((caught: unknown) => caught);
    expect(isApiError(error)).toBe(true);
    if (!isApiError(error)) throw new Error("expected ApiError");
    expect(error.code).toBe("network");
    expect(error.status).toBe(0);
    expect(error.retryable).toBe(true);
  });

  it("keeps non-retryable chunk conflicts non-retryable", async () => {
    const fetchImpl = (async () =>
      jsonResponse({ error: { code: "chunk_conflict", message: "seq reused" } }, 409)) as unknown as typeof fetch;
    const api = createApiClient({ baseUrl: "/api/v1", fetchImpl });

    const error = await api
      .uploadChunk("session-1", {
        seq: 1,
        sha256: "a".repeat(64),
        mediaMs: 0,
        wallMs: 1,
        container: "webm",
        blob: new Blob([new Uint8Array([1])]),
      })
      .catch((caught: unknown) => caught);

    expect(isApiError(error)).toBe(true);
    if (!isApiError(error)) throw new Error("expected ApiError");
    expect(error.code).toBe("chunk_conflict");
    expect(error.retryable).toBe(false);
  });

  it("builds the chunk upload query and streams the blob as the body", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return jsonResponse(
        {
          seq: 2,
          sha256: "b".repeat(64),
          bytes: 3,
          durable: true,
          storedAtMs: 1,
        },
        201,
      );
    }) as unknown as typeof fetch;
    const api = createApiClient({ baseUrl: "/api/v1", fetchImpl });
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "video/webm" });

    const ack = await api.uploadChunk(
      "s 1",
      {
        seq: 2,
        sha256: "b".repeat(64),
        mediaMs: 1000,
        wallMs: 1_700_000_000_000,
        container: "webm",
        blob,
      },
      "ingest-token-1",
    );

    expect(ack.seq).toBe(2);
    expect(capturedUrl).toBe(
      `/api/v1/sessions/s%201/chunks?seq=2&sha256=${"b".repeat(64)}&mediaMs=1000&wallMs=1700000000000&container=webm`,
    );
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.body).toBe(blob);
    expect((capturedInit?.headers as Record<string, string>)["X-NSL-Ingest"]).toBe("ingest-token-1");
    expect((capturedInit?.headers as Record<string, string>)["content-type"]).toBe(
      "application/octet-stream",
    );
  });

  it("only treats server faults and storage loss as retryable", async () => {
    for (const [status, code, expected] of [
      [500, "internal", true],
      [503, "storage_unavailable", true],
      [400, "bad_request", false],
      [422, "chunk_gap", false],
    ] as const) {
      const fetchImpl = (async () =>
        jsonResponse({ error: { code, message: code } }, status)) as unknown as typeof fetch;
      const api = createApiClient({ baseUrl: "/api/v1", fetchImpl });
      const error = await api.getHealth().catch((caught: unknown) => caught);
      if (!isApiError(error)) throw new Error("expected ApiError");
      expect(error.retryable).toBe(expected);
    }
  });

  it("requests explorer pages with only the supplied filters", async () => {
    let capturedUrl = "";
    const fetchImpl = (async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return jsonResponse({ folders: [], items: [], total: 0, limit: 50, offset: 0 });
    }) as unknown as typeof fetch;
    const api = createApiClient({ baseUrl: "/api/v1", fetchImpl });

    await api.getExplorer({
      category: "positive",
      group: "participant",
      key: "NSL 01",
      q: "घर",
      limit: 50,
      offset: 100,
      sort: "name",
    });
    const params = new URL(capturedUrl, "http://local").searchParams;
    expect(capturedUrl.startsWith("/api/v1/explorer?")).toBe(true);
    expect(params.get("category")).toBe("positive");
    expect(params.get("group")).toBe("participant");
    expect(params.get("key")).toBe("NSL 01");
    expect(params.get("q")).toBe("घर");
    expect(params.get("sort")).toBe("name");
    expect(params.get("limit")).toBe("50");
    expect(params.get("offset")).toBe("100");

    await api.getExplorer({ category: "originals", group: "sign" });
    expect(capturedUrl).toBe("/api/v1/explorer?category=originals&group=sign");
  });

  it("exposes stable source, clip and manifest URLs", () => {
    const api = createApiClient({ baseUrl: "/api/v1" });
    expect(api.sourceUrl("a b")).toBe("/api/v1/sessions/a%20b/source");
    expect(api.sampleClipUrl("s1")).toBe("/api/v1/samples/s1/clip");
    expect(api.exportManifestUrl("e1", "csv")).toBe("/api/v1/exports/e1/manifest?format=csv");
  });
});
