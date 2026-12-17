# Decisions

Accepted: React/Vite/Bun, Go, SQLite, FFmpeg, on-demand Python/uv/MediaPipe; local-first;
configurable external storage; three parallel development subagents by default; one
processing worker by default; no fixed trimming.

## Administrative UX redesign (2026-12-17)

- Use a compact collapsible sidebar for Collect, Recordings, Vocabulary, Dataset
  (Explorer), and Exports, with Settings anchored at the bottom. Do not promote
  Review to primary navigation; preserve `#/review/<sessionId>` deep links and
  map generic `#/review` to the Recordings picker.
- Keep Explorer's backend category values and query contracts unchanged while
  presenting the positive category as “Signs” and negative category as
  “Unknown”. This is a label-only presentation mapping; it does not reclassify
  rejected samples or mutate annotations.
- Search on Recordings is explicitly scoped to the most recent page returned by
  its existing bounded sessions API until a supported server search/pagination
  contract exists. Do not imply it searches all historical sessions or
  fabricate review-coverage aggregates.
- Keep local physical storage paths and runtime diagnostics out of default
  tables. Reveal exact paths under an explicit details disclosure; never imply
  registered asset sizes equal whole-volume usage.

## Multi-vocabulary library and collection selection (2026-12-17)

- Keep immutable import provenance separate from a named vocabulary set and its
  immutable versions. A set version references exactly one existing import;
  no multi-import composition or custom sign reordering is introduced.
- Create additive set/version/selection/origin tables. One deterministic
  initial set/version is backfilled per pre-existing import so every saved
  vocabulary remains available in the library. The set ID is derived from the
  immutable import ID, never filename/content. Do not alter imported rows,
  settings, sessions, labels, assets or exports during migration. Do not create
  origin records for historical sessions: their import ID and `session_labels`
  remain authoritative. Their UI provenance is rendered from that import, not
  inferred from a mutable set name or configuration.
- Set versions are append-only snapshots of source import, selected source
  ordinals, default repetitions and optional per-sign repetition overrides.
  Repetition precedence is selection override, imported row override, then
  set-version default. Rename changes only set display metadata; archive blocks
  new starts/versions but never deletes or alters referenced records. Duplicate
  copies a selected version into a new set while reusing immutable import rows.
- New collection starts pin an explicit current set-version ID. The server
  atomically verifies the set/version is current and not archived, resolves
  participant/consent/storage as today, then snapshots the effective labels and
  repetitions into existing `session_labels` and writes a set-version origin.
  Existing start requests without a set-version ID retain the legacy
  `settings.activeConfig` behavior. Never mutate that legacy setting to switch
  the new Collect selector. A stale version or archived selection fails
  explicitly; the UI never silently changes the selected set.
- Preserve global `sign_id` identity semantics already used by sample
  correction, grouping and clip-name allocation. Matching IDs with matching
  labels across sets remain grouped as today; differing labels for an existing
  ID are surfaced as a validation error before a new set is accepted. Never
  infer identity from matching text or rewrite imported IDs. Set/version IDs
  never enter clip names or export identities.
- Keep import uploads one-file-per-existing-request and process a multi-file
  browser selection sequentially (bounded concurrency of one). Each valid file
  gets its own import and set/version; valid files can succeed when another
  file fails. Same-content reimports require an explicit reuse/new-set choice;
  same filenames with different content never overwrite. No permanent delete
  or unarchive operation is added.
- Persist the last selected set as a separate local preference; per-set configs
  persist in SQLite. Recording/Explorer/export filters use persisted session
  origins for new sessions and do not fabricate set membership for legacy
  sessions. Combined exports remain unfiltered unless the researcher explicitly
  scopes them by set; existing consent, review, current-asset and UNKNOWN rules
   remain unchanged.

## Vocabulary progressive-disclosure refactor (2026-12-17)

