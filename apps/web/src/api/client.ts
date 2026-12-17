import { API_PREFIX } from "@nsl/contracts";
import type {
  CollectionConfig,
  ApiErrorCode,
  ChunkAck,
  Consent,
  ConsentInput,
  ExportCreate,
  ExportJob,
  Health,
  Job,
  Manifest,
  Participant,
  Sample,
  SampleDetail,
  SampleState,
  SampleUpdate,
  SampleVersion,
  Session,
  SessionCreate,
  SessionDetail,
  SessionState,
  Settings,
  Stats,
  Timeline,
  TimelineEvent,
  ParticipantCollectionHistory,
  VocabularyImport,
  VocabularyImportDetail,
  VocabularyPreview,
  VocabularySet,
  VocabularySetCreate,
  VocabularySetDetail,
  VocabularySetVersionCreate,
  Volume,
  EventInput,
} from "@nsl/contracts";
import type { ExplorerExportFilesPage, ExplorerPage, ExplorerQuery } from "./explorer";

const REQUEST_TIMEOUT_MS = 20_000;

const KNOWN_ERROR_CODES = new Set<ApiErrorCode>([
  "bad_request",
  "not_found",
  "conflict",
  "consent_required",
  "chunk_conflict",
  "chunk_gap",
  "too_large",
  "storage_unavailable",
  "state_invalid",
  "version_conflict",
  "invalid_boundary",
  "boundary_window",
  "bulk_conflict",
  "vocabulary_set_archived",
  "vocabulary_set_version_not_current",
  "vocabulary_identity_conflict",
  "internal",
]);

export class ApiError extends Error {
  readonly code: ApiErrorCode | "network";
  readonly status: number;
  readonly detail?: unknown;

  constructor(code: ApiErrorCode | "network", message: string, status: number, detail?: unknown) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    if (detail !== undefined) this.detail = detail;
  }

  get retryable(): boolean {
    return (
      this.code === "network" ||
      this.code === "storage_unavailable" ||
      this.status === 0 ||
      this.status === 408 ||
      this.status === 429 ||
      this.status >= 500
    );
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Unexpected error";
}

export interface ApiClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface SamplesPage {
  total: number;
  samples: Sample[];
}

export interface UploadChunkRequest {
  seq: number;
  sha256: string;
  mediaMs: number;
  wallMs: number;
  container: "webm" | "mp4";
  blob: Blob;
}

export interface ListSamplesQuery {
  sessionId?: string;
  state?: SampleState;
  negativeClass?: string;
  limit?: number;
  offset?: number;
}

type QueryValue = string | number | boolean | undefined | null;

function queryString(params: Record<string, QueryValue>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : "";
}

function extractApiError(body: unknown): { code?: string; message?: string; detail?: unknown } {
  if (typeof body !== "object" || body === null) return {};
  const record = body as Record<string, unknown>;
  const error = record["error"];
  if (typeof error !== "object" || error === null) return {};
  const inner = error as Record<string, unknown>;
  const result: { code?: string; message?: string; detail?: unknown } = {};
  if (typeof inner["code"] === "string") result.code = inner["code"];
  if (typeof inner["message"] === "string") result.message = inner["message"];
  if ("detail" in inner) result.detail = inner["detail"];
  return result;
}

function fallbackCode(status: number): ApiErrorCode {
  if (status === 400) return "bad_request";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 413) return "too_large";
  if (status >= 500) return "internal";
  return "bad_request";
}

function timeoutSignal(): AbortSignal | undefined {
  const candidate = AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal };
  return typeof candidate.timeout === "function" ? candidate.timeout(REQUEST_TIMEOUT_MS) : undefined;
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export type BulkTrimScope = "selected" | "unapproved" | "eligible";

export interface BulkTrimScopeEntry {
  id: string;
  version: number;
  labelOrdinal: number;
  state: SampleState;
  editSource?: "automatic" | "bulk" | "manual";
  startMs?: number;
  endMs?: number;
  autoStartMs?: number;
  autoEndMs?: number;
  editWindowStartMs?: number;
  editWindowEndMs?: number;
  editWindowSource?: "attempt" | "capture" | "proposal";
}

export interface BulkTrimPreviewEntry {
  id: string;
  /** Resulting bounds after the absolute proposal-relative offsets. */
  startMs: number;
  endMs: number;
  version: number;
  state: SampleState;
  editSource?: "automatic" | "bulk" | "manual";
  currentStartMs?: number;
  currentEndMs?: number;
  autoStartMs?: number;
  autoEndMs?: number;
  editWindowStartMs?: number;
  editWindowEndMs?: number;
  editWindowSource?: "attempt" | "capture" | "proposal";
  targetState?: SampleState;
}

