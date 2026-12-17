# Project state

## Vocabulary progressive-disclosure refactor (2026-12-17)

- Started from the local vocabulary-set implementation at `5ea3ae9`; the
  separate pre-existing `opencode.jsonc` edit is protected and must remain
  untouched/unstaged.
- User authorized existing configured role agents after provider disclosure.
  `opencode debug agents` reports the configured implementation agents use
  `opencode-go/deepseek-v4.1-flash`; no model configuration will be changed.
- Scope is `apps/web` and synthetic UI tests only. Do not change API/storage
  contracts, database schema, Collect/recording engine, Review Editor or
  playback implementation.
- Initial audit found `VocabularyScreen` currently auto-opens the first set
  and stores library, detail/editor, import queue and all management-dialog
  state together; route parsing currently accepts only top-level hash routes.
  Existing domain views live in `apps/web/src/vocabulary/views.tsx`.
- Read-only preservation audit confirmed the API client/queue already support
  one immutable import per set version, CSV/XLSX, sequential multi-file
  processing, preview validation, explicit same-content choice, partial
  success, and mutation request IDs. Existing editor helpers enforce 1–20
  repetitions, imported-row/default/selection precedence, version snapshots,
  and optimistic current-version checks.
- Routing change needed: add `#/vocabulary/<setId>` in `App.tsx` and pass route
  identity into the screen; `#/vocabulary` stays library-only. Remove the
  auto-open effect. Import success may update the list but must not implicitly
  navigate into an editor. Hide shell `header-context` on Vocabulary. The
  library route has one `<h1>Vocabulary</h1>`; the editor route has one `<h1>`
  using the set name and a Back to vocabulary link.
- Persisted “in use” state is `AppProvider.selectedSetId` in local storage;
  session start pins that set's current version. No persisted historical
  collection-version selection exists. Archive API does not reject an active
  local selection; UI will prevent archiving the currently selected set and
  ask the operator to choose another first. No active-session editing guard,
  restore endpoint, or permanent deletion exists; retain those limitations and
  existing historic access rather than imply unsupported operations.
- Locked component boundary: frontend owns `App.tsx`, `VocabularyScreen.tsx`,
  `screens/VocabularyScreen.test.tsx`, `app-render.test.tsx`, presentation
  components under `apps/web/src/vocabulary/` except the import dialog, and
  Vocabulary-specific styling in `styles.css`. General owns shared
  `components/ui/dialog.tsx` + tests, `vocabulary/ImportDialog.tsx` + tests,
  staged import queue behavior + tests, and the synthetic
  `scripts/qa/multi-vocabulary.browser.spec.ts` regression updates. The shared
  Dialog exports are `Dialog`, `DialogTrigger`, `DialogClose`, `DialogContent`,
  `DialogTitle`, `DialogDescription`; content uses new `ui-modal*` CSS classes
  to avoid changing existing AlertDialog consumers. Frontend will consume the
  import dialog's controlled props and render its own CSS.
- Component acceptance: hash-backed `#/vocabulary` and `#/vocabulary/<id>`;
  explicit library row navigation; no auto-open; one heading; contextual
  keyboard-operable set menu; dialog-contained import/rename/duplicate/update/
  history/details flows; current-selection indicator distinct from viewed
  route; immutable version save/discard with dirty guard; 1512, 1280, 1024 and
  480px isolated browser checks. Existing API, SQLite/schema and capture/review
  paths remain untouched.
- Independent review caught and drove fixes for an obsolete display-name
  assertion, incomplete library action coverage, route changes caused by
  library-hosted dialogs, outside-click menu focus stealing, raw notification
  names, unstyled native upload control, and Archive focus restoration.
  Library management dialogs now leave the hash/history unchanged; row menu
  outside-pointer dismissal no longer restores focus to the old trigger; both
  generic and Archive dialogs restore focus; upload retains a keyboard-accessible
  native input behind a visible Browse files control. Browser coverage verifies
  library and editor actions, success/failure/cancel, hash/history invariance,
  keyboard/focus behavior, dirty browser-back/forward/sidebar guards, import
  template/partial results, and collection activation.
- Final coordinator verification: `bun run test` passed contracts (69 paths,
  55 schemas, 55 refs), TypeScript, full Go tests/vet, and 602 web tests /
  3,822 assertions. `bun run build` passed with the existing
  `recording/browser.ts` static/dynamic import warning. Fresh served
  `multi-vocabulary.browser.spec.ts` passed 11/11; screenshots at
  1512×982, 1280×800, 1024×768 and 480×844 are in ignored
  `dev-artifacts/qa/screenshots/`. Visually inspected current library/editor and
  import-dialog screenshots; synthetic metrics report no overflow or clipped
  controls. Final independent read-only re-review found no confirmed defects;
  `git diff --cached --check` passed and the staged diff contained only task
  UI/tests/docs files. Committed locally as `a8abe7c`
  (`feat: simplify vocabulary management workflows`). The protected,
  pre-existing `opencode.jsonc` edit remains unstaged and untouched.

## Multi-vocabulary library and session-level set selection (2026-12-17)

- Architecture and compatibility decisions are locked in `docs/DECISIONS.md`:
  named sets are distinct from immutable imports; each immutable version uses
  exactly one import; selection ordinals/repetition values are versioned;
  archive preserves history; historical sessions receive no fabricated set
  origin; new starts pin the current set-version; global sign-ID semantics stay
  unchanged and conflicting labels are surfaced.
- Migration 10 deterministically backfills one set/version per legacy import
  without mutating historical rows or creating session origins. Backend APIs
  support set lifecycle/configuration, atomic version-pinned collection start,
  legacy provenance, participant history, and opt-in session/Explorer/export
  filtering. Set/version IDs are omitted from clip identities and manifests.
- Independent review findings around transaction-held database reads,
  consent-read failures, duplicate-from-old-version identity conflicts,
  canonical Unicode identities, and request validation were addressed with
  regression tests. Coordinator verified the test-first Unicode-length cases
  (they failed before codepoint validation and pass afterward).
- Vocabulary supports searchable sets, immutable edits/versions, CSV/XLSX
  multi-file imports with sequential processing, explicit duplicate-content
  choices, partial success and actionable validation. Collect selects and
  persists a local set preference without mutating legacy `activeConfig`;
  sessions retain snapshots. Recordings, Explorer and Exports expose optional
  explicit-origin set scopes; combined exports remain the default.
- Synthetic acceptance coverage uses isolated temporary SQLite/storage and
  loopback only. QA reports 10/10 API tests, 10/10 launcher-mode browser tests
  through `QA_USE_START=1`, and 2/2 desktop/narrow screenshot checks. A narrow
  Vocabulary action-clipping issue was found by screenshot inspection, fixed,
  and guarded by a failing-then-passing viewport assertion. No physical
  participant/camera acceptance is claimed.
- Coordinator verified `bun run test`: contracts (69 paths/55 schemas/55 refs),
  TypeScript, full Go tests, vet, and 568 web tests / 3,561 assertions pass.
  Focused Go race tests pass. Fresh `bun run build` succeeds with the existing
  Vite warning about `recording/browser.ts` being imported statically and
  dynamically. `bun run qa:recovery` passes 13/13 tests / 78 assertions.
- First full direct browser run found 10 failures in existing capture tests
  because their shared synthetic fixture created a legacy import but no named
  set, leaving Start disabled under the new Collect contract. The fixture now
  creates a synthetic set and the capture helper waits for/selects it. All 10
  affected capture/recovery tests pass in a focused rerun. Fresh full
  `bun run qa:browser` and `bun run qa:browser:served` each pass 89/89,
  including Review playback, capture/recovery and multi-vocabulary acceptance.
- Final local status before checkpoint: `bun run test`, `bun run build`,
  `bun run qa:recovery`, direct browser acceptance, and launcher-served browser
  acceptance all pass. The only build note is the pre-existing Vite static/
  dynamic import warning for `recording/browser.ts`. No playback tests or
  assertions were changed. Commit feature files and this state update only;
  preserve the unrelated `opencode.jsonc` edit unstaged and do not push.

## Administrative UX redesign (2026-12-17)

- Current checkout: local `main`, with three committed redesign milestones
  (`f884baa`, `c2fdd9c`, `0de7ba8`) and the verified polish checkpoint
  (`33c4d28`). Branch is ahead of `origin/main`; nothing is pushed. The
  unrelated `opencode.jsonc` working-tree change is protected and unstaged.
  Recent playback
  reliability/editor work is committed (`23a2e9b`, `26877c8`, `446333e`) and
  protected from this visual redesign.
- `localhost:8787` was not listening. A later Vite-only visual check was
  mistakenly allowed to use the configured API base and returned live stored
  rows. No controls were activated and no writes, recordings, annotations,
  exports or research database contents were changed; stop visual/API browsing
  until the QA harness has demonstrably isolated synthetic storage. The browser
  tab and coordinator-started Vite process were closed. Do not repeat or include
  those row details. No valid baseline screenshot exists.
- `opencode debug agents` resolves every requested implementation/review agent
  to `opencode-go/deepseek-v4.1-flash`, not OpenAI. Per request not to silently
  substitute providers, no subagents were dispatched; coordinator is proceeding
  directly without changing model config.
- Initial inventory: hash routes cover Collect, Vocabulary, Recordings, Review
  editor, Explorer, Exports, Settings and separate Volunteer. Admin routes
  already use lazy loading. Shared UI primitives are under
  `apps/web/src/components/ui/`; `lucide-react` was already an existing
  dependency.
- Shell milestone committed as `f884baa` (`feat(web): add compact admin sidebar shell`):
  replacing the horizontal admin nav with a
  collapsible local-preference sidebar, keeping historical `#/review` useful by
  mapping the generic route to Recordings, retaining direct session review URLs,
  adding keyboard/Escape/scrim drawer dismissal and accessible names, and
  consolidating palette tokens. No backend/API or playback code changed.
- Recordings implementation in progress: replaced the permanent empty active
  notice, added clear recent-search scope and status filter, surfaced New
  recording, moved raw failure text into disclosure, and made empty messaging
  actionable. The live session endpoint is limited; search truthfully says
  “recent recordings”. No fabricated review progress.
- Second screen pass: Exports, Vocabulary and Settings now have clear page
  headings; build diagnostics are collapsed while actionable build mismatch
  remains visible. Dataset is the Explorer label, uses live debounced search
  rather than a submission button, hides per-row paths (still available in its
  inspector), and labels existing positive/negative categories Signs/Unknown
  without changing category values or classification logic.
- Verification: `bun run typecheck` passed; `bun test
  apps/web/src/app-render.test.tsx` passed (13 tests/47 assertions);
  `bun run build` passed before the later Recordings changes (existing Vite
  chunking warning). The build emitted
  entry JS 294.33 kB / 91.38 kB gzip, Review 91.82 / 29.01, Explorer 25.97 /
  8.01, CSS 54.39 / 10.53; these are current sizes only, no verified baseline
  comparison. Screenshot opened real stored rows due to API config; no visual
  acceptance claimed. After the Recordings change, initial focused tests found
  a stale empty-state assertion; it was updated to assert the new actionable
  semantics. Fresh `bun test apps/web/src` then passed 510 tests / 3223
  assertions, and `bun run typecheck` passed. Exact next action: fresh
  production build and diff review. Screens still need responsive visual and
  workflow acceptance; the full redesign is not complete. Browser acceptance
  remains blocked until isolated QA.
  No subagent because all
  configured role agents resolve to opencode-go rather than the requested
  OpenAI provider.
- Synthetic browser acceptance: full direct `bun run qa:browser` on the final
  UI completed 69/69 against fresh synthetic database/storage and loopback
  fixtures. It covered review playback/editor, recording/recovery, changed
  route semantics, responsive layout, and the new mobile sidebar interaction.
  A focused rerun after the final CSS/settings changes passed 5/5.
- Inspected synthetic screenshots for Recordings, Dataset, Exports, Vocabulary,
  Settings, Collect, Review, camera preparation and volunteer presentation/
  recording. No physical participant/camera acceptance is claimed.
- Inspected synthetic Dataset, Vocabulary, Exports and Settings screenshots
  from the current browser capture. Found Dataset category tabs were stretching
  full-width after the shared nav style change, and Settings exposed the local
  absolute storage root in the main table. Fixed the tab sizing and moved the
  path into explicit Details with a Copy path action.
- This verified source follow-up replaces the shell's text glyphs with
  existing Lucide icons and adds safe localStorage fallback plus a mobile
  collapse/Escape/scrim acceptance case. Fresh `bun run typecheck`,
  `bun test apps/web/src` (510/510, 3225 assertions), and `git diff --check`
  pass. The Settings storage-path disclosure/copy action and test, tighter
  Dataset category tabs, and sentence-case field/table headings are included
  in a fresh production build and the focused 5/5 browser rerun. The viewport
  gate expands the storage path at each size to check horizontal overflow.
- Also inspected synthetic Collect, Review, camera-check and volunteer
  presentation/recording captures. Review/media editor and volunteer recording
  code remain unchanged. Visual capture showed Collect's 620px form was left
  aligned in a wide workspace; centered it to match the specified focused form.
- Final `bun run test` passed contracts (63 paths/47 schemas/47 refs), TypeScript,
  all Go tests, vet, and 510 frontend tests / 3225 assertions. `bun run
  qa:recovery` passed 13/13 / 78 assertions. Production build passed with the
  existing Vite warning that `recording/browser.ts` is both statically and
  dynamically imported. The full direct browser suite passed 69/69.
- Full `bun run qa:browser:served` completed 67/69. Two protected Review timing
  assertions failed: the empty-intersection test observed no `playing` rVFC
  frames during its sample window, and the loop-precision test observed a
  34.4 ms native seeked-clock error against an 8 ms tolerance. No assertions,
  playback implementation or timeouts were weakened/changed. The other 67
  served tests passed. Record these as unresolved timing-gate failures, not
  product acceptance.
- Visual scope is still a partial redesign, not the full requested overhaul:
  advanced Dataset filter/group/inspector redesign, context menus and review
  progress, Vocabulary/Exports/Settings workflow restructuring, additional
  Collect refinement, accessibility sweep and final before/after comparison
  remain. See next phase in this document after checkpoint.

## Review interval initialization, playback and trim persistence (2026-12-17)

- The researcher reports that manual Review Editor testing now works in Google
  Chrome. This is user-reported acceptance, distinct from the synthetic browser
  and backend verification below. The resumed work was committed locally as
  `446333e` after verification, without pushing. The pre-existing
  `opencode.jsonc` remains outside scope and unstaged.
- The resumed read-only audit confirmed local `main` at `26877c8`, no staged
  changes, 34 modified files and four untracked source/test files; `opencode.jsonc`
  is the pre-existing protected edit. The 2026-12-17 diff is the Review Editor
  repair summarized below. `git diff --check` passes. No research data was
  accessed in this phase.
