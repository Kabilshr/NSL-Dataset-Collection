# Recording protocol and time model

## Capture

- `getUserMedia` with the configured profile (default 1280x720@30, 2.5 Mbps), camera
  selection, no audio by default. Preview is local only.
- One `MediaRecorder` per recording. Native pause/resume keeps the same recorder
  and container; if continuity cannot be maintained, recording fails visibly
  rather than appending a fresh WebM document. Existing durable chunks are not
  silently resumed with a new recorder after a reload.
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

## Time model

`MediaRecorder` does not expose per-chunk presentation timestamps. Therefore:

1. Client records an accumulated active `mediaMs` at each chunk boundary and
   event, excluding paused intervals, plus `wallMs = Date.now()`. Recorder and
   clock are paused and resumed together.
2. Server records `serverReceivedMs`; `/api/v1/time` samples estimate the
   client/server offset (median of round trips).
3. The server concatenates fragments of the one recorder and `ffprobe` reports
   media duration. A substantial capture-clock mismatch fails the session.
   The documented least-squares clock fit and residual are not implemented;
   boundary proposals use raw client media times.
4. Next/Repeat/Skip/Pause events are weak anchors only. Automatic boundaries are
   proposals and require review.

Clock calibration is provisional until validated on target hardware with real
recordings. The active clock freezes during a pause and resumes from the same
elapsed value. Events carry `segmentIndex`; it does not make separately
restarted containers safe to concatenate.

## Container strategy

- Preferred: `video/webm;codecs=vp9` (fallback `vp8`), audio disabled.
- Fragments of one MediaRecorder stream are concatenated in sequence order and
  checked against registered chunk sizes and hashes. A detected second WebM
  header fails finalization. Header detection is a bounded heuristic, not a
  complete container parser; probe and the capture-clock guard remain necessary.
- The current capture flow requires WebM; Safari/MP4 recording remains unverified.
- Source is immutable after finalization, even if a later revision is preferred.

## Recovery

On startup and on `POST /recover`: compare chunk rows with files; remove eligible
orphan chunk temp files; truncate rows above the first missing chunk; verify
contiguous sequence; mark in-progress sessions interrupted. Existing chunks can
be finalized, but a new recorder is not appended to them. Unfinalized sessions
are never silently deleted. Abruptly orphaned source temp files may remain.

## Backpressure and disk

Health is polled every 15 s. Low space below 2 GiB blocks new sessions; a separate
512 MiB mid-recording stop is not implemented.
External volume removal is detected by write failure and reported as
`storage_unavailable`; the app never silently switches volumes.
