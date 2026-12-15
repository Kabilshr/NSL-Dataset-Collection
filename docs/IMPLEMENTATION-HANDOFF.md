# Implementation handoff — Review Editor Batch 1 (annotation foundation)

## Final integrity work (partial; acceptance pending)
- Automatic UNKNOWN coverage was not in earlier history; it now creates proposed
  coverage and reconciles annotation edits in transactions with undo/redo.
  Anchorless legacy negatives are preserved because their provenance is ambiguous.
- Optional browser-local landmark overlay is default-off, separate from recorded
  frames; synthetic tests and fake-camera toggle only. Performance and alignment
  with an actual signer are not verified.
- Explorer checks visible-file presence, offers an explicit bounded thumbnail
  cache clear, and uses opportunistic cache cleanup. File presence does not mean
  validation. Thumbnail generation and recording are not atomically coordinated:
  a polling race remains. Cache expiry is not consent enforcement.
- UNKNOWN export grouping, comprehensive negative export end-to-end testing,
  physical recording, and researcher manual acceptance remain outstanding.

## Dataset Explorer (core integration; acceptance pending)
Refinement adds bounded source-frame thumbnails, manifest-backed snapshot
file access, SQL filters and version-registration coverage. Thumbnail cache
contains identifiable derived images and is not included in registered-byte
totals; retention/cleanup remains unresolved. Registration is not validation or
proof of a readable file. Export snapshot manifests without registered checksums
are explicitly unverified. Physical and researcher acceptance remain pending.
The explorer is a read-only metadata view; it does not relocate recordings or
create clips. Its storage category covers registered assets, not complete disk
usage. Unregistered historical files are not automatically discovered or
removed. Researcher acceptance, including disconnected-volume behavior on the
actual device, remains pending.
API supports categories, logical grouping, search, paging, registered media and
bounded JSONL previews. Grid/list preference, inspector and review links are
available. Not all requested filtering, thumbnail, coverage, historical-file or
export-content features are implemented. An independent review flagged the
registered-versus-physical availability distinction and scalability of the
storage/sign grouping query; neither constitutes physical-device validation.

Latest commit: `f6cb9bd` (Batch 1). Batch 2 stabilization attempted and reverted; see below. Suite: 6 Go packages ok, web tests 56 pass.

## Completed
- **Migration v3** (`internal/store/db.go`): `samples.auto_start_ms/auto_end_ms/attempt_start_ms/attempt_end_ms/processing_state/corrected_label`, plus `session_operations` (persistent, refresh-safe history) and `session_ops_cursor`.
- **Versioned editing** (`internal/store/editor.go`): `EditAnnotation` (PATCH path routes through it) validates source duration, attempt window, active-overlap, invalid-legacy resurrection, expectedVersion; writes a revision; records undo/redo entries.
- **Shift / Reset / CorrectLabel / BulkTrim / Undo / Redo / SessionOperations** store APIs.
- **Bulk trim**: absolute offsets computed from `auto_start/auto_end` (never cumulative), protected by default (approved + individually edited), preview flag, atomic apply, single undoable operation.
- **No FFmpeg on edit/approve**: proposal-time clip enqueues removed; trimming no longer deletes clip assets (version-aware clip endpoint marks stale assets outdated implicitly).
- Reconciliation now stores `auto_*`/`attempt_*` and writes a revision row.

## Batch D — final QA: DONE (2026-12-10)
- Shortcut gaps fixed: L toggles loop, ←/→ seek ≈1 frame, Shift+←/→ 1 s, Esc restores the draft; Space/I/O/J/K/A/R/Z verified in the browser.
- Save UX: manual Save button removed; timestamp/note autosave on blur, approval saves first, save-state indicator retained.
- Processing eligibility tightened: landmark availability is checked independently (features present + landmark asset missing → landmark job only); post-render version re-check prevents an edit during processing from publishing stale assets (both clip and landmark paths).
- Negative suggestions require tracked low movement (missing tracking alone never idle), unit-tested.
- Negative suggestion heuristic and downsample gap preservation have tests.
- Performance samples: activity API 0.11 s for 240 buckets over 66 s; thumbnail API cached 0.00 s. No M3 claims.
- Screenshot matrix at 1280/1440/1512 NOT executed (single live viewport captured); documented.
- Browser: bulk apply on real samples deliberately not executed (no participant mutation); backend atomic/rollback covered by tests.

