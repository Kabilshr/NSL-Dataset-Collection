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

## Negative candidates

When features exist, the proposal pass also emits reviewable negatives:

- `idle` — a quiet span away from any sign.
- `unrelated_movement` — motion far from any Next anchor.
- `no_signer` — the whole session has very low pose/face coverage.
- `transition`, `button_reach`, `other` — reviewer-assigned labels for rejected spans
  and for UI-reach behaviour that the pipeline cannot reliably infer.

Negatives are `proposed` samples with `labelOrdinal = 0`; they are exported only if a
reviewer keeps them and consent allows it.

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
