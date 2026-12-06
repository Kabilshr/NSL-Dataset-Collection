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

## Phase 1 — foundation: in progress
Next: monorepo scripts, Go server skeleton with migrations and streaming ingest,
typed client, storage/health, job queue, settings UI, dev/build/start/doctor/test.

## Blockers
- No target-device camera/benchmark evidence; no real participant data (by policy).
- MediaPipe wheel install for the uv worker not yet verified.
- Safari/mp4 capture path unverified.

## Latest checkpoint
`14e81da chore(git): configure repository ignore rules and git workflow`