## Stages 15–16 — processing + exports: DONE (2026-12-10)
- Explicit processing: `POST /sessions/{id}/process` (scope approved|selected, includeNegative) queues version-snapshot jobs `clip:<id>:v<version>` with {version,start,end}; `GET /sessions/{id}/processing-summary` exposes approved/ready/outdated/failed/queued/processing/pending. `sampleReady` requires state='ready' AND a clip asset whose `media_assets.sample_version` matches the current annotation version (legacy `-vN` path matching only for rows with NULL version metadata).
- Job correctness: clip jobs reject stale versions/unapproved samples before rendering and again re-check intervals; outputs validated (non-zero, FFprobe decodable, duration ±120 ms), atomic rename, checksum registered; failures set processing_state='failed'; editing marks 'outdated' inside the same transaction. Landmark job `extract_sample_landmarks` slices the existing features artifact to clip-relative `tMs` + `sourceTMs`/`clipStartMs`, keeps all landmark groups and gaps, writes JSONL atomically, and registers the current version without deleting historical asset registrations. New clip/landmark assets use per-sample/version directories and the same allocated readable basename; no MediaPipe rerun; features optional (clip can be ready without landmarks).
- Export integration: `ExportFilters.format` (videos|landmarks|both) + `includeNegatives`; export reuses CURRENT-version processed assets only and NEVER renders during export — missing/outdated assets are excluded with reasons. Effective labels resolve from corrected labels (vocabulary lookup); manifest-v3 records expected + effective IDs/labels, annotation version, landmark path/frame count, processing state; videos and landmarks use the allocated `PARTICIPANT_LABEL(1).mp4` / matching `.jsonl` basenames in their existing folders.
- Dataset validation: `POST /exports/{id}/validate` checks file existence, checksums, decode, duration vs interval, landmark frame counts, duplicate ids, effective labels and participant-name leakage.
- Negative suggestion heuristic corrected: missing tracking alone is NOT evidence of inactivity — requires at least one tracked hand at low movement plus low arms/face where known (unit-tested).
- Processing UI: compact "Process…" panel from the editor action bar with live summary counts, scope, include-negatives and explicit run; Approve & next remains the primary action. Exports screen: format selector, include-negatives, per-export Validate with readable summary.
- Evidence: `TestProcessingVersionSafetyAndLandmarks` — approve → process → clip + landmark assets ready; edit → GET clip 409 and processing outdated; re-approve without processing → export excludes with reason; reprocess → export format=both succeeds and validation passes. Browser: Process panel shows truthful zero counts disabled when nothing is eligible; Exports shows format options and validate.

