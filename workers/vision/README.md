# Vision worker (on-demand MediaPipe features)

One-shot helper that turns a video range into a versioned landmark artifact for
boundary proposals. It is spawned per job by the Go service
(`apps/server/internal/vision`), speaks the JSON-stdio protocol in
`packages/contracts/src/worker.ts` (version 1.0), and exits. There is no server, no
state between jobs, no SQLite access and no network access at run time.

```
stdin  : one WorkerRequest  (bounded to 1 MiB)
stdout : one WorkerResponse (nothing else)
stderr : diagnostics only
```

Exit code is `0` whenever a protocol response was written - including
`ok: false` - and `2` only if no response could be written. The Go client decides
success from the `ok` field, not from the exit code.

## Setup

```bash
cd workers/vision
uv sync                            # Python 3.11 venv + mediapipe/numpy/pytest
uv run python fetch_models.py      # official .task bundles into gitignored models/
printf '%s' '{"protocolVersion":"1.0","jobId":"h1","kind":"health"}' | uv run python worker.py
```

`models/` is ignored by git; bundles are never committed. `fetch_models.py`
downloads only missing assets, records `models/checksums.json`, and supports
`--check`, `--verify`, `--force` and `--only hands|pose|face`. Offline machines can
copy a verified `models/` directory (with `checksums.json`) from another machine.

## Requests

`kind: "health"` returns `pythonVersion`, `mediapipeVersion` (when importable) and
`missingModels` (normally empty). Health succeeds without model files and without
MediaPipe, so `doctor` can always report the worker state.

`kind: "extract_features"` requires `input.videoPath` (absolute), `input.startMs`,
`input.endMs` and `output.featuresPath` (absolute, parent directory must exist).
Options: `sampleFps` (default 10, clamped to 1-15), `maxFrames` (absent or 0 ->
default 20000, hard cap 100000), `includeHands` / `includePose` / `includeFace`
(default true; at least one must stay enabled). `maxFrames` bounds one artifact;
when it is hit the worker stops early and says so in `meta.notes`.

Sampling uses FFmpeg's `fps` filter inside the requested range, so only frames near
the sampling grid are processed and memory stays flat regardless of clip length
(frames are decoded, converted and written one at a time). The artifact is written
to `.<name>.tmp-<pid>-<ms>` in the destination directory, `fsync`ed, then renamed
into place; a failure never leaves a partial file at the published path.

## Artifact format (`features-v1`)

JSONL, one `FeatureFrame` per line, ordered by strictly increasing `tMs`, with
`startMs <= tMs <= endMs`:

```json
{"tMs":1200,"hands":{"left":[{"x":0.41,"y":0.62,"z":-0.08,"presence":1.0}],"right":[...]},
 "pose":[{"x":0.5,"y":0.3,"z":-0.9,"visibility":0.99,"presence":0.99}],
 "face":[{"x":0.49,"y":0.22,"z":-0.03,"presence":0.99}],
 "coverage":{"hands":1.0,"pose":1.0,"face":1.0}}
```

* `hands.left` / `hands.right`: 21 landmarks each (MediaPipe hand topology).
* `pose`: 33 landmarks (MediaPipe BlazePose topology).
* `face`: all 478 landmarks (MediaPipe Face Mesh topology), so indices are
  unambiguous; `presence` is included per point.
* `coverage.hands`: detected hand instances / 2 (0.0, 0.5 or 1.0). `coverage.pose`
  and `coverage.face`: 1.0 when that group was detected for the frame, else 0.0.
  A group disabled by options, or with no detection, is omitted from the line and
  reports 0.0 coverage. Coordinates are normalized to the frame (x,y in [0,1],
  z relative to the hip/eye reference, roughly in image-width units).
* Response `meta` carries `formatVersion`, `sourcePath`, `startMs`, `endMs`,
  `sampleFps`, `frameCount`, `model`, `modelVersion`, `createdAtMs` and optional
  `notes` (clamping, truncation, sub-frame timestamp fallback, dropped hands).
  Notes are provenance, never a success claim.