- Focused backend subagent verification reports sequential passing store tests
  for canonical proposals/repair, provenance, overlap/rejection and history,
  app proposal tests, plus export/consistency/Explorer API tests. These are
  agent-reported results, not a coordinator rerun. Focused Google Chrome flows
  have now passed initial selection 4/4, playback/looping 16/16 (excluding the
  precision case), and trimming/autosave 13/13. The unchanged 20-cycle
  color-phase case failed 1/1 with 7 sampled marker mismatches, 15 ms maximum
  end overshoot and no reported seeking frames. A fresh full direct Chrome
  run completed 65/67 in 8.5 minutes. The MVP export color and corrected
  same-segment overview cases passed. Failures: strict packet-PTS monotonicity
  in actual-camera one-pause continuity and the unchanged marker-phase
  assertion (15 ms maximum loop overshoot). An earlier attempt reached 33/67
  before the outer 300 s shell watchdog terminated it; no Playwright timeout
  or assertion was changed. Full served Chrome completed 66/67 in 7.5 minutes;
  only the same marker-phase assertion failed (red pixels at rVFC 11976–11984
  ms when the oracle expects blue). Its other cases passed, including the
  one-pause continuity case. The direct-only packet-PTS failure remains
  unclassified; no product defect was reproduced from it.
- The independent read-only reviewer identified four integrity risks. Synthetic
  Go tests reproduced three: export accepted an inverted positive and an
  out-of-source negative; processing enqueued both malformed samples; Undo
  advanced the annotation version from 3 to 5 instead of the next version 4.
  Export and processing now exclude malformed/source-out-of-range intervals
  with reasons, and Undo appends one contiguous revision. The focused regressions
  pass. Processing reuses export integrity validation, including active
  training/retention consent checks, without changing export policy.
- A focused served-Chrome regression confirms the status-reload race is guarded:
  Reload remains disabled while a trim autosave is pending and becomes available
  after the write settles; the refreshed editor displays the saved 1100 ms
  boundary. Its first attempt used stale `apps/web/dist` and was not valid
  product evidence; after rebuilding the current UI bundle, the corrected
  regression passed 1/1. At that point, the code/test/docs changes were still
  uncommitted.
- The first integrated `bun run test` after these fixes found an export-path
  overlap false positive: it treated automatic UNKNOWN coverage as a conflicting
  annotation, so a synthetic approved clip remained unqueued. The shared
  exclusion check now ignores only active automatic UNKNOWN coverage (matching
  the editor overlap rule), while preserving manual-negative checks. The
  synthetic export test passed in isolation (3.15 s); legacy missing-duration
  and malformed-boundary store tests also passed. The first full rerun exposed
  that consent revocation must be applied after local processing for its
  export-revocation assertion; the fixture now processes while consent is
  active, then revokes before export. A follow-up assertion now also verifies
  processing excludes this sample after revocation; focused
  `TestExportExcludesAfterConsentRevocation` passed (1.42 s).
- Final-tree sequential verification passed `bun run test` (contracts,
  typecheck, all Go tests, vet, 510 web tests / 3222 assertions),
  `bun run build` (with the existing Vite chunking warning), and
  `bun run qa:recovery` (13/13 / 78 assertions). Four focused Google Chrome
  tests for pending status/reload, navigation flush and version-conflict
  correction passed (4/4). Final-tree direct Google Chrome completed 67/68 in
  5.0 minutes; only the unchanged precision marker-phase assertion failed,
  again sampling a red marker at rVFC media time 11984 ms where the oracle
  expects blue. The direct one-pause continuity case passed, so its earlier
   direct-only failure remains unclassified. Final-tree served Chrome
   completed 67/68 in 5.5 minutes; the same sole precision assertion failed
   with red marker pixels at rVFC 11984 ms. Its other 67 cases passed,
   including the status-reload race test.
- The first resumed `bun run test` passed contracts, typecheck, vet and 510 web
  tests (3222 assertions), but Go failed
  `TestExportRoundTripWithExactCutAndPrivacy`: the synthetic export remained
  queued when the test's shared 25-second deadline expired. Backend focused
  verification was running concurrently, so resource contention is possible
  but unproven. Build and recovery did not run in that chained invocation.
- The failed export test passed alone (`go test ./internal/api -run
  '^TestExportRoundTripWithExactCutAndPrivacy$' -count=1 -v`, 1.84 s). A
  subsequent sequential `bun run test`, `bun run build`, and
  `bun run qa:recovery` passed: 510 web tests / 3222 assertions, Go tests,
  vet, contracts, typecheck, and 13 recovery tests / 78 assertions. The
  previous export timeout's cause is still unproven. The subsequent direct
  Chrome suite completed; its failures are detailed below.
- The resumed full direct Google Chrome suite finished 63/66. Exact initial
  intervals, intentional Water trim persistence/reload, pointer and keyboard
  autosave, stale-version and overlap conflict handling, source-end looping,
  and sample switching while looping passed. Failures were the MVP exported
  clip color assertion, same-current overview no-write assertion, and the
  20-cycle marker-phase assertion (five red pixel reads against 11,984 ms
  frame timestamps immediately before the 12,000 ms color transition).
  The MVP color assertion did not reproduce in served Chrome and is unclassified;
  the no-write setup was corrected and passed focused served Chrome. The marker
  assertion remains unclassified and unchanged.
- Final independent review identified potential history-validation and
  status-action/autosave races that could affect annotation integrity. Focused
  synthetic reproductions have been requested before any product changes.
- Served Chrome completed 64/66. The same-segment no-write test inadvertently
  blurred a valid changed End field while moving focus to Start; that blur
  legitimately autosaves. Its setup now passes through invalid values before
  forming the same last-valid unsaved interval, retaining all no-write checks.
  The 20-cycle marker phase check also failed near the 12,000 ms color
  transition; no playback code was changed or result reclassified.
- A synthetic Go regression reproduced active-boundary Undo restoring an
  overlap (the old code returned success). History validation now refuses
  bounded active-state restores that overlap another active annotation or a
  rejected attempt. `go test ./internal/store -count=1` passed after the change;
  undo of legacy unbounded/out-of-window repair remains supported and is not
  claimed to enforce a trusted window for those historic values.
- A focused served Chrome regression reproduced the status race: after a
  pending trim save and a draft revert, “Mark reviewed” remained enabled.
  Status actions now remain unavailable while an autosave is pending, with
  a matching synchronous guard. The regression passed after the change.
  The 20-cycle phase assertion remains unresolved. At the time of that entry,
  full browser gates had not yet been rerun after the fixes; a fresh direct run
  is underway in the resumed session.
- After the reproduced history and status fixes, `bun run test` passed (510
  web tests / 3222 assertions, all Go tests, vet, contracts and typecheck),
  `bun run build` passed with the existing Vite chunking warning, and
  `bun run qa:recovery` passed 13/13 / 78 assertions. The same-segment
   no-write regression passed in focused served Chrome after correcting its
   setup. At that checkpoint, the full direct/served results predated the final
   fixes and remained red; the per-frame marker-phase assertion was not
   weakened.
- The resumed independent review identified four integrity risks; synthetic
  tests reproduced and fixed interval export/processing eligibility, Undo
  revision gaps, and pending status-reload behavior (details above). Potential
  back-navigation and initial-play races, direct Redo overlap coverage, and
  exported-state coverage hypotheses remain unconfirmed; no changes were made
  for them.
- The running service's health endpoint reports backend commit `26877c8`
  (build time `2026-12-16T18:07:52.960Z`) and dynamically served frontend
  `assets/index-CUFvW5rL.js`; it was not restarted. This is not an integrated
  deployment of the uncommitted backend. The latest saved synthetic 20-cycle
  artifact reports maximum end overshoot 15 ms, first-playing-frame return
  error +21 to +45 ms, five color-phase mismatches and maximum native seek
  settlement error 39.5 ms; the marker assertion failed and these numbers do
  not establish physical playback acceptance.
- Started on local `main` at `26877c8`; `opencode.jsonc` is the pre-existing
  unstaged change. The running local API reports `26877c8`; no restart or
  research writes were performed.
- A narrow SQLite read-only metadata lookup matched one session and all four
  reported intervals. Saved boundaries match the automatic `boundary-v1`
  proposals (version 2). The raw attempt starts are 0, 4693, 8815, and 17193
  ms. Derived window starts are 1916, 4694, 10311, and 18779 ms. Three derive
  from label dismissal and one uses the prior `repetition_done` event at 4694
  ms following the `next` event at 4693 ms. No historical metadata was changed.
- Read-only sample API responses independently matched all four saved, automatic,
  attempt, and edit-window pairs. Each history contains only the unbounded
  `event_anchor` revision and the `proposal` revision with the current saved
  bounds. Those histories do not attribute the discrepancy to a manual edit or
  boundary repair. Current proposal generation considers previous `next`,
  `repeat`, and qualified `error` events, whereas validation also uses
  `label_dismissed` and `repetition_done` as timeline boundaries.
- Located the supplied 101.665-second screen recording locally. At that point,
  the next gates were:
  reproduce on baseline synthetic browser fixtures, verify upstream timestamp
  semantics, integrate interval resolution, playback and optimistic trim
  persistence, then run the sequential acceptance suites.
- Local OCR of the on-screen controls corroborates a 2.794 s House selection
  near 53 s and a 14.857 s source clock with no selection duration at 60 s.
  A screen capture of the clock does not independently establish the source's
  presented media timestamps or internal playback ownership.
- Backend owner reproduced both proposal errors on a synthetic Go test before
  the generation change: dismissal allowed 193–4693 instead of 1916–4693,
  and a distinct completion allowed 4693–8815 instead of 4694–8815. The
  equal-time completion case passed on baseline. The implementation reuses
  the verified capture timeline for generation and repair. Frontend
  initialization and browser evidence were pending at that phase and are
  recorded in the later entries below.
- Coordinator independently reran focused app/store proposal, boundary and
  repair checks after binding proposals to the sample's persisted anchor ID:
  all passed, including exact adjacency, distinct 1 ms event timestamps,
  duplicate/missing anchors, and short positive anchors.
- Playwright Firefox launch failed because the pinned Firefox executable
  (`firefox-1572`) is not installed. Browser availability is recorded separately
  from the Chromium checks.
- Baseline exact 48,128 ms served Chromium regression failed as intended
  (1 failed, exit 1) before frontend production changes. It confirmed the four
  raw field/overview values and unavailable selection duration with no opening
  writes, revisions or jobs. The first two slider diagnostics showed the
  clamped range; the House and Water diagnostics were sampled before detail
  settled and showed the transient raw range. The baseline screenshot and
  state are in `dev-artifacts/qa/playwright-48128-red/`.
- The independent backend review found two existing gaps in paths touched by
  this repair: a proposal/repair could cross an equal-time rejected attempt,
  and repeated explicit repair could add revisions when preserved legacy
  automatic bounds differed from the repaired current bounds. Both are fixed
  with red/green synthetic regressions and independently rerun focused Go
  tests. A disallowed proposal stays pending, repair does not overwrite a
  protected rejection, and repeated repair preserves automatic provenance
  without appending redundant revisions. No research repair was run.
- First integrated run: `bun run test` passed contracts, typecheck, all Go
  tests/vet and 503 web tests (3168 assertions). `bun run build` passed with
  the existing Vite import-chunking warning. `bun run qa:recovery` passed
  13/13 (78 assertions). The shell's 240-second combined-command watchdog
  interrupted `qa:browser` after its first three cases passed; this produced
  no complete browser result and never reached `qa:browser:served`. The
  direct suite was started separately with sufficient shell execution time,
  using its unchanged Playwright timeouts.
- The first complete direct browser run finished 54/61. Exact initialization,
  ordinary/Loop/native playback, slider and blur saves, navigation/reload,
  source end, and approval-after-save passed. Failures: two capture finalization
  checks still in `finalizing`, a continuity assertion expecting a pre-change
  attempt start of zero, Play/Pause width moving the precision test's toolbar
  controls, and three autosave assertions (stale revision, keyboard commit,
  and coverage reconciliation). The two finalization cases are under a
  targeted comparison against a source archive of `26877c8`, with a separate
  synthetic build and data directory; their cause is not yet classified.
  Both passed when run as a focused pair on the archived baseline (2/2,
  11.5 s) and on the first integrated build (2/2, 15.8 s). Neither focused
  run explains the two full-suite finalization timeouts.
- The frontend follow-up reserves the wider Play/Pause label, handles Radix
  keyboard commit-before-change ordering, blocks approval after a queued
  autosave fails, and cancels a pending normal Loop start when Loop is
  disabled. The fresh `bun run test` passed (506 web tests, 3191 assertions,
  all Go tests/vet, contracts and typecheck); `bun run build` and
  `bun run qa:recovery` also passed (13/13, 78 assertions). The six focused
  browser cases covering failed paths and exact initialization are running
  before the final full-browser gates.
- Focused direct Chromium passed 5/6. Exact initialization, canonical
  capture-window continuity, real trim pause/coverage, keyboard persistence,
  and stale-version correction passed. The repeat test halted after 7 returns
  with Loop pressed and the native player paused near 10,496 ms. Failure
  artifacts motivated native seek-event tracing; the failure is unresolved.
- A separate instrumented direct run did reach 21 wraps (20 complete
  cycles) with no toolbar geometry change, maximum observed end overshoot
  15 ms, native seek settlement error at most 4.3 ms, and zero coarse-marker
  mismatches. The first playing frame callbacks reported 29–45 ms after the
  target and failed the experimental ±16 ms return assertion. Seek-target
  error and first presentation error are distinct; the test must measure
  presentation cadence as well as the source frame grid. The earlier
  premature pause is not explained by this run.
- Independent integrated review also found two backend P1 cases (automatic
  proposal overwriting human bounds on a pending row; repair making valid
  short intervals terminal) and editor navigation/refresh and 409
  classification gaps. Owners are addressing those with focused regressions
  before final verification.

## Review Editor reliability repair (2026-12-16)

- Phase 0 verified the original checkout is `main` at `80bfab5`; the only
  pre-existing worktree change is `opencode.jsonc` and must remain untouched.
  No worktrees were created. The `127.0.0.1:8787` server and served frontend
  initially identified as `80bfab5` and used this checkout's `data` directory;
  the server was left running. After coordinator ran `bun run build` for
  verification, the running Go process still reports commit/build `80bfab5`
  but dynamically serves the newly rebuilt `apps/web/dist` (current main entry
  `assets/index-B0pRwSKa.js`, current CSS `assets/index-he6qgYuP.css`, latest
  build metadata). No production
  restart was performed. Thus the live API process still has pre-change backend
  code while static UI reflects the working tree; do not treat this as an
  integrated production rollout. There is also an isolated QA server on an
  ephemeral port.
- No research database or participant records were queried or changed. Browser
  mutations, if needed, must use synthetic isolated data. Playwright Chromium is
  installed; Firefox is unavailable in the local executable/cache locations
  checked so far. The named 2026-12-16 screen recording is not in the checkout
  (searched through depth 3); use the written observations and synthetic repro.
- Backend implemented fail-closed source-duration validation for positive
  boundary/approval mutations, deterministic latest-source selection and
  source-duration-aware session summaries. Coordinator reran
  `go test ./internal/store ./internal/api ./internal/app -count=1` and
  `go vet ./...`; both passed before the second review findings. Metadata-only
  Undo/Redo remains available without duration; boundary-changing history fails
  closed.
- Frontend implemented stale-play recovery, Loop enforcement for normal Play and
  Play Selection, unified effective bounds, selected-start seeking and control
  state. Coordinator ran `bun test apps/web/src` (469 pass, 3013 assertions),
  `bun run typecheck` and `bun run build`; all exited 0. Build emitted the
  existing dynamic/static import chunking warning.
- Coordinator chose the stricter review-contract interpretation: if attempt and
  capture bounds are both present but malformed/disjoint, their contradiction
  means there is no trusted window. Do not fall back to the broader capture
  window. Updated contract and decision log.