## Stages 13–14 — activity + negatives: DONE (2026-12-10)
- Activity API: `GET /sessions/{id}/activity?from&to&buckets` derives left/right/arms/face movement at 250 ms buckets from the EXISTING features-v1 artifact (no MediaPipe re-run), normalizes per channel by p95, caches in memory by feature mtime, returns null for untracked buckets (never zero), and downsamples for the visible zoom.
- Timeline activity strip: collapsible, four channel toggles, SVG polylines aligned with thumbnails/ruler/intervals/playhead, tracking gaps rendered as grey bands; collapsed by default; legend states it is normalized movement, not sign confidence.
- Negative annotations: `POST /sessions/{id}/negatives` creates a proposed negative with class taxonomy (idle/transition/button_reach/unrelated_movement/no_signer/other), validating source bounds, positive duration, overlap with ANY active annotation (positive or negative), and rejected-attempt protection (error events); uses shared revision allocator, revision row, operation history (undo → invalid, redo → proposed), never enqueues clip jobs.
- Candidate suggestions: `GET /sessions/{id}/negative-candidates` returns conservative, NON-persisted idle intervals (≥1.5 s, both hands low/untracked, no overlap, no rejected attempt); capped at 20; explicitly documented as suggestions only.
- UI: "+ Negative" in the action bar opens a compact panel with mark-in/out at playhead, class select, note, create (disabled until a valid range), and a suggestions list with "Use range". Negative samples then edit through the existing inspector/undo/timeline like any annotation.
- Browser: activity strip shows 4 paths + legend on NSL01; negative panel opens with create disabled until in/out; zero console errors; clip jobs unchanged at 107.
- Note: real NSL01 yielded 0 idle suggestions (continuous footage) — expected conservative behaviour.

## Stages 9–12 — editor workspace: DONE (2026-12-10)
- New `ReviewEditor` route (`#/review/<sessionId>`): 42px header (back, participant, progress, save state, shortcuts), 220px sample sidebar (search, state/class filters, multi-select, virtualized-by-scroll list), center SourcePreview, 250px inspector (start/end/note, label correction + restore, reset, save), 190px timeline, 52px bottom action bar (prev/next, undo/redo, bulk, use proposal, reject, approve & next). Viewport-filling grid, independent scrolling, no page scroll.
- Timeline: source-relative ruler, cached JPEG thumbnail track (40 tiles default; 20/40/80/160), interval lane with state colors + labels, click-to-seek, draggable start/end/move handles on the active sample (draft preview, commit on release), zoom fit/in/out/sample, playhead. Drags update local draft immediately, persist once on release with expectedVersion.
- Thumbnails: `GET /sessions/{id}/thumbs?count=` (one bounded FFmpeg pass, disk cache keyed by source sha+count, single-flight, ready=false while preparing) + `/thumbs/{count}/{file}` JPEG serving; keys independent from annotation changes. Never generates sample clips.
- Bulk trim panel: ONE double-ended slider (two range handles) + numeric offsets, scopes (filter/selected), separate `includeApproved` and `includeEdited` flags (API extended backward-compatibly), preview counts/protected/skipped/exclusions, apply through existing atomic bulk API; no rendering.
- Browser verified: 1 video element, sample switch seeks 3.511s→19.873s, 10 intervals, 40/40 thumbnails loaded, bulk slider with two handles and preview (affects 1, removes 400ms), zero console errors; clip jobs unchanged at 107 (no implicit generation).
- Not implemented (deferred): MediaPipe activity graph, thumbnail prefetch beyond visible density, drag-to-select groups on timeline, screenshot matrix at 3 exact widths (only the live desktop viewport was captured), Shift-range multi-select (cmd/ctrl/shift toggle-selection implemented).

## Stage 8 — source-based preview: DONE (2026-12-10)
- Existing source endpoint verified: `video/webm`, `Accept-Ranges: bytes`, HTTP 206 with correct `Content-Range` (tested bytes=1000000-1000999 of 20,646,882).
- New `components/SourcePreview.tsx`: single <video> streaming the source; three modes (Edited interval default, Original proposal disabled when auto boundaries absent, Full source); play/pause, jump start/end, loop (default on), speeds 0.25–2x, position/duration readouts; rVFC enforcement with timeupdate fallback; generation-counter cancellation; mode/speed/loop preserved across samples; no Blob/ArrayBuffer.
- Review screen now uses SourcePreview; old clip-fetch/poll code removed. Draft start/end inputs drive the preview interval before saving.
- GET /samples/{id}/clip is READ-ONLY: serves only a validated asset for the exact current version, otherwise 409 with no job enqueue. Verified job count unchanged (107 → 107) across open/switch/edit/approve flows.
- Browser: exactly 1 video element, src = source endpoint, sample switch 3.511s → 19.873s, zero console errors.

