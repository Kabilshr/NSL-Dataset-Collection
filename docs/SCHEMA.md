# SQLite schema (v1)

Single local database at `<data>/nsl.db`. WAL mode, `foreign_keys=ON`, `busy_timeout=5000`.
All timestamps are INTEGER epoch milliseconds. Paths are stored relative to a volume
root and validated before use (no absolute paths, no `..`, no symlink escape).

## Tables

- `schema_migrations(version INTEGER PRIMARY KEY, applied_at_ms INTEGER NOT NULL)`
- `settings(key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL)`
- `volumes(id TEXT PK, label TEXT, root_path TEXT, mode TEXT CHECK(mode IN ('local','external')), created_at_ms, last_checked_ms, free_bytes)`
- `vocabulary_imports(id TEXT PK, source_name TEXT, sha256 TEXT, format TEXT, row_count INTEGER, snapshot_json TEXT, created_at_ms)`
- `vocabulary_items(id TEXT PK, import_id TEXT REFERENCES vocabulary_imports, ordinal INTEGER, sign_id TEXT, label_ne TEXT, label_en TEXT, kind TEXT, repetitions INTEGER, UNIQUE(import_id, ordinal))`
- `participants(id TEXT PK, code TEXT UNIQUE, created_at_ms INTEGER)`
- `consents(id TEXT PK, participant_id TEXT REFERENCES participants, version TEXT, granted_at_ms, revoked_at_ms, revoke_reason TEXT, scope_training INTEGER, scope_retention INTEGER, scope_sharing INTEGER, retention_until_ms INTEGER, document_sha256 TEXT)`
- `sessions(id TEXT PK, participant_id TEXT, volume_id TEXT, vocabulary_import_id TEXT, state TEXT, target_repetitions INTEGER, profile_json TEXT, notes TEXT, created_at_ms, started_at_ms, ended_at_ms, ingest_token_hash TEXT)`
- `session_labels(id TEXT PK, session_id TEXT, ordinal INTEGER, sign_id TEXT, label_ne TEXT, label_en TEXT, kind TEXT, repetitions INTEGER, UNIQUE(session_id, ordinal))` — immutable snapshot.
- `chunks(id TEXT PK, session_id TEXT, seq INTEGER, relpath TEXT, bytes INTEGER, sha256 TEXT, client_media_ms INTEGER, client_wall_ms INTEGER, server_received_ms INTEGER, durable INTEGER, UNIQUE(session_id, seq))`
- `events(id TEXT PK, session_id TEXT, seq INTEGER, client_event_id TEXT, type TEXT, label_ordinal INTEGER, repetition_index INTEGER, client_media_ms INTEGER, client_wall_ms INTEGER, server_received_ms INTEGER, payload_json TEXT, UNIQUE(session_id, seq), UNIQUE(session_id, client_event_id))`
- `samples(id TEXT PK, session_id TEXT, label_ordinal INTEGER, repetition_index INTEGER, state TEXT, start_ms INTEGER, end_ms INTEGER, start_source TEXT, end_source TEXT, confidence REAL, uncertainty_ms INTEGER, negative_class TEXT, note TEXT, version INTEGER, anchor_event_id TEXT, algorithm_version TEXT, created_at_ms, updated_at_ms, UNIQUE(session_id, label_ordinal, repetition_index))`
- `sample_versions(id TEXT PK, sample_id TEXT, version INTEGER, start_ms INTEGER, end_ms INTEGER, state TEXT, negative_class TEXT, note TEXT, source TEXT, confidence REAL, created_at_ms, UNIQUE(sample_id, version))`
- `media_assets(id TEXT PK, session_id TEXT, sample_id TEXT NULL, kind TEXT CHECK(kind IN ('source','clip','landmarks','features','manifest')), relpath TEXT, bytes INTEGER, sha256 TEXT, duration_ms INTEGER, format TEXT, model TEXT, model_version TEXT, sample_version INTEGER NULL, clip_allocation_id TEXT NULL REFERENCES clip_filename_allocations(id), created_at_ms)`
- `clip_filename_allocations(id TEXT PK, participant_id TEXT REFERENCES participants(id), vocabulary_key TEXT, vocabulary_id TEXT, sample_id TEXT REFERENCES samples(id), filename_sequence INTEGER, label_ne TEXT, label_en TEXT, display_label TEXT, token TEXT, token_folded TEXT UNIQUE, created_at_ms, UNIQUE(participant_id, vocabulary_key, sample_id), UNIQUE(participant_id, vocabulary_key, filename_sequence))` — persistent, case-insensitively unique human-readable basenames allocated per distinct sample under participant + canonical vocabulary identity. The row preserves the original vocabulary id, both original labels and the canonical display label (English when available, otherwise Nepali). `filename_sequence` is a never-reclaimed per-(participant, vocabulary) integer: 0 gives `PARTICIPANT_LABEL`, 1 gives `PARTICIPANT_LABEL(1)`, and so on. Allocations are never rewritten or deleted; old rows remain for retained assets and label histories.
- `jobs(id TEXT PK, kind TEXT, payload_json TEXT, unique_key TEXT UNIQUE, state TEXT, attempts INTEGER, max_attempts INTEGER, run_after_ms INTEGER, lease_owner TEXT, lease_expires_at_ms INTEGER, last_error TEXT, created_at_ms, updated_at_ms)`
- `exports(id TEXT PK, name TEXT, volume_id TEXT, relpath TEXT, filters_json TEXT, state TEXT, sample_count INTEGER, excluded_count INTEGER, manifest_sha256 TEXT, last_error TEXT, created_at_ms, completed_at_ms)`
- `export_items(export_id TEXT, sample_id TEXT, relpath TEXT, sha256 TEXT, PRIMARY KEY(export_id, sample_id))`
- `audit_log(id TEXT PK, at_ms INTEGER, actor TEXT, action TEXT, entity TEXT, entity_id TEXT, detail_json TEXT)`

