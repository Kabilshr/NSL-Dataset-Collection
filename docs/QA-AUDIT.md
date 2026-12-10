# Independent synthetic QA audit

**Application baseline:** `d441f272a9c29bed394d1384dcb997cf5e79cb98`.
**Branch:** `qa/acceptance-reliability`; sibling Git worktree `NSL-Dataset-Collection-QA`.
The baseline is the committed tree. The concurrent implementation's working
changes and runtime data were outside this audit.

## Isolation and model record

- OpenCode identified the parent as `openai/gpt-6.2-sol`, and the OpenAI model
  catalog returned that exact model. The location-scoped `GET /api/agent` for
  the QA worktree reported `opencode-go/deepseek-v4.1-flash` for every offered
  subagent, including General and Explore. No child was started. Browser,
  performance/recovery, and integrity work were done directly on the parent.
- Every new test server starts with an explicit new SQLite path and storage root,
  an OS-assigned `127.0.0.1` port, and synthetic inputs. Browser contexts use
  Chromium's built-in generated camera. No research database, recordings, drive
  or cached participant frames were opened for test setup. No external upload,
  merge, cherry-pick or push was performed.
- Reviewed the baseline code and its regression tests, including the
  [editor contract](REVIEW-EDITOR-CONTRACT.md) and
  [implementation handoff](IMPLEMENTATION-HANDOFF.md). Historical completion
  labels were not used as test results. See [findings](PENDING-FIXES.md),
  [browser and recovery commands](AUTOMATED-ACCEPTANCE.md), and
  [performance measurements](PERFORMANCE-BASELINE.md).

## Integrity review

| Surface | Evidence and limitations |
| --- | --- |
| Recording | `CameraPrep.tsx` transfers stream ownership; `useVolunteerSession.ts` disposes the engine and stream on unmount. The browser fake-device run checks pause/resume, rejection marker, accepted repetition and readable finalized source. The Go tests cover durable acknowledgments and retries; the added fault suite checks process restart, interrupted state, and a missing chunk. The refresh path restores sequence offsets (`useVolunteerSession.ts:90–97`), but starts a new recorder; continuity, capture clock across reacquisition, and boundaries after resuming the same session remain unverified. |
| Annotations | `EditAnnotation` compares `expectedVersion` inside its transaction; bulk apply recomputes eligibility and offsets in a write transaction. The request has no revision binding to the preview (`handlers_samples.go:258–270`); a reviewed preview is therefore advisory. The browser verifies noncumulative bulk offsets and persisted history. Reconciliation, initial proposal metadata, redo approval, and pointer commit findings are tracked below. Concurrent undo/redo interleavings and full positive/negative protected-interval combinations were not exercised in a browser. |
| Processing | Real clip and landmark jobs ran against a registered synthetic source and synthetic features. Existing integration checks exclusion after an edit. In `app.go:367–394,416–442,458–502`, the version is checked before and after rendering, but publish and status writes are separate, and stale jobs write status by sample ID alone. The clip worker resolves the source by its current registered asset; the job snapshot lacks source identity. These are code-level gaps, with no race or source-substitution experiment run. `clipLandmarks` rebases frames inside half-open intervals; MediaPipe inference is separately gated by model availability. |
| Exports | `samples.go:274–365` joins snapshot labels and consent, and `app.go:635–747` uses version-suffixed assets and creates separate hashes. Existing tests check corrected output and consent revocation; the new harness checks same-volume exports, cross-volume failure and snapshot preview. The builder hashes copied bytes rather than comparing with registered source checksums; validation therefore establishes snapshot self-consistency, not independent provenance from the processed asset. Participant codes support downstream disjoint splits, but no split generation or disjoint membership assertion was exercised. |
| Explorer/privacy | Registered Explorer asset access applies `registeredFile` containment and private/no-store headers (`handlers_explorer.go:105–131,191–222`). Existing Explore tests include bounded preview, manifest integrity and containment; this audit did not run an intrusion or live-file probe. Legacy Review source and thumbnail handlers use different file resolution paths; see QA-10. Explorer source frames can identify a signer. Cache permissions and response privacy do not implement retention/purge. Historical assets and export snapshots should remain distinguished from current reviewed data. |
| Local API | Default listener is `127.0.0.1:8787` (`cmd/nsl-server/main.go:31,98–102`); QA explicitly used loopback and an OS-assigned port. The synthetic server accepted its origin and rejected an unrelated origin with 403 and no CORS allowance. `api/server.go:162–193` checks Host, rejects unknown nonempty Origin and admits localhost port 5173 plus the same localhost port. `DevOrigin` is stored but unused by this middleware. The administrative API relies on the locally trusted machine; loopback is not a user identity boundary. The optional address flag can override the bind default. |

## Executed application regression

| Gate | Result |
| --- | --- |
| `bun install --frozen-lockfile`, `bun run build` | Passed. Production Vite build and compiled Go binary. |
| `NSL_WORKER_E2E=1 bun run test` | All five gates passed: contracts, TypeScript, Go, Go vet, web. |
| `NSL_WORKER_E2E=1 go -C apps/server test -json ./...` | 95 passed, 0 failed, 0 skipped test records, including `TestWorkerFeaturePipeline`. |
| Web test subset from `bun run test` | 121 passed, 0 failed, 0 skipped across 12 files. |
| `uv run --directory workers/vision --offline --locked pytest` | 60 passed, 0 failed, 0 skipped after fetching the official model files. The earlier no-model run had 57 passes and three skips; all three were covered in the final run. |

These counts are for the application's regression suites. The browser acceptance
failures and characterized recovery defects are reported separately in
[AUTOMATED-ACCEPTANCE.md](AUTOMATED-ACCEPTANCE.md). Regression, browser, performance
and synthetic fault output is under `dev-artifacts/qa/`.

## Final review boundary

The OpenAI parent reviewed the scripts' data paths, persisted assertions,
artifact exclusions and application diff. This is an independent review of the
implementation baseline, with no separate reviewer model session because the
resolved child models were incompatible. No researcher/manual/physical check
was marked passed. The physical acceptance checklist stays open in
[PHYSICAL-ACCEPTANCE.md](PHYSICAL-ACCEPTANCE.md).

## Integration after the concurrent batch

1. Re-run the harnesses at the combined application revision with new synthetic
   storage. Record the revision and distinguish new behavior from this baseline.
2. Resolve the three critical dataset integrity issues: bulk redo approval,
   negative class re-approval, and registered asset checksums at export. When
   fixed, turn the relevant characterization tests into successful
   intended-behavior assertions. Re-run the browser pointer and processing tests
   against the fixed code without changing their assertions.
3. Add targeted acceptance for the active batch's automatic negative annotations,
   live MediaPipe overlay and Explorer changes. This branch audits the committed
   baseline, so its results do not establish their behavior.
4. Run the researcher checklist separately on the collection laptop. Real
   framing, clip correctness for signs, recording stability, storage remount,
   offline use, thumbnail retention and consent decisions remain open.
