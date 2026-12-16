---
name: nsl-video-processing
description: NSL FFmpeg processing and derived media. Use when changing finalization, concat/probe/cut/thumbnail jobs, clip versioning, review/export media or timestamp-aligned landmark slicing. Grounds exact-cut, atomic-publish, version-gating and failure semantics in the actual Go/Python implementation and tests.
---

# NSL video processing

The immutable source is the dataset. Clips, thumbnails and landmark slices are
derived, regenerable assets. Processing is on demand, sequential by default, and
must never delete or rewrite the source.

Supporting technique skill: `video-processing`. This skill owns the NSL job
contracts, paths and acceptance evidence.

## FFmpeg wrapper (`apps/server/internal/media/ffmpeg.go`)

- `Locate` checks an explicit path, then `PATH`, then walks up to eight parent
  directories for `.tools/ffmpeg/<name>`. `Available` requires both `ffmpeg` and
  `ffprobe`.
- Finalization verifies registered chunk sizes and SHA-256 while concatenating
  fragments of one MediaRecorder container. It rejects detected second WebM
  headers, writes through a bounded buffer to a unique temp file, syncs and
  publishes without replacing an existing source. A verified identical source
  can be reused on retry. Header scanning is a bounded heuristic, not a complete
  parser; abrupt crashes may leave orphan source temp files.
- `ProbeDurationMs` uses `ffprobe` JSON (`format` + `stream`) with a 60 s
  timeout. A non-positive duration falls back to the last video packet
  `pts_time + duration_time` with a 120 s timeout, returning
  `lastPacketEndMs`. Never present the fallback as a container duration.
- `Cut` **re-encodes** with `libx264 -preset veryfast -crf 20
  -movflags +faststart`, `-an`, `-ss start -t duration`, 10 min timeout. It is
  exact-cut by decode/re-encode, never stream copy. Write `<out>.part.mp4`,
  remove it on failure, then rename into place. The rename is **not** fsynced;
  do not claim crash-durable clips.
- `Thumbnails` extracts 4–200 frames at `fps=count/durSec,scale=160:-2`,
  `-q:v 6`, 5 min timeout.
- Keep stdout/stderr bounded and truncate FFmpeg error text. One worker by
  default; no concurrent heavy analysis during recording.

## Finalization and jobs (`apps/server/internal/app/app.go`)

- Finalize: `ConcatBytes` → on error mark the session failed with
  `finalize failed: …`; interim duration is
  `last chunk ClientMediaMs + 1000`; register the source asset (`kind='source'`,
  `format=webm`); then enqueue `probe_source`.
- Probe: an undecodable source fails the session with
  `source is not decodable: …`. A capture-clock mismatch greater than 2000 ms
  also fails the session (the NSL02 guard). The source duration is authoritative
  from `media_assets`; do not substitute the interim value after probe.
- Clip jobs snapshot the approved sample version. If `s.Version != p.Version`,
  the job is `outdated`; an interval change is a permanent error; `Cut` failure
  sets processing `failed`.
- Post-cut validation requires a non-empty file, a successful probe, and
  `|actual - requested| <= 120 ms`; otherwise remove the clip and mark failed.
- Clip filename: `PARTICIPANT_LABEL.mp4`, followed by persistent `(1)`, `(2)`,
  … for further distinct samples under the same participant + canonical
  vocabulary identity. English label is used when available, otherwise the
  original human-readable Nepali label. Repetition, sample ID and annotation
  version are not in the basename; they remain in SQLite/manifest metadata.
- New clips are stored at
  `sessions/<session>/clips/<sample>/v<version>/<allocated-basename>.mp4`.
  Version-specific directories preserve earlier physical assets while keeping
  the same readable basename. `media_assets.sample_version` is authoritative
  for new assets; NULL-version legacy rows retain `-vN` suffix matching.
- Landmark slices use
  `sessions/<session>/landmarks/<sample>/v<version>/<allocated-basename>.jsonl`
  and record `sample_version` plus the filename allocation in `media_assets`.
  Historical landmark files and registrations are retained. Features:
  `sessions/<id>/features/features-v1.jsonl`.
- New exports use the exact allocated basename in their existing `clips/` and
  `landmarks/` folders. Manifests and checksums reference those actual paths;
  completed exports are immutable.
- `clipLandmarks` keeps `startMs <= tMs < endMs` (half-open), rebases `tMs`,
  and adds `sourceTMs` and `clipStartMs`. Keep the original source timestamps in
  provenance.
- Review edits and approvals must never enqueue FFmpeg. Processing is an
  explicit "Process approved clips" operation. Export must not regenerate clips.

## Invariants

1. Source media is immutable after `completed`; clips/features/thumbnails are
   derived and regenerable.
2. One job per version-keyed operation; stale work must not overwrite a newer
   annotation version.
3. Publish derived files atomically where the code does so; never present a
   `.part` file as complete.
4. Preserve actual source timestamps. Do not silently snap to keyframes or
   invent offsets.
5. Fail visibly. A missing chunk, decode failure, duration mismatch or
   unavailable volume is an error state, not a silent fallback.
6. No source deletion, no automatic cleanup of recordings, no whole-session
   buffering.
7. Synthetic fixtures only for tests; never real participant media.

## Implementation map

| Concern | Files |
| --- | --- |
| FFmpeg/ffprobe wrapper | `apps/server/internal/media/ffmpeg.go`, `ffmpeg_test.go` |
| Finalize/probe/clip/landmark jobs | `apps/server/internal/app/app.go` |
| Processing API | `apps/server/internal/api/handlers_processing.go` |
| Media assets and paths | `apps/server/internal/store/media.go`, `apps/server/internal/paths/paths.go` |
| Protocol/time model | `docs/RECORDING-PROTOCOL.md` |
| Review/export contract | `docs/REVIEW-EDITOR-CONTRACT.md`, `docs/SCHEMA.md` |
| Worker sampling | `workers/vision/features.py`, `workers/vision/tests/test_synthetic_extract.py` |

## Test evidence

- `apps/server/internal/media/ffmpeg_test.go`: last-packet duration parsing.
- `workers/vision/tests/test_synthetic_extract.py`: real FFmpeg decode of a
  synthetic VP9 clip, PTS timestamps, max-frame truncation, empty range.
- `apps/server/internal/api/integration_test.go`: clip duration tolerance and
  processing flow.
- `scripts/qa/recovery.test.ts`: interrupted finalization, replaced clip,
  cross-volume export, hard-stop export rebuild, tampered landmark rejection.
- `scripts/qa/load.ts`: accelerated 5/30/60-minute source finalization exactly.

Run the relevant gate, for example:

```sh
bun run qa:recovery
NSL_WORKER_E2E=1 bun run test
uv run --directory workers/vision --offline --locked pytest
```

## Do not overstate

- There is no dedicated unit test for `ConcatBytes` or `Cut` beyond the
  last-packet probe test; coverage is app-level and recovery-level.
- Clip rename is not fsynced; only concat and feature artifacts fsync file and
  directory.
- The least-squares chunk-clock fit described in `docs/RECORDING-PROTOCOL.md`
  is not implemented; do not claim a residual/uncertainty provenance that the
  code does not produce.
- The 30/60-minute measurements are accelerated synthetic sources, not physical
  camera endurance. A 30/60-minute target-device benchmark remains pending.
- Safari/MP4 and real-device playback remain unverified.
