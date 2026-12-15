---
name: nsl-dataset-privacy
description: NSL consent, retention, pseudonymity and access control for recordings, thumbnails, manifests and exports. Use when changing consent handling, participant identifiers, media/thumbnail access, export filters, manifest contents or retention/revocation behaviour. Separates enforced protections from known gaps and forbids unsupported privacy claims.
---

# NSL dataset privacy

The dataset contains face-visible video of real people. Participant IDs are
**pseudonymous, not anonymous**: the app must never claim otherwise. Consent is
external and explicit; the app records an operator attestation at session start
and never infers publication/sharing permission.

Related: `nsl-dataset-integrity`, `nsl-dataset-ml-readiness`,
`nsl-recording-reliability`.

## What is enforced today

- Consent scopes are stored separately: `scope_training`, `scope_retention`,
  `scope_sharing`, plus `retention_until_ms`, `revoked_at_ms`,
  `revoke_reason` and `document_sha256`.
- `ActiveConsent` excludes revoked records and records whose retention window
  has expired. Session creation requires training consent; collection start
  requires the operator to confirm external training consent. A missing
  training consent returns a clear error.
- Export candidates require active training **and** retention consent and a
  boundary **by default**; excluded candidates carry a reason such as
  `no active training consent`, `no active retention consent`, `missing
  boundary`. The request can override the consent booleans (gap 2 below).
- Thumbnail and Explorer-thumbnail responses require active retention consent
  and return `403 retention_required` otherwise. Revoking retention purges
  registered thumbnail caches (Explorer and timeline) when no retention consent
  remains. Source recordings, clips and exported files are not deleted by
  revocation.
- Participant names are local administrative data. Clip filenames use only
  the pseudonymous participant code (`NSLxx`) and sanitized canonical sign
  label, with a persistent numeric filename sequence when needed; they exclude
  participant names, UUIDs, sample IDs, repetitions and annotation versions.
  Manifests retain sample ID, repetition and label metadata. The Go privacy
  regression asserts that a participant name does not appear in export artifacts
  and that the internal participant UUID is absent.
- Explorer export serving verifies the manifest hash, restricts paths to
  manifest-listed files, resolves symlinks and serves untrusted types as
  attachments with `nosniff` and a sandbox CSP.
- Export README states that consent was verified at export time and that
  revocation after export cannot retract existing copies.

## What is not enforced (known gaps)

Treat these as open defects, not guarantees:

1. `scope_sharing` is stored but never read or enforced. Nothing gates public
   sharing/publication on it.
2. Export consent is caller-overridable: `RequireTrainingConsent` and
   `RequireRetentionConsent` are pointers passed through the export request.
   "Required by default" is a default, not an invariant.
3. Consent is not re-checked at publish. A revocation between candidate
   selection and the final rename can still publish.
4. The manifest embeds export filters, including `participantIds` and
   `sessionIds`, if the request supplies them. Current privacy tests use empty
   filters.
5. The name-leak validator scans only raw `manifest.json`, only exact
   participant-name substrings, and only during on-demand validation. It does
   not scan CSV/XLSX/checksums/README or guard at build time.
6. There is no retention purge job for sources, clips, landmarks, features,
   exports or audit logs. Revocation purges thumbnail caches only.
7. Source and derived media streams (source, clips, landmarks) are not gated by
   consent; only thumbnails are. Revocation blocks stills, not footage.
8. The legacy export-manifest endpoint lacks the symlink/containment assertion
   used by Explorer.
9. `InsertAsset` stores caller-supplied relative paths without validating them;
   containment is enforced at read/copy time.
10. `consents.document_sha256` is populated with the participant code for the
    operator attestation, not a document hash.
11. Retention expiry invalidates the whole consent record, so an expired
    retention window also blocks new training collection.
12. Manifest consistency checking is `manifest-v3` only.
13. The export name is operator-supplied and slugified; a person's name could
    reach the directory slug. There is no name check on the export name/README.
14. There is no browser-level privacy test; the privacy evidence is Go-only.

## Rules for any change

- Never add a field that carries a participant name, external reference, phone,
    email, address or direct identifier into a manifest, filename, log line,
    thumbnail cache name or export README.
- Never infer sharing/publication permission from training or retention
    consent. `scopeSharing` must be checked explicitly before any public export
    or upload; no upload code exists today.
- Never weaken the consent filter, the name-leak scan, the thumbnail retention
    gate or the symlink checks to make a test pass. Add a regression first.
- Keep immutable sources. Revocation/retention work must not delete or rewrite
    the source; if a purge policy is added, it needs an explicit design,
    approval, audit trail and a recorded deletion scope.
- Use synthetic data in every test. Do not inspect or copy research recordings,
    landmark files, databases or private metadata.
- Do not add external analytics, CDNs, fonts or upload destinations. The app is
    offline after setup and loopback-only by default.
- Report privacy evidence as "enforced", "tested with synthetic data" or
    "unverified". Structural validation does not establish legal consent or
    researcher acceptance.

## Test evidence

- `apps/server/internal/store/store_test.go`: consent required for session;
  export excludes revoked consent.
- `apps/server/internal/api/integration_test.go`: export round-trip privacy
  (code present, name/internal id absent); export excluded after revocation.
- `apps/server/internal/api/explorer_thumbnail_test.go`: thumbnail caches require
  active retention consent; revocation blocks/restoration re-allows.
- `apps/server/internal/api/handlers_export_validation.go`: name-leak scan.
- `apps/server/internal/api/explorer_exports_test.go`: manifest integrity,
  symlink escape refusal, read-only browse, inline active-content refusal.
- `scripts/qa/recovery.test.ts`: synthetic consent fixture; export gates.

Run the relevant gates:

```sh
bun run test
bun run qa:browser
bun run qa:recovery
```

## Honest phrasing

Say: "participant IDs are pseudonymous; footage is face-visible and therefore
identifiable." Do not say "anonymous", "de-identified", "consent fully
enforced", "retention automatically applied" or "sharing is gated" unless the
specific gap above has been fixed and tested.
