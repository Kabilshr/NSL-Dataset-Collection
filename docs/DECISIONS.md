# Decisions

Accepted: React/Vite/Bun, Go, SQLite, FFmpeg, on-demand Python/uv/MediaPipe; local-first;
configurable external storage; three parallel development subagents by default; one
processing worker by default; no fixed trimming.

## Phase 0 (2026-12-07)

- Toolchain: OpenCode 2.4.4, Bun 1.3.14, uv 0.11.14, Python 3.11.9, SQLite 3.54.0.
  Go and FFmpeg were **not installed**; installed project-locally under `.tools/`
  (Go 1.27.4 from go.dev with official SHA-256 verification; FFmpeg 9.1 static build).
  No sudo, no system directories; `.tools/` is gitignored. `doctor` reports both.
- Codec: WebM VP9 preferred, VP8 fallback, no audio; MP4 path feature-detected and
  documented as unverified. Container is validated with ffprobe after finalization.
- Time: MediaRecorder fragments have no exposed PTS; we store client monotonic chunk
  times plus server receive times, fit them to the decoded container timeline, and
  surface the residual. Next events are weak anchors only.
- Durability: chunk acknowledged only after temp write, fsync, atomic rename, dir
  fsync and short DB transaction. Idempotent by `(seq, sha256)`.
- SQLite via pure-Go `modernc.org/sqlite` (no cgo); XLSX via `excelize`.
- Worker: one-shot JSON stdio, protocol v1, writes artifacts atomically, never DB.
- Export defaults: reviewed samples only, active training + retention consent required;
  exclusions recorded with reasons.

Provisional: 720p/30fps/2.5 Mbps profile, 1 s timeslice, 8 MiB chunk cap, 2 GiB low-space
threshold. Validate with real recordings before finalizing.

Open: clock calibration accuracy on target hardware, exact ffprobe fit method eval,
Safari capture support, retention policy wording, target-device 30/60-minute benchmark.
