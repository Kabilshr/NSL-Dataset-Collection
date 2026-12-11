---
name: nsl-timeline-interactions
description: Implement and verify pointer, keyboard and range interactions in the NSL timeline, bulk trim slider and interval drags. Load when changing Timeline.tsx, BulkTrimRange.tsx, BulkTrimPanel.tsx or their browser acceptance tests.
---

# NSL timeline interactions

The timeline and the bulk-trim slider are the two places where a researcher can
silently destroy annotation truth. Treat every interaction as an audited
mutation, not a visual gesture.

## Non-negotiable invariants

1. **One revision per completed gesture.** Pointer down → move → up inside one
   gesture produces exactly one persisted edit. A cancelled gesture (Escape,
   pointer cancel, lost capture) produces none and restores the draft.
2. **Commit the gesture, not the render.** Never read boundaries back from
   `samples` during pointer-up; the prop array is stale until the parent refetch.
   Keep the live `{start, end}` in the pointer ref (see `Timeline.tsx`
   `dragBounds`/`endDrag`).
3. **Pointer capture.** Capture on the element that received `pointerdown`, and
   ignore events whose `pointerId` differs. Release on up/cancel.
4. **Offsets stay absolute.** Bulk trim offsets are measured from the automatic
   proposal (`autoStartMs`/`autoEndMs`), never from the currently edited value and
   never cumulative across repeated applies.
5. **Two handles, one track.** Beginning trim grows left→centre, ending trim
   grows right→centre; the retained interval is between them. Never let one
   handle's drag mutate the other offset.
6. **Number and handle share one state.** Numeric inputs, slider handles and the
   preview all read the same `beginMs`/`endMs` values. There is no second source
   of truth.
7. **Keyboard parity.** Handles are `role="slider"` with `aria-valuemin/max/now`,
   arrow keys ±1 step, PageUp/PageDown ±10 steps, Home/End to the extremes, and
   `preventDefault` so the page does not scroll.
8. **Protected intervals stay protected.** Overlap and rejected-attempt rules are
   enforced server-side; the UI must surface the skip reason instead of retrying.

## Geometry rules

- Convert client X to milliseconds with the measured track (or half-track)
  width, never with a hard-coded pixel constant.
- Clamp the minimum retained duration (100 ms in `Timeline`) and the maximum
  offset (`min(5000, 40% of the shortest candidate interval)` for bulk trim).
- Keep handles inside the track after viewport resize; recompute on pointer
  down, not on render.

## Shared primitives

Use `apps/web/src/components/ui` (`Button`, `Toggle`, `Slider`, `Accordion`,
`Sheet`, `Tooltip`) rather than new one-off controls. They are shadcn-style
components on Radix primitives styled with the project's CSS tokens. Domain
interactions stay custom.

## Test recipe (extend `scripts/qa/browser.spec.ts`)

1. Drag each handle with real `page.mouse` events (not `dispatchEvent`).
2. Assert the numeric input value equals the handle position before release.
3. Assert exactly `version + 1` after release and the exact persisted
   `startMs`/`endMs` derived from the drag displacement.
4. Press Escape mid-drag; assert no version change.
5. Assert Undo restores the pre-drag bounds and Redo restores the committed ones.
6. Reload and assert the committed bounds survive.
7. For the bulk slider, drag both handles, assert both numeric fields, apply,
   assert per-sample offsets from `autoStartMs`/`autoEndMs`, then Undo/Redo.

Report the actual measured values. A screenshot alone is not acceptance.
