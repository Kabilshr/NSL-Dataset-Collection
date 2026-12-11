---
name: nsl-responsive-editor
description: Keep the NSL review workspace compact and usable from 1024px desktop down to a phone, with collapsible panels, a resizable timeline and a persistent bottom action bar. Load when changing ReviewEditor.tsx, editor layout CSS or viewport acceptance tests.
---

# NSL responsive editor

The review workspace is a research instrument: one large signer frame, compact
chrome, and the primary decision (`Approve & next`) always reachable at the
bottom. Responsiveness must never crop the signer or hide a control.

## Layout contract

| Region | Desktop (≥961px) | Narrow (≤960px) | Phone (≤640px) |
| --- | --- | --- | --- |
| Header | 42px, back + participant + save + panel toggles | same | hide progress hint |
| Samples | 200–232px column, own scroll | overlay drawer, toggled | overlay drawer |
| Video | largest region, `object-fit: contain` | full width | full width, min 160px |
| Inspector | 226–258px column, own scroll | overlay drawer | overlay drawer |
| Timeline | resizable 140–420px, persisted | same | max 38vh |
| Action bar | single row, 52px | wrapping | two stacked rows |

## Invariants

1. `Approve & next` is the primary bottom action in every layout. Secondary
   actions may wrap or scroll horizontally; they may not push it off-screen.
2. `body`/`.editor` never scroll horizontally. Assert
   `scrollWidth <= clientWidth + 1` at every tested width.
3. Side panels and the inspector scroll independently of the video.
4. Collapsed panels are `display: none` (not zero-width ghost columns) and their
   toggle exposes `aria-pressed` plus `aria-controls`.
5. The timeline resizer is a `role="separator"` with keyboard support
   (ArrowUp/ArrowDown ±20px) and a clamped range (140–420px, never more than the
   viewport allows). Persist the height locally.
6. The video keeps the complete signer frame: `object-fit: contain`, no
   `object-position` cropping, no zoom, no mirrored review footage.
7. The playback toolbar stays visible and clickable; the timeline sits below it
   and must not overlay it.
8. Panels open by default only when there is width for them; on narrow screens
   they start closed.
9. Bulk, negative and process panels are fixed overlays that stay inside the
   viewport and scroll internally on short screens.

## Shared primitives

Use `apps/web/src/components/ui` (`Button`, `Toggle`, `Slider`, `Accordion`,
`Sheet`, `Tooltip`) rather than new one-off controls. They are shadcn-style
components on Radix primitives styled with the project's CSS tokens. Domain
interactions stay custom.

## Test recipe (extend `scripts/qa/browser.spec.ts`)

1. Capture 1024×768, 1280×800, 1440×900, 1512×982, 900×900 (narrow) and
   480×844 (mobile); assert no horizontal overflow at each.
2. Assert the playback toolbar and action bar bounding boxes are inside the
   viewport, and the video's rendered height is at least 120px.
3. Toggle both panels; assert the sidebar/inspector are hidden, the video width
   grows, and toggling restores them.
4. Drag the timeline resizer; assert height changes, is bounded, survives reload.
5. On narrow/mobile, assert drawers start closed, open on toggle, and do not
   cover the action bar's buttons after closing.
6. Assert the signer frame is not clipped: the video element's
   `object-fit` is `contain` and its box lies fully inside the centre region.

Screenshots support the assertions; they never replace them.
