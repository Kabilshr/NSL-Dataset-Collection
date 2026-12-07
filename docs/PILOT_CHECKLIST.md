# Pilot collection checklist (researcher runbook)

## Completed by development (automated evidence)
- [x] Vocabulary import/preview validation, UTF-8 Nepali.
- [x] Persistent collection configuration; session snapshots.
- [x] NSLxx participant IDs: sequential, durable, non-recycled.
- [x] Atomic session start with operator-attested external consent.
- [x] Durable chunk ingestion, backpressure, recovery (synthetic).
- [x] Consent- and privacy-aware exports (name never exported).

## Requires the researcher (physical)
- [ ] Camera permission granted in Chrome/Edge on the collection laptop.
- [ ] Camera placement: signer centered, face + both hands + upper body in frame.
- [ ] Lighting check on the camera-prep checklist (all green or accepted).
- [ ] 5-label synthetic test session: both repetitions per label.
- [ ] Review generated clips; trim/approve a small batch.
- [ ] Export verification: manifest matches files, checksums pass.
- [ ] 5-minute recording test (operator diagnostics: queue stays near 0).
- [ ] 30-minute and 60-minute memory tests (docs/PERFORMANCE_REPORT.md procedure).
- [ ] External-drive test: register volume, record, unplug mid-session is NOT
      tested deliberately; test graceful finalization instead.
- [ ] Offline test: disconnect network after setup; collection must continue.
- [ ] Real NSL boundary accuracy assessment needs consented recordings.

## Known limits
- Safari/mp4 capture is unverified and disabled by default.
- Handedness assumes mirrored input; unmirrored cameras may swap left/right.
- Live quality checks need locally fetched MediaPipe models (scripts/fetch-web-models.ts).
