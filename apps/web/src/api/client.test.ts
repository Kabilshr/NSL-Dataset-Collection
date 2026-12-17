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
      category: "negative",
      group: "participant",
      key: "NSL 01",
      q: "घर",
      participant: "NSL01",
      session: "ses_1",
      sign: "S1",
      negativeClass: "idle",
      reviewState: "reviewed",
      processingState: "ready",
      assetVersion: 2,
      video: "current",
      landmarks: "stale",
      volume: "vol_1",
      limit: 50,
      offset: 100,
      sort: "duration",
    });
    const params = new URL(capturedUrl, "http://local").searchParams;
    expect(capturedUrl.startsWith("/api/v1/explorer?")).toBe(true);
    expect(params.get("category")).toBe("negative");
    expect(params.get("group")).toBe("participant");
    expect(params.get("key")).toBe("NSL 01");
    expect(params.get("q")).toBe("घर");
    expect(params.get("participant")).toBe("NSL01");
    expect(params.get("session")).toBe("ses_1");
    expect(params.get("sign")).toBe("S1");
    expect(params.get("negativeClass")).toBe("idle");
    expect(params.get("reviewState")).toBe("reviewed");
    expect(params.get("processingState")).toBe("ready");
    expect(params.get("assetVersion")).toBe("2");
    expect(params.get("video")).toBe("current");
    expect(params.get("landmarks")).toBe("stale");
    expect(params.get("volume")).toBe("vol_1");
    expect(params.get("sort")).toBe("duration");
    expect(params.get("limit")).toBe("50");
    expect(params.get("offset")).toBe("100");

    await api.getExplorer({ category: "originals", group: "sign" });
    expect(capturedUrl).toBe("/api/v1/explorer?category=originals&group=sign");

    await api.getExplorer({
      category: "positive",
      group: "sign",
      vocabularySetId: "set_1",
    });
    expect(capturedUrl).toBe("/api/v1/explorer?category=positive&group=sign&vocabularySetId=set_1");
  });

  it("pages export snapshot files without touching the live inventory", async () => {
    let capturedUrl = "";
    const fetchImpl = (async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return jsonResponse({
        exportId: "exp_1",
        total: 1,
        hasMore: false,
        manifestIntegrity: "verified",
        manifestNote: "",
        manifestSha256: "a".repeat(64),
        computedManifestSha256: "a".repeat(64),
        files: [],
      });
    }) as unknown as typeof fetch;
    const api = createApiClient({ baseUrl: "/api/v1", fetchImpl });

    const page = await api.getExplorerExportFiles("exp 1", { offset: 200, limit: 200 });
    expect(capturedUrl).toBe(
      "/api/v1/explorer/exports/exp%201/files?offset=200&limit=200",
    );
    expect(page.total).toBe(1);
    expect(page.hasMore).toBe(false);
    expect(page.manifestIntegrity).toBe("verified");
    expect(page.manifestSha256).toBe("a".repeat(64));
  });

  it("exposes stable source, clip and manifest URLs", () => {
    const api = createApiClient({ baseUrl: "/api/v1" });
    expect(api.sourceUrl("a b")).toBe("/api/v1/sessions/a%20b/source");
    expect(api.sampleClipUrl("s1")).toBe("/api/v1/samples/s1/clip");
    expect(api.exportManifestUrl("e1", "csv")).toBe("/api/v1/exports/e1/manifest?format=csv");
  });
});

