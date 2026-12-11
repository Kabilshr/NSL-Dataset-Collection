# Workflows (final)

## Start
`bun run start` → http://localhost:8787. Ctrl+C stops cleanly.
Before collecting or reviewing, confirm Settings shows the intended Frontend and
Backend commits (and that they match). A server started from a different
checkout serves that checkout's build.

## Collection
Collect → enter volunteer name → NSLxx ID is reserved and shown → write it on the external
consent form → Start session. Volunteer: intro → camera check → sign presentation →
recording (Next/Try Again/Pause/End, Space/B/V) → completion → Next volunteer.

## Review editor
Recordings → Review (or `#/review/<sessionId>`). One streamed source video; Edited interval /
Original proposal / Full source modes. Timeline: click-to-seek, drag start/end/move handles
(one revision per drag), zoom, thumbnail density. Inspector: timestamps, note, label correction,
reset. Autosave on field blur; approval saves first. Shortcuts: Space, I/O, ←/→ (≈frame),
Shift+←/→ (1 s), J/K, A, R, L, Cmd/Ctrl+Z, Cmd/Ctrl+Shift+Z, Esc.

## Bulk trim
“Bulk trim…” → one double-ended slider of absolute offsets from the automatic proposals; scopes
filter/selected; approved and individually-edited samples protected unless explicitly included;
preview shows affected/protected/skipped; apply is one undoable operation.

## Negative annotation
“+ Negative” → mark in/out at playhead (or pick a suggestion), choose class, create (proposed).
Suggestions require tracked low-movement evidence and are never persisted or approved automatically.

## Processing
“Process…” → explicit only. Shows approved/ready/outdated/failed/queued counts; queues
version-snapshot clip + landmark jobs (one FFmpeg at a time). Editing marks assets outdated;
approval does not render. Landmarks are sliced from existing features (clip-relative tMs +
sourceTMs), never re-inferred.

## Export
Exports → name, format (videos | landmarks | both), include negatives → Create. Only approved,
current-version, processed assets are included; missing/outdated assets are excluded with
reasons. “Validate” checks files, checksums, decode, durations, landmark frame counts, duplicate
ids, effective labels and name leakage. Manifests: manifest.json/csv/xlsx + checksums.sha256;
effective labels used, expected labels retained as provenance.

## Dataset Explorer
Explorer browses a virtual inventory without moving files or processing clips.
Choose a category and grouping, search, then select an item for its metadata and
available preview. Review links return to the existing annotation workflow.
Storage inventory reflects registered assets, not complete on-disk usage:
chunks, caches, exports and unregistered historical files are not included.
Registration alone does not guarantee a disconnected volume or file is available.
Pseudonymous video remains identifiable. Researcher acceptance is pending.
Grid thumbnails are source frames, not processed clips; they are cached as
derived identifiable imagery on the session volume. Completed export snapshots
can be opened to inspect manifest-listed files; unverified manifests are marked.
New exports include independent landmark checksums; older combined exports
without one cannot pass checksum validation. New manifests use `manifest-v3`:
CSV/XLSX add landmark path and checksum columns and the checksum list includes
landmark files. Manifests without a registered checksum cannot pass validation.
For manifest-v3, validation checks CSV, XLSX and `checksums.sha256` against the
JSON manifest as well as checking asset bytes. Legacy formats are not rewritten.

The optional camera-preparation and recording landmark guide runs locally and
is not part of the MediaRecorder stream. It defaults off; its recording-time
performance and alignment still require physical verification.

Explorer thumbnail caches contain identifiable derived images. They use a
seven-day age limit and bounded opportunistic cleanup; detached volumes cannot
be cleaned while unavailable. An operator can clear one registered volume via
`POST /api/v1/explorer/thumbnail-cache/clear` with its `volumeId`. This removes
only Explorer thumbnail cache entries, not recordings. Cache expiry is not a
substitute for a consent-revocation policy.

## Agents and skills

The coordinator owns integration, commits and the three-subagent limit. Agent
roles, file ownership, read-only boundaries and the skill each task should load
are in [SKILL-ROUTING.md](SKILL-ROUTING.md); upstream revisions and local
adaptations are in [SKILL-PROVENANCE.md](SKILL-PROVENANCE.md). Load the
authoritative `nsl-*` contract skill first and use the generic technique skills
only as supporting references. Never weaken tests, install global tools, add
Next.js/npm, or touch research data to complete a task.