export interface BulkTrimExclusion {
  id: string;
  version: number;
  state: SampleState;
  code: string;
  reason: string;
}

export interface BulkTrimEntry {
  id: string;
  version: number;
  startMs: number;
  endMs: number;
}

export interface BulkTrimPolicy {
  includeApproved: boolean;
  includeEdited: boolean;
}

interface BulkTrimInputOptions {
  startOffsetMs: number;
  endOffsetMs: number;
  selectedIds?: string[];
  includeApproved?: boolean;
  includeEdited?: boolean;
}

export type BulkTrimInput = BulkTrimInputOptions & (
  | { preview: true; scope?: never; entries?: never }
  | {
      preview?: false;
      /** Exact preview scope for an atomic apply. */
      scope: BulkTrimScopeEntry[];
      /** Exact affected entries for an atomic apply. */
      entries: BulkTrimEntry[];
      /** Eligibility policy returned by the exact preview being applied. */
      policy: BulkTrimPolicy;
      /** Authenticated server token binding the preview's policy, scope and targets. */
      token: string;
    }
);

export interface BulkTrimResult {
  preview?: boolean;
  sessionId: string;
  startOffsetMs: number;
  endOffsetMs: number;
  sourceDurationMs?: number;
  /** Present on preview responses and echoed unchanged on apply. */
  policy?: BulkTrimPolicy;
  /** Authenticated token required to apply this exact preview. */
  token?: string;
  scope: BulkTrimScopeEntry[];
  affected: BulkTrimPreviewEntry[];
  protected: BulkTrimExclusion[];
  skipped: BulkTrimExclusion[];
  unchanged: BulkTrimExclusion[];
}

export type ApiClient = ReturnType<typeof createApiClient>;

