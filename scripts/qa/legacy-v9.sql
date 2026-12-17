CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS volumes (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  root_path TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('local','external')),
  created_at_ms INTEGER NOT NULL,
  last_checked_ms INTEGER NOT NULL DEFAULT 0,
  free_bytes INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS vocabulary_imports (
  id TEXT PRIMARY KEY,
  source_name TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  format TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vocabulary_items (
  id TEXT PRIMARY KEY,
  import_id TEXT NOT NULL REFERENCES vocabulary_imports(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  sign_id TEXT NOT NULL,
  label_ne TEXT NOT NULL,
  label_en TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  repetitions INTEGER,
  UNIQUE (import_id, ordinal)
);

CREATE TABLE IF NOT EXISTS participants (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS consents (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  granted_at_ms INTEGER NOT NULL,
  revoked_at_ms INTEGER,
  revoke_reason TEXT NOT NULL DEFAULT '',
  scope_training INTEGER NOT NULL,
  scope_retention INTEGER NOT NULL,
  scope_sharing INTEGER NOT NULL,
  retention_until_ms INTEGER,
  document_sha256 TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participants(id),
  volume_id TEXT NOT NULL REFERENCES volumes(id),
  vocabulary_import_id TEXT NOT NULL REFERENCES vocabulary_imports(id),
  state TEXT NOT NULL,
  target_repetitions INTEGER NOT NULL,
  profile_json TEXT NOT NULL DEFAULT '{}',
  notes TEXT NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL,
  started_at_ms INTEGER,
  ended_at_ms INTEGER,
  ingest_token_hash TEXT NOT NULL DEFAULT '',
  last_seq INTEGER NOT NULL DEFAULT 0,
  last_event_seq INTEGER NOT NULL DEFAULT 0,
  failure_reason TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS session_labels (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  sign_id TEXT NOT NULL,
  label_ne TEXT NOT NULL,
  label_en TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT '',
  repetitions INTEGER NOT NULL,
  UNIQUE (session_id, ordinal)
);

CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  relpath TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  client_media_ms INTEGER NOT NULL,
  client_wall_ms INTEGER NOT NULL,
  server_received_ms INTEGER NOT NULL,
  durable INTEGER NOT NULL DEFAULT 1,
  UNIQUE (session_id, seq)
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  client_event_id TEXT NOT NULL,
  type TEXT NOT NULL,
  label_ordinal INTEGER,
  repetition_index INTEGER,
  client_media_ms INTEGER,
  client_wall_ms INTEGER NOT NULL,
  server_received_ms INTEGER NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE (session_id, seq),
  UNIQUE (session_id, client_event_id)
);

CREATE TABLE IF NOT EXISTS samples (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  label_ordinal INTEGER NOT NULL,
  repetition_index INTEGER NOT NULL,
  state TEXT NOT NULL,
  start_ms INTEGER,
  end_ms INTEGER,
  start_source TEXT NOT NULL DEFAULT '',
  end_source TEXT NOT NULL DEFAULT '',
  confidence REAL,
  uncertainty_ms INTEGER,
  negative_class TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  anchor_event_id TEXT NOT NULL DEFAULT '',
  algorithm_version TEXT NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (session_id, label_ordinal, repetition_index)
);
CREATE INDEX IF NOT EXISTS idx_samples_state ON samples(state);
CREATE INDEX IF NOT EXISTS idx_samples_session ON samples(session_id);

CREATE TABLE IF NOT EXISTS sample_versions (
  id TEXT PRIMARY KEY,
  sample_id TEXT NOT NULL REFERENCES samples(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  start_ms INTEGER,
  end_ms INTEGER,
  state TEXT NOT NULL,
  negative_class TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  confidence REAL,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (sample_id, version)
);

CREATE TABLE IF NOT EXISTS media_assets (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  sample_id TEXT,
  kind TEXT NOT NULL,
  relpath TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER,
  format TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  model_version TEXT NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_assets_session ON media_assets(session_id, kind);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  unique_key TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  run_after_ms INTEGER NOT NULL,
  lease_owner TEXT NOT NULL DEFAULT '',
  lease_expires_at_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state, run_after_ms);

CREATE TABLE IF NOT EXISTS exports (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  volume_id TEXT NOT NULL,
  relpath TEXT NOT NULL DEFAULT '',
  filters_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL,
  sample_count INTEGER NOT NULL DEFAULT 0,
  excluded_count INTEGER NOT NULL DEFAULT 0,
  manifest_sha256 TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS export_items (
  export_id TEXT NOT NULL REFERENCES exports(id) ON DELETE CASCADE,
  sample_id TEXT NOT NULL,
  relpath TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (export_id, sample_id)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  at_ms INTEGER NOT NULL,
  actor TEXT NOT NULL DEFAULT 'local',
  action TEXT NOT NULL,
  entity TEXT NOT NULL DEFAULT '',
  entity_id TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id);

-- Additive schema migrations 2-9 (pre-multi-vocabulary baseline).
ALTER TABLE participants ADD COLUMN name TEXT NOT NULL DEFAULT '';
ALTER TABLE participants ADD COLUMN client_request_id TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN client_request_id TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_participants_client_request ON participants(client_request_id) WHERE client_request_id <> '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_client_request ON sessions(client_request_id) WHERE client_request_id <> '';
ALTER TABLE samples ADD COLUMN auto_start_ms INTEGER;
ALTER TABLE samples ADD COLUMN auto_end_ms INTEGER;
ALTER TABLE samples ADD COLUMN attempt_start_ms INTEGER;
ALTER TABLE samples ADD COLUMN attempt_end_ms INTEGER;
ALTER TABLE samples ADD COLUMN processing_state TEXT NOT NULL DEFAULT '';
ALTER TABLE samples ADD COLUMN corrected_label TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS session_operations (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  undo_json TEXT NOT NULL DEFAULT '{}',
  redo_json TEXT NOT NULL DEFAULT '{}',
  undone INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_ops ON session_operations(session_id, seq);
CREATE TABLE IF NOT EXISTS session_ops_cursor (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE samples ADD COLUMN edit_source TEXT NOT NULL DEFAULT 'automatic';
CREATE INDEX IF NOT EXISTS idx_media_assets_sample ON media_assets(sample_id, kind);
CREATE INDEX IF NOT EXISTS idx_media_assets_kind ON media_assets(kind);
CREATE INDEX IF NOT EXISTS idx_media_assets_sample_kind_created ON media_assets(sample_id, kind, created_at_ms);
CREATE TABLE IF NOT EXISTS clip_filename_allocations (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  vocabulary_key TEXT NOT NULL,
  vocabulary_id TEXT NOT NULL DEFAULT '',
  sample_id TEXT NOT NULL REFERENCES samples(id) ON DELETE CASCADE,
  filename_sequence INTEGER NOT NULL,
  label_ne TEXT NOT NULL DEFAULT '',
  label_en TEXT NOT NULL DEFAULT '',
  display_label TEXT NOT NULL,
  token TEXT NOT NULL,
  token_folded TEXT NOT NULL UNIQUE,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (participant_id, vocabulary_key, sample_id),
  UNIQUE (participant_id, vocabulary_key, filename_sequence)
);
CREATE INDEX IF NOT EXISTS idx_clip_filename_allocations_participant_vocab ON clip_filename_allocations(participant_id, vocabulary_key, filename_sequence);
CREATE INDEX IF NOT EXISTS idx_clip_filename_allocations_sample ON clip_filename_allocations(sample_id);
ALTER TABLE media_assets ADD COLUMN sample_version INTEGER;
ALTER TABLE media_assets ADD COLUMN clip_allocation_id TEXT REFERENCES clip_filename_allocations(id);
CREATE INDEX IF NOT EXISTS idx_media_assets_sample_version ON media_assets(sample_id, kind, sample_version, created_at_ms);