- Coordinator ran `bun run qa:browser:served --grep "review"` on isolated
  `bun run start` data. Initial run had 27/28; the only failure was a test setup
  that selected an already-settled start and then expected cancellation of a
  nonexistent pending seek. The test now seeks 500 ms off-start before arming
  the gate; the focused case passed 1/1 and the review-matched suite passed
  28/28.
- At the initial implementation milestone, `bun run qa:recovery` passed
  (13/13, 78 assertions). `bun run test` passed
  contract check (63 paths/47 schemas/47 refs), typecheck, all Go tests/vet and
  469 web tests. Full isolated direct-server Chromium passed 44/44. Full
  served-start Chromium passed 43/44: one existing offline-connect-src camera
  test failed “camera busy”; running it alone passed 1/1. This suggests a
  sequence/resource interaction, but that run's root cause was unproven. A
  later full served-start rerun passed 48/48 (see below); no skips/retries were
  added. Firefox and physical playback remain unverified.
- Independent read-only review found: (P1) Undo/Redo can restore `reviewed`
  without re-running current approval checks; (P1) disjoint attempt/capture
  bounds broaden to capture; (P2) last-valid draft updates only from End input;
  (P2) disabling Loop during a normal-loop restart leaves the return seek
  pending. Reviewer did not inspect diff/blame; coordinator confirmed the
  disjoint fallback code itself predates this patch, but it contradicted the
  governing contract. These findings were addressed below.
- Coordinator additionally confirmed live Start/End/range edits do not pause
  ordinary Loop-off playback, contrary to the media-playback trim invariant.
  Contract/decision log now require valid last-draft tracking across fields and
  slider, approval-history revalidation, fail-closed contradictory windows,
  restart cancellation, and pause-on-trim.
- Backend has returned fixes for approval-restoring Undo/Redo validation and
  contradictory/malformed attempt windows; it reports red/green synthetic store
  and API coverage plus `go test ./... -count=1` and `go vet ./...` passing.
  Coordinator reviewed the core history/window diff and independently ran
  `go test ./internal/store ./internal/api -count=1`; both packages passed.
  Coordinator also independently ran `go test ./... -count=1` and `go vet ./...`;
  all packages passed and vet exited successfully. The updated contract passes
  `bun run contracts:check` (63 paths, 47 schemas, 47 refs).
  Backend/frontend/QA changes are integrated in the working tree. All four
  reviewer findings plus the input-blur effective-interval gap were addressed.
  A second independent read-only review identified one additional backend
  history-reactivation gap, fixed below. Keep the active server
  running, do not stage/commit protected `opencode.jsonc`, and do not claim
  Firefox or physical playback acceptance.
- QA completed its `scripts/qa`-only assignment: three served-browser cases now
  cover latest unsaved Start/range bounds, pending normal-loop restart
  cancellation, and pausing ordinary playback when trim begins. QA reports
  `git diff --check`, Bun browser-spec bundling and typecheck pass; no browser
  suite was run. Coordinator reviewed the test assertions and requested fixes
  for slider track targeting and the expected Loop-off boundary seek; QA has
  returned those corrections; the coordinator has since executed the regression
  cases as part of the review-matched browser suite below.
- Frontend changes were reviewed and independently verified with
  `bun test apps/web/src` (480 pass, 3054 assertions), `bun run typecheck`,
  browser-spec Bun bundling, and `bun run build` from the prior integrated pass.
  The coordinator found that invalid raw Start/End values were still used by
  input blur to seek; added a browser regression, observed it fail against the
  old handler, then changed blur seeks to use the current effective interval.
  The focused browser regression passes.
- Coordinator's first updated full review-matched served-browser run had 30/32:
  one geometry test still expected persisted bounds after a valid unsaved slider
  edit, and another treated the End-field blur seek as proof that Play Selection
  had emitted playback frames. Updated both expectations to the locked
  last-valid contract and explicit playback evidence. A separate trim-playback
  browser test used an end beyond the trusted window; brought it inside the
  window. The fresh review-matched served suite now passes 32/32, including all
  four current draft, restart, trim-pause and same-sample-refresh cases.
- `bun run test` passed after backend/frontend integration (contracts,
  typecheck, all Go tests/vet, and 480 web tests); this run included the
  effective-bound blur fix. `bun run qa:recovery` passed 13/13 (78 assertions).
- The full served-start Chromium suite then passed **48/48** in 4.1 minutes,
  including camera, review, export, and recovery-browser flows; the previously
  intermittent offline-connect-src/fake-camera case passed this run. The
  review-matched subset also passed 32/32. Do not infer Firefox or physical
  camera/media acceptance from these Chromium synthetic/actual-camera tests.
- Post-suite contract review identified that invalid raw input could begin a
  trim without changing effective bounds, so the previous helper failed to
  pause. Updated it to pause on every same-sample user edit-version increment;
  rerenders, same-sample refreshes and sample switches remain non-pausing.
  The new unit test was observed failing before the helper change, then passed;
  the targeted served trim-pause case passes with a first-keystroke-empty edit.
  A fresh full served Chromium rerun passed 48/48 after this frontend change.
- Final independent review then found the analogous history hole: Undo/Redo
  reactivating a non-reviewed state (including a manual negative) skipped
  current duration/overlap/rejected-attempt validation. A new synthetic Redo
  test failed before the fix by successfully reactivating after source removal.
  History validation now gates every inactive-to-active transition and runs
  the same current trusted-window (where applicable), source-bounds, active
  overlap and rejected-attempt checks; reviewed restoration and safe metadata
  history/downgrades retain their distinct behavior. Added synthetic coverage
  for missing duration, overlap, and rejected attempts. The first integrated Go
  run also exposed that an existing API restoration fixture's 5-second source
  was shorter than its 10-second history interval; the fixture now supplies a
  20-second synthetic duration for the valid-restoration branch, while
  unavailable-duration branches remain unchanged.
- Following that fixture correction, `bun run test` passed: contracts (63
  paths/47 schemas/47 refs), typecheck, all Go tests, `go vet ./...`, and 480
  web tests / 3054 assertions. `bun run qa:recovery` passed 13/13 / 78
  assertions, and `git diff --check` was clean. Full served Chromium passed
  48/48 immediately before the latest backend history-only fix; the focused
  synthetic store/API tests and final integrated Go suite include that fix.
- Final `bun run build` passed after the history fix, building the web bundle and
  server binary. It emitted the existing Vite static/dynamic import chunking
  warning for `recording/browser.ts`; no new dependency was introduced.
- UI review inspected synthetic screenshots at 1512×982, 1440×900, 1280×800,
  and 1024×768. The visible selection and neighboring overview segments render;
  viewport document widths equal viewport widths at all four sizes, and the
  persistent action bar remains within the viewport.
- The independent read-only reviewer completed and its sole confirmed finding
  was fixed; no second reviewer pass has been requested for this minimal final
  backend follow-up. Work remains uncommitted. Before commit, inspect the final
  diff and status for generated artifacts/secrets, stage only intended source,
  tests and docs, and create a Conventional Commit checkpoint. Never stage or
  commit protected `opencode.jsonc`.

## Pause/resume source-duration investigation (2026-12-15)

- Started at `8ed2961`; preserve the unrelated `opencode.jsonc` modification.
  User explicitly authorizes read-only investigation of the two identified
  failed probe jobs and their session/media, but no historical mutation or
  automatic approval. Tests must use synthetic recordings only.
- Both jobs refer to the same failed session. Read-only metadata reports 55
  durable chunk rows numbered 1–55 and 34 events. The finish event clock is
  55,236 ms; registered source duration is 43,744 ms. Pause and resume event
  wall times are 687 ms apart, not 11,492 ms, and event segmentIndex changes
  from 1 to 2. Read-only ffprobe reports a packet timestamp reset from 11.408 s
  to 0 and an unknown-length WebM element; do not assume paused time alone
  explains the guard failure or alter the source.
- Read-only streaming hash check: all 55 rows are contiguous and each file
  matches its registered byte count and SHA-256; concatenating their bytes
  hashes identically to the registered source. Chunks 1 and 12 start with EBML
  headers, establishing two WebM documents in the source. The ten samples are
  pending, not approved. The pause event wall time is much later than the last
  first-segment chunk wall time, so event timestamps alone must not be assumed
  to describe the full pause.
- Client start-to-finish wall interval is 78,448 ms (server
  started/ended interval 78,768 ms). The 11→12 chunk wall interval is 23,723 ms
  while its capture-clock interval is 1,092 ms. Reported pause/resume event
  wall delta alone is 687 ms, so actual total pause/active wall durations are
  not yet established; the 55,236 ms capture clock is not wall elapsed.
- Explore, frontend and backend are investigating in parallel, read-only; hold
  implementation until the active timebase and container contract are agreed.
  Independent reviewer and synthetic real-media acceptance remain required.
- Explore traced the previous one-recorder fix (`492914c`): the engine checks
  optional recorder `pause`/`resume`, but the production wrapper exposes neither,
  so it stops and starts new WebM recorders. Other stop/restart paths exist for
  backpressure, upload retry and reload and must not silently concatenate
  independent documents. The video specialist is assessing the observed
  discontinuity and potential recovery read-only.
- Contract for remediation: native pause/resume must keep the original recorder
  and source-relative active clock, wait for final data and durable uploads,
  and fail visibly instead of appending independent containers where continuity
  cannot be maintained. Keep the existing duration-mismatch guard. Frontend owns
  recorder implementation and unit tests; backend owns finalization container
  guard and synthetic Go tests; coordinator owns browser acceptance and docs.
- Read-only video investigation: segment A (chunks 1–11) decodes 333 frames,
  nominal span 11.441 s; segment B (chunks 12–55) decodes 1,310 frames,
  span 43.744 s. Both start with keyframes and have matching VP8 parameters.
  Combined nominal span 55.185 s is 51 ms below the 55.236 s active clock;
  this supports potential recovery but does not prove the exact join offset or
  absence of a gap/overlap. Segment A contains duplicate PTS and up to 384 ms
  inter-frame gaps. Any future recovery needs explicit approval, a new derived
  asset, verified timestamp mapping/provenance, and human review; no source or
  historical annotations changed.
- `nsl-qa` owns synthetic real-MediaRecorder browser acceptance in
  `scripts/qa`; frontend and backend remain on disjoint implementation files.
- QA's pre-fix browser run reproduced two WebM headers in a two-pause synthetic
  source; one-pause setup failed before media assertions, and uninterrupted
  capture passed. Finish while paused was observed supported in the existing
  UI. QA added downstream sample, playback, approval and export assertions;
  those must be run after building the integrated changes.
- Backend reports a streaming second-WebM-header guard and registered-chunk
  size/hash verification. Existing source files are reused only when they match
  the verified single-container stream, preserving crash-window recovery; a
  different source is never overwritten. Agent-reported Go tests passed; an
  independent read-only reviewer is checking the patch and coordinator gates
  remain pending.
- After integrating reported frontend/backend changes, `bun run build` passed
  with the existing Vite import warning. First focused browser run
  `bun run qa:browser --grep 'actual camera MediaRecorder continuity'` failed:
  uninterrupted passed; one pause timed out at collection start; two pauses
  passed header/timestamp assertions but playback test hit undefined
  `seekSeconds`; finish while paused remained `finalizing` at the polling
  deadline. QA is investigating without relaxing assertions/timeouts. This is
  not a passed acceptance gate.
- The independent backend reviewer identified integrity blockers in the new
  guard: unsafe symlink/temp publication paths, non-atomic no-replace fallback,
  unbounded oversized chunk reads, incomplete-header detection limitations,
  and pre-existing probe/registration retry weaknesses. Backend is addressing
  these with synthetic regression tests; do not accept the first implementation.
- Backend reports a further revision with bounded registered-chunk reads,
  root-confined paths and exclusive random temporary files, atomic hard-link
  no-replace publication, matched-source registration preservation, and
  fail-closed capture-clock reads. The reviewer is rechecking; hard-link
  unsupported volumes now fail visibly. The scanner cannot guarantee detection
  of malformed/incomplete/nonstandard headers, which remains a limitation and
  must not be represented as a complete container parser.
- Backend follow-up review closed most initial hardening findings in source but
  flagged empty/zero capture-clock metadata, unverified/unconfined probe reads,
  ignored publication durability errors and orphan temp files. Hard-link-only
  publication also breaks volumes without hard links (notably some external
  filesystems); backend is assessing portable safe publication and testable
  fixes. These remain blockers, not accepted guarantees.
- Backend reports zero/missing clock rejection, root-constrained checksum
  verification before probe, platform-specific atomic no-replace publication,
  checked cleanup/sync and further synthetic regressions. Linux/Windows are
  cross-compiled only; external exFAT/FAT runtime support remains unverified.
  Probe verification has a local TOCTOU window, interrupted random temp files
  can remain, and header scanning remains heuristic. Follow-up independent
  review is underway. Synthetic QA fixture clocks need updating to reflect
  actual media duration before integration gates.
- Subsequent backend review found the attempted native no-replace rename uses
  unconfined absolute paths after streaming, reopening a symlink race; errors
  after publication can also leave a failed, unregistered source outside
  normal recovery. Backend is remediating these before acceptance. QA updated
  synthetic complete-video fixture clocks to reflect actual generated duration.
- Backend now reports pinned-directory-handle publication (root-relative
  atomic rename on Darwin/Linux, confined hard-link fallback), and retryable
  post-publication failures that retain `finalizing` and reuse only verified
  sources. Synthetic regressions cover a parent symlink swap and sync/registration
  failure recovery. Independent follow-up review is pending. Windows/external
  filesystem runtime behavior, orphan temp files after abrupt crashes, and
  ffprobe's path-based TOCTOU remain explicitly unverified/limited.
- Read-only backend follow-up review closed both rooted publication and
  post-publication retry blockers in source; probe's path-based TOCTOU,
  crash-orphaned temp files and unverified Windows/external-volume support
  remain limitations. Integration tests have not yet been rerun.
- Independent frontend review found serious finish-retry event sequence gaps
  and event-delivery failures not surfacing during recording, plus reload guard,
  controller error handling and recorder-stop edge cases. Frontend is
  investigating and remediating with synthetic tests. QA also observed one
  non-monotonic PTS run and an intermittent resume timeout; neither cause is
  established. Further product and real-media acceptance remain blocked.
- Frontend reports fixes for finish retries, event failure visibility, recorder
  stop handling and reload/error-state handling, with synthetic unit tests.
  Independent re-review is underway. Its synthetic Chromium experiment
  reproduced one duplicate VP9 packet timestamp in eight runs even with one
  container; do not claim strictly monotonic PTS without a passing real-media
  gate or silently weaken that assertion. A fresh integrated build passed, and
  the focused browser gate has been started against it.
- Frontend re-review found the first remediation still did not finalize the
  server session after retrying a failed finish, and overlapping event/upload
  failures could overwrite a user's pause intent. Misleading duplicate error
  messaging and invalid reload starts were also found. Frontend is correcting
  these; acceptance remains blocked.
- Fresh focused browser gate against the latest built revision failed 3/4:
  uninterrupted timed out after End click, one-pause stayed finalizing at the
  polling deadline, and the two-pause case measured only 609 ms between
  persisted pause/resume wall events after a 1,300 ms pause. Finish-while-paused
  passed. The short event wall delta resembles the affected session and is under
  investigation; do not claim the pause timebase or full acceptance is fixed.
