---
name: sqlite-metadata
description: Manage immutable source and versioned dataset metadata
---
Supporting technique for the NSL metadata contract; load `nsl-dataset-integrity` for the authoritative schema, revision, export and validation invariants.

Use UUIDs for signer, device, session, source, sample, vocabulary and annotation. Foreign keys, migrations, WAL where safe on local disk, busy timeout, transactional state changes. Keep DB local, not on a shared network drive; export portable relative paths and manifests. Store consent scope, recording codec, timestamps, event sequence, repetition, label snapshot, positive/negative type, review state, checksum, processing version and provenance. Export CSV UTF-8, XLSX and JSON; guard spreadsheet formula injection. Never put direct personal identifiers in filenames.
