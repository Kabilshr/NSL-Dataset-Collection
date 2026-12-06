# Recording protocol and time model

## Capture

- `getUserMedia` with the configured profile (default 1280x720@30, 2.5 Mbps), camera
  selection, no audio by default. Preview is local only.
- One `MediaRecorder` per recording segment (pause stops the recorder; resume starts a
  new recorder and a new segment). Segments concatenate in capture order.
- `recorder.start(timesliceMs)` with 1000 ms timeslices (configurable 250-2000).
- Chunks are queued in a bounded FIFO (default 8 chunks / 16 MiB). When full, recording
  continues only while the UI shows an explicit red backpressure state; drop is never
  silent. `stop()` waits for the queue to drain with a visible failure if it cannot.
- Each chunk is uploaded with its sequence, SHA-256, client monotonic capture time and
  wall time. Failed uploads retry with exponential backoff while preserving order.

## Durable acknowledgement

Server: Nginx-free Go handler reads at most 8 MiB into a spill file (never memory-
buffered), hashes while writing, `fsync`s, atomically renames to
`sessions/<id>/chunks/%06d.<ext>`, then commits the `chunks` row and audits. The 201
response is the durability contract. Duplicate identical chunks return 200; a reused
sequence with a different hash returns 409; a gap returns 422 with the expected sequence.

## Time model (documented limitation)

`MediaRecorder` does not expose per-chunk presentation timestamps. Therefore:

1. Client records `mediaMs = performance.now() - recordingEpoch` at each chunk boundary
   and event, plus `wallMs = Date.now()`.
2. Server records `serverReceivedMs`; `/api/v1/time` samples estimate the
   client/server offset (median of round trips).
3. After finalization, FFmpeg concatenates fragments and `ffprobe` reports the real
   container duration and stream start time. Chunk `mediaMs` markers are mapped onto
   the container timeline by a least-squares fit over chunk boundaries; residual is
   stored and surfaced as `uncertaintyMs`.
4. Next/Repeat/Skip/Pause events are weak anchors only. Event-to-video time uses the
   fitted offset, and the residual is never hidden. Automatic boundaries are
   proposals and require review.

Clock calibration is provisional until validated on target hardware with real
recordings. Pause resets the monotonic capture epoch; resumed segments carry a
`segmentIndex` so gaps are not mistaken for sign duration.

## Container strategy

- Preferred: `video/webm;codecs=vp9` (fallback `vp8`), audio disabled.
- Fragments of one MediaRecorder stream are concatenated in sequence order; the first
  fragment carries the WebM header. This is validated with `ffprobe` after
  finalization; a decode failure marks the session `failed` with the failing chunk in
  the audit log.
- If a browser only offers `video/mp4`, recording is allowed only when the build
  supports it, marked `container=mp4`, and treated as best-effort: finalization remuxes
  the concatenated fragments with FFmpeg and records the outcome. Unverified on Safari.
- Source is immutable after finalization, even if a later revision is preferred.

## Recovery

On startup and on `POST /recover`: compare chunk rows with files; delete orphan temp
files; truncate rows above the first missing chunk; verify contiguous sequence; if the
session was `recording`, mark `interrupted` and allow resume (new segment) or finish.
Unfinalized sessions are never silently deleted.

## Backpressure and disk

`storage/health` is polled every 10 s during recording. Free space below 2 GiB (or the
configured threshold) turns the UI banner red and blocks new sessions; below 512 MiB the
recorder stops with an explicit error and the session is finalized with what is durable.
External volume removal is detected by write failure and reported as
`storage_unavailable`; the app never silently switches volumes.
