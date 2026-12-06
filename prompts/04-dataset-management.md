# Phase 04-dataset-management
Read AGENTS.md and docs/STATE.md plus relevant skills. Use up to three independent subagents, no overlapping writes.
Implement review queue, versioned annotations, statistics and collection progress, UTF-8 CSV/XLSX/JSON manifests, portable relative paths, checksum verification and export filters. Exclude unapproved or invalid samples from approved dataset by default; retain original source according to consent. Implement benchmark harness and run available smoke tests. Gate: manifest round-trip, privacy review, reproducibility. Document target hardware 30/60 minute tests if not available.
Run relevant checks, record exact results and update STATE and DECISIONS. Stop dependent work if critical gate fails; do not fabricate evidence.
