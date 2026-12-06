# Phase 5 — distributed collection design (design only)

No code is implemented for this phase. Nothing here authorizes external upload;
defaults stay local and offline.

## Goals

Multiple independent machines collect into disjoint UUIDs, then merge without a
shared SQLite. Google Drive or a static Vercel UI are optional later additions,
explicitly opted in and never required for collection.

## Identity and merge

- Session UUID is generated on the collecting machine and is globally unique.
- Each exported bundle contains `dataset.bundle.json` with machine id, session UUIDs,
  sample UUIDs, label snapshot hash, consent scope snapshot and per-file SHA-256.
- Merge is a union by UUID. Conflicts are rejected, never auto-resolved:
  same UUID with different content hash is quarantined for manual review.
- SQLite remains local; no shared database, no replication, no concurrent writers.

## Transport

- Primary: copy the export directory to physical media.
- Optional Google Drive: OAuth per machine, resumable upload, checksum verification,
  explicit opt-in per participant consent (`scopeSharing`). Revocation stops future
  uploads; it cannot retract already-transferred copies, which must be documented in
  the consent text.
- Optional static management UI (Vercel) is read-only over a manifest bucket; it must
  not accept participant video, and it holds no identifiers beyond pseudonymous codes.

## Remote capture (out of scope, future design)

A remote browser posting to a local API is not permitted by the recording protocol.
If ever needed, it requires: mutual auth, per-session scoped tokens, TLS, an explicit
proxy threat model, and a separate consent covering remote transport. This is not
implemented and must not be inferred from the local loopback API.

## Merge acceptance tests (future)

- Round-trip two machines into one dataset with no ID collisions.
- Reject tampered clip checksums.
- Preserve label snapshot order and UTF-8.
- Verify exclusion of revoked or expired consent at merge time.
- Offline merge completes without network access.
