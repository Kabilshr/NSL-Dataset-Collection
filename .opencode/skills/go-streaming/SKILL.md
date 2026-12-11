---
name: go-streaming
description: Implement bounded recording ingestion and storage
---
Supporting technique for the NSL ingest contract; load `nsl-recording-reliability` for the authoritative durable-ack, recovery and backpressure invariants.

Use streaming request bodies with byte limits, per-session ordered sequence numbers and checksums. Write incrementally to disk; acknowledge durable persistence only after the documented flush policy. Idempotent retry for identical chunks; reject mismatched duplicate or gaps. Use bounded queues and explicit backpressure. Detect disk full, disconnect, path traversal, external volume removal and crash. Never buffer full videos. Keep SQLite transactions short. Bind loopback by default; validate origins and session tokens. Never silently fall back to a different drive.