- Frontend traced the short wall delta to awaiting the server pause/resume
  request before pausing/resuming the recorder: the test observed server state
  before the actual recorder transition. Frontend reports a local-transition
  first fix with reconciliation, plus follow-up finish retry/pause-intent
  changes and synthetic tests. This explanation and implementation still need
  independent review and an integrated browser rerun.
- Frontend reports further fixes for queued explicit pause targets, local
  recorder errors and stale session continuations. A new integrated
  `bun run build` passed with the pre-existing Vite import warning; the focused
  real-MediaRecorder browser gate is running, and final frontend read-only
  re-review is pending. No acceptance result is claimed yet.
- Follow-up frontend review found two further pause concurrency defects: an
  earlier queue outcome can overwrite a later pending click, and resuming into
  backpressure is misclassified as a failed local transition, skipping the
  server resume. Frontend is adding failing-first regression coverage and fixes;
  do not accept the current frontend revision.
- Focused real-MediaRecorder gate on the preceding integrated build failed
  2/4: one-pause and finish-while-paused passed; uninterrupted remained
  `finalizing` at the polling deadline, and the two-pause case failed the
  strict increasing packet-PTS assertion. QA is inspecting retained synthetic
  artifacts; do not weaken the assertion or claim acceptance.
- Independent frontend review confirms the two reported pause-queue defects
  are closed in source. A new integrated build passed; the focused browser
  continuity cases are running with added synthetic job/log and packet
  diagnostics, retaining the strict timestamp assertion and existing deadlines.
- That gate failed 2/4: uninterrupted and one-pause passed; two-pause and
  finish-while-paused timed out at the Next control before media assertions.
  QA is investigating early UI failure diagnostics. No full acceptance or
  final commit should be claimed.
- A subsequent diagnostic synthetic two-pause run reached review/approval but
  export processing failed: the requested 1,500 ms clip decoded to 149 ms.
  FFprobe packets show a 29.153 s gap (2.962 s to 32.115 s); only four packets
  fall in the selected interval. This is real missing/sparse synthetic capture
  evidence, not a reason to weaken clip validation. Its cause is unconfirmed;
  frontend is investigating the retained synthetic artifacts.
- Frontend's synthetic artifact analysis found the 29 s packet gap occurred
  *before* the first pause while the engine was active, with no event or
  segment transition during it. The one-recorder pause/resume timestamps align
  in that run; standalone synthetic controls did not reproduce the gap.
  Renderer/encoder starvation is a hypothesis, not yet a confirmed cause;
  quality-monitor cost is a possible contributor. QA is gathering synthetic
  heartbeat, recorder and inference timing without disabling features or
  weakening checks.
- QA's next focused real-media run failed strict PTS monotonicity: 11 adjacent
  equal timestamps at 1.287 s among 46 packets, no reversals. Diagnostics also
  found a 24.765 s main-thread long task beginning shortly after the second
  recorder pause, but do not identify its cause or attribute it to quality
  inference. Frontend is comparing synthetic browser codec/timebase behavior;
  no acceptance assertion has been relaxed.
- Frontend reports controlled synthetic comparisons: with the existing quality
  monitor enabled, VP8 and VP9 both reproduced 25–35 s renderer stalls and PTS
  anomalies; with it disabled both controls were clean. Exact initialization vs
  inference cost was not isolated; no physical-camera claim. User chose to
  **keep quality monitoring** and investigate a safe nonblocking implementation
  rather than disable it. Frontend owns quality-worker design/implementation,
  QA owns synthetic acceptance design. Truthful unavailable states and bounded
  frame/worker lifecycle are required; do not weaken assertions.
- Frontend reports a module quality worker with one in-flight transferable frame,
  10 s startup and 5 s inference deadlines, explicit unavailable states and
  cleanup. Agent-reported synthetic VP8/VP9 real-model controls showed
  advancing samples without PTS duplicates or long renderer stalls. The worker
  loads a local wasm loader using `Function`, so independent security/CSP,
  bounded-lifecycle and privacy review is required before accepting it. QA is
  adding real-model monitoring acceptance; coordinator has not verified these
  agent-reported results.
- Independent quality-worker review found blockers: `createImageBitmap` can
  hang before the inference watchdog starts; fetching/executing loader code
  through `new Function` is incompatible with strict CSP; repeated detection
  errors can leave stale healthy status. Worker cleanup/camera-swap cases also
  need hardening. Frontend is remediating; this worker is not accepted.
- Frontend reports remediation: frame capture shares the inference deadline;
  a classic worker loads same-origin static assets without dynamic evaluation;
  repeated detection errors become unavailable; dispose is acknowledged with
  a bounded fallback; camera-source changes discard stale frames. Agent reports
  synthetic production VP8/VP9 real-model controls passed. Vite dev mode cannot
  currently load the classic IIFE due to asset transformation; frontend is
  fixing it, and an independent re-review is underway. No coordinator gate yet.
- Worker re-review found the eval, timeout, detect-error, dispose and camera
  swap issues addressed in code. Persistent zero-size captures can still leave
  stale `running` status, and unavailable metrics can retain old healthy
  values; frontend is correcting these. CSP with WebAssembly allowances,
  physical browsers/cameras and non-root hosting remain unverified.
- After the worker truthfulness changes, coordinator ran `bun run build`
  (passed, existing Vite warning), `bun run test` (413 web tests plus
  contracts/typecheck/Go/vet passed), `bun run qa:recovery` (13/13) and focused
  `bun run qa:browser --grep 'actual camera MediaRecorder continuity'` (4/4).
  Latest independent worker review additionally found a persistent
  disconnected/unready/ended video can retain `running` status; frontend is
  fixing it and all relevant gates must be rerun for the final revision.
- Final quality unready-video change was independently reviewed: no new major
  worker defect identified; stream outage is detected on sampling ticks and
  may take the 5 s grace plus up to one interval. Coordinator reran
  `bun run build`, `bun run test` (416 web tests, contracts/typecheck/Go/vet),
  `bun run qa:recovery` (13/13), and focused real-camera continuity cases
  (4/4 direct, 4/4 served); all passed. Broader `bun run qa:browser` failed
  1/27: landmark-toggle test saw no acknowledged chunk by its deadline.
  QA is investigating. Do not claim the full browser gate passed.
- QA reproduced that landmark-toggle failure: synthetic MediaRecorder emitted
  no dataavailable for ~12.85 s while the renderer had a 12.238 s long task;
  the delayed fragment then uploaded with HTTP 201. The live landmark overlay
  uses synchronous main-thread inference and is a lead, not a proven cause.
  Frontend is gathering controlled synthetic evidence; no assertions changed.
- Controlled full-app synthetic comparison confirmed Outline interference:
  quality worker enabled in both runs; Outline off had maximum 52 ms long task,
  Outline on had 14,371 ms long task and 14,198 ms source packet gap. Frontend
  is moving the existing optional overlay's inference to a bounded worker,
  retaining visible unavailable behavior and the existing UI; QA is extending
  synthetic real-media acceptance. Do not disable monitoring or weaken gates.
- The existing Outline overlay now has a worker implementation (agent report);
  independent review is in progress. Coordinator ran a fresh build, the
  strengthened focused Outline browser test (1/1), `bun run test` (424 web
  tests plus contracts/typecheck/Go/vet) and `bun run qa:recovery` (13/13); all
  passed. Full direct and served browser suites each passed 27/27.
  `bun run qa:load 1` passed with a 60,000 ms synthetic source; this is an
  accelerated file upload, not physical-camera or browser-memory endurance.
  Review found the existing UI paused quality monitoring during Outline,
  contrary to the user's explicit choice; frontend reports changing both to
  remain active and fixed outline error/empty-result handling. Those changes
  have not yet passed coordinator verification.
- Independent review also found reachable MediaPipe telemetry code in the
  dependency. No actual external delivery was verified; it must not be allowed.
  Backend and frontend are implementing enforced same-origin `connect-src` for
  served and dev worker/document responses, with synthetic browser egress tests
  owned by QA. Previous green gates predate these changes and must be rerun.
- Integrated build with CSP and concurrent quality/Outline passed the focused
  Outline test. The first synthetic CSP test observed an enforced `connect-src`
  violation, but failed because the test expected only the blocked origin and
  Chromium supplied the full synthetic URL; QA is fixing that test oracle
  before checking worker contexts. This does not establish the complete privacy
  gate as passed.
- On the latest CSP/concurrent-monitor revision, coordinator ran `bun run
  build`, `bun run test` (430 web tests, contracts/typecheck/Go/vet),
  `bun run qa:recovery` (13/13), and the full direct `bun run qa:browser`
  (28/28), all passed. The direct suite includes synthetic document and both
  real worker contexts requiring enforced `connect-src` violations without
  external network dispatch, plus advancing quality samples with Outline on.
  Full served browser suite also passed 28/28. Independent egress/Outline review
  found two quality truthfulness defects: empty landmark groups can count as
  presence, and camera swaps can temporarily retain the prior source's healthy
  observations. Frontend is adding tests/fixes; these passes predate that change.
  CSP `connect-src 'self'` blocks the observed dependency fetch mechanism but
  is not a general default-deny policy for every possible browser egress vector.
- Independent re-review found those two quality truthfulness defects fixed.
  On the final code, coordinator reran `bun run build`, `bun run test` (434
  web tests, contracts/typecheck/Go/vet), `bun run qa:recovery` (13/13),
  `bun run qa:browser` (28/28) and `bun run qa:browser:served` (28/28); all
  passed. Synthetic tests cover no pause, one pause, differently sized multiple
  pauses near a repetition, finish immediately after resume, finish while
  paused, timestamp checks, playback/seek and approved export. The real camera,
  Firefox/Safari, external-volume runtime behavior and target-device endurance
  remain unverified. Build retains its pre-existing Vite import warning.
- Implementation committed as `23a2e9b8e482508d3011da6f46c44716fd970c70`
  (`fix: preserve recording timeline across pauses`); staged source/test/docs
  inspection found no participant media, identifiers, generated datasets or
  secrets. The pre-existing `opencode.jsonc` change remains unstaged. No push.
- Fresh worker-inclusive build passed. Focused browser gate passed one-pause and
  two-pause (the latter including real model samples, playback and export), but
  failed uninterrupted and finish-while-paused at finalization deadline.
  Synthetic diagnostics show `concat_finalize` succeeded and `probe_source`
  remained running in both; backend is investigating. No gate is claimed passed.
- Backend investigation reports 4/4 synthetic continuity cases and 10/10
  additional focused repetitions passing sequentially; this is agent-reported
  rather than coordinator verification. Failure logs showed 2.8–4.7 s startup
  for `ffmpeg -version` and QA selected an x86_64 local binary on arm64;
  transient process-launch contention is plausible, not proven. No timeouts or
  assertions were changed and no deterministic server defect was identified.

## Human-readable generated clip filenames (2026-12-15)

- Started from `d543ec9`; the sole pre-existing working-tree change is
  `opencode.jsonc`. Preserve it. Playback fixes are committed and out of scope.
- User authorized new naming/allocation behavior, but explicitly forbids live
  historical-file migration, live DB mutation during tests, and remote push.
  Automated work must use synthetic databases/storage only.
- Read-only exploration found clips currently at
  `sessions/<session>/clips/<sample>-v<version>.mp4`; jobs remain keyed by
  sample/version. `media_assets` tracks registered paths/checksums. Exports
  currently append repetition and sample ID to participant/label names and use
  manifest-v3. Current-version checks in processing, sample handlers, Explorer
  store queries/filters infer version from `-vN`, so those consumers must use
  authoritative asset metadata after basename changes. Explorer storage
  structure was inspected only at directory level; no research-file contents
  were accessed.
- Backend owns the primary implementation in `apps/server`; it has been given
  the discovered consumers and the constraints to preserve legacy assets,
  sample/version history, immutable exports and `opencode.jsonc`. Coordinator
  owns this state log and decision log. Frontend changes are conditional on the
  backend contract and whether names are already derived from registered paths.
- Relevant applied guidance: `nsl-dataset-integrity`, `nsl-video-processing`,
  `nsl-dataset-privacy`, `nsl-dataset-ml-readiness`, `golang-database`,
  `golang-concurrency`, `golang-testing`, `test-driven-development`, and
  `property-based-testing`. No skills were installed.
- Evidence so far: HEAD `d543ec9`; `git status --short` reports only
  ` M opencode.jsonc`; recent history includes playback fix `e0db69c`. No code
  or live research data changed at phase start.
- Backend first pass (synthetic Go tests reported by agent) added migration 9,
  a persistent allocation table, asset version metadata, legacy suffix fallback
  and export path changes. Coordinator diff inspection found it does **not**
  satisfy the requested filename contract: it keys one allocation per
  participant+vocabulary (not per distinct sample), emits repetition/version
  tokens and includes vocabulary ID, and leaves version suffixes in basenames.
  That would collide across repetitions and expose forbidden internal/version
  fragments. Do not accept or merge this design as-is.
- The backend revision now uses per-distinct-sample sequence allocation under
  participant + canonical vocabulary identity; exact
  `PARTICIPANT_LABEL(2).mp4` style basenames; same basename in separate
  sample/version directories; durable label-correction allocations; and a
  synthetic schema-v8 upgrade test. No frontend changes were needed because
  Explorer/export UI already derives names from registered paths/manifests.
- Coordinator loaded `differential-review` and
  `verification-before-completion`. Independent checks: `git diff --check`
  passed; `go test ./... -count=1` passed all server packages; `go vet ./...`
  exited 0; `go test -race ./internal/store -run
  'TestClipName|TestMigrationFromV8' -count=1` passed; `bun run test` passed
  contracts (63 paths), typecheck, Go tests/vet, and 356 web tests.
- `bun run qa:recovery` passed 13/13. `bun run build` passed; Vite emitted the
  pre-existing mixed static/dynamic `recording/browser.ts` import warning.
  Focused browser acceptance for explicit processing, export validation and
  Explorer snapshot preview passed 1/1 direct and 1/1 through `bun run start`.
  `gofmt -l` returned no files; `git diff --check` passed after documentation
  updates.
- Updated `nsl-video-processing` and `nsl-dataset-privacy` skill contracts and
  recorded the naming decision in `docs/DECISIONS.md`. No frontend code changes
  were required; existing screens derive names from API paths/manifests.
- At that stage, remaining checks were reviewer findings, final acceptance,
  staged-diff inspection, and task-only commit. Existing exports and historical
  files remain untouched; no live DB was migrated. No commit yet.
- Independent read-only reviewer returned. It confirmed the naming/allocation,
  legacy asset fallback, version metadata and export byte-check positives, and
  found relevant blockers: source-asset join can duplicate logical export
  samples; Unicode `strings.ToLower` misses full case-fold collisions; direct
  `PATCH correctedLabel` bypasses canonical-label validation; migration 9 can
  leave partial DDL; and production landmark regeneration deletes prior
  registrations while the format-both test fabricates a different path. These
  have been assigned back to backend for scoped remediation and regressions.
  Reviewer also identified a pre-existing export directory-rename/DB-commit
  crash window, not introduced by this naming change; retain as a separate
  limitation unless safely addressed without widening scope.
