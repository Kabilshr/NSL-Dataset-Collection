# UI component system

## Decision

The review workspace uses a single shared primitive system in
`apps/web/src/components/ui/`. Components follow the shadcn/ui API and are built
on the same Radix primitives shadcn wraps, styled with the project's existing CSS
tokens. Tailwind is intentionally **not** introduced: its preflight would replace
the application's existing stylesheet architecture, which the brief forbids, and
the project must stay offline and dependency-light. See
`.opencode/skills/shadcn/` (official upstream skill, fetched 2026-12-11) for the
component guidance this follows.

## Migration inventory

| Area | Before | After |
| --- | --- | --- |
| Buttons in Review Editor, bulk, process, negative panels | `.button` markup | `ui/Button` (cva variants) |
| Panel toggles | `.button` + `aria-pressed` | `ui/Toggle` + `ui/Tooltip` |
| Bulk trim slider | two overlaid `<input type=range>` | `ui/Slider` (Radix dual thumb) |
| Sign repetition groups | `<details>`/`<summary>` | `ui/Accordion` |
| Narrow side panels | CSS-only drawers | `ui/Sheet` (Radix Dialog, focus trap) |
| Tooltips | `title` attribute | `ui/Tooltip` |
| Icons | text glyphs | `lucide-react` (ChevronDown, X) |
| Collect, Vocabulary, Recordings, Settings, Exports, Explorer, volunteer flow | `.button` markup, ad-hoc selects/inputs | `ui/Button`, `ui/Input`, `ui/Select`, `ui/Checkbox`, `ui/Table`, `ui/Breadcrumb` |
| Finalize confirmation | `window.confirm` | `ui/AlertDialog` |
| Toasts | inline markup in `App.tsx` | `ui/Toaster` |
| Admin navigation | plain `<button class="nav-button">` | `ui/Button` + nav styles |

## Lazy routes

`App.tsx` loads Vocabulary, Recordings, Review, Explorer, Exports and Settings
with `React.lazy`; Collect and the volunteer recording flow stay eager so a
session never waits on a chunk fetch.

## Repetition status semantics

`SampleBrowser` computes coverage from **all** session samples, independent of the
current search/state/class filter. Per sign group it reports captured, proposed,
approved, rejected and excluded counts plus genuinely missing repetition numbers.
A rejected sample is captured+rejected, never "missing"; only an expected
repetition with no sample row is missing. Original repetition numbers are shown
unchanged. Expected counts come from each **original** sign's session snapshot, so
correcting a label to another sign keeps `from <original sign>` provenance instead
of inheriting the target label's plan.

## Review landing, progress and camera readiness

- `#/review` opens a session queue (`ReviewQueue`) inside the normal admin shell:
  participant code, session date, separate positive/negative progress, review
  status and Start/Continue. It reuses `Recordings`-level session metadata and
  paginates `listSamples`, adding no backend endpoint. `#/review/<id>` still
  opens the editor directly.
- Header progress uses `ReviewProgress`: `Hand` = positive signs,
  `CircleMinus` = negative samples, each `reviewed/total` with a full tooltip and
  accessible name. Denominators come from all session samples, exclude
  `invalid`/`skipped`, and count `reviewed`/`exported` as reviewed. Automatic
  UNKNOWN rows only affect the negative denominator.
- Camera check gates Start on hard prerequisites only (camera stream present, no
  device reopen, storage not blocked). Framing/tracking advisories are stabilized
  over 3 s and never toggle an already-usable Start; one visible hand is enough,
  and state-dependent labels report missing face/upper body. Storage and
  unavailable-model states stay truthful.

## Review Editor sidebars

- The sample browser uses the shared native `Select` and `Input` controls.
  Each option includes its category (`Status: Proposed`, `Type: All`). A compact
  tri-state checkbox with an `All N` count replaces the wordy select-all button;
  it covers only selectable rows (rejected/skipped rows stay disabled) and is
  disabled when the filter has none. The selected count appears only when
  non-zero and includes samples outside the current filter. The current row (surface + accent edge) and bulk selection
  (checkbox + inset ring) have independent indicators. Bulk trim shows the
  candidates for its chosen scope and applies only to annotations included in
  the preview.
