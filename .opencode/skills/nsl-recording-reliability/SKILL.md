---
name: nsl-recording-reliability
description: NSL recording reliability across browser capture, streaming ingest, durable acknowledgement, bounded queues, jobs and recovery. Use when changing the recording engine, chunk upload, ingest handler, job runner, pause/resume, disk checks or recovery tests. Grounds the invariants in the actual constants, state machine and executed synthetic recovery gates.
---

# NSL recording reliability

Reliable recording beats visual effects. The session is durable only when the
server has committed the chunk; the browser queue is a bounded buffer, not a
promise. Processing is deferred by default.

Supporting technique skills: `frontend-capture`, `go-streaming`, `quality-gates`.
This skill owns the end-to-end NSL contract and recovery evidence.

## Capture and queue (browser)

- One `MediaRecorder` per recording. Use native
  `MediaRecorder.pause()`/`resume()` so pause does not reset container
  timestamps; fail visibly if the same recorder cannot continue rather than
  appending another container. Every event carries `segmentIndex`.
- Timeslice default `1000 ms`, clamped `250–2000 ms`
  (`apps/web/src/recording/engine.ts`). Request small chunks, but never assume
  timeslice boundaries are exact.
- Bounded FIFO: `8` chunks / `16 MiB` by default
  (`apps/web/src/recording/queue.ts`). Hold at most `2` pending fragments; when
  the queue is full, enter an explicit backpressure state and pause the recorder.
  Nothing is dropped silently. Auto-resume only when the queue drains below half
  of both watermarks.
- Uploads are strictly sequential: one in-flight chunk, same head chunk, cached
  SHA-256, `5` attempts, exponential backoff `250 ms` → `8 s`. Preserve order.
- `finish()` waits up to `8 s` for stop, then drains the queue and events; a
  failure must reject visibly.
- The capture clock is monotonic active recording time. Record `mediaMs` and
  `wallMs`; never treat wall-clock gaps as sign duration. A reload starts a new
  recorder and is not proven continuous.
- No audio by default. Request the configured resolution/bitrate; record the
  actual MIME, dimensions and timestamps.

## Durable ingest (Go)

- `MaxChunkBytes = 8 MiB` (`apps/server/internal/ingest/ingest.go`), enforced
  with `io.LimitReader` and `http.MaxBytesReader`.
- Acknowledgement means: write a temp `.part` file → hash while copying →
  `fsync(file)` → atomic rename into
  `sessions/<id>/chunks/%06d.<ext>` → `fsync(dir)` → commit the `chunks` row and
  update `sessions.last_seq` in one transaction. A `201` is the durability
  contract; a `200` is an identical replay.
- Reject a reused sequence with a different hash (`409 chunk_conflict`), a gap
  (`422 chunk_gap`), and a bad checksum (`400`). Storage failure returns
  `503 storage_unavailable`.
- Keep SQLite transactions short. Never buffer a whole recording in memory.
- Bind loopback by default; validate origin/session token. Never silently switch
  volumes.

## Jobs, leases and recovery

- SQLite job runner: one owner via OS file lock; poll every `400 ms`; max `3`
  attempts; lease `120 s`; retry backoff `2 s << attempt`; stale leases are
  reclaimed. Handlers must be idempotent and version-keyed.
- Startup and `POST /recover` call `RecoverChunks`: compare rows with files,
  remove orphan temp files, and truncate at the **first missing chunk** — never
  leave a hole. Mark an in-progress session `interrupted`; re-enqueue
  `concat_finalize` if it was finalizing. Unfinalized sessions are never
  silently deleted.
- Finalization concatenates fragments, probes the container, and fails the
  session explicitly if the source is undecodable. A capture-clock minus decoded
  duration greater than `2000 ms` fails with a capture-mismatch reason (the
  NSL02 guard).
- Low space: `2 GiB` threshold blocks new sessions when the volume is low or
  unwritable. There is **no implemented 512 MiB mid-recording stop**; do not
  claim one.
- Freshness uses the SSE stream (`ready`, `update`, 20 s keepalive) plus a
  15 s health poll. Do not add routine manual refresh buttons; keep retry
  controls only for real failures.

## State and evidence rules

- Session: `draft → recording → paused ↔ recording → finalizing → completed`;
  `interrupted` after recovery; `failed` only when finalization cannot be
  repaired. Every transition is guarded and audited.
- A chunk row is the source of truth. A file without a row is garbage; a row
  without a file is truncated at recovery.
- Source media is immutable after `completed`; derived clips/features are
  regenerable.
- Synthetic fixtures only. Never use real recordings or participant data in
  recovery tests.

## Test evidence

- `scripts/qa/recovery.test.ts` (13 cases): origin guard, bad checksum, gap,
  duplicate, hard SIGKILL prefix truncation, unavailable volume, missing source
  retry, fresh/expired leases, bulk redo, fresh proposal provenance, repair,
  negative reapproval, cross-volume export, replaced clip rejection, UNKNOWN
  export and landmark tamper rejection.
- `scripts/qa/browser.spec.ts`: fake-camera Next/pause/resume/retry/finish,
  ranged source, reload keeps the first acknowledged chunk and finalizes,
  landmark overlay does not replace `srcObject`, heap over repeated editor use.
- `scripts/qa/load.ts`: 1/5/30/60-minute accelerated uploads, one in-flight
  chunk, durable count/bytes, duration ±1000 ms, ranged `206`, no `.part`,
  child cleanup.
- `apps/server/internal/ingest/ingest_test.go`, `bench_test.go`;
  `apps/server/internal/store/collection_test.go`, `chunks` recovery tests;
  `apps/server/internal/jobs` runner tests.

Run:

```sh
bun run qa:recovery
bun run qa:browser
bun run qa:load
bun run test
```

## Do not overstate

- The documented least-squares chunk-clock fit and stored residual are not
  implemented. `ClockFit` exists but is not populated; boundary anchors use raw
  `ClientMediaMs`.
- The documented 10 s `storage/health` polling and 512 MiB stop do not match the
  code (15 s `/health`; only the 2 GiB pre-session gate).
- Recovery truncates to a durable prefix; a reload cannot resume the same
  MediaRecorder stream and cannot append a new container to saved chunks.
- Physical 30/60-minute camera memory, OS/power loss, real drive removal and
  Safari/MP4 remain unverified. Accelerated synthetic uploads are not endurance
  evidence.