- Backend reports those five remediation items implemented; coordinator has
  independently inspected the changed allocation, migration, landmark
  extraction, and export-candidate code. Fresh verification after remediation:
  `go test ./... -count=1`; `go vet ./...`; focused store race tests for naming,
  migration, duplicate source rows and corrected-label validation;
  `bun run test` (contracts, typecheck, all Go tests/vet, 356 web tests);
  `bun run qa:recovery` (13/13); `bun run build`; and the focused processing,
  export-validation and Explorer browser case (1/1 direct, 1/1 served).
  Build retains the pre-existing Vite mixed static/dynamic import warning.
- Follow-up review found two additional gaps: the recovery tamper test used a
  legacy landmark path, and Explorer showed version 0 for stale human-readable
  assets. The recovery test now resolves the registered current path and checks
  the manifest checksum plus same-size tampering; Explorer now reads version
  metadata for stale clip and landmark assets, with legacy `-vN` fallback tests.
  After removing that helper, `bun run build` passed (pre-existing Vite mixed
  static/dynamic import warning), `bun run test` passed (63 contract paths,
  typecheck, all Go tests/vet, 356 web tests), sequential `bun run qa:recovery`
  passed 13/13 (78 assertions), and focused processing/export/Explorer browser
  acceptance passed 1/1 direct and 1/1 served. An earlier recovery run
  overlapped with `bun run test` and failed 5/13 at isolated-server startup;
  the later sequential run passed with assertions/timeouts unchanged. A second
  independent read-only review closed all seven reviewed findings. It also
  identified an unreachable legacy clip-adoption helper that still encoded the
  obsolete UUID/version path; repository search found no callers, so it was
  removed.
- Commit `2782e65083744aece4c7470dc02029cb947816aa`
  (`feat: use human-readable clip filenames`) contains the implementation,
  tests, contracts and decision/skill documentation. Staged review found only
  source/docs/tests; no generated artifacts or secrets. `opencode.jsonc` remains
  the sole unrelated unstaged change and was not committed.
- Coordinator applied `nsl-dataset-integrity`, `nsl-video-processing`,
  `nsl-dataset-privacy`, `nsl-dataset-ml-readiness`, `nsl-recording-reliability`,
  `golang-database`, `golang-concurrency`, `golang-testing`,
  `test-driven-development`, `property-based-testing`,
  `differential-review`, `quality-gates`, `systematic-debugging`, and
  `verification-before-completion`. Work was contributed by `explore`
  (read-only discovery), `backend` (implementation/remediation), `nsl-qa`
  (recovery regression), and `reviewer` (read-only reviews). No push performed.
- Remaining limitations: no physical Windows/macOS case-insensitive filesystem
  acceptance; no migration of live historical assets; no live DB/recording was
  inspected or changed. Malformed legacy vocabulary/correction rows, if any,
  were not verified; the pre-existing export directory-rename/DB-commit crash
  window remains out of scope. Build reports its pre-existing Vite mixed
  static/dynamic import warning.

## Targeted playback investigation — user-specified 42.086 s recording (2026-12-15)

- Began from `0857dae`; prior timeline-draft fix and playback investigation are
  committed. Preserve the existing unrelated `opencode.jsonc` change.
- Scope is only the user-identified session (participant pseudonym supplied in
  the request; session start 2026-12-13 11:33:54 Asia/Kathmandu; displayed
  duration 42.086 s). Explicitly distinguish it from the earlier 25.759 s
  multi-WebM recording. Use read-only DB/source access; preserve annotations,
  immutable source, and live server. No broad recording rescan or UI redesign.
- Required sequence: resolve the exact session/source and build identity; inspect
  frame/timestamp evidence in the reported intervals; compare standalone
  native-browser presentation with the Review Editor; test temporary remux and,
  only if needed, H.264 conversion; establish exact source-time correspondence
  before recommending any playback copy. No product change until cause and safe
  mapping are established.
- Exact identification is confirmed by read-only query: participant/time match
  is unique; the completed session has one registered `source.webm` of
  13,450,139 bytes and duration 42,086 ms, with 42 durable chunks. File size and
  SHA-256 match the registered asset. It is not the prior 25.759 s multi-WebM
  source. This target was already part of the earlier all-seven decode scan;
  reuse that evidence rather than repeat the inventory.
- The persisted Hello Rep 2 boundary is `[4202,7410)` ms, state proposed.
  Hello Rep 1 ends at 3341 ms. Runtime identity from read-only health/HTML GETs:
  backend and served UI both `0857dae`; no mismatch. All metadata/source access
  is read-only so far.
- Earlier targeted-file scan classified this 42.086 s file as one VP8/WebM
  document, 1191 decoded frames, monotonic PTS, no repeated adjacent frame
  hashes, no default 0.5 s freeze interval, six keyframes about 7.49 s apart,
  and no usable Cues/index. Its source timing is normal versus the previous
  multi-container outlier. Those aggregate facts do not resolve the researcher's
  specific visible freezes.
- Vision's targeted read-only inspection confirms the source is a single VP8
  WebM: 1,191 packets/decoded frames, strictly monotonic PTS=DTS (0–42,051 ms),
  18–46 ms gaps, six keyframes spaced ~7.49 s, no Cues and empty SeekHead.
  Full decode had no errors. Across the file all decoded-frame hashes are
  unique; no exact repeated frame or `freezedetect` event at -60 dB/0.1 s.
- In Hello Rep 2 `[4202,7410)`, frames are indices 120–209 (90 frames,
  4230–7384 ms); no keyframe inside, no missing/duplicate timestamps, and
  luma MAE per adjacent frame has median 0.849 and minimum 0.504. In 10–15 s,
  frames are indices 284–424 (141 frames, 10032–14976 ms), with median luma
  MAE 1.102, minimum 0.370; the longest `<0.5` luma-change run is 221 ms.
  Thus both regions contain changing decoded frames, with low-motion portions
  in 10–15 s but no source-frame freeze matching the reported duration.
- A temporary stream-copy remux outside the repository preserved all 1,191
  packet payload hashes, decoded frame hashes, per-frame PTS/DTS, sizes and
  keyframe flags exactly. It adds SeekHead/Cues, keeps 42.086 s duration, is
  2,642 bytes smaller, and took 0.14 s wall / 0.06 s CPU (max RSS ~17.5 MB).
  FFmpeg seeks from 4.2 through 15.0 s returned the same frame on original and
  remux. FFmpeg rewrites packet-duration metadata (missing/35 ms to 36 ms and
  adds DefaultDuration) despite preserving all frame timestamps; browser
  presentation and Review time alignment remain the deciding check.
- Frontend's read-only Chromium comparison on original media is complete. In
  standalone `file://`, ordinary playback logged 137 callbacks within 10–15 s
  and 88 within Hello Rep2; Review Editor logged 140 and 89 respectively
  (source decode has 141 and 90 frames in those half-open ranges). `mediaTime`
  and `currentTime` tracked within 24–31 ms.
  There were no repeated/backward frames or `stalled`/`error` events in ordinary
  playback, and no `waiting` events except one during the selection-loop seek.
  Loop-off stopped at 7410 ms; looping wrapped from ~7418 to ~4230 ms while
  staying in play. One backward presented frame occurred at the interval-end
  clamp (`7418→7384` ms), then the player paused at 7410 ms.
- The native source reports `duration=Infinity` and `seekable=[0,Infinity]`
  because the original WebM has Info Duration 0 and no index, although the
  registered duration and app UI duration are 42.086 s. It still seeks and
  presents the expected source frames at 4.2, 7.41 and 10–15 s. The live endpoint
  returned correct `206` byte ranges; standalone and app show the same advancing
  frames, so no media-delivery or Review-only failure is established.
- All browser comparisons so far are Chromium headless. The user's
  screen-recorded visible freeze was not reproduced; interval frame change
  measurements show real motion in decoded footage, and the 10–15 s region has
  some mild low-motion spans. These facts alone do not prove how the actual
  screen recording or physical browser appeared.
- The temporary indexed stream-copy remux was then tested standalone in the
  same Chromium. It gives finite `duration=42.086` and `seekable=[0,42086]`
  immediately, but ordinary playback, target-window frame progression, seeking,
  loop wrap, and the end clamp behave materially the same as the original. Both
  versions have no stall/error; loop wrap has one ~0.12 s `waiting` during seek
  and loop-off has the same single 7418→7384 ms backward frame at the clamp.
  Thus remux adds useful duration/index metadata but does not resolve a
  reproduced video freeze.
- A temporary H.264 MP4 was encoded outside the repository with ~1 s keyframes.
  All 1,191 frames have exact original PTS/DTS in a 1/1000 timebase; duration is
  42.086 s and full decode is clean. SSIM is 0.9928 in Hello Rep2 and 0.9924 in
  10–15 s. Size is 18,145,049 bytes (+4.69 MB / +34.9%); encode took 2.99 s
  wall / 14.21 s CPU with max RSS ~184.5 MB. Standalone Chromium supports it
  (`canPlayType=probably`), has finite duration/seekability, and produces no
  error/stalled event. H.264 still presents advancing frames with no ordinary
  playback freeze; it also showed one transient loop-seek `waiting` (~25 ms)
  and the same single end-clamp backward frame.
- In standalone Chromium, H.264 selection seek/wrap settled faster than original
  WebM in these runs (~25 ms vs ~119 ms waiting on loop wrap; ~44 ms vs ~174 ms
  at the end clamp). This is a measured seek-latency difference, not evidence
  that H.264 fixes the reported multi-second visible freeze. In-range callback
  counts varied between runs/formats; `presentedFrames` sometimes jumps by 2,
  so callback counts alone do not establish dropped source frames.
- H.264 was also compared in Review Editor using a temporary GET-only route
  override serving MP4 bytes (not production endpoint validation). Correct 206
  ranges were simulated; the existing Hello Rep2 row and `[4202,7410)` bounds
  were only read. Ordinary 10–15 s playback had 140 in-range rVFC entries,
  matching the original editor run; no repeats/backsteps/stalled/errors.
  Play Selection loop-off/on matched the original behavior (same end clamp
  backstep and one `waiting` during wrap) but settled clamp/wrap seeks faster
  in this run (~31 ms/~15 ms vs ~174 ms/~119 ms). No annotation/status/export
  mutation was attempted.
- The H.264 app-path test does not demonstrate a fix for the reported visible
  multi-second freeze: that symptom was not reproduced in any tested format.
  H.264 is lossy and ~35% larger, requires CPU/memory to create, and the faster
  seek figures are limited to these headless Chromium runs and a test-only
  response override. No permanent playback copy is justified; preserve the
  immutable source and keep final clips on source media.
- Independent reviewer relied on supplied summaries, not raw media/browser
  traces. It agrees no permanent playback copy is justified yet and cautions
  against claiming the field issue absent or fixed: only headless Chromium has
  been tested, the user's screen recording was not supplied for direct
  comparison, and browser in-range rVFC counts sometimes differ from decoded
  source counts. `presentedFrames` also jumps by 2 in some runs, so callback
  counts are not proof that source frames were dropped; do not claim every
  source frame was presented.
- Investigation outcome: no product code or playback-copy change. Remaining
  next step is to obtain the user's screen recording and exact browser/device/
  playback context, then reproduce on the target real browser/device if
  available. Firefox, physical/target-device playback and direct comparison to
  that recording remain unverified. Source, DB, annotations, and server were
  not modified.

## Recording-level playback freeze investigation (2026-12-15)

- Started from `bda01b5`; prior review workflow changes are committed. The only
  known unrelated working-tree modification is `opencode.jsonc`; leave it
  untouched. This phase is evidence-first: affected originals are read-only,
  no playback-controller rewrite, no annotation changes, and no media
  normalization without measured proof.
- User clarified the freeze is reproducible in every recording and authorized
  read-only inspection of all seven completed local source files. Metadata-only
  inventory shows 13.45–25.96 MB and 25.759–82.005 s per source. The existing
  `nsl-server` process is already serving this checkout's local data on
  `127.0.0.1:8787`; do not restart it. Compare standalone decode, native
  local-file playback, that application's media endpoint, and Review Editor;
  inspect chunk assembly/range serving and capture diagnostics. No media is
  copied into the repository, and no DB/source writes are authorized.
- Backend's read-only inventory shows exact chunk/hash/concat/source-asset
  agreement and correct 206 range responses across all seven. Candidate B is
  anomalous: six EBML headers after five pause/resume transitions, 61.781 s
  capture clock vs 25.759 s source duration, and it predates the 2026-12-09
  pause/resume container fix and capture mismatch guard (`492914c`). This is a
  strong defect lead, now corroborated by media and browser measurements. The
  backend additionally reports
  no chunk gaps/hash mismatches, and 14 real source Range GETs matched file
  slices exactly. Coordinator independently verified B's 63 contiguous rows,
  per-chunk durable hash/size, concatenated source/asset SHA-256 and bytes, plus
  `206` ranges `0-0` and `1048576-1048675` against file slices.
- Coordinator's read-only event/chunk query found B's five pause/resume pairs at
  capture media times 18.241, 22.559, 24.561, 25.002 and 36.043 s; the additional
  EBML headers begin at chunks 19, 24, 26, 27 and 38 immediately after resume.
  This corroborates multiple independently restarted MediaRecorder containers.
- Vision's read-only FFmpeg/FFprobe pass covered all seven originals. Every file
  is VP8 at 1280x720/yuv420p with no audio; all decode cleanly, with zero
  consecutive identical decoded-frame pairs and no
  `freezedetect=n=0.001:d=0.5` events. Six sources have monotonic timestamps.
  B contains six EBML/WebM documents with five PTS resets; each segment decodes
  cleanly and has distinct frames. No Cues are present and Info Duration is
  zero/absent across the set. Vision's local alias G is coordinator alias B;
  internal recording identifiers are intentionally omitted from this report.
- Frontend compared B and single-container control A sequentially in Chromium,
  each on local-file, current endpoint, and Review Editor. B showed one actual
  rVFC presentation gap at its first timestamp reset (~18.2 s): 685–712 ms
  between presented frames, one `waiting` event, and stationary `currentTime`
  while media was buffered; it recovered and played to end. The same stall on
  all three surfaces, with idle network state, excludes app serving/editor as
  the differentiator. A played continuously for ~66 s on all three surfaces
  (no waiting/stalled events or rVFC gaps >=300 ms). The other five sources
  were not browser-playback tested. Firefox was unavailable.
  This confirms a browser presentation stall in B aligned with its first
  pause/resume boundary; whether this explains all reported freezes remains
  unverified.
- Vision created one temporary remux of B outside the repository. Plain concat
  remux was rejected because FFmpeg clamped timestamps; the successful
  per-segment remux plus explicit segment durations made one indexed WebM with
  monotonic timestamps, 61.795 s duration, SeekHead and Cues. FFmpeg verified
  all 1,851 decoded frame hashes, packet sizes and keyframe flags remain
  identical/in-order; per-segment frame PTS are unchanged and segment joins are
  33–35 ms. It decodes and seeks correctly in FFmpeg. Output is 20,173,876 bytes
  (+5,648 bytes / 0.028%) and took ~0.41 s wall/~0.27 s CPU. The original
  checksum is unchanged. Chromium played the remux through 61.795 s on two
  local-file runs; both passed 18.199→18.233→18.268 s without the original
  stall. One run had 2 brief (~47 ms) `waiting` events elsewhere and renderer
  scheduling jitter, while the second had no waiting/stalled/error events and
  no rVFC callback gaps >200 ms. The original's ~700 ms stall is therefore
  eliminated at the tested boundary by this temporary remux, not by a product
  change.
