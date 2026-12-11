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

Retained custom (domain-specific, not replaceable by a generic control):
timeline intervals, draggable boundaries, whole-interval movement, playhead,
thumbnail track, activity graph, video playback controller, MediaPipe overlay,
annotation versioning, negative reconciliation, Explorer data handling, and the
pixel-persisted timeline separator (it participates in the editor's flex/grid
workspace; replacing it with percentage panels would change the layout model).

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

| Metric | Before migration | After migration |
| --- | --- | --- |
| Main JS (`index-*.js`) | 378.20 kB (113.27 kB gzip) | 494.03 kB (154.14 kB gzip) |
| CSS | 23.18 kB (5.08 kB gzip) | 28.67 kB (6.01 kB gzip) |

The increase is the Radix dialog/accordion/slider/tooltip/toggle runtimes. It is
local, offline and tree-shaken; it is reported rather than hidden.

## Remaining legacy UI

Recordings, Vocabulary, Settings, Exports list, Explorer and the volunteer flow
still use their original markup. They are functional and tested; migrating them
is follow-up work so this change does not rewrite screens outside the review
workspace.
