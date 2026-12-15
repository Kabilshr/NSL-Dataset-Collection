---
name: nsl-dataset-integrity
description: NSL dataset integrity across SQLite metadata, immutable sources, versioned annotations, checksums, manifests and path safety. Use when changing schema/repositories, sample revisions, bulk edits, processing/export assets, manifest validation or Explorer access. Distinguishes enforced invariants from documented requirements and known gaps.
---

# NSL dataset integrity

The database is the index; the bytes on the volume are the dataset. Integrity
means the two agree, every annotation has a versioned provenance trail, and an
export cannot silently include stale, tampered or unapproved material.

Supporting technique skill: `sqlite-metadata`. Related:
`nsl-dataset-privacy`, `nsl-dataset-ml-readiness`, `nsl-recording-reliability`.

## Enforced metadata invariants

- SQLite is local (`<data>/nsl.db`), WAL mode, foreign keys on, busy timeout
  `5000 ms`. All timestamps are integer epoch milliseconds. Paths are relative to
  a registered volume (`docs/SCHEMA.md`).
- Internal entity IDs are UUIDs (exports use `exp_`-prefixed ids); participant
  codes are pseudonymous `NSLxx` values. `sessions` reference a participant,
  volume and vocabulary import; `session_labels` is an immutable snapshot of the
  import; later config changes never mutate a session.
- `samples` and `sample_versions` are authoritative. A write requires
  `expectedVersion >= 1`; a mismatch is `ErrVersionConflict` / `409`. The next
  version is `MAX(sample_versions.version, samples.version) + 1` (one shared
  counter).
- A substantive edit to a `reviewed`/`exported` sample forces the state back to
  `proposed` (approval invalidation) and bumps the version. `invalid`/`skipped`
  legacy records are read-only.
- Trim validation: `start >= 0`, `end > start`, `end <= source duration`, and
  positive intervals stay inside the attempt window. Active samples may not
  overlap; automatic negative coverage is excluded from the overlap guard.
  Rejected (`error`) intervals are protected. Minimum duration is a warning,
  not a hard cutoff.
- Bulk trim applies absolute offsets from the automatic proposal boundaries,
  never from the current edit and never cumulatively. It is one atomic revision
  per affected sample with skip reasons; approved, manually edited, negative,
  rejected and proposal-less samples are protected by default.
- Undo/redo are session-scoped, stored as new audited revisions; redo is
  invalidated by new edits and survives refresh.

## Source, chunks and derived assets

- Source path is fixed: `sessions/<id>/source/source.webm`. Finalize is a no-op
  if the session is already `completed`; the source is not rewritten after
  completion. Clips, landmarks and features are derived and version-keyed.
- Durable chunk ack: temp file → hash → `fsync(file)` → atomic rename →
  `fsync(dir)` → DB commit. `chunks.seq` is contiguous from 1; identical
  `(seq, sha256)` replays return `200`, a different hash `409`, a gap `422`.
  Recovery truncates at the first missing chunk and audits the action.
- `media_assets` records `kind` (`source`, `clip`, `landmarks`, `features`, `manifest`),
  relative path, bytes, SHA-256, duration/format and model provenance.
  Processing is version-gated: a clip for an older version is `outdated` and
  cannot satisfy a newer annotation.
- Export eligibility requires `reviewed`, an active training and retention
  consent, and a processed asset whose path/version matches the current sample
  version. Exclusions are recorded with a reason. The consent checks are the
  default; the export request can currently override them (see
  `nsl-dataset-privacy`).

## Manifests, checksums and validation

- Production writes `manifest-v3`: JSON, CSV (UTF-8 BOM), XLSX (`clips`),
  `checksums.sha256` and `README.txt`. The JSON manifest's exact bytes are
  hashed into `exports.manifest_sha256`.
- `copyRegisteredAsset` verifies registered byte count and SHA-256 while
  copying; mismatches fail the export. Explorer export serving verifies the
  manifest hash with a constant-time compare; unverified manifests return `409`.
- `export_consistency` compares CSV, XLSX and checksum lines against the JSON
  manifest for `manifest-v3`. Validation additionally checks duplicate ids,
  missing effective labels, video checksum/decodability/duration, landmark
  checksum and frame count, and participant-name leakage.
- Publication re-reads each clip's `version` and `state` inside a write
  transaction; a changed sample fails with "create a fresh export". Interrupted
  exports restart in a fresh `.pending-<export-id>` directory; never remove a
  published export as recovery.

## Path safety

- `paths.SafeRel` rejects empty paths, absolute paths, `..` components and
  escapes; `paths.Join` asserts the result stays under the volume root.
- Explorer file access resolves symlinks for both root and target and requires
  the target to be a regular file inside the volume. Export directories are
  symlink-resolved and must stay inside the registered volume.
- Explorer exposes only manifest-listed files and fixed metadata names; paths
  must be byte-identical and symlink-safe. Inline MIME is restricted to
  `.mp4/.webm/.jsonl/.json/.csv/.txt/.sha256`; everything else is an attachment
  with `nosniff` and a sandbox CSP.

## Test evidence

- `apps/server/internal/ingest/ingest_test.go`: durable ack, idempotency,
  conflict, gap, hash, size cap.
- `apps/server/internal/store/store_test.go`: version concurrency, consent
  required, export excludes revoked consent.
- `apps/server/internal/store/editor_test.go`: trim bounds, overlap, bulk
  absolute offsets, undo/redo persistence, approval/asset safety, negative
  validation.
- `apps/server/internal/store/negative_coverage_test.go`: idempotent coverage,
  protected approved/manual negatives, rejected-attempt protection.
- `apps/server/internal/api/export_consistency_test.go`,
  `handlers_export_validation_test.go`, `explorer_exports_test.go`: manifest
  consistency, unverified manifest rejection, traversal/symlink refusal,
  read-only browsing, active-content MIME refusal, privacy scan.
- `scripts/qa/recovery.test.ts`: hard restart, missing tail, cross-volume
  export, replaced clip, UNKNOWN export, same-size landmark tamper.
- `scripts/qa/browser.spec.ts`: optimistic concurrency, drag revisions,
  approval race, export/validate/Explorer flow.

Run:

```sh
bun run test
bun run qa:recovery
bun run qa:browser
bun run contracts:check
```

## Known gaps (do not claim otherwise)

- `InsertAsset` stores the caller-supplied relative path without validating it;
  containment is enforced only at read/copy time.
- The legacy `GET /exports/{id}/manifest` path uses `filepath.Join` without the
  `paths.Join`/symlink assertion used by Explorer.
- Manifest consistency checking is `manifest-v3` only; legacy exports are not
  rewritten and are browsable with weaker integrity.
- Clip writes use rename without fsync (concat and features do fsync).
- Interrupted exports are not resumable; they rebuild.
- Explorer "availability" is registration metadata, not a live disk check.
- The least-squares chunk-clock fit and stored residual described in
  `docs/RECORDING-PROTOCOL.md` are not implemented.
