/**
 * Wire types for the loopback API. Canonical source: openapi.yaml.
 * Timestamps are integer epoch milliseconds unless the field says otherwise.
 */

export type SessionState =
  | "draft"
  | "recording"
  | "paused"
  | "finalizing"
  | "completed"
  | "interrupted"
  | "failed";

export type SampleState =
  | "pending"
  | "provisional"
  | "proposed"
  | "reviewed"
  | "exported"
  | "skipped"
  | "invalid";

export type NegativeClass =
  | "idle"
  | "transition"
  | "button_reach"
  | "unrelated_movement"
  | "no_signer"
  | "other"
  | "unknown";

export type JobState = "queued" | "running" | "succeeded" | "failed" | "cancelled";

export type JobKind =
  | "concat_finalize"
  | "probe_source"
  | "propose_boundaries"
  | "export_sample_clip"
  | "extract_features"
  | "build_export";

export type EventType =
  | "start"
  | "label_shown"
  | "label_dismissed"
  | "repetition_done"
  | "next"
  | "repeat"
  | "skip"
  | "pause"
  | "resume"
  | "finish"
  | "marker"
  | "error";

export interface ErrorResponse {
  error: { code: ApiErrorCode; message: string; detail?: unknown };
}

export type ApiErrorCode =
  | "bad_request"
  | "not_found"
  | "conflict"
  | "consent_required"
  | "chunk_conflict"
  | "chunk_gap"
  | "too_large"
  | "storage_unavailable"
  | "state_invalid"
  | "version_conflict"
  | "invalid_boundary"
  | "boundary_window"
  | "bulk_conflict"
  | "vocabulary_set_archived"
  | "vocabulary_set_version_not_current"
  | "vocabulary_identity_conflict"
  | "internal";

export interface Health {
  ok: boolean;
  version: string;
  dataDir: string;
  /** Build identity of the running backend (not the working-tree HEAD). */
  commit?: string;
  branch?: string;
  builtAt?: string;
  /** Frontend assets actually on disk next to the served index.html. */
  web?: { main?: string; css?: string; builtAt?: number };
  storage: {
    volumeId: string;
    freeBytes: number;
    writable: boolean;
    lowSpace: boolean;
  };
  ffmpeg?: { available: boolean; version?: string };
  worker?: { available: boolean; pythonVersion?: string; note?: string };
}

export interface RecordingProfile {
  width: number;
  height: number;
  fps: number;
  videoBitsPerSecond: number;
  container?: "webm" | "mp4";
  mimeType?: string;
}

export interface Settings {
  defaultVolumeId?: string;
  targetRepetitions: number;
  autoProvisional: boolean;
  recordingProfile: RecordingProfile;
  retentionDays?: number;
  /** Shown to volunteers for data withdrawal requests; must be set by the team. */
  contactEmail?: string;
  activeConfig?: CollectionConfig;
}

export interface Volume {
  id: string;
  label: string;
  rootPath: string;
  mode: "local" | "external";
  writable: boolean;
  freeBytes: number;
  lowSpace: boolean;
  lastCheckedMs: number;
}

export interface VocabularyRow {
  ordinal: number;
  signId: string;
  labelNe: string;
  labelEn?: string;
  kind?: "static" | "dynamic";
  repetitions?: number;
}

export interface VocabularyIssue {
  row: number;
  field: string;
  message: string;
  severity: "error" | "warning";
}

export interface VocabularyPreview {
  format: "csv" | "xlsx";
  sha256: string;
  rows: VocabularyRow[];
  issues: VocabularyIssue[];
  valid: boolean;
}

export interface VocabularyImport {
  id: string;
  sourceName: string;
  sha256: string;
  format: string;
  rowCount: number;
  createdAtMs: number;
}

export interface VocabularyImportDetail extends VocabularyImport {
  rows: VocabularyRow[];
}

export interface VocabularySetSelection {
  ordinal: number;
  repetitionOverride?: number;
}

export interface VocabularySet {
  id: string;
  name: string;
  createdAtMs: number;
  updatedAtMs: number;
  archivedAtMs?: number;
  currentVersionId: string;
  versionNo: number;
  sourceImportId: string;
  sourceName: string;
  sha256: string;
  format: "csv" | "xlsx";
  signCount: number;
  selectedSignCount: number;
  defaultRepetitions: number;
  totalAttempts: number;
}

