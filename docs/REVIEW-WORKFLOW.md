# Review workflow

Automatic boundaries are proposals, never labels. The reviewer is the only actor that
approves a sample.

## Sample states

- `pending` — a Next/Repeat/Skip event created the sample; no boundary yet.
- `provisional` — reserved for in-flight processing; treated like pending.
- `proposed` — a boundary window plus confidence and uncertainty exist.
- `reviewed` — a human accepted the window (or corrected it and accepted).
- `exported` — informational; exports currently keep `reviewed` so re-exports work.
- `skipped` — the signer skipped this repetition.
- `invalid` — rejected, optionally with a negative class.

## Reviewing a sample

1. Open the sample; the UI shows the source around the window and the latest clip.
2. Check the start and end against hands, face and shoulders (the signer may leave
   frame or continue a facial expression after the hands stop).
3. If needed, adjust `startMs`/`endMs` in the form and save. Every change creates a
   new version with source `manual`, the actor and a timestamp.
4. Approve (`state=reviewed`) or reject (`state=invalid`, pick a negative class).

Writes are optimistic: the client sends `expectedVersion`. A stale review receives
`409 version_conflict` and must reload; nothing is silently overwritten.

## Progress

Progress is reported separately for positive signs and negative samples. It is
always computed from the session's samples, never from the current filter.

- **Positive denominator:** samples with `labelOrdinal > 0` in any state except
  `invalid` and `skipped`. Rejected/excluded repetitions remain visible in the
  sign coverage statistics but are not review work.
- **Negative denominator:** samples with `labelOrdinal = 0`, same exclusions.
  Automatically proposed UNKNOWN coverage counts only here; it never changes
  positive sign coverage.
- **Reviewed:** `reviewed` or `exported`.
- Missing repetitions (expected but never captured) are a coverage fact, not a
  progress denominator; they are reported per sign plan.

The Review landing (`#/review`) shows both counts per session; direct
`#/review/<sessionId>` links keep the editor's compact per-session indicators.

## Negative candidates

When features exist, the proposal pass also emits reviewable negatives:

- `idle` — a quiet span away from any sign.
- `unrelated_movement` — motion far from any Next anchor.
- `no_signer` — the whole session has very low pose/face coverage.
- `transition`, `button_reach`, `other`, `unknown` — reviewer-assigned labels for
  rejected spans and for UI-reach behaviour that the pipeline cannot reliably infer.
  `unknown` is the automatic coverage default.

Negatives are `proposed` samples with `labelOrdinal = 0`; they are exported only if a
reviewer keeps them and consent allows it.

### Automatic unrecognized coverage

`POST /api/v1/sessions/{id}/negative-coverage` idempotently proposes `unknown` negatives
(default 500 ms minimum, class configurable) for intervals not covered by any active
annotation. It runs in one transaction and records one undoable operation with full
sample revisions. It only expands, shrinks or invalidates rows it created
(`algorithm_version = negative-coverage-v1`); manual and approved negatives are fixed
claims and are never modified. Rejected-attempt intervals are protected. Feature-backed
proposal passes invoke reconciliation automatically after boundary proposals without
recording a user-facing operation.

Individual edits, shifts, resets, manual negative creation, bulk trim and undo/redo
reconcile coverage inside the same transaction and fold the coverage changes into that
operation's undo/redo entries. Automatic coverage never appears as a separate
user-facing operation for those actions. Boundary repair runs as one transaction,
preserves human/approved/manual/bulk annotations and skipped/invalid records, treats
`repeat`/`skip` events as predecessors, records a revision for every exclusion, records
one reversible `repair_boundaries` operation, and reconciles coverage before commit. Repair
snapshots current/automatic/attempt windows, boundary provenance, state and processing
state; undo/redo restore those windows and provenance while refusing to restore stale
`ready`/queued processing as ready. Older operation entries that lack these fields keep
the sample's current values. It returns a conflict instead of silently leaving an
existing protected overlap or creating overlaps from equal-time anchors, and the
transaction rolls back entirely. Proposal application refuses protected-negative
overlap, reports the skip instead of pretending it succeeded, and reconciles coverage in
its own transaction. Nothing is approved and no media is processed.

## Uncertainty

Every proposal stores `confidence` (0–1), `uncertaintyMs`, `algorithmVersion` and the
anchor event id. Low confidence, large uncertainty or missing features must be
visible in the review UI; they are never rounded away. If features are unavailable the
proposal is anchor-only at confidence ≤ 0.3 and the note says so.

## Export gate

Exports include `reviewed` samples only by default and require an active consent with
both training and retention scope. Excluded samples are written into the manifest with
a reason (`no active training consent`, `no active retention consent`, `missing
boundary`). Revoking consent blocks future exports but cannot retract existing copies;
the export README states this.
