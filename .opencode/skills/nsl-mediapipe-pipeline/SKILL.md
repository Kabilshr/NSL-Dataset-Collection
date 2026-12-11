---
name: nsl-mediapipe-pipeline
description: NSL MediaPipe landmark extraction and boundary proposals. Use when changing workers/vision, the worker JSON-stdio contract, apps/server/internal/vision, apps/server/internal/boundary, feature artifacts or overlay/proposal behaviour. Grounds extraction, provenance and review-only proposal rules in the actual implementation and tests.
---

# NSL MediaPipe pipeline

MediaPipe supplies timestamped hand/pose/face landmarks. It does **not** recognise
Nepali Sign Language and must never be treated as evidence that a sign is correct.
Its only product is a versioned artifact and a reviewable boundary proposal.

Supporting technique skill: `multimodal-vision`. This skill owns the NSL
contracts, file boundaries and acceptance evidence.

## Contract and process model

- Protocol: `packages/contracts/src/worker.ts`, version `1.0`
  (`WORKER_PROTOCOL_VERSION`). Request: `protocolVersion`, `jobId`, `kind`,
  `input{videoPath,startMs,endMs}`, `output{featuresPath}`, `options`.
  Response: `ok:true` with `result` or `ok:false` with `error{code,message}`.
  Kinds are `health` and `extract_features`.
- One request on stdin, exactly one JSON response on stdout, diagnostics on
  stderr, then exit. Exit `0` whenever a protocol response was written
  (including `ok:false`); exit `2` only if no response could be written.
  The Go client decides success from `ok`, not the exit code.
- `MAX_REQUEST_BYTES = 1 MiB`; Go caps stdout at `8 MiB`; extraction timeout is
  `30 min`, health timeout `20 s` (`apps/server/internal/vision/client.go`,
  `apps/server/internal/app/app.go`).
- Paths must be absolute. Reject a range whose start is negative, whose end is
  not greater than start, or which exceeds 6 hours. Output parent must exist;
  output must not equal the input or be a directory.
- Failure codes: `bad_request`, `unsupported_protocol`, `video_missing`,
  `invalid_range`, `models_missing`, `dependency_missing`, `ffmpeg_missing`,
  `decode_failed`, `no_frames`, `internal`. The Go client currently flattens
  `detail`, so do not rely on it for control flow.

## Extraction invariants

- Sampling uses FFmpeg `fps` + `showinfo` inside the requested range, streaming
  PPM frames; memory is bounded by one frame, not clip length.
- `DEFAULT_SAMPLE_FPS = 10`, clamped to `1–15`. `DEFAULT_MAX_FRAMES = 20000`,
  hard cap `100000`; hitting the cap sets `truncated` and adds a meta note.
- Timestamps are source presentation times. If `pts_time` is unavailable, the
  worker falls back to a fixed grid and records `pts_unavailable_using_grid`.
  Non-monotonic PTS is bumped by 1 ms with `non_monotonic_pts_adjusted`.
  Never claim frame-exact alignment.
- Artifact format is `features-v1` JSONL, strictly increasing `tMs`. Hands use
  21 points per side, pose 33, face 478. Omit an undetected/disabled group and
  report `coverage` (`hands` = detected/2, pose/face 0 or 1). Coordinates are
  rounded to 4 decimals, confidences to 3; any non-finite coordinate drops the
  whole group rather than writing `NaN`.
- Handedness is MediaPipe's mirrored/selfie label. Recordings are unmirrored, so
  left/right may be swapped; unknown labels are dropped and counted. Treat
  handedness as a hint and preserve the warning.
- Write to `.<name>.tmp-<pid>-<ms>` in the destination directory, flush, `fsync`
  the file, `os.replace`, then `fsync` the directory. On failure, unlink the
  temp file; never publish a partial artifact.
- `meta` must carry `formatVersion`, `sourcePath`, `startMs`, `endMs`,
  `sampleFps`, `frameCount`, `model`, `modelVersion`, `createdAtMs` and notes.
  Notes are provenance, not a success claim.
- Models are the official `.task` bundles in `workers/vision/models/`
  (gitignored), with SHA-256 and byte counts in `checksums.json`. Fetch only
  missing bundles with `fetch_models.py`; copy a verified directory for offline
  use. CPU is the default delegate; GPU is best effort with CPU fallback.

## Boundary proposals

- `apps/server/internal/boundary/boundary.go`, `AlgorithmVer = "boundary-v1"`.
  Inputs are feature frames plus a weak `Next`/`Repeat` anchor; `error` events
  advance the previous-attempt bound.