- Keep `#/vocabulary` as a library-only landing route; open editors at
  `#/vocabulary/<setId>` so browser refresh/back/forward preserve location.
  Do not auto-open the first set. Hide the shell's redundant Vocabulary context
  label on this route. The library has one “Vocabulary” h1; the editor has one
  set-name h1 and a Back to vocabulary link.
- Preserve selection semantics: the app persists a selected set ID locally,
  and collection start pins that set's current immutable version. There is no
  separately persisted historical-version selection or active-session edit
  guard. Do not suggest that editing a set mutates sessions already started.
- Keep the refactor frontend-only. Do not add schema/API operations: archive has
  no restore endpoint, and permanent deletion is unsupported. Disable archiving
  the locally selected collection set in this UI and direct the user to select
  another set first; archive still leaves session history intact.
- Use existing Radix-backed shared primitives and the established dark tokens.
  Use focused Sheets/dialogs for occasional management; if a shared DropdownMenu
  primitive is absent, implement one accessible in-tree rather than adding a
  dependency. Keep menu Escape dismissal/focus return and keyboard operation.
- Opening a management action from a library row must not navigate to the
  editor or strand the operator on a different route after the dialog closes.
- Keep imports queued independently from navigation: successful import updates
  the library and reports partial results without automatically opening the
  created set. Names remain editable before confirmation; display fallbacks
  never mutate persisted names or source filenames.
- The existing schema does not record whether a set name was auto-derived or
  explicitly entered. Therefore the readable-name fallback is necessarily a
  presentation heuristic for an exact equality between the persisted name and
  the source filename stem; it must preserve all non-matching explicit names
  and never write the fallback back to storage.

## Review interval initialization and trim saves (2026-12-17)

- Keep integer, half-open source intervals. A 1 ms difference between two
  recorded events is represented as recorded; no boundary tolerance or
  artificial offset is applied. Proposal generation must respect the same
  verified capture bounds as annotation validation.
- A valid intersection of stored positive bounds and a verified edit window
  initializes only the editor draft. The store keeps the original saved and
  automatic boundaries until an explicit approval or actual user trim.
- Slider release and numeric blur save changed valid user bounds through the
  existing optimistic revision API. Navigation and approval respect pending
  saves. Autosave neither approves nor starts rendering.
- Status actions are disabled while any save or serialized status write is
  pending, and the handler checks the same guard before issuing a mutation.
- Undo/Redo revalidates active boundary restores against current active
  intervals and rejected attempts, including bounds changes that leave the
  sample active; legacy unbounded repair history remains inspectable.
- Loop-on playback requires a valid resolved interval at every play entry
  point, including the browser's native controls.
- Export and explicit processing eligibility validate canonical source bounds,
  trusted windows, active overlap and rejected-attempt protection. Processing
  also requires active training and retention consent; it must not enqueue a
  clip for a row that export would reject on integrity or consent grounds.
- Active automatic UNKNOWN coverage is excluded from interval-overlap
  comparisons; manual negatives remain source-, overlap- and rejection-
  constrained. Undo appends exactly one new shared annotation revision.

## Recording pause and quality monitoring (2026-12-16)

- Preserve a single recorder/container across native pause, resume and
  recoverable backpressure. When that continuity cannot be assured, fail
  visibly instead of concatenating independent WebM documents. Keep the
  capture-clock/source-duration mismatch guard and human approval requirement.
- Keep camera quality monitoring enabled, but move its local model inference off
  the recording main thread. Limit work to one in-flight frame and surface
  unavailable monitoring honestly; never fabricate a healthy measurement.
- The identified historical two-document source remains unchanged. A plausible
  near-contiguous timestamp mapping is not proof of an exact join or absence of
  gaps; any recovery requires a separately approved, versioned derived asset,
  verified provenance and human review.

## Review editor Loop behavior (2026-12-16)

