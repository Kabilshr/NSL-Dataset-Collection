# Physical acceptance checklist (researcher)

## Before every session
- [ ] For normal collection, start in the original `NSL-Dataset-Collection`
      checkout with `bun run start` (stop any earlier server on :8787 first).
- [ ] Settings shows matching **Frontend** and **Backend** commits, and the
      Served UI asset matches the build. If they differ, the wrong build is
      running; do not perform acceptance checks.

Automated evidence exists for: ingest durability, ingestion/recovery, annotation revisions,
bulk trim atomicity, approval invalidation, processing version safety, landmark slicing,
export eligibility/validation, UI workspace (browser, desktop viewport), shortcuts.

## Requires the physical device / camera
- [ ] Camera permission in Chrome/Edge on the collection laptop.
- [ ] Framing: face, both hands, upper body visible; lighting checklist all green.
- [ ] 5-label × 2-repetition test recording; verify continuity across presentations.
- [ ] Try Again on a wrong sign; confirm source contains it and accepted clip excludes it.
- [ ] Review playback: seeking, interval looping, original comparison on the recorded file.
- [ ] Process 1–2 approved samples; verify clip + landmark files; validate export.
- [ ] 30-minute and 60-minute memory tests (record peak RSS for server and browser).
- [ ] External drive: register, record, finalize, remount, re-check.
- [ ] Offline: disconnect network after setup; collection/review/processing must work.
- [ ] Real NSL boundary accuracy with consented, annotated recordings (not automated).
- [ ] Researcher manually checks Dataset Explorer navigation, previews, asset
      availability and review links, including a disconnected external volume.
- [ ] Check source-frame thumbnail clarity, export snapshots and filters on the
      collection device; agree a retention policy for cached participant frames.
- [ ] Check optional landmark alignment and recording performance with a real
      camera and signer; verify the saved recording contains no overlay.
- [ ] Review automatic UNKNOWN proposals, protected attempts and undo/redo on
      consented material before relying on them for research.
- [ ] Drag both bulk-trim handles and confirm the numeric fields, retained
      interval and persisted offsets on the collection laptop.
- [ ] Check every admin screen and the volunteer flow at the collection laptop
      width; confirm the shared controls, dialogs and tables remain usable.
- [ ] Retest dragging on the collection laptop: both handles, whole interval,
       release outside the track, zoomed, and a positive expanding into grey
       UNKNOWN coverage. Researcher drag acceptance is still pending.
- [ ] With the researcher's trackpad and mouse, try horizontal pan, scoped
      pointer-centred zoom, snapping (on and off), manual inspection with Follow
      enabled, and returning to playback. Verify the expected source time stays
      under the pointer when zooming.
- [ ] On the collection laptop and touch device, check trim feedback and
      boundary footage while paused, real-media scrubbing during playback, and
      cancellation by Escape, focus loss, or an interrupted touch gesture.
- [ ] Open annotation actions by right-click, keyboard and touch. Confirm
      protected attempts, approved negatives and unrelated signs stay intact.
- [ ] Resize the timeline and collapse both panels at 1024×768 and below; open
      the Sheet drawers on the tablet/phone widths used in the field.
- [ ] On the collection laptop and a narrow screen, check the Status and Type
      filters, current/selected indicators, bilingual sample overview and
      bottom Trim, Relabel and Details controls using the keyboard.

## Capture a Review Editor playback freeze

1. Use the affected browser and add `?diag=playback` before `#/review/…` in
   the local Review URL. Reload to start a fresh trace.
2. Repeat the actions that caused the freeze with the same recording and
   interval. If a trim would save an annotation revision, use a disposable
   review setup for that step.
3. As soon as playback freezes, click **Export diagnostics** before switching
   samples or recordings, or reloading. The local JSON contains recent playback
   events, timing and build identity; it excludes participant identifiers, media
   URLs and footage. Note the browser version, interval and action sequence separately.
   `frameClock: "none"` means the browser cannot report frame presentation.
   Otherwise `presentedMs` is the last observed frame time; `presentedAtMs`
   shows when it was observed relative to the start of the trace. Neither
   field is proof that a just-completed seek presented its target frame. If the
   browser supports frame reporting but the timestamps are null, no frame
   callback was observed.

## Known limitations
- Safari/mp4 capture unverified and disabled.
- Handedness assumes mirrored MediaPipe input (unmirrored cameras may swap L/R).
- Live quality checks require locally fetched models; otherwise show unavailable.
- Structural dataset validation ≠ sign-language correctness.
- Automated synthetic inspector evidence for 1280×800, 1440×900, 1512×982,
  1024×768, 900×900 and 480×844 is described in
  [AUTOMATED-ACCEPTANCE.md](AUTOMATED-ACCEPTANCE.md).
  Physical layout and researcher acceptance remain pending.
- Pseudonymous facial footage is not anonymous.
