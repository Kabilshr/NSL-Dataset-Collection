# Phase tracker (stabilization cycle, 2026-12-07)

Final integrity work: **partial**. Annotation repair/history fixes have synthetic
tests; the thumbnail recording guard remains non-atomic. UNKNOWN export grouping
and researcher/physical acceptance remain open.
Researcher and physical-device acceptance have not been performed.

Shared components: all admin screens and the volunteer flow use `components/ui`;
routes are lazy. Researcher and physical checks remain pending.

Dataset Explorer: source-frame thumbnails, metadata filters, registration coverage
and manifest-backed export files implemented and synthetically exercised.
Researcher acceptance and physical storage checks remain pending. Actual file
availability and validation, unregistered history, target configuration, full
storage accounting and large-inventory performance remain open.

Statuses: Pending / In progress / Passed (automated) / Blocked / Requires physical verification.
Automated verification passing does not imply physical-device validation; that distinction is recorded per phase.

| Phase | Status | Evidence / notes |
| --- | --- | --- |
| 1 Audit | Passed (automated) | Root causes identified from code: (a) volunteer flow read the ingest token from `getSession`, which never carries it — only `startSession` does; (b) `CameraPrep` unmount cleanup stopped the shared MediaStream when ownership passed to the recorder (black preview + dead recorder); (c) QualityPanel rendered "Quality: OK" whenever the warning flag was "none", even with zero hands. Reproduced by inspection + Go regression test. |
| 2 Recording pipeline | Passed (automated); physical pending | `beginRecording` now calls idempotent `startSession` and fails fast without a token; `TestSessionStartIssuesIngestToken` locks the contract; CameraPrep transfers stream ownership (transferredRef) so cleanup cannot kill the recording. Mock-camera engine tests + Go integration cover chunk/event persistence; real camera run pending. |
| 3 Camera checklist | Passed (automated); physical pending | Truthful bilingual checklist (pass ✓ / pending ○ / warn ⚠ / unavailable –) with real lighting luminance sampling; unit tests assert no fabricated OK and unavailable marking. Legibility at distance pending physical check. |
| 4 Volunteer recording UI | Passed (automated); visual pending | Warning-only quality line while recording; all diagnostics (queue, chunks, codec state, retries, errors) in an operator panel on key D, closed by default; duplicate-next guard unchanged; D conflicts with no recording shortcut. |
| 5 Workflow validation | Passed (automated) | Go integration covers collect→reserve→start→chunks→events→finish→proposal→review→export incl. replays and privacy. Full five-label × 2-repetition session driven through the real API (`TestFullFiveLabelSyntheticSession`): 30 timeline events, exactly 10 distinct proposed samples, participant/session traceability. Browser-level fake-camera (Chromium --use-fake-device-for-media-stream) is unavailable in the in-app browser; that run remains a physical/flagged-browser task. |
| 6 Processing/segmentation | Passed (automated) | Facial motion now contributes to activity (facial continuation keeps held signs alive; hands dominate); boundary evaluation tooling added (`internal/boundary/eval.go`: start/end error, IoU, missed/excess frames, aggregation) with deterministic tests. Handedness convention verified: MediaPipe mirrored-input label documented, `handedness_unknown` tracked, never silently flipped (workers/vision/features.py + README). Landmark coverage: hands 2×21, pose 33 (shoulders/arms), face 478 — covered by 60 worker tests. Real-NSL accuracy still requires annotated recordings. |
| 7 Review/exports | Passed (automated) | Review gained J/K next/previous sample navigation; trim/approve/reject/versions/negatives verified by existing API tests (update, versions, exports, manifest checksums, privacy). |
| 8 Performance | Passed (automated smoke) | 60-chunk/60-second loopback run: RSS growth 0 KB (baseline 19 072 → peak 19 072 KiB). Leak audit: all timers cleared, quality monitor + engine + stream disposed on unmount, no external URLs. M3 browser-encoder benchmarks remain physical. |
| 9 Storage/offline | Passed (automated) | Missing-volume ingest now returns 503 `storage_unavailable` with a clear message (`TestStorageFailureSurfacesClearly` + typed `ErrStorageUnavailable`); path traversal and low-space handling covered earlier. Offline: no external URLs in the web app; models served from local /models; processing uses local ffmpeg/uv. Physical external-drive test pending. |
| 10 Pilot readiness | Passed (automated portion) | Full regression suite green; production build verified; pilot checklist separates completed vs researcher-run items. |

## Review editor redesign (non-destructive annotation workspace)

| Phase | Status | Notes |
| --- | --- | --- |
| 0 Audit + contract | Passed | docs/REVIEW-EDITOR-CONTRACT.md locked; invariants chosen to preserve existing recording safeguards. |
| 1 Versioned annotations | Passed (through Stage 6 approval/asset safety; editor UI + deferred processing pending) | Existing schema adapts (samples/sample_versions/media_assets with version keys). |
| 2 Source-based preview | Passed | SourcePreview component integrated into Review; implicit clip generation removed. |
| 3 Workspace + timeline | Passed (core) | Workspace, timeline, thumbnails, drag trimming, bulk UI. | Thumbnails disk-cached; activity track collapsible. |
| 4 Individual editing | Pending | No FFmpeg during editing; autosave new revisions. |
| 5 Bulk trim | Passed (UI + backend) | Double-ended slider, separate include flags, preview. |
| 6 Autosave + undo/redo | Pending | Operation history as revisions; refresh-safe. |
| 7 Activity track | Passed | Activity API + collapsible strip with gaps. | Reuse features-v1 artifact; missing data ≠ inactivity. |
| 8 Negative annotation | Passed (manual + suggestions) | Manual creation validated; suggestions non-persisted. |
| 9 Keyboard review | Pending | Mappings in contract; approve-advance after save. |
| 10 Deferred processing | Passed | Explicit Process API/UI, snapshot jobs, states, validation. |
| 11 Landmarks + export | Passed (core) | Landmark slicing, effective-label manifests, format options, validation. |
| 12 Perf/accessibility | Automated (six viewports) | 1024/1280/1440/1512/900/480 assertions: no overflow, controls visible, drawers, resize. Physical pending. | One video element; bounded caches. |
| 13 Regression/E2E | Pending | Decoded-frame + SSIM + browser workflows. |
| 14 Docs/integration | Passed | workflows, physical checklist, handoff. | Skills + README update at completion. |
