---
name: video-processing
description: Process continuous video using FFmpeg safely
---
Supporting technique for the NSL media contract; load `nsl-video-processing` for the authoritative concat/probe/cut, version-gating and recovery invariants.

MediaRecorder chunks may be fragments, not independently playable; assemble in correct order using compatible container strategy, verify ffprobe and decodability. Store source and event timeline; map monotonic capture clock to actual media PTS and handle pauses/discontinuities. Use accurate decode/re-encode cuts when needed, not keyframe-only stream copy. Write temporary outputs then atomic publish, verify duration/checksum. Persistent idempotent jobs, cancellation, bounded logs, one worker by default after recording. Never delete sources automatically.
