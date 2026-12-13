---
name: nsl-timeline-interactions
description: Implement and verify pointer, keyboard and range interactions in the NSL timeline, bulk trim slider and interval drags. Load when changing Timeline.tsx, BulkTrimRange.tsx, BulkTrimPanel.tsx or their browser acceptance tests.
---

# NSL timeline interactions

The timeline and the bulk-trim slider are the two places where a researcher can
silently destroy annotation truth. Treat every interaction as an audited
mutation, not a visual gesture.

## Non-negotiable invariants

0. **The interval must move under the pointer.** Render the active interval
   from the live drag preview, never only from persisted samples. A gesture that
   changes the inspector draft but not the interval reads as "not draggable".
1. **One revision per completed gesture.** Pointer down → move → up inside one
   gesture produces exactly one persisted edit. A cancelled gesture (Escape,
   pointer cancel, lost capture) produces none and restores the draft.
2. **Commit the gesture, not the render.** Never read boundaries back from
   `samples` during pointer-up; the prop array is stale until the parent refetch.
   Keep the live `{start, end}` in the pointer ref (see `Timeline.tsx`
   `dragBounds`/`endDrag`).
3. **Window-level pointer ownership.** Observe `pointermove`/`pointerup`/
   `pointercancel` on `window`, keyed by `pointerId`. Pointer capture on the
   track is only a convenience: if `pointerup` happens outside the short track
   (header, inspector, outside the window) and the drag state is not cleared,
   every later drag is ignored and a stale drag mutates the wrong interval.
   Clear on `pointerup`, `pointercancel`, `Escape` and window blur.
4. **Clamp to the recorded attempt window and say so.** A whole-interval move
   or handle drag is limited to `attemptStartMs…attemptEndMs` (source bounds for
   negatives). When clamping occurs, show a visible message such as
   "Limited to the recorded attempt window …". Never silently snap back.
4. **Offsets stay absolute.** Bulk trim offsets are measured from the automatic
   proposal (`autoStartMs`/`autoEndMs`), never from the currently edited value and
   never cumulative across repeated applies.
5. **Lanes.** Render positives and negatives/UNKNOWN in two compact rows.
   Rejected/skipped intervals are thin, striped, non-interactive history bars;
   they must not look like active overlaps or intercept handles.
6. **Two handles, one track.** Beginning trim grows left→centre, ending trim
   grows right→centre; the retained interval is between them. Never let one
   handle's drag mutate the other offset.
6. **Number and handle share one state.** Numeric inputs, slider handles and the
   preview all read the same `beginMs`/`endMs` values. There is no second source
   of truth.
7. **Ruler and playhead.** The ruler scrubs on pointer down and drag; the
   playhead grip is a distinct draggable control. Neither creates revisions.
8. **Keyboard parity.** Handles are `role="slider"` with `aria-valuemin/max/now`,
   arrow keys ±1 step, PageUp/PageDown ±10 steps, Home/End to the extremes, and
   `preventDefault` so the page does not scroll.
8. **Protected intervals stay protected.** Overlap and rejected-attempt rules are
   enforced server-side; the UI must surface the skip reason instead of retrying.

## Editing, selection and navigation

- Apply trim and move on the immutable source millisecond axis. Clamp to the
  verified source duration, the attempt window when present and protected
  claims. Half-open intervals can touch. A whole-interval move retains duration
  and never ripples into neighboring signs. Do not widen legacy attempt windows.
- Show live geometry, inspector bounds, preview footage and adjustment feedback
  from transient state. Keep it out of blur-save and decision paths. Return only
  the final changed bounds through the versioned commit; keep the server's
  rejection visible and drop the preview if it fails.
- A selectable annotation can become the inspector target regardless of the
  Samples filter. Active target and bulk selection are independent; Cmd/Ctrl
  toggles a bulk item and Shift selects a chronological range.
- Snap at a five-CSS-pixel tolerance, translated to source time from the current
  track measurement. Never substitute a snap that makes an illegal interval.
  The guide and final edit use the same snapped millisecond value.
- Automatic coverage is identified by `negative-coverage-v1`, `editSource:
  automatic` and `state: proposed`; UNKNOWN and other class labels alone do not
  establish provenance. Draft gaps never write. After a successful edit, read
  the affected coverage from the server without requiring a reload.
- Freeze the coordinate map for a pointer gesture. The ruler, thumbnails,
  lanes, protected marks, activity and playhead always share the visible
  source range. Panning or zooming changes only that range.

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
2. Assert the **interval bounding box** changes before `mouse.up` — this is the
   regression that synthetic tests previously missed.
2b. Release a drag outside the track, then start a second drag and assert it
   still works (stale-drag guard).
2c. Drag past the attempt window and assert the clamp message plus no revision.
3. Assert exactly `version + 1` after release and the exact persisted
   `startMs`/`endMs` derived from the drag displacement.
4. Press Escape mid-drag; assert no version change.
5. Assert Undo restores the pre-drag bounds and Redo restores the committed ones.
   Count revisions via the sample's `versions` length: exactly one per gesture.
6. Reload and assert the committed bounds survive.
7. For the bulk slider, drag both handles, assert both numeric fields, apply,
   assert per-sample offsets from `autoStartMs`/`autoEndMs`, then Undo/Redo.

Report the actual measured values. A screenshot alone is not acceptance.