export function createApiClient(options: ApiClientOptions = {}) {
  const baseUrl = (options.baseUrl ?? API_PREFIX).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    let response: Response;
    const signal = init?.signal ?? timeoutSignal();
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      const timedOut =
        error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new ApiError(
        "network",
        timedOut
          ? `The collector service at ${baseUrl} did not respond within ${REQUEST_TIMEOUT_MS / 1000} seconds.`
          : `Cannot reach the local collector service at ${baseUrl}. ${errorMessage(error)}`,
        0,
      );
    }

    const body = await readBody(response);
    if (!response.ok) {
      const extracted = extractApiError(body);
      const code: ApiErrorCode =
        extracted.code && KNOWN_ERROR_CODES.has(extracted.code as ApiErrorCode)
          ? (extracted.code as ApiErrorCode)
          : fallbackCode(response.status);
      throw new ApiError(
        code,
        extracted.message ?? `Request failed with HTTP ${response.status}`,
        response.status,
        extracted.detail,
      );
    }
    return body as T;
  }

  function jsonInit(method: string, body: unknown): RequestInit {
    return {
      method,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    };
  }

  function fileForm(file: File, extra?: Record<string, string>): FormData {
    const form = new FormData();
    form.append("file", file, file.name);
    for (const [key, value] of Object.entries(extra ?? {})) form.append(key, value);
    return form;
  }

  return {
    baseUrl,

    getHealth: () => request<Health>("/health"),
    getTime: () => request<{ serverTimeMs: number }>("/time"),

    getSettings: () => request<Settings>("/settings"),
    putSettings: (settings: Settings) => request<Settings>("/settings", jsonInit("PUT", settings)),

    listVolumes: () => request<{ volumes: Volume[] }>("/volumes"),
    createVolume: (input: { label: string; rootPath: string; mode?: "local" | "external" }) =>
      request<Volume>("/volumes", jsonInit("POST", input)),
    checkVolume: (volumeId: string) =>
      request<Volume>(`/volumes/${encodeURIComponent(volumeId)}/check`, { method: "POST" }),

    previewVocabulary: (file: File, targetSetId?: string) =>
      request<VocabularyPreview>("/vocabulary/preview", {
        method: "POST",
        body: fileForm(file, targetSetId ? { targetSetId } : undefined),
      }),
    importVocabulary: (file: File) =>
      request<VocabularyImport>("/vocabulary/imports", { method: "POST", body: fileForm(file) }),
    listVocabularyImports: () => request<{ imports: VocabularyImport[] }>("/vocabulary/imports"),
    getVocabularyImport: (importId: string) =>
      request<VocabularyImportDetail>(`/vocabulary/imports/${encodeURIComponent(importId)}`),

    listVocabularySets: (options: { includeArchived?: boolean } = {}) =>
      request<{ sets: VocabularySet[] }>(
        `/vocabulary/sets${queryString({ includeArchived: options.includeArchived || undefined })}`,
      ),
    createVocabularySet: (input: VocabularySetCreate) =>
      request<VocabularySetDetail>("/vocabulary/sets", jsonInit("POST", input)),
    getVocabularySet: (setId: string) =>
      request<VocabularySetDetail>(`/vocabulary/sets/${encodeURIComponent(setId)}`),
    renameVocabularySet: (setId: string, name: string) =>
      request<VocabularySet>(
        `/vocabulary/sets/${encodeURIComponent(setId)}`,
        jsonInit("PATCH", { name }),
      ),
    archiveVocabularySet: (setId: string) =>
      request<VocabularySet>(`/vocabulary/sets/${encodeURIComponent(setId)}/archive`, {
        method: "POST",
      }),
    duplicateVocabularySet: (
      setId: string,
      input: { name: string; sourceVersionId: string; clientRequestId?: string },
    ) =>
      request<VocabularySetDetail>(
        `/vocabulary/sets/${encodeURIComponent(setId)}/duplicate`,
        jsonInit("POST", input),
      ),
    createVocabularySetVersion: (setId: string, input: VocabularySetVersionCreate) =>
      request<VocabularySetDetail>(
        `/vocabulary/sets/${encodeURIComponent(setId)}/versions`,
        jsonInit("POST", input),
      ),

    listParticipants: () => request<{ participants: Participant[] }>("/participants"),
    createParticipant: (input: { code?: string } = {}) =>
      request<Participant>("/participants", jsonInit("POST", input)),
    listConsents: (participantId: string) =>
      request<{ consents: Consent[] }>(`/participants/${encodeURIComponent(participantId)}/consents`),
    getParticipantCollectionHistory: (participantId: string) =>
      request<ParticipantCollectionHistory>(
        `/participants/${encodeURIComponent(participantId)}/collection-history`,
      ),
    createConsent: (participantId: string, input: ConsentInput) =>
      request<Consent>(
        `/participants/${encodeURIComponent(participantId)}/consents`,
        jsonInit("POST", input),
      ),
    revokeConsent: (consentId: string, reason?: string) =>
      request<Consent>(
        `/consents/${encodeURIComponent(consentId)}/revoke`,
        jsonInit("POST", reason ? { reason } : {}),
      ),

    listSessions: (
      query: {
        state?: SessionState;
        limit?: number;
        offset?: number;
        participantId?: string;
        vocabularySetId?: string;
      } = {},
    ) =>
      request<{ sessions: Session[]; total?: number; limit?: number; offset?: number }>(
        `/sessions${queryString({
          state: query.state,
          limit: query.limit,
          offset: query.offset,
          participantId: query.participantId,
          vocabularySetId: query.vocabularySetId,
        })}`,
      ),
    createSession: (input: SessionCreate) =>
      request<SessionDetail>("/sessions", jsonInit("POST", input)),
    getSession: (sessionId: string) =>
      request<SessionDetail>(`/sessions/${encodeURIComponent(sessionId)}`),
    startSession: (sessionId: string) =>
      request<SessionDetail>(`/sessions/${encodeURIComponent(sessionId)}/start`, { method: "POST" }),
    pauseSession: (sessionId: string) =>
      request<Session>(`/sessions/${encodeURIComponent(sessionId)}/pause`, { method: "POST" }),
    resumeSession: (sessionId: string) =>
      request<Session>(`/sessions/${encodeURIComponent(sessionId)}/resume`, { method: "POST" }),
    finishSession: (sessionId: string) =>
      request<Session>(`/sessions/${encodeURIComponent(sessionId)}/finish`, { method: "POST" }),
    reprocessSession: (sessionId: string) =>
      request<SessionDetail>(`/sessions/${encodeURIComponent(sessionId)}/reprocess`, { method: "POST" }),
    recoverSession: (sessionId: string) =>
      request<SessionDetail>(`/sessions/${encodeURIComponent(sessionId)}/recover`, { method: "POST" }),

    uploadChunk: (sessionId: string, input: UploadChunkRequest, ingestToken?: string) => {
      const query = queryString({
        seq: input.seq,
        sha256: input.sha256,
        mediaMs: input.mediaMs,
        wallMs: input.wallMs,
        container: input.container,
      });
      return request<ChunkAck>(`/sessions/${encodeURIComponent(sessionId)}/chunks${query}`, {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          accept: "application/json",
          ...(ingestToken ? { "X-NSL-Ingest": ingestToken } : {}),
        },
        body: input.blob,
      });
    },
    recordEvent: (sessionId: string, event: EventInput, ingestToken?: string) =>
      request<TimelineEvent>(`/sessions/${encodeURIComponent(sessionId)}/events`, {
        ...jsonInit("POST", event),
        headers: {
          "content-type": "application/json",
          ...(ingestToken ? { "X-NSL-Ingest": ingestToken } : {}),
        },
      }),
    getTimeline: (sessionId: string) =>
      request<Timeline>(`/sessions/${encodeURIComponent(sessionId)}/timeline`),
    sourceUrl: (sessionId: string) =>
      `${baseUrl}/sessions/${encodeURIComponent(sessionId)}/source`,

    listSamples: (query: ListSamplesQuery = {}) =>
      request<SamplesPage>(`/samples${queryString({ ...query })}`),
    getSample: (sampleId: string) =>
      request<SampleDetail>(`/samples/${encodeURIComponent(sampleId)}`),
    updateSample: (sampleId: string, update: SampleUpdate) =>
      request<SampleDetail>(`/samples/${encodeURIComponent(sampleId)}`, jsonInit("PATCH", update)),
    shiftSample: (sampleId: string, deltaMs: number, expectedVersion: number) =>
      request<SampleDetail>(`/samples/${encodeURIComponent(sampleId)}/shift`, jsonInit("POST", { deltaMs, expectedVersion })),
    resetSample: (sampleId: string, expectedVersion: number) =>
      request<SampleDetail>(`/samples/${encodeURIComponent(sampleId)}/reset`, jsonInit("POST", { expectedVersion })),
    correctLabel: (sampleId: string, signId: string, expectedVersion: number) =>
      request<SampleDetail>(`/samples/${encodeURIComponent(sampleId)}/label`, jsonInit("POST", { signId, expectedVersion })),
    bulkTrim: (sessionId: string, input: BulkTrimInput) =>
      request<BulkTrimResult>(`/sessions/${encodeURIComponent(sessionId)}/bulk-trim`, jsonInit("POST", input)),
    undo: (sessionId: string) =>
      request<{ undone: boolean }>(`/sessions/${encodeURIComponent(sessionId)}/undo`, { method: "POST" }),
    redo: (sessionId: string) =>
      request<{ redone: boolean }>(`/sessions/${encodeURIComponent(sessionId)}/redo`, { method: "POST" }),
    processSession: (sessionId: string, input: { scope: "approved" | "selected"; sampleIds?: string[]; includeNegative?: boolean }) =>
      request<{ eligible: number; alreadyReady: number; queued: number; excluded: Array<{ id: string; reason: string }> }>(
        `/sessions/${encodeURIComponent(sessionId)}/process`, jsonInit("POST", input)),
    processingSummary: (sessionId: string, options?: { sampleIds?: string[]; includeNegative?: boolean }) => {
      const query = new URLSearchParams();
      if (options?.includeNegative) query.set("includeNegative", "true");
      for (const id of options?.sampleIds ?? []) query.append("sampleId", id);
      return request<Record<string, number>>(`/sessions/${encodeURIComponent(sessionId)}/processing-summary?${query}`);
    },
    generateNegativeCoverage: (sessionId: string) =>
      request<{ created: number }>(`/sessions/${encodeURIComponent(sessionId)}/negative-coverage`, jsonInit("POST", {})),
    validateExport: (exportId: string) =>
      request<{ valid: boolean; checked: number; clips: number; excluded: number; issues: Array<{ sampleId: string; problem: string }> }>(
        `/exports/${encodeURIComponent(exportId)}/validate`, { method: "POST" }),
    sessionActivity: (sessionId: string, from: number, to: number, buckets: number) =>
      request<{ algorithm: string; fromMs: number; toMs: number; bucketMs: number;
        points: Array<{ tMs: number; left: number | null; right: number | null; arms: number | null; face: number | null }> }>(
        `/sessions/${encodeURIComponent(sessionId)}/activity?from=${Math.round(from)}&to=${Math.round(to)}&buckets=${buckets}`),
    createNegative: (sessionId: string, input: { startMs: number; endMs: number; negativeClass: string; note?: string }) =>
      request<SampleDetail>(`/sessions/${encodeURIComponent(sessionId)}/negatives`, jsonInit("POST", input)),
    negativeCandidates: (sessionId: string) =>
      request<{ algorithm: string; suggestions: Array<{ startMs: number; endMs: number; negativeClass: string; confidence: number; reason: string }> }>(
        `/sessions/${encodeURIComponent(sessionId)}/negative-candidates`),
    sessionThumbs: (sessionId: string, count: number) =>
      request<{ tiles: Array<{ tMs: number; url: string }>; ready: boolean }>(`/sessions/${encodeURIComponent(sessionId)}/thumbs?count=${count}`),
    listSampleVersions: (sampleId: string) =>
      request<{ versions: SampleVersion[] }>(`/samples/${encodeURIComponent(sampleId)}/versions`),
    sampleClipUrl: (sampleId: string) =>
      `${baseUrl}/samples/${encodeURIComponent(sampleId)}/clip`,

    listJobs: (query: { status?: string; limit?: number } = {}) =>
      request<{ jobs: Job[] }>(`/jobs${queryString(query)}`),
    retryJob: (jobId: string) =>
      request<Job>(`/jobs/${encodeURIComponent(jobId)}/retry`, { method: "POST" }),

    listExports: () => request<{ exports: ExportJob[] }>("/exports"),
    createExport: (input: ExportCreate) =>
      request<ExportJob>("/exports", jsonInit("POST", input)),
    getExport: (exportId: string) =>
      request<ExportJob>(`/exports/${encodeURIComponent(exportId)}`),
    getExportManifest: (exportId: string, format: "json" | "csv" = "json") =>
      request<Manifest>(
        `/exports/${encodeURIComponent(exportId)}/manifest${queryString({ format })}`,
      ),
    getExportManifestText: (exportId: string, format: "json" | "csv" = "csv") =>
      request<string>(`/exports/${encodeURIComponent(exportId)}/manifest${queryString({ format })}`),
    exportManifestUrl: (exportId: string, format: "json" | "csv" = "json") =>
      `${baseUrl}/exports/${encodeURIComponent(exportId)}/manifest${queryString({ format })}`,

    getStats: () => request<Stats>("/stats"),

    /** Read-only dataset browsing. This never enqueues clip generation. */
    getExplorer: (query: ExplorerQuery) =>
      request<ExplorerPage>(
        `/explorer${queryString({
          category: query.category,
          group: query.group,
          key: query.key,
          q: query.q,
          participant: query.participant,
          session: query.session,
          sign: query.sign,
          vocabularySetId: query.vocabularySetId,
          negativeClass: query.negativeClass,
          reviewState: query.reviewState,
          processingState: query.processingState,
          assetVersion: query.assetVersion,
          video: query.video,
          landmarks: query.landmarks,
          volume: query.volume,
          sort: query.sort,
          limit: query.limit,
          offset: query.offset,
        })}`,
      ),

    /** Frozen files captured by one export; read-only and never regenerates clips. */
    getExplorerExportFiles: (exportId: string, options?: { offset?: number; limit?: number }) =>
      request<ExplorerExportFilesPage>(
        `/explorer/exports/${encodeURIComponent(exportId)}/files${queryString({
          offset: options?.offset,
          limit: options?.limit,
        })}`,
      ),

    getCollectionConfig: () =>
      request<{ configured: boolean; config?: CollectionConfig }>("/collection/config"),
    putCollectionConfig: (config: CollectionConfig) =>
      request<{ configured: boolean; config: CollectionConfig }>("/collection/config", jsonInit("PUT", config)),
    reserveParticipant: (clientRequestId: string) =>
      request<Participant>("/collection/reserve", jsonInit("POST", { clientRequestId })),
    startCollection: (input: {
      clientRequestId: string;
      participantId?: string;
      participantName?: string;
      vocabularySetVersionId?: string;
      permissions: { version: string; scopeTraining: boolean; scopeRetention?: boolean; scopeSharing?: boolean };
    }) => request<{ session: SessionDetail; participant: Participant }>("/collection/start", jsonInit("POST", input)),
  };
}

/** Subscribe to the server's SSE stream. Returns a disposer; the browser
 * reconnects automatically after a dropped connection. */
export function subscribeEvents(
  handler: (type: string, payload: unknown) => void,
  options: { baseUrl?: string } = {},
): () => void {
  const source = new EventSource(`${(options.baseUrl ?? API_PREFIX).replace(/\/+$/, "")}/stream`);
  source.addEventListener("update", (event) => {
    try {
      const data = JSON.parse((event as MessageEvent).data) as { type?: string; payload?: unknown };
      if (data.type) handler(data.type, data.payload);
    } catch {
      /* ignore malformed frames */
    }
  });
  return () => source.close();
}

/** Shared client instance for non-hook code (the volunteer flow and workers). */
export const api = createApiClient();