- Do not implement a proxy for this source under the current contract. B's
  source asset/UI duration is 25.759 s; remux duration is 61.795 s; event/capture
  clock reaches 61.781 s. The review contract treats the source asset's duration
  as authoritative, while annotations, cuts and landmark timestamps are
  source-time data; the remux necessarily assigns cumulative offsets to five
  reset segments. That mapping is not established as canonical for all derived
  assets. Further, the current playback contract requires the immutable source
  endpoint and forbids FFmpeg in review. The anomalous recording predates the
  existing pause/resume and capture-mismatch fixes; current finalization rejects
  a >2 s capture/media discrepancy. Preserve this historical source as-is;
  do not reinterpret it as complete reviewable media or silently publish a
  remapped timeline. A future explicit timeline-reconciliation decision would
  need frame/event/annotation/export mapping and separate acceptance.
- Frontend found the active overview block was positioned from persisted
  bounds only. It now uses effective live draft bounds for the selected row,
  keeps neighbor ordering/geometry fixed, and returns to persisted geometry on
  cancel/rejection/save. Coordinator's fresh `bun run test` passed contracts
  (63 paths), typecheck, Go tests/vet and 356 web tests. `bun run qa:recovery`
  passed 13/13; `bun run build` passed with the existing mixed
  static/dynamic-import warning. Three focused Chromium browser cases passed,
  including live overview geometry while trimming, stationary neighboring
  blocks, failed reapproval retaining the saved correction, and the existing
  source overview/player checks. The case also checks responsive controls at
  all configured editor viewports. The existing simplified-editor diagnostic
  flag is not wired to `ReviewSourcePlayer`; no production diagnostic
  instrumentation was added.
- Firefox acceptance remains unavailable (no executable installed). Full
  browser gates were not rerun; the previous full direct/served runs were
  20/23 with unrelated camera/navigation/screenshot failures as recorded below.
- Committed as `e0db69c` (`fix(review): preview live trim bounds in overview`);
  not pushed. Only the intended eight files were committed. The unrelated
  working-tree change to `opencode.jsonc` remains untouched.
- Investigation outcome: the local multi-container source B's browser stall is
  reproduced and removed by a temporary remux, but a proxy is rejected under
  the current source-time and review contracts. The other five normal sources
  were not browser-tested, so this does not confirm the report that every
  recording freezes. No historical source, annotation, asset, or database row
  was changed.
- If the old segmented source must be made reviewable, first approve a separate
  timeline-reconciliation design that maps each segment/frame to event,
  annotation, clip, feature and export time without changing the immutable
  source. Firefox and target-device playback remain unverified.

## Essential review workflow enhancements (2026-12-14)

- Started from `0590738` with the simplified native-source-player editor and
  existing video-only approval/export flow intact. Read the original
  requirements, current review contract, schema, recent simplification commit
  `f9ee585`, and later clip-boundary changes. The checkout also has an
  unrelated, unstaged `opencode.jsonc` change; it is not part of this work.
- Current review remains one source player, one interval form, and
  **Approve & Next**. The store already has versioned status updates,
  transaction-scoped overlap validation, proposal-relative bulk trim, and
  automatic UNKNOWN reconciliation. The implementation adds product/API/UI
  changes but no media rewrite or destructive schema migration.
- Read-only exploration verified attempt-window provenance, mutation
  semantics and existing playback helpers before agreeing the UI/API contract.
- Explorer's read-only findings confirm that proposal/attempt windows are
  persisted by `ApplyProposal`; existing enforcement is conditional on an
  attempt window being present. Automatic UNKNOWN reconciliation and undo/redo
  already run in the edit/bulk transactions. Frontend's contract review found
  that bulk preview currently carries no versions, terminal samples cannot be
  reactivated, and the shipped timeline still exposes editing controls; those
  concerns included missing bulk versions and editing affordances in the legacy
  timeline. Frontend reported 10 focused tests and web typecheck passing at
  baseline (not independently rerun by the coordinator); backend reported store
  and API tests, vet, and store race tests passing.
- Frontend/backend contracts are locked. Positive edits resolve a conservative
  trusted window from attempt/capture/proposal provenance; manual negatives
  retain source/overlap/rejected-attempt checks. Existing states only;
  `invalid`/`skipped` remain terminal. Bulk preview/apply binds exact scope
  versions and target bounds; stale applies abort atomically. Export eligibility
  rechecks boundary integrity. The editor retains one native source player and
  range slider, adds a separate passive segmented overview, and does not mount
  the legacy interactive `Timeline`.
- Implementation was split with disjoint ownership: frontend owned
  `apps/web` components/tests; backend owned `apps/server` and Go tests; the
  coordinator owned OpenAPI/types/client, browser/recovery QA and integration.
  The coordinator updated the editor/operator contracts and made the browser
  list helper target only sample-navigation buttons, keeping row action-menu
  triggers out of existing row selection/count assertions. Backend's exact
  bulk API shape has now been incorporated into OpenAPI, wire types and the web
  client, including typed edit-window provenance and error codes. The recovery
  bulk-trim case now previews and echoes the exact versioned scope/targets.
  `bun run contracts:check`, `bun run typecheck`, and `git diff --check` passed
  after these coordinator changes.
- In the initial integration pass, `bun run test` passed with 344 web tests,
  `bun run qa:recovery` passed 13/13, and `bun run build` passed (with the
  existing mixed dynamic/static `recording/browser.ts` warning). Final
  coordinator results after review are recorded below.
- New Chromium review cases passed in direct and served runs: persisted row
  status transitions without navigation; overview selection and UNKNOWN
  inspection with one player; preview-bound bulk trim and approved inclusion
  confirmation; and bounded selection looping. Screenshot evidence:
  `dev-artifacts/qa/screenshots/review-1440x900.png` and
  `review-editor-480x844.png` (synthetic data only). A focused responsive test
  also passed at 900×900 and 480×844 with no horizontal overflow and controls
  within the viewport.
- Final coordinator `bun run test` passed: contracts, TypeScript, Go tests,
  `go vet`, and 349 web tests (0 failures). `bun run qa:recovery` passed 13/13.
  `bun run build` passed; Vite emitted the existing mixed dynamic/static
  `recording/browser.ts` warning. The build-ID mismatch seen in the first
  direct browser run was cleared by rebuilding after UI changes.
- After that rebuild, `bun run qa:browser` completed 20/23. Three failures:
  four-viewport screenshot timed out while taking a screenshot, camera-check
  collection-start timed out, and Review-navigation click stability timed out.
  `bun run qa:browser:served` completed 20/23; three camera readiness/collection
  start failures. All editor-specific playback, status, overview, bulk-trim,
  export and viewport cases passed in both. No assertions were weakened.
  Targeted Firefox acceptance could not launch because the configured
  Playwright Firefox executable is missing; no browser was installed.
- A read-only reviewer inspected screenshots/code (without executing
  commands/browser) and confirmed the captured 1440×900 and 1024×768 views show
  no clipping or privacy issue. The screenshot evidence is synthetic only.
- The contract/UI implementer reran focused helper/browser tests; coordinator
  final tests above independently cover the integrated tree. The implementation
  milestone was committed as `7a1262f` (`feat(review): harden simplified
  annotation workflow`); it was not pushed. The unrelated `opencode.jsonc`
  modification remains unstaged and untouched.
- The originally reported physical/researcher playback freeze has not been
  reproduced or verified as fixed. Synthetic Chromium loop/seek checks are not
  a substitute for that field acceptance.
- Read-only reviewer verified layout geometry in the 1440×900 and 1024×768
  synthetic screenshots and found no clipping/privacy issue. It identified a
  concrete bulk-integrity gap: the backend initially compared submitted policy
  to top-level flags but did not authenticate the preview response; a client
  could alter both. Backend added a process-random HMAC-SHA256 preview token
  binding session, offsets, eligibility policy, exact versioned scope and target
  bounds. Apply verifies it before writes; restart invalidates outstanding
  previews. API/store regressions forge both flags and add a formerly protected
  approved row, asserting 409 and zero writes. No schema migration.
  The reviewer also raised a beginning-trim UNKNOWN-overlap hypothesis; backend
  confirmed reachability from corrupt legacy state and added a post-reconcile
  active-overlap gate and tests for invalidating corrupt automatic UNKNOWN while
  preserving protected UNKNOWN.
- Reviewer noted the simplified editor exposes UNKNOWN for inspection, not
  annotation review. This is consistent with the current task's "no negative
  editor" boundary; the queue's broader negative-review progress remains a
  separate workflow limitation. Other legacy review findings (`includeStates`
  manifest mismatch and unvalidated corrected-label PATCH) are outside this
  milestone and were not changed.
- UI follow-up after review: label segments show shape-distinct approval state
  while active/inactive; the form no longer repeats the selection duration
  shown in the playback toolbar; the review draft range uses the neutral accent.
  Raw attempt fields alone no longer authorize editing—the UI consumes only
  backend-derived verified edit-window fields. Chunk markers use absolute
  `mediaMs` timestamps. The contract and client bind apply to the
  HMAC-authenticated `token`; final integrated unit/recovery/browser gates are
  recorded above.

## Minimum review and clip export (2026-12-14)

- Started from `c5b59de`. The researcher narrowed review to source playback,
  one interval, approval and export of individual sign clips. The prior field
  freeze remains unverified; no affected recording or browser identity is known.
- Implementation and acceptance use an isolated loopback instance and synthetic
  sources. The new browser acceptance case recorded real VP8/WebM with
  MediaRecorder and failed on the previous editor's missing native controls,
  as expected. Preserve recording, versioning, negative records, landmark
  processing and export validation; remove advanced UI expectations only.
- Backend processing now pages over the whole session and checks queue activity
  against the exact annotation version. The processing summary exposes
  `clipsReady` separately from optional landmark work. Focused Go tests passed
  for real FFmpeg export, current-version queueing and stale job isolation.
- Initial integrated Chromium and Firefox runs displayed and played the
  MediaRecorder selection. They exposed that a combined boundary/approval PATCH
  advances the UI while backend approval invalidation leaves the edited sample
  proposed. The editor must save the interval and approve the returned version
  in two calls before advancing.
- The two-step editor passed all three normally served MVP cases in Chromium
  and Firefox: approvals survived reload, both range handles sought on release,
  a failed approval retried without resaving the trim, and each downloaded
  H.264 clip played independently. The Firefox frame-marker trace showed one
  last-marker timestamp at 2360 ms for an interval ending at 2350 ms.
  A deterministic VFR FFmpeg regression independently confirmed that the
  previous relative duration cut could include a frame after End. The
  absolute source-PTS cut passed the regression, including an off-grid
  interval, a non-zero input seek and a frame exactly at End.
- A served browser version-conflict case passed without replaying the review
  write; the user must explicitly reload the changed annotation. A video-only
  `clipsInFlight` count now lets the export report missing clips promptly when
  no clip job remains, even if optional landmark jobs are still active.
- Verification: on product commit `43a3a7f`, `bun run test` passed (291 web
  tests, contracts, TypeScript, Go tests and vet); `qa:recovery` passed 13/13.
  On browser evidence commit `0c54cb5` (`assets/index-Dl9NBQML.js`), the build
  passed and normally served MVP acceptance passed 4/4 in both Chromium 159
  and Firefox 159. The checks used each browser's actual MediaRecorder source.
  Both approved windows `[600,2350)` and `[3600,5350)` persisted after reload,
  and the four downloaded H.264 MP4s fully decoded. Their marker sequences
  matched the source frames within the approved half-open intervals. Versions,
  labels, checksums and manifest validation matched; source hashes were unchanged.
- Both full Chromium gates passed 14/18 at `0c54cb5`. The failures were
  fake-camera landmark toggle and camera prep timeouts, a Review navigation
  click timeout, and recording reload recovery whose finalization returned
  `failed`. The MVP and landmark export cases passed in both full gates. Logs
  and synthetic MP4 evidence: `dev-artifacts/qa/mvp-final-0c54cb5/`.
- In isolation, Review navigation passed. Recording reload failure was
  intermittent and initially appeared to be a finalization/reload failure.
  Further isolation identified a headless-Chromium capture-starvation race:
  synchronous MediaPipe quality inference in the camera-prep monitor can block
  the renderer (one measured task was 12.7 s) while MediaRecorder starts. With
  quality monitoring enabled, first fragments were delayed 4.7–8.5 s and could
  be empty/incomplete (including a one-byte `0x1a`); FFprobe or the capture-clock
  check correctly rejected these sources. Disabling camera-prep quality yielded
  8/8 passes; disabling both prep and recording-screen quality yielded 8/8,
  while leaving recording-screen quality enabled with prep disabled yielded
  6/6. Direct mode also reproduced the failure. Durable chunk bytes and hash
  matched, and no recovery request occurred: this is not a reload/durability
  defect. No product fix or test weakening was made. This establishes a
  headless/load-sensitive risk, not a general field-device failure. Evidence
  and synthetic controls are under
  `dev-artifacts/qa/reload-finalization-0c54cb5/`; additional retained synthetic
  sandboxes are under `dev-artifacts/qa/sandbox-Y2SMBC`, `sandbox-JIj6d2` and
  `sandbox-dgNJBO`.
- The updated app was verified in an isolated served instance. The affected
  researcher recording/browser were unavailable. Physical acceptance and the
  original field playback report remain open.
- After scoping the Review click to the primary navigation, that test passed
  both direct and served (isolated served app). A focused direct rerun also
  passed the fake-camera landmark toggle and recording reload, but the camera
  readiness case timed out before the collection-start response. A focused
  served rerun passed recording reload but failed the landmark-outline loading
  assertion and camera readiness assertion. These camera-only failures remain
  browser-gate failures; no assertion was weakened. Evidence is under
  `dev-artifacts/qa/nav-scoped-direct/`, `nav-scoped-served/`,
  `recheck-direct/` and `recheck-served/`.
- Clarified in `REVIEW-WORKFLOW.md` and `DECISIONS.md` that the approved-clips
  screen requests reviewed samples for one session and excludes negatives, but
  the general export API's default consent filters are caller-overridable and
  are not checked again at publish.
- Fresh full Chromium direct and served runs after the navigation locator change
  each passed 15/18. In both, the fake-camera landmark toggle and camera
  readiness cases failed while waiting for collection start; the fake-camera
  keyboard case failed at the same start gate in served mode and during
  finalization in direct mode. Review navigation, all MVP review/export cases,
  and recording reload passed. Logs are under
  `dev-artifacts/qa/nav-scoped-full-direct/` and
  `dev-artifacts/qa/nav-scoped-full-served/`.

## Targeted physical playback diagnosis (2026-12-14)

- Started from `e62938c` and reused the existing synthetic marker and
  MediaRecorder traces. The exact affected recording, sample and browser
  version are needed for a physical comparison.
- The running default listener reported backend `b9c715a` while serving
  frontend `e62938c` (`assets/index-ChLwAHuG.js`). This is a verified build
  mismatch, not evidence of the cause of the original freeze.
- The synthetic MediaRecorder control has no declared duration or seek index.
  FFprobe could not seek directly into it, but Chromium and Firefox presented
  advancing frames after browser seeks. A missing index by itself does not
  establish a playback failure.
- Strengthened the pending-seek regression to require forward presented-frame
  progress within the shortened interval. The isolated served test passed
  once each in Chrome and Firefox; a rewind no longer satisfies the check.