- Loop applies to the selected interval for both **Play Selection** and ordinary
  **Play**. Ordinary Play remains unrestricted source inspection when Loop is
  off. With Loop enabled it resumes inside the selected interval, returns to its
  start when outside, and repeats at its end. Disabling Loop restores source
  scope for ordinary Play; Play Selection completes one pass and pauses.
- Manual scrubbing outside the selected interval pauses without changing the
  selection or Loop preference. Playback resumes only after an explicit Play
  action. Keep one native source element and the existing interval controls.
- One resolved effective interval feeds preview, overview, range and duration.
  Invalid raw input remains available for correction but cannot hide or replace
  the last valid/persisted interval. Rendering/playback eligibility remains
  separate from mutation eligibility for legacy annotations.
- Initial selection and actual sample changes seek the single source element to
  the resolved interval start after media is seekable, then remain paused.
  Same-sample refreshes preserve the current inspection position; stale requests
  cannot seek after rapid selection changes.
- A valid edit through either millisecond field or the range slider becomes the
  sample's last-valid draft; subsequent invalid raw input remains visible but
  cannot replace that immediately preceding valid interval.
- Blurring either field seeks to the corresponding effective interval boundary,
  not an invalid raw value still awaiting correction.
- Undo/Redo reactivation from an inactive state is a new activation and must
  revalidate source duration, trusted window where applicable, source bounds,
  active overlap and rejected-attempt constraints, including for manual
  negatives. Metadata-only history and unchanged-bound approval downgrades
  remain available without source duration.
- Beginning a trim edit pauses either bounded playback or ordinary native source
  playback; only an explicit Play action resumes it.
- Undo/Redo may restore approval only after rerunning current source-duration,
  trusted-window, overlap and rejected-attempt checks. If source duration is
  unavailable, approval-restoring history fails closed; metadata-only history
  and approval downgrades remain usable.
- If both persisted attempt and verified capture bounds are present but
  malformed or disjoint, their contradiction yields no trusted edit window.
  Falling back to the broader capture range would violate conservative
  intersection and is forbidden.
- Turning Loop off during a pending normal-loop restart cancels the return seek
  at the selected end; the next ordinary Play may inspect the source
  unrestricted.

## Human-readable generated clip filenames (2026-12-15)

- Use `PARTICIPANT_LABEL.mp4` for the first distinct sample and persistent
  `(1)`, `(2)`, … suffixes for subsequent samples under the same participant
  and canonical vocabulary identity. Prefer the canonical English label, else
  preserve the human-readable Nepali label; do not append internal vocabulary
  IDs, repetition values, sample IDs, session IDs, or annotation versions.
- Persist allocation per distinct sample and label identity in SQLite. Never
  reclaim a sequence after rejection/removal from an export. A sample reuses
  its allocation across annotation revisions; a corrected label acquires an
  allocation for the corrected vocabulary identity while retaining the prior
  allocation/history.
- Keep coexisting physical versions under separate internal sample/version
  directories with the same readable basename. New assets use explicit
  `media_assets.sample_version`; legacy `-vN` registrations remain readable
  through fallback matching. Do not rename historical files or rewrite
  completed exports.
- Keep the existing export folder structure and put the allocated basename
  directly into video/landmark paths. Manifests/checksums bind the actual
  exported bytes and paths; export remains copy/verify-only, never a clip render.
- Filename allocation and publication are separate from approval and video
  generation. Approval/edit behavior is unchanged; physical generation remains
  explicit and version-gated.

## Recording-level playback freeze investigation (2026-12-15)

- Do not add an FFmpeg-normalized review proxy based on the current evidence.
  The temporary remux removes the measured browser stall, but the affected
  historical source has a 25.759 s registered duration while its segmented
  capture/event clock spans 61.781 s; the remux maps five timestamp resets onto
  cumulative output timestamps and lasts 61.795 s. This changes the global
  source-time mapping used by annotations and derived assets.
