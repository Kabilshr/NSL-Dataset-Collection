---
name: quality-gates
description: Test recording integrity, resource use and review
---
Use with `nsl-dataset-integrity`, `nsl-dataset-privacy` and `nsl-dataset-ml-readiness` for dataset acceptance, and `nsl-recording-reliability` for recovery gates. Never weaken an assertion or add skips/retries/timeouts to obtain a pass.

Unit/integration/end-to-end tests with synthetic clips and fixtures; simulate disk full, drive unplug, duplicate/out-of-order chunks, browser crash, camera disconnect, process restart, malformed CSV/XLSX and Unicode. Benchmark 30/60 minute captures on target M3 8GB: sample browser+Go RSS, system memory pressure, queue bytes, frame gaps, CPU, disk throughput and integrity. No Python/FFmpeg analysis while recording by default. Report measured peak and trend, not theoretical guarantees. No real signer data in tests. Verify single-command startup and shutdown and offline operation.
