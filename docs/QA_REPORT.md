# QA report (stabilization cycle)

## Reproduced and fixed
1. "missing or invalid ingest token" — the volunteer recording path obtained its
   token from `GET /sessions/{id}`, which never returns it (by design, token only
   on create/start). Recording init then uploaded with `undefined` → 403 on every
   chunk → engine error state → controls disabled. Fix: `beginRecording` calls the
   idempotent `POST /start` (returns the same token on re-entry) and refuses to
   record without one. Regression: `TestSessionStartIssuesIngestToken` (also pins
   that `getSession` keeps the token hidden).
2. Black preview after starting recording — `CameraPrep`'s unmount cleanup called
   `stopStream` on the very stream handed to the recorder when the phase changed
   to recording, killing the tracks under the active MediaRecorder. Fix: stream
   ownership is transferred explicitly (`transferredRef`); cleanup only stops
   streams it still owns. Physical-camera confirmation pending.
3. "Quality: OK" with zero hands — the old panel mapped "no warning" to "OK".
   The checklist now renders per-item pass/pending/warn/unavailable states from
   real measurements and never prints a global OK; unit tests pin both the
   zero-hands and unavailable-models renderings.
4. Technical clutter for volunteers — queue/landmark/codec details moved into a
   hidden operator diagnostics panel (key D, closed by default); volunteers see
   only actionable bilingual warnings plus prominent critical failures.

## Verified by automation
- Go: full suite green (includes collection flow, privacy-in-exports, recovery,
  state machine, sequence events).
- Bun: 56 tests green (engine, queue, mime, hash, events, screens, checklist).
- contracts:check, doctor, build all green this cycle.

## Not yet verified
- Real camera capture end-to-end (permission-granted run).
- Multi-viewpoint responsive screenshots (only desktop session available).
- Long-session memory on the M3 (see docs/PERFORMANCE_REPORT.md).