- Keep review on the immutable source endpoint and keep processing/export on
  immutable source timestamps. The existing playback contract forbids FFmpeg
  in review; changing it requires an explicit canonical timeline mapping and
  integrity/consent/resource design, not just a playback workaround.
- Preserve the historical source unchanged and do not silently present the
  remux as equivalent source time. The recording predates the current
  pause/resume container behavior and capture-vs-media mismatch guard. New
  recordings use those fixes; the guard rejects large capture-duration
  discrepancies instead of marking the source completed.

## NSL03 playback freeze investigation (2026-12-15)

- Do not add a permanent remux or H.264 playback copy based on this investigation.
  The 42.086 s single-WebM source decodes with strictly increasing millisecond
  timestamps and changing frames in the reported regions; neither original,
  indexed stream-copy remux, nor timestamp-aligned H.264 reproduced the reported
  visible freeze in the tested headless Chromium runs.
- Retain the immutable WebM as the review and export source. The remux preserves
  packet payloads and frame PTS/DTS but changes container/duration metadata; the
  H.264 MP4 preserves all 1,191 frame timestamps but is lossy, ~35% larger, and
  costs measurable CPU/memory to generate. H.264 showed shorter seeks in the
  controlled runs, but that is not evidence of fixing the reported freeze and
  does not justify another persistent identifiable asset.
- The field symptom remains unresolved, not disproven: only headless Chromium
  was tested and no user screen recording or physical-browser/device reproduction
  was available. Reopen diagnosis with the actual screen recording and browser/
  device/playback context; do not claim the issue is fixed or absent.

## Agent and skill library (2026-12-11)

- Install upstream skills project-locally under `.opencode/skills`, pinned to a
  recorded commit, with no plugins, MCP servers, global packages or upstream
  install scripts. Keep license texts and a central provenance document. Remove
  harness-specific `allowed-tools` declarations from imported skills so they
  cannot grant tool access outside the project's agent permissions.
- Keep the existing agent ids (`architect`, `backend`, `frontend`, `vision`,
  `reviewer`) so the existing model assignments and provider configuration stay
  unchanged. Map the requested `nsl-architect`/`nsl-backend`/`nsl-frontend`/
  `nsl-vision`/`nsl-integrity-reviewer` role names to those ids in
  `docs/SKILL-ROUTING.md` instead of creating duplicate alias agents.
- Make the six `nsl-*` skills authoritative for NSL contracts. Retain the
  existing generic technique skills as supporting references rather than
  deleting them or creating a second competing contract.
- Reuse Playwright's official plan → generate → heal workflow as roles inside
  `nsl-qa`; the pinned upstream revision has no separate planner/generator/healer
  agent files worth duplicating.
- Adapt the Vercel React guide to this React 19 + Vite SPA: remove Next.js, RSC,
  server and SSR-hydration rules, rewrite Next-specific examples, and add no
  dependency. Do not introduce Next.js or npm.
- Adapt Trail of Bits `differential-review` to the read-only reviewer: no file
  report, no shell, no research data, supplied evidence only. Keep
  `property-based-testing` but do not add a property-test dependency without
  approval.
- Keep the reviewer read-only (edit/shell/browser/subagent denied). QA and
  implementation agents may never weaken assertions, delete coverage or add
  skips/retries/timeouts to obtain a pass.
- Record the pre-existing privacy gaps in the privacy skill rather than
  presenting them as solved: unused `scope_sharing`, caller-overridable export
  consent, no retention purge, ungated source/clip streams and a narrow
  name-leak scan need a separate implementation decision.

## Review navigation, progress and camera gating (2026-12-11)

- `#/review` without an id is a session queue, not an empty editor; direct deep
  links stay unchanged and a stale `reviewSessionId` cannot reopen an old
  session. Progress is split into positive signs and negative samples from all
  samples; rejected/skipped rows leave both denominators and automatic negatives
  never touch positive coverage.