- The diagnostic development build briefly replaced the frontend assets
  served by the existing listener. Restored the prior `index-ChLwAHuG.js`
  build and verified its HTML and backend `b9c715a` over health/HTML only.
  Synthetic verification uses a separate worktree and loopback storage.
- Added the opt-in local playback trace described in
  [PHYSICAL-ACCEPTANCE.md](PHYSICAL-ACCEPTANCE.md). In the isolated worktree,
  `bun run test` passed (251 web tests, contracts, typecheck, Go tests and vet);
  `bun run build` passed; the served diagnostic download test passed in
  Chrome and Firefox. Synthetic results do not resolve the field freeze.
- On `8d624da` both focused served suites passed 15/15 (Chromium and
  Firefox). The sequential full direct and served Chromium gates each
  passed 59/64. Both hit camera cases and a review-session switching
  locator timeout. Direct additionally hit an editor startup locator
  timeout and stopped at a rounded 449 ms in the 450 ms Loop-off check;
  that loop check passed in focused and full served runs. Logs are under
  `dev-artifacts/qa/physical-playback-8d624da/`.
- Independent source review closed its trace-interpretation findings after
  adding frame-clock capability and observation time, nullable unknown
  bounds, and identifier-free sample-switch events. The isolated follow-up
  `bun run test` passed 252 web tests, including the frame-clock fallback
  and Strict Mode reset regressions; `bun run build` passed.
- Final browser verification on `c9781e9` (`assets/index-CAAQXdBp.js`):
  focused served Chromium and Firefox each passed 15/15. Full direct
  Chromium passed 60/64, with two camera timeouts and two review filter
  timeouts. Full served Chromium passed 59/64, with the same two camera
  cases, one review filter timeout, a recording-recovery chunk timeout,
  and a 2400 ms loop-start clock assertion. In that trace the native seek
  reported 178 ms, another seek settled at 2 ms six milliseconds later,
  and frames advanced. The 2400 ms case passed in both focused runs and in
  full direct. The isolated `e62938c` subset passed all three earlier
  review/450 ms cases. Logs are under
  `dev-artifacts/qa/physical-playback-c9781e9/`. Neither full gate is green.
- The researcher recording, affected interval, browser/version and exact
  reproduction sequence or local trace remain needed. No real-media
  playback, original annotation edits or field fix were verified.

## Review playback synchronization investigation (2026-12-13)

- Started from `b9c715a`; the prior audit left the post-seek stall open.
  An isolated, normally served Chrome run reached 2.2 s from 3.3 s and
  resumed decoded playback after an outside seek. The reported persistent
  stall did not reproduce and is **not claimed fixed**.
- Reproduced defects fixed: canceled/failed trim preview was not restored;
  React development Strict Mode removed the native source; a delayed failed
  trim could rewind another selected sample; scope changes during playback or
  pending Play could leave the clock or intent stale, including while a native
  seek was outstanding; interval elapsed used a pre-rounded source time;
  timeout retry lost the failed target.
- Evidence: 55 component tests; focused Chromium and Firefox 159 browser suites
  over the served application (14/14 each, including shortening End with an
  outstanding seek); true-baseline and candidate traces under
  `dev-artifacts/project-audit/`.
- Final gates: `bun run test`, `qa:recovery` and `build` passed. Direct
  `qa:browser` passed 58/62 and normally served `qa:browser:served` passed
  59/62; the three fake-camera cases fail in both. A representative camera case
  also fails on the detached `b9c715a` baseline under the same host memory
  pressure. The direct run also had one heap-observation timeout. All playback
  and timeline cases passed. These camera failures remain open rather than
  reported as passed. Physical/researcher acceptance remains pending.

## Project acceptance audit (2026-12-13)

See [PROJECT-AUDIT.md](PROJECT-AUDIT.md). The isolated `b676d78` baseline passed
the established automated gates. Short recorder-native seeks passed in the
served Chrome editor, but the reported playback stall remains a P0 acceptance
blocker. Synthetic audit cases also reproduced conflicting chunk publication
and destructive recovery metadata updates on an unavailable volume. Physical
collection and production dataset export are not yet cleared.

## Professional review timeline and playback stability

- Baseline `09428ac` already had live trim and move geometry, source-relative
  tracks and serial versioned PATCHes. Independent QA reproduced stale UNKNOWN
  widths after a PATCH and the Samples filter stealing timeline selection.
  Six served viewport captures and measurements are under
  `dev-artifacts/qa/timeline-09428ac/`.
- Timeline gestures add protected-range clamps, pixel-based snapping, exact
  final drafts, UNKNOWN draft feedback, pointer-anchored zoom, scoped panning
  and optional Follow. The editor replaces coverage from the authoritative
  sample list after a write; one Undo/Redo covers both kinds of annotations.
- `33775e0` protects recorded rejected attempts using half-open endpoints and
  exposes existing algorithm metadata for coverage display. `2a95bd5` keeps
  legacy exported rows protected in edit, bulk and reconciliation paths.
- Playback baseline: tested an edited 1.2 s interval at 1× on the synthetic
  served app. Six cycles before the initial 8 s harness deadline showed one
  native play, no pauses, overlapping seeks or remounts. Play/Pause widths
  changed from 51.234 to 62.625 CSS px, shifting the neighboring controls
  11.391 px. This establishes layout instability, not native pause flicker
  inside those observed cycles. A separate deterministic test reproduced the
  Play flash on source EOF restart.
- `c99124c` keeps one media element and one replaceable seek target;
  obsolete play requests cannot restart a paused session. The playback
  toggle and clock reserve their space. Physical acceptance remains pending.
- Chrome 158 synthetic evidence: 20 cycles at 1.2 s and 5 each at 450 ms and
  2.4 s, one control geometry with a 66 px toggle, no overlapping seeks or
  remounts. The near-EOF edited-end and clock/keyboard checks also passed.
  The six after captures and raw traces are in `dev-artifacts/qa/timeline-candidate/`.
  Warm ruler pointer-to-`seeked` on the 24 s fixture was 13.7/16.2 ms
  p50/p95 before and 15.7/17.5 ms after; this is native seek completion,
  not frame presentation or a long-recording benchmark.
- Final application commit `88e07cd`: `bun run test` (209 web tests, contracts,
  typecheck, Go tests and vet), `QA_CHROME_CHANNEL=chrome bun run qa:browser`
  (54), `QA_CHROME_CHANNEL=chrome bun run qa:browser:served` (54),
  `bun run qa:recovery` (13) and production build passed. The served 1.2 s
  trace has 1,618 measurements with stationary controls.
- The served 20-minute synthetic source sought to 15:00 on the original video,
  preserving annotations. A real pointer scrub resumed at 2,505 ms after
  previewing 2,400 ms; a later trim paused on 4,200 ms, committed exactly once
  and stayed paused. A 3 px approach snapped and saved 6,000 ms across 24 s
  and 9 s windows. At 480 px the negative lane needs internal scrolling at the
  default height; an emulated phone test scrolled to the lane and saved
  `[19,400,22,000)` in one gesture.

## Review navigation, split progress, proposal commit and camera gate (2026-12-11)

- `#/review` without an id now opens a review queue instead of an empty editor;
  direct `#/review/<id>` links are unchanged. The queue reuses session metadata,
  paginates samples and shows participant, date, split progress, status and
  Start/Continue. At ≤760px it becomes compact cards instead of wrapping every
  table cell.
- Header progress is split: `Hand` positive signs and `CircleMinus` negatives,
  each reviewed/total with tooltip and accessible name. Denominator excludes
  rejected/skipped; reviewed means reviewed/exported; automatic negatives affect
  only the negative count. Filters never change these counts.
- “Use proposal” now commits immediately through the serialized versioned PATCH:
  identical bounds are a no-op, failure restores only bounds and surfaces the
  error, and success keeps a typed note draft. The action suppresses the field
  blur on mouse-down so a dirty note/start cannot save and disable it first;
  independent review found that blocker and it is now covered by a one-PATCH
  regression. Undo/redo, approval invalidation,
  processing-outdated state and UNKNOWN reconciliation stay server-side.
- Camera Start gates only hard prerequisites (attached stream, no reopen, writable
  storage); a track `ended` disables it with a recovery message. Framing/tracking
  advisories are debounced over 3s and never toggle the gate; one visible hand is
  a pass, and face/upper-body warnings use state-dependent labels. Missing models
  and missing tracking remain explicit.
- Skills `impeccable` (Apache-2.0, `bc91dceb`) and `interface-design` (MIT,
  `2f9be320`) installed project-locally with provenance; executable installers
  and provider wrappers were not installed.
- Verification: 171 web tests, 42 browser tests in each startup mode, 13 recovery
  tests and production build. Evidence under
  `dev-artifacts/design-audit/after-phase2/` with before captures in
  `before-phase2/`. Physical camera acceptance remains pending.

## Review Editor sample sidebar refinement (2026-12-11)

- Filter values keep their `Status:` / `Type:` prefixes; the earlier
  implementation had not regressed. The select-all button became a tri-state
  checkbox with an `All N` count, and the selected count appears only when
  non-zero.
- Sign groups now use a three-tier header (Nepali, clamped English, sign ID
  chip) and focusable icon statistics with tooltips plus a hidden textual
  summary. Group checkboxes moved outside the accordion trigger. Repetition
  rows are two lines with a status icon and duration/edit/corrected flags.
- Independent review blocked the first pass on three points, all fixed and
  re-measured: `.sr-only` escaped the unpositioned sidebar and made the page
  scroll (document height now equals viewport at 1024/1280/1512, collapsed too);
  select-all included rejected rows (now selectable-only and disabled at zero;
  group checkboxes act on visible selectable rows); the group checkbox was
  13×15 px with hover-only tooltips (now 28×28, and icon buttons write a live
  explanation on click/tap, verified with an emulated touch context).
- Verified with synthetic data at 1512×982, 1024×768, 900×900 and 480×844.
  Evidence: `dev-artifacts/design-audit/after/` (sidebar, explained and touch
  captures) against `before/review-1512x982.png`.
- Final gates on this change: 147 web tests, 36 browser tests, 36 served-application
  tests, 13 recovery tests, production build. Physical acceptance remains pending.
  `Impeccable`, `Interface Design` and `UI/UX Pro Max` are not installed in this
  project; `frontend-design`, `nsl-collection-ux`, `nsl-ui-review`,
  `nsl-responsive-editor` and `shadcn` guided the work.

## Agent and skill library enhancement (2026-12-11)

- Audited 14 existing skills and 8 agent definitions. All existing NSL and
  frontend skills were retained; no duplicate agents were created.
- Installed 14 pinned upstream skills: Superpowers (systematic-debugging,
  verification-before-completion, dispatching-parallel-agents,
  test-driven-development), Playwright CLI, Vercel React best practices (Vite
  subset), six samber Go skills, and Trail of Bits differential-review plus
  property-based-testing. Sources, revisions, licenses and adaptations are in
  [SKILL-PROVENANCE.md](SKILL-PROVENANCE.md); license texts are in
  `.opencode/skills/THIRD-PARTY-LICENSES/`.
- Created six authoritative project skills: `nsl-mediapipe-pipeline`,
  `nsl-video-processing`, `nsl-dataset-integrity`,
  `nsl-recording-reliability`, `nsl-dataset-privacy` and
  `nsl-dataset-ml-readiness`. The existing `frontend-capture`, `go-streaming`,
  `sqlite-metadata`, `video-processing` and `multimodal-vision` skills remain as
  explicitly supporting techniques.
- Updated all eight agents with ownership, skill routing and permission
  boundaries. `reviewer` denies edit, shell, browser and subagent actions;
  `nsl-qa` forbids assertion weakening, skips/retries/timeouts and product-code
  changes. The coordinator keeps the three-subagent cap and owns commits.
- Discovery evidence: `opencode debug agents` exits 0 and lists architect,
  backend, frontend, vision, reviewer, nsl-timeline, nsl-qa and nsl-performance.
  `GET /api/skill` with the project directory returns 41 available skills: 34
  project skills plus 7 global/custom skills. A frontmatter check found 34
  project skills with matching names/descriptions. `git diff --check` passed.
  No application code, model configuration, research data or recordings were
  changed, and no upstream/global install script was run.
- Unavailable or intentionally excluded: the Playwright planner/generator/healer
  are roles in `playwright-cli/references/test-generation.md`, not separate agent
  files; no `playwright-cli` binary or Go optional tools were installed; Vercel
  Next.js/RSC/SSR rules were removed; the shadcn snapshot remains unpinned from
  its earlier installation. `nsl-qa`, `nsl-timeline` and `nsl-performance` have
  no explicit model entry in `opencode.jsonc` and rely on the default model;
  model configuration was not edited.
- The new privacy skill records pre-existing implementation gaps (unused
  `scope_sharing`, caller-overridable export consent, no retention purge,
  ungated source/clip streams, narrow name-leak scan). These were not changed by
  this task and need a separate implementation decision.
- Next: route work from [SKILL-ROUTING.md](SKILL-ROUTING.md); re-pin the shadcn
  snapshot before updating it; schedule privacy/integrity gap fixes separately.

## Review Editor sidebar refinement (2026-12-11)

- Native Status and Type filters, search and a selection count with a separate
  count for selected samples outside the filter. The active annotation and
  bulk selection have independent indicators; repetition coverage uses all
  session samples.
- The inspector shows the current label, review context and notes. Trim,
  Relabel and Details disclose controls inside the sidebar; Details starts
  closed. The researcher confirmed the previous timeline fix from the
  integration checkout; full physical acceptance remains open.
- Independent review found empty bulk scope could fall back to all positives
  and a pending selection could leave the old annotation actionable. The
  editor now sends explicit scope IDs, restricts Apply to the preview, and
  requires the current annotation to load before review decisions.
- The local integration target is the original `main` checkout. Automated
  checks use synthetic data; research data is verified read-only after a
  consistent pre-merge backup.
- Integration verification passed: 63 API paths, typecheck, Go tests and vet,
  146 web tests, 35 browser tests in each startup mode, 13 recovery tests and
  the production build. The served suite included a stale frontend rebuild
  through `bun run start`.
- The first post-merge served run caught a rendered source that was still
  marked as loading. The playback toolbar now synchronizes from the video
  element's ready state even if the initial metadata event is missed. The
  screenshot and playback checks plus a missed-event regression passed twice
  through `bun run start`. Next: full regression on the final main commit and
  read-only verification of the research data.

## Runtime identity: stale served build explained the "failed" drags (2026-12-11)
- The process on :8787 was started from the **main** worktree
  (`NSL-Dataset-Collection/apps/server/bin/nsl-server`, `--web
  .../NSL-Dataset-Collection/apps/web/dist`, commit `5c54684`, index
  `index-DgZMT6KK.js`, built 01:27). It predated the timeline refactor, so the
  lanes and live-drag code were never in the browser. The QA suite serves the
  integration worktree's `dist` (`index-CthEJULF.js`), which is why 29 tests
  passed while all manual checks failed.
- No frontend assets are embedded in the Go binary (only `schema.sql`), so the
  stale UI was a checkout/worktree mismatch, not a missing binary rebuild.
- Permanent identification added: `bun run build` injects commit/branch/builtAt
  into the Go binary and the Vite bundle; `index.html` carries
  `<meta name="nsl-build">`; `GET /api/v1/health` reports backend identity plus
  the served `web.main`/`web.css`; Settings shows Frontend / Backend / Served UI
  and warns on a mismatch. `index.html` is `no-cache`; hashed assets are
  immutable.
