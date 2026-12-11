# Audit findings — final status after integration

Findings refer to the audit baseline `d441f272`. Status below was established on
branch `integration/automated-acceptance`; characterization tests were changed
into regression tests asserting corrected behaviour. “Automated” means the named
synthetic harness or Go test passed. It is not researcher or physical acceptance.

| ID | Final status | Evidence |
| --- | --- | --- |
| QA-01 | **Fixed (automated)** | `qa:recovery` asserts bulk redo restores edited boundaries as `proposed`, rejects processing; legacy bulk redo entries are normalised. |
| QA-02 | **Fixed (automated)** | `qa:recovery` cross-volume export succeeds; inputs resolve through each sample's own session volume. |
| QA-03 | **Fixed (automated)** | Proposal application records comparison and attempt windows; `qa:recovery` asserts them immediately after proposals. |
| QA-04 | **Fixed (automated)** | OS ownership lock allows one runner; restart reclaims abandoned leases. `qa:recovery` and interrupted-export inventory pass. |
| QA-05 | **Fixed (automated)** | Repair preserves reviewed manual intervals; `qa:recovery` asserts unchanged state, bounds and version. |
| QA-06 | **Fixed (automated)** | Interrupted sessions with durable chunks can be finished without new capture; hard-restart recovery passes. |
| QA-07 | **Fixed (browser)** | Pointer-captured drag bounds commit exactly once; browser start/end/move drags persist intended values, Escape creates no revision. |
| QA-08 | **Fixed (automated)** | Selected scope sends selected IDs; empty selection is a 400. Processing UI passes in the browser suite. |
| QA-09 | **Fixed (browser)** | Presentation is height-constrained; the dialog fits all four viewport sizes. |
| QA-10 | **Fixed (automated)** | Review source and timeline thumbnails use registered-file containment and symlink rejection. |
| QA-11 | **Fixed (automated)** | Validation compares manifest-v3 CSV, XLSX and checksum list against the JSON manifest. |
| QA-12 | **Fixed (browser)** | Review exposes a negative-class select; the negative annotation browser flow passes. |
| QA-13 | **Fixed (automated)** | Class changes invalidate approval transactionally; edit, undo, redo and processing eligibility are asserted. |
| QA-14 | **Fixed (browser)** | Summary derives work from actual asset readiness; browser enables, runs and observes a fresh approval. |
| QA-15 | **Fixed (browser)** | Preview sizes the video around its complete control stack; Start is clickable at all four viewports. |
| QA-16 | **Fixed (automated)** | Export copies verify registered size and checksum for video and landmarks; tampering both fails the export. |

## Verified in this integration

- All 16 findings above re-ran against the combined revision; no finding was
  accepted on code inspection alone where a harness existed.
- New end-to-end test: automatic UNKNOWN coverage → classify → approve → process
  → export video-only, landmark-only and combined under `UNKNOWN` → validate,
  followed by same-size landmark tampering being rejected.
- Same-size video replacement is rejected before publication.
- A hard-killed export left 7 partial files; restart rebuilt all 1,000 and
  published a complete export with the abandoned staging directory removed.

## Deliberately deferred

- Interrupted exports restart from scratch; resumable copying is not claimed.
- NPZ landmarks, cloud sync, collection targets and unregistered-file discovery
  remain out of scope.
- Researcher manual and physical-device acceptance remain pending.