- Start in the camera check gates only hard prerequisites (stream, reopen,
  writable storage). Framing/tracking remain advisory and are debounced over 3 s
  so detector noise cannot flicker the button; one-handed signs are valid.
- “Use proposal” commits through the serialized versioned PATCH immediately,
  no-ops on identical bounds, participates in undo/redo and keeps a typed note
  draft on success/failure.

## Professional review timeline

- A gesture draft lives separately from the inspector's form draft. Moving
  pointers previews footage and geometry; only a changed final interval uses
  the versioned write. Automatic coverage previews identify coverage by
  algorithm and edit provenance, never just by a label of UNKNOWN.
- Rejected attempts run from the strictly preceding capture boundary to the
  rejection event, in source time. Adjoining either endpoint is legal; crossing
  it in a trim is not. History bars do not capture interactions.
- The edit is an annotation on a fixed source axis. Ripple, slip, slide,
  composition and generating clips during review do not fit this workflow.
  Splitting/merging samples needs a separate provenance and review contract;
  hover skimming is deferred pending decoder measurements on real workstations.

## Minimum Review Editor and video export

- The primary editor is a sign-repetition list, one native source player, and
  one draft interval. Browser controls own ordinary playback; **Play Selection**
  adds a one-shot stop at the draft end. Do not add a custom loop or alternate
  source time domain.
- Save the interval with the existing optimistic mutation, then approve the
  saved version. Keep the sample selected if either call fails. The server
  remains authoritative for attempt windows, overlap, and invalidation of an
  old approval or asset.
- **Export Approved Clips** requests existing current-version processing and a
  session-scoped videos-only export. Keep consent, manifest validation, and
  optional landmark workflows. This UI uses reviewed samples from that session
  and excludes negatives. General-export consent filters remain caller-overridable
  and are not re-checked at publish; document this as a known limitation rather
  than an invariant. No source or annotation migration is needed.

## Essential review workflow enhancements

- Preserve the one-player, one-interval Review Editor as the foundation. Add
  status actions using the existing sample states, concise playback controls,
  a read/navigate-only source overview, and a collapsed entry point for the
  existing bulk-trim operation. Do not restore annotation tracks or generate
  clips during editing.
- A positive's editable window resolves conservatively from valid persisted
  attempt bounds intersected with verified capture bounds, then verified
  capture bounds, then a verified automatic proposal for legacy rows. Never
  union or broaden; no trustworthy window means no boundary edit or approval.
  Manual negatives remain source-, overlap- and rejected-attempt constrained,
  not label-window constrained. Reset must not silently clamp the proposal.
- Keep active label intervals half-open, non-overlapping and bounded; reconcile
  only eligible automatic UNKNOWN coverage within the same transaction and
  preserve manually edited, approved and rejected history.
- Keep playback coordination on the single native video element. A timeline
  overview is display/navigation only; the existing range slider remains the
  sole boundary gesture. Bulk trim remains absolute to automatic proposal
  bounds, hidden until opened, preview-scoped and version-checked before one
  atomic apply. The preview binds exact scope versions, targets and eligibility
  policy with an authenticated server token; stale or newly invalid candidates
  abort without partial writes. No unbound apply mode.
- The status menu exposes only existing `reviewed`, `proposed` and `skipped`
  actions. It does not mutate unsaved bounds; invalid/skipped rows remain
  terminal. State-only approval uses the same trusted-window and overlap guard
  as boundary edits. Ordinary exports exclude reviewed intervals that fail
  boundary integrity checks.

## Historical review playback time and scope

- Native seeking, timeline position and annotation endpoints use absolute
  source time. The playback clock derives elapsed time and duration from the
  active preview scope; an outside-scope seek is source inspection.
- For edited playback, the active gesture draft overrides the latest persisted
  interval through the save. Original proposal and Full source keep their own
  established scope. A seek never writes annotation boundaries.
- A preview update is not a decoded-frame confirmation. Verify native
  settlement and presented frame timestamps separately. Browser interval
  timing is bounded by native media and frame scheduling precision.