## State machines

Session: `draft -> recording -> paused <-> recording -> finalizing -> completed`;
`interrupted` from recording/paused after recovery detection; `failed` only when
finalization cannot be repaired. Every transition is guarded and audited.

Sample: `pending -> provisional -> proposed -> reviewed -> exported`;
`skipped` and `invalid` are terminal unless manually reopened (new version).
Automatic proposals always land in `proposed`; nothing is auto-approved.

Job: `queued -> running -> succeeded | failed`, `failed -> queued` on retry.
At-least-once execution; every job handler must be idempotent.

## Durable ack rule

A chunk is acknowledged only after: temp file write -> `fsync(file)` -> atomic
rename into the session chunk directory -> `fsync(dir)` -> DB row commit. The row is
the source of truth for existence; a file without a row is garbage-collected, a row
without a file is truncated at recovery.

## Invariants

- `chunks.seq` strictly contiguous from 1; gaps rejected (`422 chunk_gap`).
- Chunk bytes are immutable; identical `(seq, sha256)` replays return `200`.
- `samples.version` increments per annotation write; clients send `expectedVersion`.
- Source media is immutable after `completed`; clips and features are derived assets.
- New clip filenames are exactly `PARTICIPANT_LABEL.mp4` and, for further
  distinct samples under the same participant + canonical vocabulary identity,
  `PARTICIPANT_LABEL(1).mp4`, `PARTICIPANT_LABEL(2).mp4`, and so on. Repetition
  index and annotation version never appear in ordinary filenames; repetition
  stays in `samples.repetition_index`. The label is the canonical display label
  (English if available, else Nepali); internal vocabulary IDs are never
  appended. Sanitization is deterministic and cross-platform; sanitized or
  case-insensitive collisions advance the persistent sequence. The same sample
  keeps its allocated name across annotation revisions; a corrected effective
  label allocates under the corrected identity while retaining the previous row;
  restoring a previous label reuses that sample's earlier allocation without
  overwriting another sample.
- Clip files live in internal per-sample/per-version directories:
  `sessions/<session>/clips/<sample>/v<version>/<allocated-basename>.mp4`.
  Historic annotation versions keep the same basename in distinct directories,
  and their physical files and `media_assets` registrations are retained.
  Landmark slices use the parallel
  `sessions/<session>/landmarks/<sample>/v<version>/<allocated-basename>.jsonl`
  layout and retain their version/allocation metadata and prior registrations.
  Current-version selection uses `media_assets.sample_version` (or the legacy
  `-vN` suffix only for rows whose `sample_version` is NULL), never the
  human-readable basename.
- Export eligibility requires reviewed state plus active training and retention consent
  by default; exclusions are recorded with a reason in the manifest. Export
  paths use exactly the allocated basename in the existing `clips/` and
  `landmarks/` folders for videos and all formats (`clips/PARTICIPANT_LABEL.mp4`,
  `landmarks/PARTICIPANT_LABEL.jsonl`, with `(N)` repeats as allocated), with no
  added sample-ID or repetition fragments and uniqueness checked per destination.
  Manifests and checksums refer to those immutable exported paths.
