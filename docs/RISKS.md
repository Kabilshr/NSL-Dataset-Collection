# Risk register

| Risk | Impact | Mitigation | Status |
| --- | --- | --- | --- |
| Go and FFmpeg were absent from PATH | No build/gates | Project-local toolchain in `.tools/` (no sudo); `doctor` reports both; document for user | Mitigated locally |
| MediaRecorder timestamps are coarse | Boundary error | Monotonic chunk clock + container fit; store residual; review required | Open, needs device data |
| WebM fragment concatenation unsupported by a browser build | Corrupt source | ffprobe validation after finalize; explicit failed state; tested with synthetic WebM | Open |
| Safari mp4 fragments | Unverified path | Feature-detect, mark container, best-effort remux, do not promise support | Open |
| 2.5 Mbps 720p may lose finger detail | Unusable NSL data | Configurable profile + pilot validation with signers before finalizing | Open |
| MediaPipe wheel availability on Python 3.11 arm64 | No features | uv venv pinned; worker health check; features optional, does not block collection | To verify |
| Long sessions exceed memory | OOM | Bounded chunk queue, streaming writes, no whole-session buffers; benchmark harness | Implementation pending |
| Disk full / external volume removal | Data loss | Free-space gates, durable ack, explicit failure, recovery on restart | Design locked |
| Automatic boundary heuristics wrong | Bad labels | Proposals only, confidence + uncertainty, mandatory review, negatives catalogued | Design locked |
| Participant re-identification | Privacy | Pseudonymous codes, no PII fields, local-only, consent scopes and revocation | Design locked |
| Consent revocation after export | Retained copies | Exports record consent version; revocation blocks future exports only, retention documented | Policy open |
| XLSX parsing differences | Import errors | Preview + validation, UTF-8, both csv and xlsx fixtures | Implementation pending |
| Clock drift across 20+ minutes | Boundary error | Offset sampling at start/end, residual reported, review | Open |
| SQLite contention between HTTP and worker | 5xx | Single writer pattern, short transactions, WAL, busy timeout | Design locked |
| Target hardware unknown | No memory claim | Benchmark harness + documented device matrix; no fabricated numbers | Open |