- A trim gesture belongs to the sample it started on. Explicit navigation
  supersedes a canceled/failed restoration. Active playback follows a changed
  scope immediately (loop return or stop at the new end), including while a
  native seek is outstanding. A target left outside a new scope clears pending
  playback intent when playback is paused.
- A timed-out seek preserves its target for an explicit retry. An outside
  inspection retries the effective interval start in one Play; an in-scope
  failure retries its exact target. Native clock settlement uses a documented
  100 ms × rate tolerance for the issued target; it is not frame-accuracy.
  Mode-switch verification uses decoded frames, not optimistic `currentTime`.
- Field playback traces are opt-in and local. Time values and operation
  counters are sufficient for diagnosis; participant metadata, recording
  identity, source URLs and image data do not belong in a trace. Compare
  native-only playback against the editor before changing the controller or
  transport.

## Review Editor sample sidebar (2026-12-11)

- Keep native selects and put the category in the option text. Replace the
  select-all button with a tri-state checkbox; group checkboxes sit beside the
  accordion trigger so selecting a group never expands it.
- Encode coverage as focusable icon-and-number statistics with tooltips and
  visually hidden text, not colour or prose. Repetition rows use two lines and
  omit the repeated English label; the sign ID appears once per group.

## Review Editor sidebars (2026-12-11)

- Keep the native select keyboard model and put each filter category in the
  option text. Bulk selection survives filtering, with the hidden count shown.
- Use a single inline inspector disclosure at a time, with the context and
  tools independently scrollable. Keep the annotation draft at editor scope
  so opening or closing a disclosure does not remount the editor or player.
- Use the same build identity for explicit and incremental builds. Artifacts
  record their checkout revision so `bun run start` also refreshes a component
  after a branch or commit change.

## Independent QA (2026-12-11)

- Use a separate QA branch and committed application baseline while the
  implementation worktree is active. Resolve agents in that QA location before
  delegation; the OpenAI parent performed the work directly because the resolved
  subagents all selected another provider.
- Keep browser, API and accelerated workload fixtures synthetic and ephemeral.
  Use the normal production-mode binary with a new database, new volume and an
  OS-assigned loopback port. Keep generated evidence in ignored local artifacts.
- Keep baseline defect characterizations distinct from desired-behavior
  assertions. Report both independently of the existing regression gate and
  researcher acceptance.

## Phase 0 (2026-12-07)

- Toolchain: OpenCode 2.4.4, Bun 1.3.14, uv 0.11.14, Python 3.11.9, SQLite 3.54.0.
  Go and FFmpeg were **not installed**; installed project-locally under `.tools/`
  (Go 1.27.4 from go.dev with official SHA-256 verification; FFmpeg 9.1 static build).
  No sudo, no system directories; `.tools/` is gitignored. `doctor` reports both.
- Codec: WebM VP9 preferred, VP8 fallback, no audio; MP4 path feature-detected and
  documented as unverified. Container is validated with ffprobe after finalization.
- Time: MediaRecorder fragments have no exposed PTS; we store client monotonic chunk
  times plus server receive times, fit them to the decoded container timeline, and
  surface the residual. Next events are weak anchors only.
- Durability: chunk acknowledged only after temp write, fsync, atomic rename, dir
  fsync and short DB transaction. Idempotent by `(seq, sha256)`.
- SQLite via pure-Go `modernc.org/sqlite` (no cgo); XLSX via `excelize`.
- Worker: one-shot JSON stdio, protocol v1, writes artifacts atomically, never DB.
- Export defaults: reviewed samples only, active training + retention consent required;
  exclusions recorded with reasons.

Provisional: 720p/30fps/2.5 Mbps profile, 1 s timeslice, 8 MiB chunk cap, 2 GiB low-space
threshold. Validate with real recordings before finalizing.

