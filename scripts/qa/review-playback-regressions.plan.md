# Reviewer-confirmed Review playback regressions

**Seed:** `browser.spec.ts` `beforeEach` creates an isolated synthetic SQLite
database, generated source media, and a temporary loopback server. The
coordinator runs the served Chromium cases as an integration gate; it does not
use participant recordings or a researcher database.

## 1. Last-valid interval across draft inputs

### 1.1 last-valid-start-field-before-invalid-start

**File:** `browser.spec.ts`

1. Select a synthetic sample with persisted `[600, 1800)` bounds.
   - expect: one source video is loaded and the persisted overview/duration agree.
2. Edit Start to a different valid value without approving/saving, then enter
   an invalid Start greater than End.
   - expect: typed invalid Start remains visible; overview, duration, playback
     and slider continue to use the unsaved valid interval.
3. Play the selection and read presented source frames.
   - expect: frames stay inside the most recent valid half-open interval.
4. Compare API writes, sample revisions, and jobs with the initial snapshot.
   - expect: no writes or persisted changes.

### 1.2 last-valid-range-slider-before-invalid-start

**File:** `browser.spec.ts`

1. Drag the accessible Selection start range slider to a different valid
   source timestamp without saving.
2. Enter an invalid Start value.
   - expect: the invalid typed value remains; overview, selection duration,
     slider's last valid interval, and source-frame playback reflect the valid
     range edit.
3. Compare API writes, revisions, and jobs.
   - expect: no persisted changes.

## 2. Normal Play loop cancellation

### 2.1 disable-loop-while-normal-play-restart-seek-pending

**File:** `browser.spec.ts`

1. Enable Loop, start ordinary Play, and deterministically gate the native
   return-to-start seek as playback reaches the selected end.
2. Disable Loop while that restart seek is pending.
   - expect: the video does not return to the start; pausing at selected End is
     acceptable.
3. Start ordinary Play with Loop disabled.
   - expect: the same source video advances beyond selected End without wrapping.
   - expect: frame evidence reflects source playback and one video element stays
     mounted.

## 3. Editing while ordinary playback is active

### 3.1 real-interval-edit-pauses-and-stays-paused

**File:** `browser.spec.ts`

1. Start ordinary Play with Loop disabled and observe actual presented frames.
2. Make a real interval edit through Start/End fields or the range slider.
   - expect: the same source video pauses and stays paused; its time seeks to the
     edited interval as applicable.
3. Type valid and invalid drafts.
   - expect: typing alone makes no API writes, revisions, or jobs.
4. Explicitly click Play.
   - expect: that explicit action resumes ordinary playback.

### 3.2 same-sample-detail-refresh-preserves-playback

**File:** `browser.spec.ts`

1. Start ordinary Loop-off playback on the selected sample.
2. Create a synthetic external metadata revision, then trigger a stale state
   action from the editor and use its same-sample Reload action.
   - expect: playback continues on the same `<video>` and advances across the
     detail refresh; the failed stale write creates no revision or job.
