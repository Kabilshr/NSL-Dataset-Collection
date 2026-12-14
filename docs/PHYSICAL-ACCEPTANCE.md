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
- [ ] On the affected recording in the researcher's browser, seek with the
      native video controls. Edit a sign's start/end and use **Play Selection**.
      Confirm it pauses near the end and that the source still plays normally.
- [ ] Select two or more signs, approve them with **Approve & Next**, reload,
      and confirm the intervals and approval state persisted. Use **Export
      Approved Clips** and play the exported MP4s independently; confirm labels
      and clip contents match the chosen intervals. Validate the export.
- [ ] Separately verify clip and landmark export when landmarks are required.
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
- [ ] On consented material, verify the simple start/end range and numeric
      fields agree and that a draft edit does not save until approved.
- [ ] Check every admin screen and the volunteer flow at the collection laptop
      width; confirm the shared controls, dialogs and tables remain usable.
- [ ] On the laptop and narrow screens, check that the native controls,
      start/end fields, **Play Selection**, and **Approve & Next** are
      reachable with the keyboard.

## If playback freezes

Use the affected browser and recording, and try the same timestamp with the
native video controls. Note the browser version, interval, build identity from
Settings and exact action sequence. Record whether the native controls also
stall. Keep the recording on the research machine. Previewing a draft does not
write an annotation; use a disposable review setup if the reproduction would
change an original approval.

## Known limitations
- Safari/mp4 capture unverified and disabled.
- Handedness assumes mirrored MediaPipe input (unmirrored cameras may swap L/R).
- Live quality checks require locally fetched models; otherwise show unavailable.
- Structural dataset validation ≠ sign-language correctness.
- Automated synthetic review layout coverage for 1280×800, 1440×900, 1512×982,
  1024×768, 900×900 and 480×844 is described in
  [AUTOMATED-ACCEPTANCE.md](AUTOMATED-ACCEPTANCE.md).
  Physical layout and researcher acceptance remain pending.
- Pseudonymous facial footage is not anonymous.