## Failure codes

| code | meaning |
| --- | --- |
| `bad_request` | malformed JSON, unknown kind, relative paths, missing range/output, all groups disabled |
| `unsupported_protocol` | `protocolVersion` is not `1.0` |
| `video_missing` | `input.videoPath` does not exist or is not a file |
| `invalid_range` | negative start, `endMs <= startMs`, or a range over 6 hours |
| `models_missing` | a requested group's `.task` bundle is absent (`detail.missing`, `detail.modelsDir`) |
| `dependency_missing` | MediaPipe is not importable in this environment (`uv sync` not run) |
| `ffmpeg_missing` | no FFmpeg binary (PATH, `NSL_FFMPEG`, `.tools/ffmpeg/ffmpeg`) |
| `decode_failed` | FFmpeg produced no decodable frame and exited non-zero |
| `no_frames` | FFmpeg exited 0 but the range had no frames |
| `internal` | unexpected exception; traceback on stderr only |

Environment: `NSL_VISION_MODELS_DIR` (model directory), `NSL_VISION_DELEGATE`
(`CPU` default, `GPU` best effort with CPU fallback), `NSL_FFMPEG` / `FFMPEG_PATH`
(explicit binary).

## Limitations (read before trusting boundaries)

* **MediaPipe does not recognise Nepali Sign Language.** These landmarks are input
  to reviewable boundary *proposals*, never evidence of a correct sign or an
  automatic approval. Uncertain boundaries must stay untrimmed or review-required.
* **Timestamps are sampled, not frame-exact.** `tMs` is the presentation time of
  the source frame chosen by FFmpeg's `fps` filter, so a sample can precede the
  nominal grid point by up to one source frame interval. If `showinfo` reports no
  PTS (unusual), the worker falls back to the fixed grid and records
  `pts_unavailable_using_grid` in `meta.notes`; callers must not assume frame-exact
  alignment in that case. Cross-clock mapping from the capture protocol still
  applies on top of this.
* **Handedness** is MediaPipe's label, which assumes a mirrored (selfie) image.
  Recordings are unmirrored, so `left`/`right` can be swapped. It is not
  silently corrected; consumers should treat handedness as a hint. Hands whose
  label is unknown are dropped and counted in `meta.notes`.
* **Pose is a single-person, 33-point model.** Lower-body points are low
  confidence for seated signers; use shoulders/elbows/wrists/face. Occluded
  landmarks still appear with low `visibility`/`presence`. Nothing is interpolated.
* **Face uses the full 478-point mesh**, so a long `endMs - startMs` window makes a
  large artifact (roughly 16 KB/frame at 10 fps). Extract per-sample windows, not
  whole sessions. Frame-level masks are the caller's job: absent group + 0.0
  coverage is the missing-data signal.
* **No audio, no segmentation masks, no blendshapes.** Audio is not captured or
  analysed; masks/blendshapes are disabled to keep artifacts small.
* **Determinism/model drift:** landmarks depend on the pinned MediaPipe version
  (recorded in `modelVersion`). A version change invalidates comparison with
  earlier features and must trigger re-extraction, not silent mixing.
* **Resource use is measured, not promised.** The worker is sequential and
  one-frame-at-a-time; the 30/60-minute memory benchmark on target hardware is
  still pending, so no fixed memory ceiling is claimed.
* **Not validated with real NSL signers.** Before using proposals, validate
  boundaries against educator-reviewed ground truth, including static holds,
  dynamic motion, facial continuation, pause gaps and click delays.

## Tests

```bash
uv run pytest -q
```

Coverage: protocol validation and failure codes, atomic-write behaviour, PPM/decoded
frame parsing, PTS monotonicity, and - only when `ffmpeg` and the model bundles are
present - a synthetic 1 s `lavfi` clip extracted through the real worker.
Tests skip with an explicit reason when FFmpeg or models are unavailable; a skip is
not evidence that extraction works.
