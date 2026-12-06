# Benchmarks and measurements

All numbers below were produced on the development machine (Apple M3, macOS 27.2.1
arm64, Go 1.27.4, FFmpeg 9.1) on 2026-12-07. They are **not** target-device or
participant-device results. The required 30/60-minute benchmark on the collection
hardware remains pending; do not claim a memory ceiling before it is run.

## Per-chunk ingest allocation

```
cd apps/server
go test ./internal/ingest/ -bench BenchmarkWriteChunk -benchtime 20x -run XXX
```

Result:

```
BenchmarkWriteChunk-8   20   8535054 ns/op   30.71 MB/s   42361 B/op   168 allocs/op
```

Interpretation: a 256 KiB chunk allocates ~41 KiB of Go heap (hash + copy buffers),
independent of session length. Throughput is fsync-bound by design (durability over
speed), roughly 1 s per 30 MB at this safety level.

## End-to-end ingest memory smoke

```
bun run scripts/benchmark.ts --minutes 0.25 --interval-ms 500
```

Result (16 s, 30 × 256 KiB chunks, one chunk / 500 ms):

```json
{"chunks":30,"chunkKb":256,"rssBaselineKb":18688,"rssPeakKb":18688,"rssGrowthKb":0}
```

Interpretation: no measurable RSS growth over a 30-chunk smoke. It does not cover
30/60 minutes, camera encoding, or the review/processing pipeline.

## Pending measurements

- 30-minute and 60-minute recording on the actual collection device (browser encoder
  + server ingest + disk), with peak RSS and disk space.
- WebM fragment concatenation and ffprobe validation across Chrome/Edge/Safari.
- Boundary accuracy against consented NSL recordings (no real data exists yet).
- MediaPipe worker runtime and memory on the target CPU.
