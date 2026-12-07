# Performance report

Current measured evidence lives in docs/BENCHMARKS.md (per-chunk allocations
42 KiB / 256 KiB chunk; 30-chunk loopback smoke with 0 RSS growth). This cycle
adds no new synthetic numbers yet.

Planned operator benchmark procedure (pending physical run):
1. Production start (`bun run build && bun run start`), fresh data dir.
2. Record RSS of the `nsl-server` process and the browser tab before, during and
   after 5 / 30 / 60-minute recording sessions (scripts/benchmark.ts covers the
   loopback chunk path; a camera-granted run exercises the real encoder).
3. Record queue high-water marks and retried chunks from the operator
   diagnostics panel (key D) or the API.
4. Compare recording with live quality monitoring on/off (dispose via camera
   prep without models) to quantify inference overhead.

Rule: allocation totals are not retained memory; only the RSS/memory timeline
counts. No M3-specific numbers may be quoted until measured on the device.
