---
name: nsl-media-playback
description: Implement and verify the single streaming review video, interval looping, playback state and source-frame thumbnails. Load when changing SourcePreview.tsx, media handlers or playback browser tests.
---

# NSL media playback

Review plays the immutable source recording. Nothing in the review path may
render a clip, buffer a whole file, or claim a state the video element is not in.

## Non-negotiable invariants

1. **Exactly one `<video>` element** exists in the editor. Switching samples
   seeks the same element; it never mounts a second player.
2. **Stream the source.** `src` is `GET /sessions/{id}/source` with HTTP range
   support. No Blob, no ArrayBuffer, no clip endpoint, no FFmpeg.
3. **Reflect real element state.** Play/Pause labels derive from
   `onPlay`/`onPause`/`onEnded`, not from the click handler. `onEnded` must clear
   the playing state or restart at the interval start when looping.
4. **Interval ends are enforced during native playback** via
   `requestVideoFrameCallback` (with a fallback). A paused seek is inspection:
   it must not loop back because the target is outside an interval.
5. **Seeking is bounded.** Keep the latest requested source timestamp; coalesce
   `currentTime` writes and replace any queued seek while the decoder is busy.
   Do not make every pointer sample its own asynchronous seek. Source changes
   invalidate old events/callbacks and play results.
6. **Modes are derived.** `proposal` mode is disabled unless
   `autoStartMs`/`autoEndMs` exist; `full` mode removes clamping; the fallback
   is the edited interval.
7. **Speed changes apply to the element** (`playbackRate`) and are reflected if
   the browser changes it.
8. **Pause/resume is serialized.** Volunteer pause/resume commands must queue
   and read engine state only after the previous command settles; a rapid
   pause→resume must not re-issue the same request and leave the session stuck.
9. **Thumbnails are source frames.** `thumbnailUrl` is documented as a source
   midpoint, never a processed clip; caches are consent- and retention-gated.
10. **Gesture intent.** Trimming pauses and stays paused; scrub resumes prior
    playback only when appropriate for the active scope. Outside an interval,
    indicate source inspection explicitly. A 33 ms keyboard seek approximates
    a frame; native frame callback timing is not a frame index.

## Layout requirements

- A dedicated `role="toolbar"` playback row stays visible at 1024×768 and above;
  the video keeps `object-fit: contain` with a minimum height so the control
  stack never covers it.
- Reserve the toggle and tabular clock widths. Internal interval seeks and an
  eligible source-end restart retain playback intent without flashing Play.
  Turning Loop off, pausing or beginning a trim cancels a pending restart.
- The timeline is a separate region below the controls; no absolutely positioned
  overlay may intercept the playback buttons.

## Shared primitives

Use `apps/web/src/components/ui` (`Button`, `Toggle`, `Slider`, `Accordion`,
`Sheet`, `Tooltip`) rather than new one-off controls. They are shadcn-style
components on Radix primitives styled with the project's CSS tokens. Domain
interactions stay custom.

## Test recipe (extend `scripts/qa/browser.spec.ts`)

1. Assert exactly one `video` element per editor page.
2. Click Play twice; assert `video.paused` matches the button label each time.
3. Press Space; assert the same transition without focus in a text field.
4. Switch samples; assert `currentTime` seeks to the new start on the same
   element and the element count stays 1.
5. Toggle Loop off, play to the end, assert pause at the interval end.
6. Change speed; assert `video.playbackRate` equals the selection.
7. At every supported viewport, assert the playback toolbar's bounding box lies
   inside the viewport and `document.elementFromPoint` at the Play button's
   centre resolves inside the toolbar (no timeline interception).
8. On decoded synthetic video, observe at least 20 native return seeks over a
   1.2 s edited interval at 1×. Compare control boxes before, during and after
   looping; assert one mounted video/toolbar, no in-loop pause, no overlapping
   seeks, no unhandled media promise rejection, and ordinary pause at the end
   after unchecking Loop. Check shorter and longer intervals separately.

Fake-camera or synthetic-media results are not physical playback acceptance.
