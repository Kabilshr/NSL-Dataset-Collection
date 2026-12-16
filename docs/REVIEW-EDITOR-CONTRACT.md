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
2. Trim and approval validation: `0 <= start < end <= sourceDuration`; positive
   samples require a trustworthy edit window. Resolve it conservatively from
   valid persisted attempt bounds, intersected with verified capture bounds
   when both are available; otherwise use verified capture bounds, then a
   verified automatic proposal as a legacy fallback. If attempt bounds are
   present but malformed or disjoint from verified capture bounds, the window
   is untrusted; do not fall back to the broader capture window. Never union or
   broaden bounds. Missing/untrusted windows forbid positive boundary edits and
   review.
   Manual negatives remain source-, overlap- and rejected-attempt-constrained.
   Rejection (`error`) intervals may not be captured into active samples;
   adjacent sharing of one endpoint is allowed; active positive samples may not
    overlap. State-only approval and export eligibility apply the same integrity
    checks. Explicit processing also requires active training and retention
    consent and excludes reviewed rows that fail source, trusted-window,
    overlap or rejected-attempt validation. Active automatic UNKNOWN coverage
    is not an overlap blocker; manual negatives remain constrained. Invalid
    legacy records cannot become valid via ordinary trims.
3. Minimum-duration is a configurable warning (default 0 ms), not a hard cutoff.
4. Label correction selects an existing vocabulary item and preserves the
   original expected label in the version record.
5. Bulk trim applies **absolute offsets from the automatic proposal boundaries**
   (never from the already-edited value, never cumulative). Preview is read-only
   and binds exact scope versions, proposed target bounds, eligibility policy,
   and an authenticated server `token` for the complete preview. Apply must echo
   the token and snapshot; a client-edited policy, stale, newly ineligible,
   invalid or overlapping candidate aborts the whole operation without writes.
   Successful apply creates one atomic revision per affected sample, preserves
   annotation history fields, reconciles eligible automatic UNKNOWN coverage
   transactionally, and is undoable. Approved, individually edited, negative,
   rejected/invalid and proposals lacking boundaries are protected or skipped
   with reasons.
 6. Undo/redo = session-scoped operation history stored as new audited revisions;
    refresh-safe; redo invalidated by new edits; optimistic concurrency via
    `expectedVersion` (already implemented). Reactivating an inactive annotation
    or restoring reviewed status revalidates current duration, trusted window
    where applicable, overlap and rejected-attempt constraints. Undo/Redo that
    changes bounds on an already-active sample must also reject overlap with
    another active interval or a protected rejected attempt; legacy unbounded
    repair history remains available for inspection.

## Editor contract (frontend)
- One `<video>` element streaming `GET /sessions/{id}/source` with native HTTP
  range seeking and browser controls. **Play Selection** always seeks to the
  selected start, then pauses at the end once unless Loop is enabled. With Loop
  off, ordinary Play is unrestricted source inspection. With Loop on, ordinary
  Play is constrained to the selected interval: resume from the current position
  when it is inside, otherwise seek to the selected start; repeat at the end.
  Disabling Loop during ordinary Play restores unrestricted source playback.
  Disabling it during Play Selection lets that pass finish once, then pauses.
  A manual seek outside the selection pauses without changing the selection or
  Loop preference; the next Play with Loop on returns to the selected start.
  Disabling Loop during a pending normal-loop restart cancels the restart seek
  at the selected end; the following ordinary Play is unrestricted.
  A failed bounded request with Loop on cannot fall through to ordinary Play.
  Preview stop precision is limited by browser frame/event scheduling.
- The interval uses one simple range and editable integer millisecond fields.
  A valid draft inside source bounds and a trusted edit window is the effective
  interval for preview, overview, slider and duration. Initialize a positive
  sample with valid source duration and a trusted window to the nonempty
  intersection of its saved bounds and that window. Initialization is local
  and leaves saved bounds intact. An empty intersection has no editable
  interval; legitimate source-bounded saved footage remains inspectable.
  Every valid field or range edit becomes the last-valid
  draft for that sample. Invalid input stays in the fields for correction but
  keeps that immediately preceding valid interval visible and playable. Valid
  blur seeks use the effective interval, never an invalid raw field value.
  Legacy persisted bounds remain visible/playable without an edit window, but
  cannot be mutated or approved until validation metadata is available.
  A valid user-initiated slider release or input blur persists a changed
  interval through the versioned annotation endpoint without approval.
  Navigation waits for a valid pending user edit; a failed save leaves it
  available for correction. Approval uses the effective interval and the
  latest successful save's version. Initialization, selection and unchanged
  inputs do not write. Validation, version conflicts and approval errors must
  leave the current sign accessible for correction.
  Beginning any trim edit pauses current playback and it remains paused until
  explicit Play. On initial selection and a real sample change, seek the same
  source element to the resolved effective
  start once media is seekable and remain paused. Same-sample refreshes must not
  seek or reset inspection position.
- Approved repetitions stay selectable. Changing and saving an approved
  interval invalidates the prior decision and derived clip version before the
  new approval. A failed approval never advances the selection.
- Status actions use only existing states: mark reviewed, return to proposed,
  or exclude (`skipped`). They use persisted bounds/version and never save or
  discard a dirty local draft implicitly. They are unavailable while a trim
  save or serialized status mutation is pending. `invalid` and `skipped` remain
  terminal in this editor. Menu actions do not change the active sample.
- Playback controls coordinate through the single source player. Bounded
  selection playback waits for native seek settlement and uses the latest
  effective interval. A pause, scrub, trim, sample switch, loop change or
  unmount invalidates pending playback work; manual outside-interval inspection
  remains paused until an explicit Play action. Undo/Redo that reactivates an
  inactive annotation, or restores `reviewed`, revalidates source duration,
  trusted window when applicable, source bounds, overlap and rejected-attempt
  constraints. Metadata-only history and safe approval downgrades remain
  available without source duration.
- The segmented source overview is a proportional navigation/inspection aid,
  not an editing track. The range slider remains the only boundary control;
  chunk markers use each persisted absolute `mediaMs` timestamp (not a sum of
  timestamps), and UNKNOWN segments are inspectable without opening a negative
  editor.
- Bulk trim is collapsed until requested. Preview and apply are explicit,
  scoped to the exact preview snapshot, and stale conflicts require a fresh
  preview; approved inclusion requires explicit confirmation.
- **Export Approved Clips** processes current approvals for the open
  recording, then requests a video export using the existing jobs and
  manifest contract. Ordinary video export does not require landmarks.
- Export: approved + valid + `ready` asset for the **current** version only;
  pending/invalid/rejected/unprocessed never included; landmarks aligned to the
  approved interval; no clip regeneration during export.
- Automatic UNKNOWN remains proposed and is never auto-approved or included in
  ordinary approved-sign exports. Only eligible automatic UNKNOWN coverage may
  be reconciled; manual, approved and protected history is retained.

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