export interface VocabularySetVersion extends Omit<VocabularySet, "name" | "archivedAtMs" | "updatedAtMs" | "currentVersionId"> {
  setId: string;
  versionNo: number;
  selections: VocabularySetSelection[];
}

export interface VocabularySetDetail {
  set: VocabularySet;
  versions: VocabularySetVersion[];
}

export interface VocabularySetCreate {
  name: string;
  sourceImportId: string;
  defaultRepetitions: number;
  selections: VocabularySetSelection[];
  clientRequestId?: string;
}

export interface VocabularySetVersionCreate {
  expectedCurrentVersionId: string;
  sourceImportId: string;
  defaultRepetitions: number;
  selections: VocabularySetSelection[];
  clientRequestId?: string;
}

export interface VocabularySessionOrigin {
  kind: "set" | "legacy" | "missing";
  vocabularySetId?: string;
  vocabularySetName?: string;
  vocabularySetVersionId?: string;
  vocabularySetVersion?: number;
  vocabularyImportId?: string;
  vocabularySourceName?: string;
  importCreatedAtMs?: number;
  snapshotLabelCount: number;
}

export interface ParticipantCollectionHistory {
  sets: Array<{
    setId: string;
    setName: string;
    archived?: boolean;
    sessionCount: number;
    lastSessionAtMs?: number;
  }>;
  legacyImports: Array<{
    importId: string;
    sourceName: string;
    sessionCount: number;
    lastSessionAtMs?: number;
  }>;
}

export interface CollectionStart {
  clientRequestId: string;
  participantId?: string;
  participantName?: string;
  permissions: ConsentInput;
  /** Explicit pin for the new vocabulary-set flow; omitted only by legacy clients. */
  vocabularySetVersionId?: string;
}

export interface SessionListQuery {
  state?: SessionState;
  participantId?: string;
  vocabularySetId?: string;
  limit?: number;
  offset?: number;
}

export interface SessionListResponse {
  sessions: Session[];
  total?: number;
  limit?: number;
  offset?: number;
}

export interface Consent {
  id: string;
  participantId: string;
  version: string;
  grantedAtMs: number;
  revokedAtMs?: number;
  revokeReason?: string;
  scopeTraining: boolean;
  scopeRetention: boolean;
  scopeSharing: boolean;
  retentionUntilMs?: number;
  documentSha256?: string;
}

export interface ConsentInput {
  version: string;
  scopeTraining: boolean;
  scopeRetention?: boolean;
  scopeSharing?: boolean;
  retentionUntilMs?: number;
  documentSha256?: string;
}

export interface Participant {
  id: string;
  code: string;
  name?: string;
  createdAtMs: number;
  activeConsent?: Consent | null;
}

export interface CollectionConfig {
  importId: string;
  ordinals?: number[];
  perLabelReps?: Record<string, number>;
}

export interface SessionProfile extends Partial<RecordingProfile> {}

export interface SessionLabel {
  ordinal: number;
  signId: string;
  labelNe: string;
  labelEn?: string;
  kind?: string;
  repetitions: number;
  completedRepetitions: number;
}

export interface Session {
  id: string;
  participantId: string;
  participantCode?: string;
  vocabularyImportId?: string;
  vocabularyOrigin?: VocabularySessionOrigin;
  volumeId?: string;
  state: SessionState;
  targetRepetitions: number;
  createdAtMs: number;
  startedAtMs?: number;
  endedAtMs?: number;
  lastSeq: number;
  lastEventSeq: number;
  durationMs?: number;
  profile?: SessionProfile;
  notes?: string;
  failureReason?: string;
}

export interface SessionDetail extends Session {
  labels: SessionLabel[];
  ingestToken?: string;
  consent?: Consent;
  counts?: { samples: number; reviewed: number; chunks: number };
}

export interface SessionCreate {
  participantId: string;
  vocabularyImportId: string;
  volumeId?: string;
  targetRepetitions?: number;
  /** Restrict the session to these vocabulary ordinals; defaults to all. */
  selectedOrdinals?: number[];
  notes?: string;
  profile?: SessionProfile;
}

export interface ChunkAck {
  seq: number;
  sha256: string;
  bytes: number;
  durable: boolean;
  duplicate?: boolean;
  storedAtMs: number;
}

export interface EventInput {
  seq: number;
  clientEventId: string;
  type: EventType;
  labelOrdinal?: number;
  repetitionIndex?: number;
  mediaMs?: number;
  wallMs: number;
  payload?: unknown;
}

