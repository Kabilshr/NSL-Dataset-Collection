# Synthetic performance baseline

Baseline application: `d441f272a9c29bed394d1384dcb997cf5e79cb98`. Apple M3,
8 GiB RAM, arm64 macOS, Bun 1.3.14. Another development session was active;
these are local observations, without an idle-machine control or performance
pass/fail thresholds. The harnesses run one workload at a time and remove
each suite-owned storage tree. Outputs under `dev-artifacts/qa/` are ignored.

```sh
bun install --frozen-lockfile
bun run build
bun run qa:load             # 5, 30, 60 media minutes, sequential
bun run qa:load -- 1        # optional quick fixture
bun run qa:inventory
bun run qa:inventory -- --interrupt-export
cd apps/server
go test ./internal/ingest -run '^$' -bench '^BenchmarkWriteChunk$' -benchtime=1s
```

## Accelerated ingest and finalization

The source is a compressed 160×120, 5 fps color frame with no audio. The
loopback client reads at most 64 KiB at once, sends at most one chunk request
at a time, checks durable writes and verifies the finalized ranged source
and probed duration. RSS, descendants, approximate `ps` CPU and directory file
sizes were sampled every ~100 ms and at phase transitions.

| Source duration (exact) | Bytes / chunks | Ingest / finalize | Durable ACK MiB/s | POST p50 / p95 / max | Go RSS baseline → peak/end | Sampled peak Go CPU | Peak fixture logical bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 300,000 ms | 104,541 / 2 | 21 ms / 307 ms | 4.73 | 9.02 / 11.30 / 11.30 ms | 22,528 → 24,256 KiB | 5.1% | 1,273,431 |
| 1,800,000 ms | 624,836 / 10 | 65 ms / 306 ms | 9.19 | 6.25 / 7.68 / 7.68 ms | 22,240 → 25,056 KiB | 6.7% | 2,966,156 |
| 3,600,000 ms | 1,249,209 / 20 | 168 ms / 233 ms | 7.08 | 6.86 / 8.51 / 36.04 ms | 22,672 → 26,464 KiB | 8.0% | 5,016,435 |

About 24.1 GB were available before each run. No `.part` files remained;
none were captured by the sampler. One concurrent FFprobe was observed in
the 5-minute case; zero FFmpeg or Python processes were observed in these
short samples. All three runs asserted that the server had no remaining child
processes after finalization. The worker is deliberately disabled in this suite.
The throughput covers the HTTP request, hash, and durable app write path; it
does not isolate raw disk speeds. It also does not test browser queue saturation.
See separate browser recording engine tests for queue behavior. A 100 ms
sampler can miss short workers, transient `.part` files and actual resource peaks.

## Inventory, processing and export

Two real synthetic review sessions are used for selection, switching, activity,
thumbnail load and an explicit processing queue of four samples. The scale
fixture then inserts 10,000 synthetic candidate and timeline rows via SQLite
into one session and registers 1,000 tiny landmark assets. Metadata beyond 24 s
does not claim to have corresponding video. This tests row count and copying
behavior, not one hour of real landmark generation.

| Loopback operation | Requests | p50 | p95 |
| --- | ---: | ---: | ---: |
| Switch between two session details | 40 | 0.20 ms | 0.31 ms |
| Read selected sample details | 40 | 0.17 ms | 0.28 ms |
| Activity summaries, cold + cached | 40 | 0.33 ms | 0.93 ms |
| Timeline, 10,004 events | 10 | 11.07 ms | 22.98 ms |
| Positive/sign inventory, first page | 10 | 22.78 ms | 24.46 ms |
| Thumbnail JPEG loads | 20 | 0.25 ms | 0.41 ms |

Thumbnail generation was 46.5 ms on the first request and 0.78 ms cached.
Four explicit clip+landmark processes reached ready in 721 ms. Landmark export
copied 1,000 separate outputs (67,000 payload bytes) in 5.07 s, about 197 files/s,
including manifest creation and polling. Every manifest entry's landmark hash
was checked against the fixture bytes. This is not a high-bitrate video export
throughput result. See `inventory.log` for that run's timings and
`inventory.json` for the latest interruption run.

Two interruption runs copied 12 and 21 of 1,000 files before the synthetic server
was killed. After restart, the partial output was unpublished, the export still
reported `queued`, and the dead worker's lease still showed `running`. The
latest run also checked that the manifest request returned 409.
The sandbox and partial data were removed by teardown. Results for that run
are also in `inventory-interrupted.log`.

The existing Go ingest microbenchmark reported 158 iterations, **8.66 ms/op**,
**30.27 MB/s**, **41,579 B/op**, and **166 allocations/op** on a separate bounded
run of 256 KiB writes. This excludes HTTP and encoder costs.

The existing `bun run bench:smoke` also ran when its fixed loopback port 8799
was free: 30 × 256 KiB opaque chunks at a one-second cadence (31 seconds
elapsed), and 22,704 KiB baseline/peak Go RSS. No media was finalized in that
smoke test. See `bench-legacy-smoke.json`.

Chromium CDP observed JS heap of **4.92 MB first, 6.92 MB peak, 6.25 MB last**
over 12 alternating browser loads of two synthetic Review sessions and sample
changes. This is JS heap for the page, not renderer RSS and not a leak
assessment. Sampling values are in `chromium-heap.json`.

## Still to measure

- Browser camera encoder and renderer/process memory over actual 30/60-minute
  recordings; the CDP JS heap observations in the browser suite cover repeated
  editor use only.
- Backpressure queue byte/depth high-water marks with sustained browser upload
  throttling, dropped frames, CPU/load during real camera acquisition, external
  drive throughput and durability, and a physical disconnect/remount.
- Host-level CPU and memory pressure during a real landmark batch, peak
  Python/FFmpeg worker memory and high-bitrate export throughput. The
  5/30/60-minute source filenames identify media duration, not elapsed test time.

## Integrated revision (2026-12-11)

`qa:inventory -- --interrupt-export`, synthetic 160×120 WebM, loopback, local
Apple M3 development machine. Values are wall-clock medians unless noted.

| Scenario | Result |
| --- | --- |
| 10,000 timeline events | 80 ms p50 (398 ms p95) |
| Explorer positive/sign first page | 159 ms p50 (377 ms p95) |
| Sample selection | 0.37 ms p50 |
| Session switching | 0.81 ms p50 |
| Activity (cold + cached) | 1.07 ms p50 (70 ms max) |
| 1,000-file landmark export | 7.8 s (128 files/s) |
| Hard-stop export recovery | 7 staged files → 1,000 rebuilt, complete |
| Chromium JS heap, repeated editor use | recorded in `chromium-heap.json` |

Accelerated 5/30/60-minute uploads: peak Go RSS 24.7/26.4/24.9 MiB, zero FFmpeg
children, no partial files. These are synthetic metadata/upload measurements,
not camera encoder memory, real MediaPipe batches or external-drive throughput.