- Sign groups show the Nepali label first, the English translation as a clamped
  secondary line (full text in `title`), and the sign ID once in a small chip.
  Coverage is a row of icon-and-number statistics (`Video` captured,
  `CircleDashed` proposed, `CheckCircle2` approved, `XCircle` rejected, `Ban`
  excluded, `CircleAlert` missing). Each statistic is a real button with an
  accessible label and a shared Tooltip; activating it writes the same
  explanation to a live status line, so touch users get the meaning without
  hover. Zero counts are omitted. The group checkbox is a sibling of the
  accordion trigger, never nested inside it, with a 28×28 px hit area, and acts
  only on its currently visible selectable rows.
- Repetition rows are two lines: `Rep N` with a shape-distinct status icon, then
  duration plus optional manual-edit and corrected-label flags. Clicking either
  line activates the sample; flag buttons explain themselves on click/tap. The
  `.sr-only` helper must stay inside a positioned scroll container so it never
  changes document height. Rejected and
  excluded rows stay visually muted; the checkbox column handles bulk selection.
- The inspector leads with the current Nepali label and available English
  translation (or the negative class), followed by review metadata and notes.
  The bottom `Trim`, `Relabel` and `Details` buttons disclose one section at a
  time; details start closed. The context and open controls scroll within the
  sidebar or narrow-screen Sheet. Desktop disclosures leave the playback and
  timeline geometry alone.

Retained custom (domain-specific, not replaceable by a generic control):
timeline intervals, draggable boundaries, whole-interval movement, playhead,
thumbnail track, activity graph, video playback controller, MediaPipe overlay,
annotation versioning, negative reconciliation, Explorer data handling, and the
pixel-persisted timeline separator (it participates in the editor's flex/grid
workspace; replacing it with percentage panels would change the layout model).

## Review timeline workbench

The review toolbar uses shared Buttons, Toggles, Sliders and Tooltips. The
source ruler, thumbnails, positive and negative lanes, historical marks,
activity and playhead use the same visible time range. The action bar stays
outside this resizable area. Active focus, bulk selection, draft coverage and
read-only history use distinct treatments in the existing dark palette.

Annotation actions use the shared Button in a viewport-bounded native dialog
with focus containment and return. Right-click and the toolbar trigger open the
same actions; no new review or mutation handler is introduced by the menu.

## Removed

- `apps/web/src/components/BulkTrimRange.tsx` (custom pointer slider).
- `.bulk-range`, `.bulk-removed`, `.bulk-kept`, `.bulk-handle` CSS.
- `.sample-group`/`.sample-group-head` `<details>` styling.
- `@radix-ui/react-scroll-area` (installed, never adopted).

## Dependencies added

`@radix-ui/react-slider`, `@radix-ui/react-accordion`, `@radix-ui/react-dialog`,
`@radix-ui/react-toggle`, `@radix-ui/react-tooltip`, `lucide-react`,
`class-variance-authority`, `clsx`.

## Bundle impact (production build)

| Metric | Pre-shadcn | After editor migration | After full migration + lazy routes |
| --- | --- | --- | --- |
| Entry JS | 378.20 kB (113.27 gzip) | 494.03 kB (154.14 gzip) | **283.92 kB (88.07 gzip)** |
| Review route | — | — | 110.43 kB (37.12 gzip) |
| Explorer route | — | — | 40.06 kB (12.35 gzip) |
| Recordings / Vocabulary / Settings / Exports | — | — | 6.12 / 5.70 / 5.65 / 5.18 kB |
| CSS | 23.18 kB (5.08 gzip) | 28.67 kB (6.01 gzip) | 29.33 kB (6.06 gzip) |

Route-level splitting more than offsets the Radix runtime: the entry chunk is now
smaller than before any shadcn adoption. `vision_bundle` remains a dynamic
quality-monitor chunk and is unchanged.

## Remaining custom UI

- Timeline intervals/handles, playhead, thumbnail track, activity graph.
- `SourcePreview` playback controller (single streaming video).
- MediaPipe landmark overlay.
- Explorer category/folder navigation and grid/list layout (data-driven).
- `ReviewScreen.tsx` (legacy, unrouted) was deleted after its only test was
  migrated to `ReviewEditor`; `BulkTrimPanel.samples` and four unused
  `SourcePreview` props were removed in the same cleanup.

## Regression coverage

`scripts/qa/browser.spec.ts` verifies migrated screens at 1024/1280/1440/1512/900/480
for overflow, usable controls, dialogs, drawers, playback and persisted edits;
`SampleBrowser.test.tsx` locks the repetition-status semantics.