- New `bun run qa:browser:served` runs the identical 30-test suite through
  `bun run start` with isolated synthetic data, proving the normal startup path
  serves the fixed UI.
- Found while testing the served path: two quick successive gesture commits
  could race and one would 409 with a stale `expectedVersion`, making a drag
  appear ignored. Editor commits are now serialized and read the latest sample
  version from a ref; the rapid second-drag regression passes repeatedly.
- The researcher subsequently confirmed the corrected editor from the
  integration checkout. Full physical acceptance is still pending.

## Timeline dragging: researcher-observed failure fixed (2026-12-11)
- Root causes (reproduced with real pointer events):
  1. Intervals rendered only from persisted samples; `onDraftChange` updated the
     inspector but never the timeline geometry, so a drag produced no visible
     movement and was read as "not draggable".
  2. Drag state was cleared only by pointer events on the timeline track. A
     release outside it left a drag active forever, so every later drag was
     ignored and stale moves mutated the wrong interval.
  3. Whole-interval moves are bounded by the recorded attempt window; the
     rejection was silent, so common moves snapped back without explanation.
  4. Rejected/historical intervals were drawn full-height in the same lane as
     active ones, which looked like forbidden overlaps. A read-only audit of the
     real database found **0 active overlap pairs**; the apparent overlap was
     historical rendering.
- Fix: `components/timeline/useTimelineDrag` owns one coordinate system and drag
  state, listens on `window` for move/up/cancel/blur, renders a live preview,
  clamps to attempt/source bounds with a visible message, commits once on release
  and surfaces backend conflicts. Timeline now has two compact lanes (signs /
  no sign), striped non-interactive history bars, 14 px handles with keyboard
  nudging, ruler scrubbing and a draggable playhead grip.
- Regression: 6 new browser tests (live movement before release, release outside,
  attempt clamp, UNKNOWN reconciliation + undo, negative-lane drag, zoomed drag
  at six viewports, ruler/playhead); 29/29 browser tests pass.
- Researcher manual drag acceptance remains pending for the next session.

## Shared component migration (2026-12-11)
- Migrated Collect, Vocabulary, Recordings, Settings, Exports, Explorer and the
  volunteer flow to `components/ui` (Button, Input, Select, Checkbox, Table,
  Breadcrumb, AlertDialog, Toaster). Review Editor panels already used it.
- Removed the `.button` CSS block and the legacy links/details/bulk-slider
  styling; one canonical primitive per purpose. `window.confirm` replaced by an
  accessible AlertDialog; toast markup moved to `ui/Toaster`.
- Routes for Vocabulary, Recordings, Review, Explorer, Exports and Settings are
  lazy; Collect and the volunteer recording flow stay eager. Entry bundle:
  **494.03 → 283.92 kB** (154.14 → 88.07 kB gzip), below the pre-shadcn 378 kB.
- Repetition coverage now reports captured/proposed/approved/rejected/excluded and
  genuinely missing separately, computed from ALL samples so filtering cannot
  change it; rejected reps are no longer "missing". Corrected-label groups keep
  original sign provenance for expected counts.
- Browser acceptance extended (23 tests); researcher/physical checks pending.

## Review Editor UX + shared components (2026-12-11)
- Bulk trim now uses a real dual-thumb Radix slider: beginning grows from the
  left, ending from the right, one coordinate system, numeric fields synced,
  pointer + keyboard (arrows/Page/Home/End), absolute proposal offsets.
- Sign repetitions are grouped per effective sign with expected/available/missing
  counts and original repetition numbers (never renumbered); negatives are a
  separate group; group and individual selection both feed bulk trim.
- Timeline height is pointer/keyboard resizable (140–420 px, persisted), side
  panels collapse (hidden via visibility so grid tracks stay correct), and
  ≤960 px switches to Sheet drawers with focus trapping.
- Playback state follows real element events (`onEnded` handled); a deterministic
  pause/resume bug was fixed by deriving direction from the persisted session
  state instead of the lagging engine snapshot.
- Shared primitives in `apps/web/src/components/ui` (Button, Toggle, Slider,
  Accordion, Sheet, Tooltip) on Radix with existing tokens; legacy custom slider,
  `<details>` groups and drawer styling removed. Bundle grew from 378→494 kB
  (113→154 kB gzip); documented in `docs/COMPONENTS.md`.
- Browser acceptance: 21/21 (15 preserved + 6 new) plus recovery 13/13, full
  regression and typecheck. Researcher manual and physical checks still pending.

## Combined automated acceptance: PASSED (2026-12-11)

- Integrated the implementation and independent QA histories on
  `integration/automated-acceptance`; both original branches/worktrees retained.
- All 16 audit findings re-verified. The 3 critical defects are fixed with
  regressions: bulk redo approval, negative-class reapproval, and registered
  asset byte verification at export. **No researcher or physical acceptance
  has been performed.**
- `qa:browser` 15/15 passed in Chrome 158 at 1280/1440/1512/1024; actual drag,
  bulk, negative, processing and export interactions. `qa:recovery` 13/13
  passed, including hard-stop export rebuild (1,000 files), interrupted
  finalization, fresh dead-worker lease, cross-volume export, UNKNOWN
  video/landmark/combined export validation, and same-size clip/landmark
  tampering rejection. `qa:inventory` passed; 10k timeline p50 80 ms.
- `NSL_WORKER_E2E=1 bun run test` passed (63 contract paths, typecheck, Go, vet,
  142 web) and offline pytest passed 60/60.
- Remaining: physical camera/recording benchmarks, researcher manual review,
  external volume remount, and real-signer landmark alignment.

## Final integrity work (in progress)
- Automatic negatives, optional live landmarks, and Explorer safety are being
  independently audited and developed. Researcher and physical acceptance
  remain pending.
- Manifest-v3 validation now compares CSV, XLSX and checksum-list contents to the
  verified JSON manifest; legacy layouts remain readable and are not rewritten.
- Independent review reproduced annotation repair regressions affecting legacy
  negatives, rejected samples, overlaps and revision consistency. Transactional
  repair, reversible snapshots and revision-source fixes have synthetic tests.
  Passing automated tests do not establish researcher acceptance.
- Thumbnail/background admission now shares a store lock with recording
  startup; recording cancels admitted work without waiting for subprocess
  cleanup. A single OS ownership lock governs the job runner.
- Thumbnail responses require active retention consent; revocation purges
  registered thumbnail caches only. Physical camera checks remain pending.

## Independent QA branch (2026-12-11)

- Audited committed baseline `d441f272a9c29bed394d1384dcb997cf5e79cb98` on
  `qa/acceptance-reliability`. Added only synthetic acceptance/reliability
  harnesses, test tooling and QA documentation. No implementation changes.
- Browser: 10 passed, 4 failed (three pointer mutations and processing a fresh
  approval), 76 screenshots. Recovery: 12 passed, including characterizations
  of known defects. Regression: build, contracts, typecheck, vet, 95 Go, 121 web
  and 60 Python tests passed with the on-demand worker enabled for integration.
- Five-, 30- and 60-minute accelerated sources finalized exactly. Ran 10,000
  inventory/timeline records, 1,000-file landmark export and hard-stop recovery.
  See [QA-AUDIT.md](QA-AUDIT.md), [AUTOMATED-ACCEPTANCE.md](AUTOMATED-ACCEPTANCE.md)
  and [PERFORMANCE-BASELINE.md](PERFORMANCE-BASELINE.md).
- Integration: recheck the findings in [PENDING-FIXES.md](PENDING-FIXES.md) against
  the implementation workstream once it is ready; re-run the unmodified desired
  browser assertions. Researcher manual and physical acceptance remain pending.

## Dataset Explorer refinement (automated; acceptance pending)
- Added manifest-backed export files and source-midpoint thumbnails, SQL
  inventory filters and sorts, registration coverage, and a sample/kind index.
  Thumbnail files are derived identifiable imagery cached on the source volume;
  cache retention and accounting still require a policy.
- Synthetic Chromium exercised filtering, thumbnails, streaming and export
  preview; this preceded the final retry and safety changes. `bun run test`
  passed (121 web tests, Go, vet, contracts and typecheck); build passed.
- Export validation now checks manifest containment and independently hashes
  landmark files. Older combined exports lacking a landmark checksum are
  reported invalid rather than presumed verified.
- Synthetic metadata benchmark (42,000 samples, 70,700 assets, loopback):
  positive/sign p50 746 ms; participant-filtered 46 ms; storage/sign 1,235 ms;
  peak server RSS 38.6 MiB. This excludes media I/O and recording workloads.
- Availability and coverage describe metadata registration, not validated
  readable files; historical unregistered files, target configuration and full
  storage accounting remain unfinished. Manual and physical checks remain pending.

## Dataset Explorer (automated integration; acceptance pending)
- Read-only metadata-backed inventory and registered-asset streaming; no files
  moved and no clip-generation jobs created by browsing. Sample-scoped asset
  registration fixes the existing cross-sample metadata deletion defect.
- Automated regression: `bun run test` (contracts, typecheck, Go tests/vet,
  82 web tests); production build passed. Independent audit and review completed.
- Browser checks reported category/group navigation and streamed previews on
  synthetic fixtures at 1440×900 and 1024×768. These are not researcher
  acceptance; manual and physical-device checks remain pending.
- Remaining gaps: registered availability does not prove the disk is online;
  historical unregistered files, actual disk totals and complete export contents
  are not inventoried. Filtering, thumbnails, coverage and scale need further
  work; scratch sign-group query measured 164 ms on 42,200 asset rows.

## Recording reliability (2026-12-08)
NSL01 recovered from a false "failed": WebM duration probe fallback, media-derived durations,
absolute worker paths, reprocess endpoint (+Retry processing) and truthful recording warnings.
10/10 samples proposed for NSL01 at confidence 0.8.

## UI/UX redesign: COMPLETE (2026-12-07)
Two experiences: a minimal administrator shell and a fullscreen bilingual volunteer camera flow
(intro → camera check → focused sign presentation → recording → completion). Contract additions:
presentation events, per-session label selection, default 2 repetitions, optional research contact
email. Live quality monitoring runs in the browser with local MediaPipe models and degrades to an
explicit "unavailable" state. Evidence: `bun run test` all green (51 web tests), rebuilt UI verified
in the browser across all six admin screens plus intro/camera-check/error paths with zero console
errors; camera permission denial shows an actionable bilingual error. Actual camera capture remains
a physical-device check.

## Workflow simplification: COMPLETE (2026-12-07)
Skills installed with provenance (frontend-design, web-design-guidelines, plus project skills
nsl-collection-ux / nsl-ui-review; all discoverable). Navigation reduced to Collect / Vocabulary /
Recordings / Review / Exports / Settings with Collect as landing page. Sequential NSL participant
IDs, one-call atomic session start with operator-attested external consent, persistent active
configuration, returning-volunteer search, Next-volunteer handoff, SSE-driven freshness and a
visual cleanup (no pills, no stat-card dashboards, no routine refresh buttons).
Evidence: go/bun/contract gates all green; browser walkthrough of collect -> intro -> camera
(denied-permission path) -> back, recordings, returning search, vocabulary activation, exports,
settings with zero console errors; privacy regression test asserts participant names never reach
export artifacts. Actual camera capture still requires a permission-granted device run.

## Summary

Phases 0–4 are implemented and gated with executed tests; phase 5 is design-only.
No real participant data was used: all media is synthetic `testsrc`/`lavfi` generated
locally. Nothing is uploaded anywhere.

## Phase 0 — bootstrap: COMPLETE
OpenCode 2.4.4, Bun 1.3.14, uv 0.11.14, Python 3.11.9, SQLite 3.54.0, macOS 27.2.1
arm64. Go was absent from PATH, so Go 1.27.4 and FFmpeg 9.1 were provisioned
project-locally in `.tools/` (gitignored, no sudo, Go SHA-256 verified from go.dev).

Locked: `packages/contracts/openapi.yaml` (33 paths), `src/types.ts`, `src/worker.ts`,
`docs/SCHEMA.md`, `docs/RECORDING-PROTOCOL.md`, `docs/RISKS.md`.
Evidence: `bun run contracts:check` cross-checks the Go router (0 drift).

## Phase 1 — foundation: COMPLETE
Go service with SQLite migrations, streamed durable ingest, state machine, JSON API,
SSE, SQLite job runner, static UI serving, graceful shutdown. Bun scripts: setup,
doctor, dev (builds and runs the binary, no orphaned `go run`), build, start, test,
benchmark. Mistake found in a first pass (dev wrote to `apps/server/data`) and fixed.

Evidence: `bun run setup` → 0 blocking; `bun run doctor` → no blocking problems;
`bun run build`; `bun run start` served UI and health, SIGTERM logged
"stopped cleanly"; `bun run dev` served Vite proxy and shut down cleanly.

## Phase 2 — collection: COMPLETE (synthetic)
Chunk durability (temp → fsync → rename → dir fsync → DB commit), 8 MiB cap,
HMAC ingest tokens, idempotent replay, gap/conflict/hash rejection, pause/resume,
recovery truncation, disk checks, per-session label validation. UI implements
consent, CSV/XLSX preview/import, camera preview, bounded 8-chunk/16 MiB queue,
ordered retries, backpressure banner, keyboard shortcuts, and visible failures.

Live UI verification (in-app browser against the built server): participant created,
training+retention consent recorded, vocabulary CSV previewed (UTF-8 Nepali, 2 rows)
and imported; Setup/Session/Review/Exports/Dashboard rendered with zero console
errors. A missing `X-NSL-Ingest` header in the web client was found during this check
and fixed. Camera/MediaRecorder capture itself was not exercised (permission prompt).

## Phase 3 — processing: COMPLETE (synthetic)
FFmpeg concat/probe with explicit failed state, exact re-encoded review/export clips,
on-demand MediaPipe worker (60 Python tests, 23 packages), Go orchestration requiring
model assets before deferring to extraction, motion-energy proposals with confidence,
uncertainty and negative candidates; no fixed offsets and no auto approval.

Evidence: `NSL_WORKER_E2E=1 go test ./internal/api -run TestWorkerFeaturePipeline`
produced `features-v1` (model `mediapipe-0.10.35`, 1.1 KB for a blank clip) and a
`proposed` sample. Boundary tests cover static holds, missing landmarks, multiple
signs and anchor fallback. Real NSL footage is still unverified.

## Phase 4 — dataset management: COMPLETE (backend + harness)
Versioned review with optimistic concurrency, on-demand clips, statistics, CSV/JSON/
XLSX manifests, relative paths, checksums verified against bytes, consent-filtered
exports with exclusion reasons, privacy assertion (no participant id in manifests).
Benchmark harness: 30-chunk smoke showed 0 RSS growth; 42 KiB allocated per 256 KiB
chunk. **No 30/60-minute target-device benchmark has been run.**

## Phase 5 — distributed design: COMPLETE (design only)
`docs/DISTRIBUTED-DESIGN.md`; no sync or upload code exists.

## Blockers / unverified
- Camera/MediaRecorder behaviour, browser-internal buffer, Safari/mp4 path.
- 30/60-minute recording memory on the real collection device.
- Real NSL recordings and boundary accuracy against them (consent required).
- MediaPipe handedness assumes mirrored input; unmirrored use may swap hands.

## Latest checkpoint
`8a4f666 docs(state): record complete phase evidence and remaining blockers`