- Activity is mean hand/pose motion (face weighted `0.4`) with a 3-tap smooth.
  The threshold is a quantile blend (`0.5`/`0.85`, `lo + 0.4*(hi-lo)`) clamped
  to `[0.004, 0.06]`, default `0.01`; active also requires coverage `> 0.05`.
- Forward settle up to `MaxForwardMs = 1200`; back-scan stops after three quiet
  steps and never before `Anchor.StartMs`. The normal path is motion-onset
  driven, not a fixed offset.
- Confidence is `0.30 + 0.25*min(1, contrast/2.5) + 0.25*min(1, cov/0.6)`,
  clamped `[0.2, 0.9]`; uncertainty is `stepMs*2 + |anchor-end|`. Every proposal
  carries a "review required" note.
- Fallbacks are intentionally fixed and low-confidence: anchor-only may use
  `anchor-1500…anchor` with confidence `0.25`, and a no-onset path may use
  `end-2500` or `anchor+200`. Do not describe these as motion-derived.
- Negative candidates are `idle`, `unrelated_movement`, `no_signer` in runs of
  at least 800 ms, at most 6 computed (4 persisted), never overlapping a
  proposal. They are candidates for review, not automatic negatives.
- Proposals may only replace `pending`/`provisional` samples; they are clamped
  to the attempt window and source duration, reject overlaps with protected
  annotations, bump the version and land in `proposed`. Nothing is auto-approved.
- Editing or approving a sample must never enqueue FFmpeg. Processing is a
  separate explicit operation snapshotting the approved version.

## Implementation map

| Concern | Files |
| --- | --- |
| Worker protocol and validation | `workers/vision/worker.py`, `packages/contracts/src/worker.ts` |
| Sampling, landmarks, artifact | `workers/vision/features.py` |
| Model provisioning | `workers/vision/fetch_models.py`, `workers/vision/models/checksums.json` |
| Go worker client | `apps/server/internal/vision/client.go` |
| Boundary algorithm | `apps/server/internal/boundary/boundary.go`, `eval.go` |
| Proposal persistence | `apps/server/internal/store/samples.go` |
| Job wiring | `apps/server/internal/app/app.go`, `apps/server/internal/api/handlers_processing.go` |
| Contract docs | `workers/vision/README.md`, `docs/ARCHITECTURE.md`, `docs/REVIEW-EDITOR-CONTRACT.md` |

## Test evidence

- `workers/vision/tests/test_features.py`: option clamps, PPM parsing, landmark
  rounding/non-finite rejection, handedness, coverage, atomic writer commit/abort,
  sampler command/grid fallback/monotonic timestamps.
- `workers/vision/tests/test_protocol.py`: health without models, one JSON
  object, malformed/oversized requests, unsupported version, missing input,
  relative paths, missing video, invalid range, missing models.
- `workers/vision/tests/test_synthetic_extract.py`: real FFmpeg decode with
  8–12 frames per second, monotonic timestamps, full worker artifact, FPS clamp,
  all-groups-disabled rejection, undecodable input.
- `apps/server/internal/boundary/boundary_test.go`: motion onset not fixed
  offset, fallback, non-overlapping negatives, static hold, missing landmarks,
  two signs, anchor start hint.
- `apps/server/internal/api/worker_e2e_test.go`: opt-in
  `NSL_WORKER_E2E=1` end-to-end upload → features → proposed sample.

Run:

```sh
uv run --directory workers/vision --offline --locked pytest
NSL_WORKER_E2E=1 bun run test
```

## Do not overstate

- The least-squares clock fit described in `docs/RECORDING-PROTOCOL.md` has no
  producer in the current code. Boundary anchors use raw
  `ClientMediaMs`; capture mismatch is a flat `> 2000 ms` guard.
- `MaxBackMs = 4500` is declared but unused. The real bounds are the anchor
  start and the three-quiet-step stop.
- Feature artifacts include `endMs`; sample annotations are half-open
  `[start,end)`, and exported landmark slices also exclude `endMs`. Do not
  describe both as half-open.
- `boundary/eval.go` imports `testing`; it is test-support code, not a
  production evaluation harness.
- The Go client drops worker `error.detail`.
- Clip writes are not fsynced (only concat and features are).
- Real NSL footage, physical cameras and 30/60-minute endurance remain
  unverified. Never infer sign correctness from landmarks or movement quality.