Open: clock calibration accuracy on target hardware, exact ffprobe fit method eval,
Safari capture support, retention policy wording, target-device 30/60-minute benchmark.

## Phase 1–4 implementation decisions (2026-12-07)

- Ingest tokens are `HMAC-SHA256(server secret, sessionId)` with the secret stored at
  `<data>/.ingest_secret` (0600). This survives restarts without storing raw tokens.
- The web client must send `X-NSL-Ingest`; this was missing in the first UI pass and
  was caught only by a live browser + server check. Keep an integration check for
  header-bearing requests, not just unit tests.
- `dev` builds a binary and runs it directly instead of `go run`, because signalling
  the wrapper orphaned the server child.
- Vision extraction is deferred only when the worker *and* all three `.task` models
  exist; otherwise proposals fall back to low-confidence anchor-only windows.
- Review clips are generated on demand through the job queue and invalidated when a
  reviewer changes a boundary.
- Exports keep samples in `reviewed` (not `exported`) so datasets can be rebuilt;
  export items and manifest hashes record what was produced.

## UI/UX redesign (2026-12-07)

- Two experiences: an administrator shell (Dashboard, Vocabulary, Sessions, Review,
  Exports, Settings) and a volunteer camera flow reachable only through
  `#/volunteer/<sessionId>`; volunteers never see admin navigation.
- Presentation events are part of the contract now (`label_shown`,
  `label_dismissed`, `repetition_done`); `next` keeps creating samples. The
  repetition flow is Next-only: no repeat/skip buttons for volunteers.
- Session creation accepts `selectedOrdinals` so a session can be a subset of the
  imported vocabulary; default repetitions changed from 3 to 2.
- Live quality monitoring uses `@mediapipe/tasks-vision` with models served from
  `apps/web/public/models/` (fetched by `scripts/fetch-web-models.ts`, gitignored).
  When models or the module are missing the UI says checks are unavailable instead
  of showing healthy readings.
- Camera permission denial, framing warnings and tracking loss are the only quality
  outputs; they never stop or corrupt recording.
- The presentation overlay is a sibling of the `<video>` element, so the MediaRecorder
  stream is never remounted during label transitions.

## Workflow simplification (2026-12-07)

- Installed upstream skills at project level with provenance records
  (`.opencode/skills/*/SOURCES.md`): `frontend-design` (anthropics/skills @ c82f95bc9d46,
  Apache-2.0) and `web-design-guidelines` v1.1.0 (vercel-labs/agent-skills @
  5a37a6329fba, MIT; bundled guidelines verified against the pinned SHA-256).
  Project skills `nsl-collection-ux` and `nsl-ui-review` encode this repository's
  permanent design rules. All four are discoverable by the installed OpenCode
  without a restart.
- Participant IDs are sequential `NSL01`, `NSL02`, … `NSL100`, allocated by the
  backend with a `GLOB 'NSL[0-9]*'` max query inside an IMMEDIATE transaction.
  IDs are reserved durably before display and never recycled; numbering gaps from
  abandoned reservations are accepted by policy. The participant ID doubles as the
  external consent form reference; no separate external identifier exists.
- The Collect form reserves the ID idempotently by `clientRequestId`; session
  creation reuses an existing reservation for the same request id, so retries and
  double clicks cannot create duplicate participants or sessions.
- External consent remains out of app: the operator confirms on the Start action
  that the external form is signed (and optionally publication). The server stores
  that attestation as a consent record with `revoke_reason='operator attestation at
  session start'` and document reference = participant code, only when no active
  consent exists. Existing consent rows are never modified or upgraded silently.
- Active collection configuration (import, selected ordinals, per-label repetition
  overrides) persists in settings and is snapshotted into each session; later
  config changes never mutate existing sessions.
- Data freshness uses the SSE stream (session/participants/config/job/sample
  events) plus mount refreshes; routine Refresh buttons were removed, keeping
  retry/check actions that correspond to real failures.
