# Project acceptance audit — 2026-12-13

Audited application baseline: `b676d781a3fcb1eb3efceeb77cf9c8555780b380`. The local detailed report is `dev-artifacts/project-audit/final-report.md`; raw traces, logs and fixture outputs are kept outside Git. No production implementation changes were made for this audit.

## Readiness

| Area | Verdict |
|---|---|
| Software implementation | Local collection, versioned annotation, processing and export are implemented. Release-blocking defects remain. |
| Automated acceptance | Baseline passed: 209 web tests plus contracts, typecheck, Go tests and vet; 54 direct and 54 normally served browser cases; 13 recovery cases; build; 60 offline Python worker tests. |
| Physical research collection | Hold routine collection until durable ingest and storage recovery are corrected and the device/drive pilot passes. |
| Annotation acceptance | Researcher’s post-seek playback stall remains open. Test on the affected workflow before relying on interval review. |
| Dataset production and training | Release not cleared; current consent enforcement, reviewed boundary accuracy, actual asset validation and training split/coverage gates are outstanding. |

## Release blockers and work order

1. **P0, sustained review playback:** Short indexed and real synthetic MediaRecorder sources sought and presented frames in the served Chrome editor and standalone video. Byte-exact 206/416 behavior was verified separately on 24-second and 20-minute WebM sources. The reported stall was not reproduced in those tests; neither HTTP success nor a missing container index identifies its cause. Compare native and editor behavior on the same long timecoded recorder source, then validate the affected workflow locally with the researcher. Keep originals immutable.
2. **P0, acknowledged-chunk integrity:** Disposable characterizations reproduced a rejected writer replacing acknowledged bytes and unavailable storage removing database entries for intact chunks. Make publication no-replace; verify row/file hashes and distinguish temporarily unavailable volumes from confirmed missing data, with atomic recovery metadata.
3. **P1, export consent and provenance:** Prevent disabling mandatory consent, recheck at publish, enforce sharing policy, and design withdrawal/retention across sources, derivatives and snapshots. Verify current approved assets and inspect an authorized sample export. Metadata hashes alone do not establish dataset quality.
4. **P1, reliability:** Make migrations restart-safe; report disk sync failures; process all eligible rows beyond the first 500; correct documented timing assumptions (unfitted capture anchors, fixed fallback window, landmark sampling grid vs original frame PTS).

Physical acceptance remains in [PHYSICAL-ACCEPTANCE.md](PHYSICAL-ACCEPTANCE.md): real signer/camera, 30/60-minute wall-clock endurance, touch/trackpad, external mount and offline operation, human boundary validation and actual export inspection.
