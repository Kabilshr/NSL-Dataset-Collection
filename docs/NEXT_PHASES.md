# Phase tracker (stabilization cycle, 2026-12-07)

Statuses: Pending / In progress / Passed (automated) / Blocked / Requires physical verification.
Automated verification passing does not imply physical-device validation; that distinction is recorded per phase.

| Phase | Status | Evidence / notes |
| --- | --- | --- |
| 1 Audit | Passed (automated) | Root causes identified from code: (a) volunteer flow read the ingest token from `getSession`, which never carries it — only `startSession` does; (b) `CameraPrep` unmount cleanup stopped the shared MediaStream when ownership passed to the recorder (black preview + dead recorder); (c) QualityPanel rendered "Quality: OK" whenever the warning flag was "none", even with zero hands. Reproduced by inspection + Go regression test. |
| 2 Recording pipeline | Passed (automated); physical pending | `beginRecording` now calls idempotent `startSession` and fails fast without a token; `TestSessionStartIssuesIngestToken` locks the contract; CameraPrep transfers stream ownership (transferredRef) so cleanup cannot kill the recording. Mock-camera engine tests + Go integration cover chunk/event persistence; real camera run pending. |
| 3 Camera checklist | Passed (automated); physical pending | Truthful bilingual checklist (pass ✓ / pending ○ / warn ⚠ / unavailable –) with real lighting luminance sampling; unit tests assert no fabricated OK and unavailable marking. Legibility at distance pending physical check. |
| 4 Volunteer recording UI | Passed (automated); visual pending | Warning-only quality line while recording; all diagnostics (queue, chunks, codec state, retries, errors) in an operator panel on key D, closed by default; duplicate-next guard unchanged; D conflicts with no recording shortcut. |
| 5 Workflow validation | Partially passed | Go integration covers collect→reserve→start→chunks→events→finish→proposal→review→export incl. replays and privacy. Browser walkthrough of admin + volunteer entry done; full 5-label synthetic recording requires a permission-granted camera (pending). |
| 6 Processing/segmentation | Pending | Prior synthetic evidence stands (worker 60 tests, boundary tests); multimodal coverage audit + evaluation tooling not yet re-run this cycle. |
| 7 Review/exports | Pending re-audit | Export privacy/consent tests exist; review UX refinements not yet revisited. |
| 8 Performance | Pending | Existing harness (per-chunk 42 KiB, 30-chunk smoke 0 RSS growth) + M3 target: 5/30/60-minute browser benchmarks pending. |
| 9 Storage/offline | Pending | Volumes, low-space, recovery implemented; external-drive and offline walkthroughs pending. |
| 10 Pilot readiness | Pending | See docs/PILOT_CHECKLIST.md. |