export interface TimelineEvent extends EventInput {
  serverReceivedMs: number;
}

export interface TimelineChunk {
  seq: number;
  bytes: number;
  mediaMs: number;
  wallMs: number;
  sha256: string;
}

export interface Timeline {
  sessionId: string;
  events: TimelineEvent[];
  chunks: TimelineChunk[];
  clockFit?: { offsetMs: number; residualMs: number; samples: number };
}

export interface Sample {
  expectedLabelEn?: string;
  correctedLabel?: string;
  labelEn?: string;
  note?: string;
  effectiveSignId?: string;
  effectiveLabelNe?: string;
  effectiveLabelEn?: string;
  editSource?: "automatic" | "bulk" | "manual";
  algorithmVersion?: string;
  autoStartMs?: number;
  autoEndMs?: number;
  attemptStartMs?: number;
  attemptEndMs?: number;
  editWindowStartMs?: number;
  editWindowEndMs?: number;
  editWindowSource?: "attempt" | "capture" | "proposal";
  processingState?: string;
  id: string;
  sessionId: string;
  labelOrdinal: number;
  signId: string;
  labelNe: string;
  repetitionIndex: number;
  state: SampleState;
  startMs?: number;
  endMs?: number;
  startSource?: "proposal" | "manual" | "event_anchor";
  endSource?: "proposal" | "manual" | "event_anchor";
  confidence?: number;
  uncertaintyMs?: number;
  negativeClass?: NegativeClass;
  version: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface SampleVersion {
  sampleId: string;
  version: number;
  startMs?: number;
  endMs?: number;
  state?: string;
  negativeClass?: string;
  note?: string;
  source?: string;
  confidence?: number;
  createdAtMs: number;
}

export interface SampleDetail extends Sample {
  featuresPath?: string;
  featuresVersion?: string;
  model?: string;
  clipPath?: string;
  provenance?: {
    algorithmVersion?: string;
    anchorEventId?: string;
    anchorMs?: number;
    notes?: string;
  };
  versions?: SampleVersion[];
}

export interface SampleUpdate {
  expectedVersion: number;
  startMs?: number;
  endMs?: number;
  state?: SampleState;
  negativeClass?: NegativeClass;
  note?: string;
}

export interface Job {
  id: string;
  kind: JobKind;
  state: JobState;
  attempts: number;
  maxAttempts: number;
  runAfterMs: number;
  lastError?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ExportFilters {
  format?: "videos" | "landmarks" | "both";
  includeNegatives?: boolean;
  groupNegativesAsUnknown?: boolean;
  participantIds?: string[];
  sessionIds?: string[];
  vocabularySetIds?: string[];
  includeStates?: SampleState[];
  fromMs?: number;
  toMs?: number;
  requireTrainingConsent?: boolean;
  requireRetentionConsent?: boolean;
}

export interface ExportCreate {
  name: string;
  volumeId?: string;
  filters?: ExportFilters;
}

export interface ExportJob {
  id: string;
  name: string;
  state: JobState;
  volumeId?: string;
  relpath?: string;
  sampleCount?: number;
  excludedCount?: number;
  manifestSha256?: string;
  lastError?: string;
  createdAtMs: number;
  completedAtMs?: number;
}

export interface ManifestClip {
  trainingLabel?: string;
  sampleId: string;
  participantCode: string;
  signId: string;
  labelNe: string;
  labelEn?: string;
  repetitionIndex: number;
  negativeClass?: string;
  startMs: number;
  endMs: number;
  relpath: string;
  sha256: string;
  expectedSignId?: string;
  effectiveSignId?: string;
  effectiveLabelNe?: string;
  effectiveLabelEn?: string;
  annotationVersion?: number;
  landmarkPath?: string;
  landmarkSha256?: string;
  landmarkFrames?: number;
  processingState?: string;
}

export interface Manifest {
  datasetId: string;
  formatVersion: string;
  createdAtMs: number;
  filters?: ExportFilters;
  clips: ManifestClip[];
  excluded?: { sampleId: string; reason: string }[];
}

export interface Stats {
  participants: number;
  sessions: Record<string, number>;
  samples: Record<string, number>;
  labels: { total: number; withReviewedRepetitions: number };
  storage: { usedBytes: number; freeBytes: number };
}
