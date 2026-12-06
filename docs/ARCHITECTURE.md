# Architecture (locked for phase 1+)

Browser React/Vite -> loopback Go HTTP API -> bounded ingest -> local/external volume.
SQLite holds metadata, event log and job queue. After recording, Go schedules FFmpeg and
a short-lived uv Python MediaPipe worker; the worker emits versioned boundary proposals
and feature artifacts; the review UI edits versioned annotations; the exporter publishes
validated clips and manifests. No browser-to-cloud recording dependency.

## Process and data flow

```
apps/web (Bun/Vite dev, Go-served dist in start mode)
      |  fetch, octet-stream chunks, JSON events
      v
apps/server (Go, net/http, 127.0.0.1:8787)
      |-- internal/store      SQLite (WAL) repositories + migrations
      |-- internal/ingest     streamed chunk writer, hashing, durable ack
      |-- internal/jobs       SQLite-backed queue, 1 worker, idempotent handlers
      |-- internal/media      FFmpeg concat/probe/cut process wrappers
      |-- internal/vision     worker JSON-stdio client (timeout, bounded output)
      `-- internal/api        HTTP surface generated from packages/contracts
      v
<volume>/sessions/<session>/source/<chunks>, clips/, features/
<data>/nsl.db, <data>/exports/
```

Modules are packages, not services. Storage/process/repository boundaries are interfaces
so tests can use fakes; no microservices, no always-on Python.

## Locked contracts

- `packages/contracts/openapi.yaml` — canonical HTTP surface (`/api/v1`), gated by
  `bun run contracts:check`.
- `packages/contracts/src/types.ts` — typed client surface; must mirror the YAML.
- `packages/contracts/src/worker.ts` — JSON-stdio worker protocol v1.
- `docs/SCHEMA.md` — SQLite tables, state machines, durable ack rule.
- `docs/RECORDING-PROTOCOL.md` — capture, time model, container, recovery.

## Boundaries

Store paths are relative to a registered volume id; the server rejects absolute paths,
`..`, and symlink escapes. Source chunks are immutable; derived clips and features are
regenerable. Consent is evaluated at session creation and export, never bypassed by
client flags. Loopback bind plus Origin allowlist; no arbitrary filesystem API.

## States

Session `draft -> recording -> paused <-> recording -> finalizing -> completed`, with
`interrupted` after recovery and `failed` only for unrepairable finalization.
Sample `pending -> provisional -> proposed -> reviewed -> exported`, plus `skipped` and
`invalid`. Jobs at-least-once with idempotency keys.

## Processing

FFmpeg: concat fragments, probe, cut reviewable clips with re-encoding (exact cuts, no
stream-copy drift), extract features through the worker at a sampled rate. Boundary
proposal uses hands/pose/face activity plus the Next event as a weak anchor; outputs are
`proposed` with confidence, uncertainty and provenance. There is no fixed offset cut and
no automatic approval.

## Deliberate non-goals in this run

Cloud upload (Google Drive/Vercel), multi-machine merge, real participant collection,
target-device memory claims. These remain design-only and documented as pending.