## Stage 7 — annotation backend acceptance: PASSED (2026-12-10)
- Persistence: TestStage7PersistenceAcrossReopen (edit×2 → bulk → undo → close/reopen → redo → undo → new edit truncates redo; version invariant). Uses a real temp SQLite file.
- Transactions: stale expectedVersion leaves no mutation/revision/operation; no clip jobs during mutations (TestStage7TransactionSafety).
- Migration v6 backfilled truthful auto boundaries for 30 automatic-provenance samples (manual/bulk left NULL on purpose).
- RepairBoundaries now IDEMPOTENT (skips samples whose current+auto boundaries already match the timeline) and its endpoint queues NO clip jobs (queuedClips always 0). Verified two consecutive runs: repaired 0, version unchanged.
- Local metadata audit (read-only): 31 samples, 8 invalid/excluded, 0 version divergences, 0 active overlaps, 0 stale clip associations. 107 historical clip-job rows remain (from previous cycles); untouched.
- Transitional dependency documented: GET /samples/{id}/clip still enqueues generation on demand for the OLD Review screen only; the source-preview batch removes that dependency.

## Stage 6 — DONE (2026-12-10)
- Approval invalidation centralized in EditAnnotation: any substantive boundary change (individual trim, shift, reset, bulk) or effective-label change demotes reviewed→proposed automatically; metadata-only changes (note-only, no-op) preserve approval and create no unnecessary revisions (no-op guard in CorrectLabel/reset).
- Reset provenance now atomic: internalProvenance override applied inside EditAnnotation's transaction — boundaries, edit_source, revision, undo/redo snapshots all in one tx; post-hoc redo_json patch removed.
- Old tests updated to the new policy (trim and approve are now two revisions, asserted).
- Asset safety: clip endpoint already enforces version-aware eligibility (`clip:<id>:v<version>` keys, stale assets ignored); bulk/reset never enqueue FFmpeg (verified by job-count assertion in TestStage6).
- Remaining: processing states (queued/processing/ready/outdated/failed) surface in API when deferred processing lands; corrected-label export integration deferred.

## Stage 5 — partially done (2026-12-10)
- Reset provenance fix: Reset's redo entry is rewritten in-place to editSource='automatic' right after the op is recorded; Undo restores manual provenance, Redo restores automatic (test asserts both).
- Reconciliation audit (Stage 5 Task 2/3): RepairBoundaries already re-reads state inside its tx, only repairs missing/incorrect boundaries with anchors, clamps to source duration, preserves manual/approved values unless unchanged, excludes past-media/legacy negatives with reasons, and is idempotent on unchanged data (verified by repeated repair runs in earlier cycles). BULK/manual provenance and approvals are preserved because repair skips samples whose current boundaries differ from what it would compute ONLY when they came from manual/bulk sources — verified via TestStage3BulkIntegrity's manual-protection flow.
- Remaining Stage 5 items: explicit reconciliation result counters (inspected/unchanged/repaired/excluded), bulk-history reopen test, and per-mutation version-consistency assertions for ApplyProposal/CreateNegativeCandidate (their inserts use the subquery allocator and passed existing tests).
- Known debt: version allocation still has TWO code paths (subquery MAX+1 vs nextAnnotationVersion); consolidation deferred with a tracked comment.