describe("vocabulary sets and history API client", () => {
  function captureFetch(responseBody: unknown = {}, status = 200) {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return jsonResponse(responseBody, status);
    }) as unknown as typeof fetch;
    return { calls, api: createApiClient({ baseUrl: "/api/v1", fetchImpl }) };
  }

  it("lists sets with explicit includeArchived and handles idempotent preview multipart fields", async () => {
    const { calls, api } = captureFetch({ sets: [] });
    await api.listVocabularySets({ includeArchived: true });
    expect(calls[0]?.url).toBe("/api/v1/vocabulary/sets?includeArchived=true");
    expect(calls[0]?.init?.method).toBeUndefined();

    const file = new File(["sign_id,label_ne\nS1,क\n"], "signs.csv", { type: "text/csv" });
    await api.previewVocabulary(file, "set_1");
    expect(calls[1]?.url).toBe("/api/v1/vocabulary/preview");
    expect(calls[1]?.init?.method).toBe("POST");
    const form = calls[1]?.init?.body as FormData;
    expect(form.get("targetSetId")).toBe("set_1");
    expect((form.get("file") as File).name).toBe("signs.csv");
  });

  it("uses the locked set/version lifecycle routes", async () => {
    const { calls, api } = captureFetch({
      set: {},
      versions: [],
    });
    await api.createVocabularySet({
      name: "Library A",
      sourceImportId: "imp_1",
      defaultRepetitions: 2,
      selections: [{ ordinal: 1 }, { ordinal: 2, repetitionOverride: 3 }],
      clientRequestId: "req-00000001",
    });
    expect(calls[0]?.url).toBe("/api/v1/vocabulary/sets");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      name: "Library A",
      sourceImportId: "imp_1",
      defaultRepetitions: 2,
      selections: [{ ordinal: 1 }, { ordinal: 2, repetitionOverride: 3 }],
      clientRequestId: "req-00000001",
    });

    await api.getVocabularySet("set/1");
    expect(calls[1]?.url).toBe("/api/v1/vocabulary/sets/set%2F1");

    await api.renameVocabularySet("set_1", "Library B");
    expect(calls[2]?.url).toBe("/api/v1/vocabulary/sets/set_1");
    expect(calls[2]?.init?.method).toBe("PATCH");
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({ name: "Library B" });

    await api.archiveVocabularySet("set_1");
    expect(calls[3]?.url).toBe("/api/v1/vocabulary/sets/set_1/archive");
    expect(calls[3]?.init?.method).toBe("POST");

    await api.duplicateVocabularySet("set_1", {
      name: "Copy",
      sourceVersionId: "ver_1",
      clientRequestId: "req-dup-0001",
    });
    expect(calls[4]?.url).toBe("/api/v1/vocabulary/sets/set_1/duplicate");
    expect(calls[4]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[4]?.init?.body))).toEqual({
      name: "Copy",
      sourceVersionId: "ver_1",
      clientRequestId: "req-dup-0001",
    });

    await api.createVocabularySetVersion("set_1", {
      expectedCurrentVersionId: "ver_1",
      sourceImportId: "imp_1",
      defaultRepetitions: 3,
      selections: [{ ordinal: 2 }],
      clientRequestId: "req-ver-0001",
    });
    expect(calls[5]?.url).toBe("/api/v1/vocabulary/sets/set_1/versions");
    expect(calls[5]?.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[5]?.init?.body))).toEqual({
      expectedCurrentVersionId: "ver_1",
      sourceImportId: "imp_1",
      defaultRepetitions: 3,
      selections: [{ ordinal: 2 }],
      clientRequestId: "req-ver-0001",
    });
  });

  it("passes participant history, session set filters, explorer set filter and pinned version start", async () => {
    const { calls, api } = captureFetch({ sets: [], legacyImports: [] });
    await api.getParticipantCollectionHistory("par 1");
    expect(calls[0]?.url).toBe("/api/v1/participants/par%201/collection-history");

    await api.listSessions({
      vocabularySetId: "set_1",
      participantId: "par_1",
      offset: 20,
      limit: 10,
    });
    expect(calls[1]?.url).toBe(
      "/api/v1/sessions?limit=10&offset=20&participantId=par_1&vocabularySetId=set_1",
    );

    await api.getExplorer({
      category: "positive",
      group: "sign",
      vocabularySetId: "set_1",
      limit: 25,
      offset: 0,
    });
    expect(calls[2]?.url).toBe(
      "/api/v1/explorer?category=positive&group=sign&vocabularySetId=set_1&limit=25&offset=0",
    );

    await api.startCollection({
      clientRequestId: "req-start-0001",
      participantName: "Synthetic",
      vocabularySetVersionId: "ver_1",
      permissions: {
        version: "external-v1",
        scopeTraining: true,
        scopeRetention: true,
        scopeSharing: false,
      },
    });
    expect(calls[3]?.url).toBe("/api/v1/collection/start");
    expect(JSON.parse(String(calls[3]?.init?.body))).toMatchObject({
      vocabularySetVersionId: "ver_1",
      participantName: "Synthetic",
    });
  });

  it("recognizes the new locked vocabulary error codes", async () => {
    for (const code of [
      "vocabulary_set_archived",
      "vocabulary_set_version_not_current",
      "vocabulary_identity_conflict",
    ] as const) {
      const { api } = captureFetch(
        { error: { code, message: `${code} message` } },
        409,
      );
      const error = await api.listVocabularySets().catch((caught: unknown) => caught);
      expect(isApiError(error)).toBe(true);
      if (!isApiError(error)) throw new Error("expected ApiError");
      expect(error.code).toBe(code);
      expect(error.retryable).toBe(false);
    }
  });
});
