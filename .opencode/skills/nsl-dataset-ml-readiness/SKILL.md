---
name: nsl-dataset-ml-readiness
description: NSL dataset export and ML-readiness review. Use when changing manifests, consent filtering, clip/landmark export, training labels, provenance, statistics, splits or eligibility rules. Grounds readiness on reviewed annotations, active consent, current-version processed assets, checksums and honest provenance.
---

# NSL dataset ML readiness

A file existing is not a training example. A sample is training-ready only when
its annotation is reviewed, its consent is active, its processed asset matches
the current annotation version, its bytes verify, and its labels/provenance are
unambiguous. Automatic boundaries are proposals, never labels.

Supporting skills: `nsl-dataset-integrity`, `nsl-dataset-privacy`,
`quality-gates`.

## Sample lifecycle and eligibility

- States: `pending`, `provisional`, `proposed`, `reviewed`, `exported`,
  `skipped`, `invalid`. Only a reviewer action sets `reviewed`.
- `boundary.Propose` and `ApplyProposal` may write only `proposed`; they refuse
  to replace anything except `pending`/`provisional`, reject overlaps with
  protected annotations, bump the version and add a "review required" note.
- Processing requires `reviewed` (or `exported`) and the current annotation
  version. It is an explicit operation; editing or approving never enqueues
  FFmpeg.
- Export candidates require active **training** consent, active **retention**
  consent, and a boundary by default. Revoked or expired retention consent is
  inactive. The export request can currently override the consent booleans; see
  `nsl-dataset-privacy` before treating this as an invariant.
- A negative is a `labelOrdinal = 0` proposal. Export it only when the reviewer
  kept it, consent allows and `includeNegatives` is set. Automatic negative
  coverage never modifies manual or approved negatives.

## Manifest and asset contract

- Production writes `manifest-v3`: `manifest.json` (indented JSON; its SHA-256
  is `export.manifest_sha256`), `manifest.csv` (UTF-8 BOM), `manifest.xlsx`
  (sheet `clips`), `checksums.sha256` (`sha256  relpath`), and `README.txt`.
- `copyRegisteredAsset` verifies registered byte count and SHA-256 while
  copying. A mismatch fails the export; it never produces a self-consistent
  manifest for untrusted bytes.
- Explorer serving verifies `manifest_sha256` against the exact `manifest.json`
  bytes with a constant-time compare; unverified manifests return `409`.
- CSV, XLSX and the checksum list must equal the JSON manifest. Validation checks
  file bytes, decode/duration, landmark frame counts, duplicate ids, effective
  labels and name leakage.
- Export publication re-checks each clip's version and `reviewed` state under a
  write transaction. Interrupted exports restart in a fresh
  `.pending-<export-id>` directory; never delete a published export as recovery.
- Clip and landmark paths are relative. Clips are cut on half-open
  `[startMs, endMs)` and must probe within `120 ms`; landmark slices keep
  `startMs <= tMs < endMs`, rebase `tMs`, and preserve `sourceTMs` and
  `clipStartMs`.

## Labels and provenance

- Session labels are immutable snapshots (`session_labels`) of the active
  vocabulary import; later configuration changes never mutate a session.
- Effective label = corrected label when present, otherwise the snapshot sign.
  Keep the expected sign id as provenance.
- Manifest clips carry `expectedSignId`, `effectiveSignId`, effective Nepali and
  English labels, `annotationVersion`, `landmarkPath/Frames/Sha256`,
  `processingState`, participant code, repetition, negative class, start/end,
  relative path and SHA-256.
- `trainingLabel` is the effective sign id for positives, the negative class for
  negatives, or `"UNKNOWN"` when grouping negatives as UNKNOWN. Do not silently
  relabel a corrected sign or renumber repetitions.
- Feature assets carry model and model version. Boundary proposals carry
  `boundary-v1`, confidence and uncertainty. These are provenance, not accuracy
  claims.

## Readiness checklist

Before declaring a dataset or an export ready:

1. Every included sample is `reviewed`/`exported` and has a boundary.
2. Training and retention consent are active for the participant at export.
3. The processed asset exists, is `ready`, and matches the current annotation
   version; stale assets are excluded with a reason.
4. Registered size and SHA-256 verify for every clip and landmark file.
5. Clip duration is within tolerance and landmarks align to the same interval.
6. Labels are the effective labels; expected labels and original repetition
   numbers remain as provenance.
7. No participant name, external reference or direct identifier appears in
   manifests, filenames or content.
8. Checksums and manifest formats are self-consistent; `manifest-v3` is used for
   new exports, legacy exports are not rewritten.
9. The split policy is explicit and participant-disjoint. No deterministic
   split is produced by the current code.
10. Report exactly which gates ran and which remain synthetic or unverified.

## Statistics and coverage

- `GET /stats` exposes participant/session/sample counts by state, reviewed
  label coverage, and storage used/free.
- Explorer coverage distinguishes items, video, landmarks and completeness per
  category; it describes registered metadata, not proof that a detached volume
  or unregistered historical file is available.
- Automatic UNKNOWN coverage reports created/adjusted/unchanged/invalidated/
  protected/gaps/coveredMs with default class `unknown`, minimum gap `500 ms`,
  algorithm `negative-coverage-v1`.

## Test evidence

- `apps/server/internal/api/export_consistency_test.go`: CSV/XLSX/checksum vs
  JSON manifest.
- `apps/server/internal/api/explorer_exports_test.go`: manifest-backed export
  files, checksum verification, unverified manifest `409`.
- `apps/server/internal/api/handlers_export_validation_test.go`: missing,
  tampered and legacy asset handling.
- `scripts/qa/recovery.test.ts`: cross-volume export, replaced clip rejection,
  UNKNOWN export in all formats, same-size landmark tamper rejection, hard-stop
  export rebuild.
- `scripts/qa/browser.spec.ts`: approve → process → export → validate, Explorer
  preview, manifest membership/annotation version.
- `apps/server/internal/store/exports.go`, `samples.go`,
  `negative_coverage.go` tests.

Run:

```sh
bun run qa:recovery
bun run qa:browser
bun run qa:inventory -- --interrupt-export
bun run test
```

## Do not overstate

- There is no deterministic train/validation/test split and no disjoint-split
  assertion. Participant codes make one possible; the code does not produce it.
- Real NSL boundary accuracy has not been scored against an annotated set. The
  evaluation helper only computes start/end error, IoU and missed/excess frames.
- `manifest-v3` is current; `manifest-v2` remains readable but is not rewritten.
- Explorer availability is registration metadata, not a live disk check.
- Interrupted exports are not resumable; they rebuild from scratch.
- Distributed merge/sync is design-only. No upload code exists.
- Structural validation does not establish sign-language correctness or
  researcher acceptance.