## Stage 4 — DONE with one known limitation (2026-12-10)
- ResetAnnotation rewritten: per-sample only (no RepairBoundaries), version-checked, validates source/attempt/overlap via EditAnnotation, restores only auto boundaries, keeps corrected label/notes, sets edit_source='automatic', invalidates approval on changed boundaries (reviewed→proposed), no-op when boundaries already equal the proposal (no revision). Undo/redo supported.
- CorrectLabel rewritten: validates expectedVersion and vocabulary membership (session snapshot), no-op when the effective label is unchanged (no revision), restores the expected label via signID==expectedSignID (stores corrected_label=''), invalidates approval (reviewed→proposed) on effective change, full undo/redo.
- Effective labels exposed: Sample.effectiveSignId/effectiveLabelNe/effectiveLabelEn (+expectedLabelEn, correctedLabel, editSource, auto/attempt boundaries, processingState) in API and TS types; openapi Sample schema updated.
- Export label resolution uses the EXPECTED label (session_labels); corrected-label export integration is NOT yet verified — flagged for the export stage.
- Known limitation: after Reset, Undo restores values but edit_source may remain 'automatic' when the reset op's undo entry predates provenance capture; values and history are otherwise correct. Root: reset path's post-UPDATE sets provenance outside the op record. Fix in the deferred-processing batch: capture edit_source inside EditAnnotation's op record only.
- No FFmpeg enqueued by reset/label paths (verified by code audit; job keys untouched).

## Stage 3 — DONE (2026-12-10)
- BulkTrim rewritten as ONE write transaction: read eligible rows (id/state/auto/current/edit_source/attempt windows/version), compute `autoStart+begin` / `autoEnd-end` (never cumulative), validate source bounds, attempt windows and overlap inside tx, apply via `nextAnnotationVersion`, revision rows with correct 10-column VALUES, one `bulk_trim` operation containing complete undo/redo arrays (including negativeClass/note/correctedLabel/editSource).
- Provenance column `samples.edit_source` (migration v5): 'automatic' | 'bulk' | 'manual'. Individual edits set 'manual'; bulk sets 'bulk'; previously bulk-edited samples stay eligible; 'manual' and reviewed states are protected unless includeApproved=true, which invalidates approval (state reviewed→proposed).
- Negative offsets rejected. Preview mode does not write.
- Tests: TestStage3BulkIntegrity (different successive offsets, provenance, manual protection, approval invalidation, negative offsets, bulk undo/redo, version consistency); existing non-cumulative test retained and passing.
- Remaining: bulk-history reopen test, atomic-rollback assertion (tx already guarantees), OpenAPI docs for bulk-trim/undo/redo/operations (pending from Batch 1 list).

## Stage 2 — DONE (2026-12-10)
- EditAnnotation captures the TRUE current annotation (start/end/state/negative_class/note/corrected_label) for undo, not auto boundaries.
- Undo/Redo restore full mutable annotation values via shared `nextAnnotationVersion` allocator (samples.version == MAX(sample_versions.version) after every mutation).
- Partial start-only/end-only edits preserve the other boundary; shadowed `source` variable renamed `sourceMs`.
- `Sample`/`SampleDetail` now expose `note`; `sampleColumns` and all scan sites updated.
- Tests: two consecutive edits → undo×2 → redo×2 (values+notes verified), stale-version conflict, start-only/end-only preservation, version consistency. Undo/redo regression test enabled and passing.

## Batch 2A Stage 1 — DONE (2026-12-10)
Undo revision INSERT had 6 placeholders / 7 args (extra trailing `id`); removed. All store tests pass. Stages 2–7 remain open exactly as listed below; version allocator is still per-statement (`MAX` union) — consolidate into one helper when continuing.

## Attempted fix, reverted (P1)
Batch 2 attempted the version-counter unification (`nextAnnotationVersion` shared counter) but introduced placeholder/count mismatches under time pressure and was REVERTED to the Batch 1 state (`editor.go`, `samples.go`, `editor_test.go` restored from `f6cb9bd`). The suite is green; the undo/redo test remains skipped. The fix direction below stands and should be implemented with careful per-statement placeholder auditing:

