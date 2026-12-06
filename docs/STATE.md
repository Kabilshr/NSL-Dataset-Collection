# Project state

## Phase 0 — bootstrap: COMPLETE (2026-12-07)
Verified — OpenCode 2.4.4; Bun 1.3.14; uv 0.11.14; Python 3.11.9; SQLite 3.54.0;
macOS 27.2.1 arm64. Go and FFmpeg were missing from PATH, so Go 1.27.4 and FFmpeg 9.1
were provisioned project-locally in `.tools/` (gitignored, no sudo, Go SHA-256 verified).
Agent and skill discovery confirmed against the installed runtime.

Locked contracts: `packages/contracts/openapi.yaml` (33 paths), `src/types.ts`,
`src/worker.ts`; `docs/SCHEMA.md`, `docs/RECORDING-PROTOCOL.md`, `docs/RISKS.md`.
Gate evidence: `bun run contracts:check` -> "contracts OK: 33 paths, 35 schemas";
`bunx tsc -p packages/contracts --noEmit` -> clean.

## Phase 1 — foundation: COMPLETE (backend + scripts)
Implemented Go service (SQLite migrations, durable streamed chunk ingest, session
state machine, vocabulary CSV/XLSX parsing, participants/consent, settings, volumes,
SSE bus, job runner, graceful shutdown) and Bun scripts: setup, doctor, dev, build,
start, test, benchmark. Evidence: `go build ./...`, `go vet ./...`, `go test ./...`
(all packages pass), synthetic end-to-end test passes.

## Phase 2 — collection: backend COMPLETE, UI in progress
Streamed chunks with 8 MiB cap, idempotent replay, gap and conflict rejection,
ingest token, event timeline, pause/resume/finish, recovery that truncates missing
chunk rows, disk availability checks, automatic provisional/job creation. Synthetic
collection test verifies ffprobe decodability, source byte equality, proposal output
and recovery. UI is being completed in apps/web.

## Phase 3 — processing: COMPLETE (synthetic evidence only)
Vision worker verified: `uv sync` (mediapipe 0.10.35, Python 3.11.15), health returns
`missingModels: []`, `pytest` 60 passed, and an opt-in Go test
(`NSL_WORKER_E2E=1 go test ./internal/api -run TestWorkerFeaturePipeline`) produced a
`features-v1` artifact and a proposed sample with confidence/uncertainty.
FFmpeg concat + probe with failure state, exact re-encoded clip export, on-demand
worker client, motion-energy boundary proposals with confidence/uncertainty and
negative candidates (idle, unrelated_movement, no_signer), no fixed offsets, no auto
approval. Tests cover static holds, missing landmarks, multi-sign sessions, anchor
fallback. Real NSL validation remains pending.

## Phase 4 — dataset management: COMPLETE (backend + harness)
Review queue API with versioned annotations and optimistic concurrency, statistics,
UTF-8 CSV/JSON/XLSX manifests, relative paths, SHA-256 checksums, consent-filtered
exports with recorded exclusions, privacy assertion (no internal participant ids).
Benchmark harness ran: 30-chunk smoke, 0 RSS growth; per-chunk 42 KiB allocations.
Target-device 30/60-minute benchmark remains pending.

## Phase 5 — distributed design: COMPLETE (design only)
See docs/DISTRIBUTED-DESIGN.md. No sync/upload code by design.

## Blockers
- No target-device camera/benchmark evidence; no real participant data (by policy).
- MediaPipe worker installed and tested on synthetic video; real NSL footage unverified.
- Safari/mp4 capture path unverified.
- Web UI build gate pending until apps/web lands.

## Latest checkpoint
`4270f01 feat(server): implement streaming ingest, sessions, jobs and export pipeline`
