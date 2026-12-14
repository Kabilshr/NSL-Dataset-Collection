# Review editor architecture contract

The December 14 minimum review scope supersedes the advanced timeline UI.
Recording, annotation, and export integrity safeguards carry over. See
[Review workflow](REVIEW-WORKFLOW.md) for the operator steps.

## Three-layer model (adapt existing schema, no new tables unless required)
- **A Source recording**: immutable `source/source.webm`; authoritative duration
  from `media_assets(kind='source')`; timeline `events` with `client_media_ms`
  (monotonic capture clock); rejected attempts are `error` events; landmark
  artifact per session (`features-v1` JSONL, media-time domain).
- **B Sample annotations**: `samples` + `sample_versions` stay authoritative.
  Timestamps are integer ms, half-open `[start, end)`. Existing
  `original/proposed` boundaries remain; edited boundaries create a new version
  with `source='manual'`. Approval invalidation is implicit: any new version for
  a `reviewed` sample must pass through review again.
- **C Generated assets**: `media_assets(kind='clip')` must reference the exact
  sample version; version-keyed job keys (`clip:<id>:v<version>`) already prevent
  stale assets. Assets never satisfy a newer annotation version.

## Backend invariants (enforced server-side)
1. Editing/approval **never** enqueues FFmpeg. **Export Approved Clips**
   requests the existing processing operation before building the export.
2. Trim validation: `0 <= start < end <= sourceDuration`; positive samples must
   stay within the permitted attempt window (previous timeline boundary to their
   Next anchor); rejection (`error`) intervals may not be captured into active
   samples; adjacent sharing of one endpoint is allowed; active samples may not
   overlap; invalid legacy records cannot become valid via ordinary trims.
3. Minimum-duration is a configurable warning (default 0 ms), not a hard cutoff.
4. Label correction selects an existing vocabulary item and preserves the
   original expected label in the version record.
5. Bulk trim applies **absolute offsets from the automatic proposal boundaries**
   (never from the already-edited value, never cumulative), one atomic revision
   per affected sample, protected by default: approved, manually edited
   (versions with source='manual' since proposal), negative, rejected/invalid,
   and proposals lacking boundaries are skipped with reasons.
6. Undo/redo = session-scoped operation history stored as new audited revisions;
   refresh-safe; redo invalidated by new edits; optimistic concurrency via
   `expectedVersion` (already implemented).

## Editor contract (frontend)
- One `<video>` element streaming `GET /sessions/{id}/source` with native HTTP
  range seeking and browser controls. **Play Selection** seeks to the draft
  start and pauses at the end once. Native source playback is unrestricted;
  preview stop precision is limited by browser frame/event scheduling.
- The interval uses one simple range and editable integer millisecond fields.
  The draft is local until **Approve & Next**. Validation, version conflicts
  and approval errors must leave the current sign accessible for correction.
- Approved repetitions stay selectable. Changing and saving an approved
  interval invalidates the prior decision and derived clip version before the
  new approval. A failed approval never advances the selection.
- **Export Approved Clips** processes current approvals for the open
  recording, then requests a video export using the existing jobs and
  manifest contract. Ordinary video export does not require landmarks.
- Export: approved + valid + `ready` asset for the **current** version only;
  pending/invalid/rejected/unprocessed never included; landmarks aligned to the
  approved interval; no clip regeneration during export.

## Migration
Existing data carries over unchanged: current boundaries become the proposal
reference for their samples; assets whose relpath does not match the current
sample version are marked `outdated`. `error`-event windows remain protected.
No reconstruction of NSL02's missing footage (documented exclusion stays).

## Known issues carried into implementation
- NSL02: capture clock 61.8 s vs decoded 25.8 s from segmented pause/resume
  (engine fixed to `MediaRecorder.pause()`; capture-mismatch guard added).
- Synthetic recorded Try-Again scenario and browser walkthrough of editor states
  remain unverified pending implementation.