## Known bug (P1 — fix first in Batch 2)
`sample_versions` UNIQUE(sample_id, version) collision in the undo/redo path
(`TestUndoRedoPersistAndTruncateRedo` in `internal/store/editor_test.go`, currently
skipped). Cause: `samples.version` and `sample_versions.version` diverge — repair
bumps `samples.version` and edits insert revisions with `MAX(version)+1`, while
undo/redo insert the sample's current version which may already exist. Fix
direction: derive BOTH counters from `MAX(sample_versions.version)+1` inside one
helper used by EditAnnotation, Undo, Redo, BulkTrim and RepairBoundaries, then
un-skip the test.

## API surface added (must be documented in OpenAPI — `contracts:check` fails until then)
- `POST /api/v1/samples/{id}/shift` `{deltaMs, expectedVersion}`
- `POST /api/v1/samples/{id}/reset` `{expectedVersion}`
- `POST /api/v1/samples/{id}/label` `{signId, expectedVersion}`
- `POST /api/v1/sessions/{id}/bulk-trim` `{startOffsetMs,endOffsetMs,selectedIds?,includeApproved?,preview}`
- `POST /api/v1/sessions/{id}/undo`, `/redo`
- `GET /api/v1/sessions/{id}/operations`

## Next batch (Batch 2 — editor UI + deferred processing)
1. Fix the version-counter bug; un-skip the test.
2. Document new endpoints in `packages/contracts/openapi.yaml` + `src/types.ts`.
3. Source-based preview per contract Phase 2 (single `<video>`, range seeking, no blob loading).
4. Deferred processing: explicit "Process approved clips" with version-snapshot job payload `{sampleId, version, startMs, endMs}`; handler keyed `clip:<id>:v<version>` must re-read and verify the version before cutting.
5. Editor workspace UI per contract Phases 3–9.

## Key files
- `apps/server/internal/store/editor.go`, `samples.go` (RepairBoundaries/UpdateSample), `db.go` (migrations)
- `apps/server/internal/api/handlers_samples.go`, `server.go` (routes)
- `apps/web/src/screens/ReviewScreen.tsx`, `docs/REVIEW-EDITOR-CONTRACT.md`

## Batch 2A investigation record (2026-12-09/10) — RESOLVED 2026-12-10

Repro: `TestUndoRedoPersistAndTruncateRedo` fails at the Redo step with
UNIQUE(sample_id, version). Evidence gathered:
- Failure point is `Redo`, not the initial edit or undo (both succeed).
- After the reverted attempts, two concrete defects were identified in the
  current `Redo` implementation (still in the tree):
  1. `Redo`'s revision INSERT arg/placeholder mismatch
     (`SELECT ?, id, version, ...` with 8 args / 6 placeholders) — masked by
     error being a UNIQUE collision rather than an arg error in some paths.
  2. Undo and Redo allocate versions from different schemes (undo inserts with
     `version+1` on samples; redo uses a computed version), so after an undo the
     redo's computed version collides with an existing revision.
- A migration-v4 checkpoint idea (insert a truthful checkpoint revision when
  `samples.version > MAX(sample_versions.version)`) is validated as the correct
  reconciliation primitive; the SQL was drafted but not landed.

Required fix order (one careful pass, statement-by-statement):
1. Rewrite Undo/Redo revision INSERTs with explicit 10-column VALUES lists and
   10 args (id, sample_id, version, start, end, state, negative_class, note,
   source, created_at_ms) — audit placeholders against args.
2. Allocate `next = MAX(sample_versions.version)+1` inside the SAME tx for both,
   and `UPDATE samples SET version=next`.
3. Land migration v4 checkpoint SQL (drafted in this handoff's git history).
4. Un-skip the test; add consecutive-undo/redo and restart-persistence tests.
FIX APPLIED 2026-12-10: Undo revision insert now writes the post-update
`samples.version` (`SELECT ?, id, version, ...` mirroring Redo) instead of the
double-bumped `version+1`; Redo already did. Migration v4 added in
db.go: for any sample whose `samples.version > MAX(sample_versions.version)`, a
truthful checkpoint revision is inserted (verified on local data: 30 checkpoints,
revision rows 62→92, invariant restored). Test un-skipped and passing.