- Privacy: participant names exist only in the local database and are excluded
  from manifests, CSV/XLSX/JSON exports and file names; a regression test asserts
  the name never appears in any export artifact. Footage remains identifiable;
  IDs are pseudonymous, not anonymous.

## Physical-test findings (2026-12-08)

- MediaRecorder WebM has no container duration; ffprobe `format.duration` is empty.
  Probe now falls back to the last packet PTS+duration (66.023 s verified on NSL01).
  A "failed" state from a missing duration is a false negative: the footage decoded.
- Displayed duration is media-derived (`media_assets.duration_ms`) and never
  `ended-start` when media duration exists; that wall-clock span included 13 h of
  idle time before a delayed finalize (NSL01's "13:02:49").
- Worker paths must be absolute: the worker runs with cwd = script dir, so relative
  Python paths fail to fork. NSL01's features were extracted after this fix.
- Brief hand loss, one-handed signs and control reaching are normal during NSL
  recording; recording-time quality warnings are limited to sustained tracking loss.
- Repetition guidance is explicit: "पहिलो पटक संकेत गर्नुहोस्" (first time) then
  "फेरि उही संकेत गर्नुहोस्" (repeat the same sign), with a prominent n/total counter.
  The ambiguous "Relax" overlay was removed; rest guidance lives in the intro.

## Collect-page consent simplification (2026-12-08)

The Collect form no longer shows consent/publication checkboxes. Formal consent and
publication permission live only on the external form linked to the generated NSLxx
ID. Starting a session records the operator attestation for training+retention with
`scopeSharing=false`; publication eligibility is never inferred in the app and must
be established separately before any public dataset export. Historical consent rows
are untouched. This keeps the flow name → ID → Start with no in-app consent form.

## Dataset reconciliation (2026-12-08, P0 closure)

- EnqueueJob now requeues failed/cancelled jobs on conflict; version-aware clip keys
  no longer prevent retrying a failed generation for the same annotation version.
- RepairBoundaries reconciles every sample against authoritative timeline events:
  it excludes (state invalid + documented note) records without anchors, legacy
  negative candidates without anchors, intervals past the captured media, and
  empty/inverted intervals. It never deletes original footage and leaves manual
  annotations untouched.
- NSL02's later timeline (up to 57.0 s) exceeds its 25.76 s capture; those 8 records
  are excluded as unrecoverable, not fabricated. Valid samples: 23/23 verified.

## Pause/resume capture integrity (2026-12-09)

NSL02 explained: 63 chunks with a client capture clock of 61.78 s but a decoded
container of 25.76 s. Pause/resume restarted MediaRecorder for every segment;
concatenated WebM fragments reset per-segment timestamps, so the container duration
collapses to the last segment while events (correctly) follow the active capture
clock. Fix: the engine now uses MediaRecorder.pause()/resume() when available,
keeping one container; the segment fallback remains only for recorders without it.
Safety net: probe compares decoded duration to the last chunk's capture clock and
fails the session with an explicit "capture mismatch" reason if the media is more
than 2 s shorter, so incomplete footage can never look like a completed session.
# Dataset Explorer

- Use virtual, metadata-backed organization rather than changing physical
  storage paths. Registered assets and configured volumes remain authoritative;
  browsing must not enqueue clip generation.
- Registered asset sizes are not total disk usage: chunks, caches, export
  directories and unregistered historical files are separate. Do not silently
  clean up or present that subtotal as a physical disk-usage measurement.
# Acceptance integration: export and recording safety

- Validate copied video and landmark bytes against their registered size and
  checksum. A disagreement fails the export rather than producing a self-consistent
  manifest for untrusted footage.
- An interrupted export restarts from scratch in its own `.pending-<export-id>`
  directory. Never remove an existing published export directory as recovery.
- The server owns the single SQLite job runner through an OS file lock. Recording
  transitions and background admission share a store lock; recording cancels
  admitted work and does not wait for subprocess cleanup.
