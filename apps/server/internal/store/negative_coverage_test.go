package store_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"testing"

	"nslcollector/internal/store"
)

func countNegativeOps(t *testing.T, st *store.Store, sessionID string) int {
	t.Helper()
	var n int
	if err := st.DB().QueryRow(`SELECT COUNT(*) FROM session_operations WHERE session_id=? AND kind='negative_coverage'`, sessionID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func activeNegatives(t *testing.T, st *store.Store, sessionID string) []store.Sample {
	t.Helper()
	list, _, err := st.ListSamples(context.Background(), sessionID, "", "", 200, 0)
	if err != nil {
		t.Fatal(err)
	}
	out := []store.Sample{}
	for _, s := range list {
		if s.LabelOrdinal == 0 && s.State != "invalid" && s.State != "skipped" {
			out = append(out, s)
		}
	}
	return out
}

func assertVersionInvariant(t *testing.T, st *store.Store) {
	t.Helper()
	var divergent int
	if err := st.DB().QueryRow(`SELECT COUNT(*) FROM samples s
		WHERE s.version <> (SELECT COALESCE(MAX(version),0) FROM sample_versions v WHERE v.sample_id=s.id)`).Scan(&divergent); err != nil {
		t.Fatal(err)
	}
	if divergent != 0 {
		t.Fatalf("%d samples have divergent version counters", divergent)
	}
}

func TestNegativeCoverageIdempotentUndoRedo(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	beforeOps := countNegativeOps(t, st, sample.SessionID)
	res, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{Class: "other"})
	if err != nil {
		t.Fatalf("coverage: %v", err)
	}
	if res.Created != 2 || res.Adjusted != 0 || res.Invalidated != 0 || res.Gaps != 2 || res.CoveredMs != 3000 {
		t.Fatalf("unexpected first result: %+v", res)
	}
	negs := activeNegatives(t, st, sample.SessionID)
	if len(negs) != 2 {
		t.Fatalf("want 2 negatives, got %d: %+v", len(negs), negs)
	}
	for _, n := range negs {
		if n.State != "proposed" || n.NegativeClass != "other" || n.EditSource != "automatic" {
			t.Fatalf("bad coverage negative: %+v", n)
		}
		payload, err := json.Marshal(n)
		if err != nil {
			t.Fatal(err)
		}
		var listed struct {
			AlgorithmVersion string `json:"algorithmVersion"`
		}
		if err := json.Unmarshal(payload, &listed); err != nil || listed.AlgorithmVersion != store.NegativeCoverageAlgorithm {
			t.Fatalf("sample list must identify automatic coverage even with a non-UNKNOWN class: %s (%v)", payload, err)
		}
	}
	if got := countNegativeOps(t, st, sample.SessionID); got != beforeOps+1 {
		t.Fatalf("want one coverage operation, got %d", got)
	}
	assertVersionInvariant(t, st)

	// Repeated reconciliation must not duplicate rows, revisions or operations.
	res2, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{Class: "other"})
	if err != nil {
		t.Fatal(err)
	}
	if res2.Created != 0 || res2.Adjusted != 0 || res2.Invalidated != 0 || res2.Unchanged != 2 {
		t.Fatalf("second run was not idempotent: %+v", res2)
	}
	if got := countNegativeOps(t, st, sample.SessionID); got != beforeOps+1 {
		t.Fatalf("idempotent run created an operation: %d", got)
	}
	if got := len(activeNegatives(t, st, sample.SessionID)); got != 2 {
		t.Fatalf("idempotent run changed row count: %d", got)
	}

	if r, err := st.Undo(ctx, sample.SessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo: %v %v", r, err)
	}
	if got := len(activeNegatives(t, st, sample.SessionID)); got != 0 {
		t.Fatalf("undo left %d active negatives", got)
	}
	if r, err := st.Redo(ctx, sample.SessionID); err != nil || r["redone"] != true {
		t.Fatalf("redo: %v %v", r, err)
	}
	if got := len(activeNegatives(t, st, sample.SessionID)); got != 2 {
		t.Fatalf("redo restored %d negatives", got)
	}
	assertVersionInvariant(t, st)

	var clipJobs int
	st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM jobs WHERE kind='export_sample_clip'`).Scan(&clipJobs)
	if clipJobs != 0 {
		t.Fatalf("coverage enqueued %d clip jobs", clipJobs)
	}
}

func TestNegativeCoverageExpandsAroundShrunkPositiveAndProtectsApproved(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{Class: "other"}); err != nil {
		t.Fatal(err)
	}
	negs := activeNegatives(t, st, sample.SessionID)
	if len(negs) != 2 {
		t.Fatalf("want 2 negatives, got %+v", negs)
	}
	var head store.Sample
	for _, n := range negs {
		if n.StartMs != nil && *n.StartMs == 0 {
			head = n
		}
	}
	if head.ID == "" {
		t.Fatalf("head coverage row missing: %+v", negs)
	}
	// Approve the leading coverage row; it must become immutable to reconciliation.
	reviewed := "reviewed"
	if _, err := st.UpdateSample(ctx, head.ID, store.SampleUpdate{ExpectedVersion: head.Version, State: &reviewed}); err != nil {
		t.Fatal(err)
	}
	// Shrinking a positive exposes more unrecognized time. The approved row
	// remains [0,1000); only [1000,1500) is newly uncovered.
	cur, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: cur.Version, StartMs: ptrInt64(1500), EndMs: ptrInt64(4000)}); err != nil {
		t.Fatalf("shrink positive: %v", err)
	}
	// The edit itself must atomically extend automatic coverage; no separate
	// reconciliation operation is needed.
	foundNew := false
	for _, n := range activeNegatives(t, st, sample.SessionID) {
		if n.StartMs != nil && n.EndMs != nil && *n.StartMs == 1000 && *n.EndMs == 1500 {
			foundNew = true
		}
	}
	if !foundNew {
		t.Fatal("edit did not atomically cover the expanded gap [1000,1500)")
	}
	res, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{Class: "other"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Protected != 1 || res.Created != 0 || res.Adjusted != 0 || res.Invalidated != 0 {
		t.Fatalf("unexpected reconciliation: %+v", res)
	}
	after, err := st.GetSample(ctx, head.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.State != "reviewed" || after.StartMs == nil || after.EndMs == nil || *after.StartMs != 0 || *after.EndMs != 1000 {
		t.Fatalf("approved coverage was modified: %+v", after)
	}
	assertVersionInvariant(t, st)
}

func TestNegativeCoveragePreservesManualNegative(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	manual, err := st.CreateManualNegative(ctx, sample.SessionID, 7000, 8000, "idle", "reviewer note")
	if err != nil {
		t.Fatal(err)
	}
	// Manual creation atomically fills the remaining gaps with automatic rows.
	if got := len(activeNegatives(t, st, sample.SessionID)); got != 3 {
		t.Fatalf("manual creation did not sync coverage: %d active negatives", got)
	}
	res, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{Class: "other"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Gaps != 2 || res.Created != 0 || res.Unchanged != 2 {
		t.Fatalf("manual negative was not treated as occupied coverage: %+v", res)
	}
	after, err := st.GetSample(ctx, manual.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.State != "proposed" || after.NegativeClass != "idle" || after.Note != "reviewer note" || after.EditSource != "manual" {
		t.Fatalf("manual negative was modified: %+v", after)
	}
	// A second pass must not disturb the manual row either.
	if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{Class: "other"}); err != nil {
		t.Fatal(err)
	}
	after2, _ := st.GetSample(ctx, manual.ID)
	if after2.Version != after.Version {
		t.Fatalf("manual negative revision changed: %d -> %d", after.Version, after2.Version)
	}
}

func TestNegativeCoverageInvalidatesStaleAutomaticRow(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{Class: "other"}); err != nil {
		t.Fatal(err)
	}
	// Simulate an already-committed positive span that now claims the leading
	// gap (the normal edit API rejects this overlap; reconciliation must still
	// heal state written before coverage existed).
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET start_ms=0, end_ms=1000 WHERE id=? AND label_ordinal>0`, sample.ID); err != nil {
		t.Fatal(err)
	}
	res, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{Class: "other"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Invalidated != 1 {
		t.Fatalf("stale row not invalidated: %+v", res)
	}
	for _, n := range activeNegatives(t, st, sample.SessionID) {
		if n.StartMs != nil && *n.StartMs == 0 {
			t.Fatalf("stale automatic row still active: %+v", n)
		}
	}
}

func TestNegativeCoverageProtectsRejectedAttempt(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	media := int64(8000)
	if _, _, err := st.AppendEvent(ctx, store.Event{SessionID: sample.SessionID, Seq: 4, ClientEventID: "ev4", Type: "error", ClientWallMs: 1, ClientMediaMs: &media}); err != nil {
		t.Fatal(err)
	}
	res, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{Class: "other"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Gaps != 2 || res.Created != 2 {
		t.Fatalf("rejected attempt was not protected: %+v", res)
	}
	for _, n := range activeNegatives(t, st, sample.SessionID) {
		if n.StartMs != nil && n.EndMs != nil && *n.StartMs < 8000 && *n.EndMs > 7000 {
			t.Fatalf("coverage overlaps rejected attempt: %+v", n)
		}
	}
	afterAttempt := coverageAt(t, st, sample.SessionID, 8000, 9000)
	start := int64(7900)
	if _, err := st.EditAnnotation(ctx, afterAttempt.ID, store.SampleUpdate{
		ExpectedVersion: afterAttempt.Version, StartMs: &start,
	}, "manual"); !errors.Is(err, store.ErrInvalidBoundary) {
		t.Fatalf("editing into the rejected attempt must fail: %v", err)
	}
	current, err := st.GetSample(ctx, afterAttempt.ID)
	if err != nil || current.Version != afterAttempt.Version || current.StartMs == nil || *current.StartMs != 8000 {
		t.Fatalf("rejected trim changed stored interval: %+v (%v)", current, err)
	}
	if _, err := st.CreateManualNegative(ctx, sample.SessionID, 8000, 8600, "idle", ""); err != nil {
		t.Fatalf("a manual negative may start exactly where a protected attempt ends: %v", err)
	}
}

func TestNegativeCoverageProtectsLegacyExportedAnnotation(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET state='exported' WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	for _, n := range activeNegatives(t, st, sample.SessionID) {
		if *n.StartMs < *sample.EndMs && *n.EndMs > *sample.StartMs {
			t.Fatalf("automatic coverage overlaps a legacy exported annotation: %+v", n)
		}
	}
	left := coverageAt(t, st, sample.SessionID, 0, *sample.StartMs)
	overlap := *sample.StartMs + 100
	if _, err := st.EditAnnotation(ctx, left.ID, store.SampleUpdate{
		ExpectedVersion: left.Version, EndMs: &overlap,
	}, "manual"); !errors.Is(err, store.ErrInvalidBoundary) {
		t.Fatalf("editing into a legacy exported annotation must fail: %v", err)
	}
}

func coverageAbsent(t *testing.T, st *store.Store, sessionID string, start, end int64) {
	t.Helper()
	for _, n := range activeNegatives(t, st, sessionID) {
		if n.EditSource == "automatic" && n.StartMs != nil && n.EndMs != nil && *n.StartMs == start && *n.EndMs == end {
			t.Fatalf("coverage [%d,%d) unexpectedly present", start, end)
		}
	}
}

func coverageAt(t *testing.T, st *store.Store, sessionID string, start, end int64) store.Sample {
	t.Helper()
	for _, n := range activeNegatives(t, st, sessionID) {
		if n.EditSource == "automatic" && n.StartMs != nil && n.EndMs != nil && *n.StartMs == start && *n.EndMs == end {
			return n
		}
	}
	t.Fatalf("coverage [%d,%d) not found among %+v", start, end, activeNegatives(t, st, sessionID))
	return store.Sample{}
}

func opKinds(t *testing.T, st *store.Store, sessionID string) map[string]int {
	t.Helper()
	rows, err := st.DB().Query(`SELECT kind, COUNT(*) FROM session_operations WHERE session_id=? GROUP BY kind`, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]int{}
	for rows.Next() {
		var kind string
		var n int
		if err := rows.Scan(&kind, &n); err != nil {
			t.Fatal(err)
		}
		out[kind] = n
	}
	return out
}

// appendLeadingBoundary widens the synthetic capture window so an edit may
// legitimately reach back to source time zero.
func appendLeadingBoundary(t *testing.T, st *store.Store, sessionID string) {
	t.Helper()
	if _, err := st.DB().ExecContext(context.Background(),
		`UPDATE events SET client_media_ms=0
		 WHERE session_id=? AND type='label_dismissed'
		   AND client_media_ms=(SELECT MIN(client_media_ms) FROM events WHERE session_id=? AND type='label_dismissed')`,
		sessionID, sessionID); err != nil {
		t.Fatal(err)
	}
}

func TestCoverageSyncIsAtomicWithPositiveExpansionUndoRedo(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	// Synthetic fixture: widen the attempt window so the positive sample may
	// legitimately expand into the leading automatic coverage.
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET attempt_start_ms=0, attempt_end_ms=4000 WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	appendLeadingBoundary(t, st, sample.SessionID)
	cur, _ := st.GetSample(ctx, sample.ID)
	if cur.StartMs == nil || *cur.StartMs != 1000 {
		t.Fatalf("unexpected fixture positive: %+v", cur.Sample)
	}
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: cur.Version, StartMs: ptrInt64(500), EndMs: ptrInt64(4000)}); err != nil {
		t.Fatalf("positive expansion over automatic coverage failed: %v", err)
	}
	coverageAt(t, st, sample.SessionID, 0, 500)
	kinds := opKinds(t, st, sample.SessionID)
	if kinds["negative_coverage"] != 1 || kinds["edit"] != 1 {
		t.Fatalf("edit created a separate coverage operation: %+v", kinds)
	}
	if r, err := st.Undo(ctx, sample.SessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo: %v %v", r, err)
	}
	back, _ := st.GetSample(ctx, sample.ID)
	if back.StartMs == nil || *back.StartMs != 1000 {
		t.Fatalf("undo did not restore positive: %+v", back.Sample)
	}
	coverageAt(t, st, sample.SessionID, 0, 1000)
	if r, err := st.Redo(ctx, sample.SessionID); err != nil || r["redone"] != true {
		t.Fatalf("redo: %v %v", r, err)
	}
	again, _ := st.GetSample(ctx, sample.ID)
	if again.StartMs == nil || *again.StartMs != 500 {
		t.Fatalf("redo did not restore expansion: %+v", again.Sample)
	}
	coverageAt(t, st, sample.SessionID, 0, 500)
	assertVersionInvariant(t, st)
}

func TestTrimCreatesCoverageAtomicallyUndoRedo(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	cur, _ := st.GetSample(ctx, sample.ID)
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: cur.Version, StartMs: ptrInt64(1500), EndMs: ptrInt64(4000)}); err != nil {
		t.Fatal(err)
	}
	coverageAt(t, st, sample.SessionID, 0, 1000)
	coverageAt(t, st, sample.SessionID, 1000, 1500)
	coverageAt(t, st, sample.SessionID, 7000, 9000)
	if got := opKinds(t, st, sample.SessionID)["negative_coverage"]; got != 0 {
		t.Fatalf("trim recorded %d separate coverage operations", got)
	}
	if r, err := st.Undo(ctx, sample.SessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo trim: %v %v", r, err)
	}
	if got := len(activeNegatives(t, st, sample.SessionID)); got != 0 {
		t.Fatalf("undo trim left %d active coverage rows", got)
	}
	if r, err := st.Redo(ctx, sample.SessionID); err != nil || r["redone"] != true {
		t.Fatalf("redo trim: %v %v", r, err)
	}
	coverageAt(t, st, sample.SessionID, 0, 1000)
	coverageAt(t, st, sample.SessionID, 1000, 1500)
	coverageAt(t, st, sample.SessionID, 7000, 9000)
	assertVersionInvariant(t, st)
}

func TestCoverageSyncIsAtomicWithBulkTrimUndoRedo(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := bulkApply(t, st, sample.SessionID, 200, 0, nil, false, false); err != nil {
		t.Fatal(err)
	}
	coverageAt(t, st, sample.SessionID, 0, 1000)
	coverageAt(t, st, sample.SessionID, 1000, 1200)
	coverageAbsent(t, st, sample.SessionID, 0, 1200)
	kinds := opKinds(t, st, sample.SessionID)
	if kinds["negative_coverage"] != 1 || kinds["bulk_trim"] != 1 {
		t.Fatalf("bulk trim created a separate coverage operation: %+v", kinds)
	}
	if r, err := st.Undo(ctx, sample.SessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo: %v %v", r, err)
	}
	coverageAt(t, st, sample.SessionID, 0, 1000)
	coverageAbsent(t, st, sample.SessionID, 1000, 1200)
	if r, err := st.Redo(ctx, sample.SessionID); err != nil || r["redone"] != true {
		t.Fatalf("redo: %v %v", r, err)
	}
	coverageAt(t, st, sample.SessionID, 0, 1000)
	coverageAt(t, st, sample.SessionID, 1000, 1200)
	assertVersionInvariant(t, st)
}

func TestCoverageSyncIsAtomicWithResetUndoRedo(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	cur, _ := st.GetSample(ctx, sample.ID)
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: cur.Version, StartMs: ptrInt64(1500), EndMs: ptrInt64(4000)}); err != nil {
		t.Fatal(err)
	}
	coverageAt(t, st, sample.SessionID, 0, 1000)
	coverageAt(t, st, sample.SessionID, 1000, 1500)
	coverageAbsent(t, st, sample.SessionID, 0, 1500)
	trimmed, _ := st.GetSample(ctx, sample.ID)
	if _, err := st.ResetAnnotation(ctx, sample.ID, trimmed.Version); err != nil {
		t.Fatal(err)
	}
	coverageAt(t, st, sample.SessionID, 0, 1000)
	coverageAbsent(t, st, sample.SessionID, 1000, 1500)
	if r, err := st.Undo(ctx, sample.SessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo reset: %v %v", r, err)
	}
	coverageAt(t, st, sample.SessionID, 0, 1000)
	coverageAt(t, st, sample.SessionID, 1000, 1500)
	if r, err := st.Redo(ctx, sample.SessionID); err != nil || r["redone"] != true {
		t.Fatalf("redo reset: %v %v", r, err)
	}
	coverageAt(t, st, sample.SessionID, 0, 1000)
	coverageAbsent(t, st, sample.SessionID, 1000, 1500)
	assertVersionInvariant(t, st)
}

func TestCoverageSyncIsAtomicWithRejectUndoRedo(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	cur, _ := st.GetSample(ctx, sample.ID)
	invalid := "invalid"
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: cur.Version, State: &invalid}); err != nil {
		t.Fatal(err)
	}
	coverageAt(t, st, sample.SessionID, 0, 4000)
	if r, err := st.Undo(ctx, sample.SessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo reject: %v %v", r, err)
	}
	coverageAt(t, st, sample.SessionID, 0, 1000)
	if r, err := st.Redo(ctx, sample.SessionID); err != nil || r["redone"] != true {
		t.Fatalf("redo reject: %v %v", r, err)
	}
	coverageAt(t, st, sample.SessionID, 0, 4000)
	assertVersionInvariant(t, st)
}

func TestCoverageSyncIsAtomicWithShiftUndoRedo(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	// Synthetic fixture: allow a left shift into the leading coverage.
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET attempt_start_ms=0, attempt_end_ms=4000 WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	appendLeadingBoundary(t, st, sample.SessionID)
	cur, _ := st.GetSample(ctx, sample.ID)
	if _, err := st.ShiftAnnotation(ctx, sample.ID, -200, cur.Version); err != nil {
		t.Fatalf("shift over automatic coverage: %v", err)
	}
	coverageAt(t, st, sample.SessionID, 0, 800)
	if r, err := st.Undo(ctx, sample.SessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo shift: %v %v", r, err)
	}
	coverageAt(t, st, sample.SessionID, 0, 1000)
	if r, err := st.Redo(ctx, sample.SessionID); err != nil || r["redone"] != true {
		t.Fatalf("redo shift: %v %v", r, err)
	}
	coverageAt(t, st, sample.SessionID, 0, 800)
	assertVersionInvariant(t, st)
}

func TestCoverageUndoRepairsMissingHistoryEntries(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET attempt_start_ms=0, attempt_end_ms=4000 WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	appendLeadingBoundary(t, st, sample.SessionID)
	cur, _ := st.GetSample(ctx, sample.ID)
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: cur.Version, StartMs: ptrInt64(500), EndMs: ptrInt64(4000)}); err != nil {
		t.Fatal(err)
	}
	// Simulate an older operation whose undo/redo JSON predates coverage
	// folding. Undo must still repair coverage and rewrite both arrays.
	var opID, undoJSON, redoJSON string
	if err := st.DB().QueryRowContext(ctx,
		`SELECT id, undo_json, redo_json FROM session_operations WHERE session_id=? AND kind='edit' AND undone=0 ORDER BY seq DESC LIMIT 1`,
		sample.SessionID).Scan(&opID, &undoJSON, &redoJSON); err != nil {
		t.Fatal(err)
	}
	coverageIDs := map[string]bool{}
	for _, n := range activeNegatives(t, st, sample.SessionID) {
		if n.EditSource == "automatic" {
			coverageIDs[n.ID] = true
		}
	}
	filter := func(raw string) string {
		var entries []map[string]any
		if err := json.Unmarshal([]byte(raw), &entries); err != nil {
			t.Fatal(err)
		}
		out := []any{}
		for _, e := range entries {
			if id, _ := e["id"].(string); !coverageIDs[id] {
				out = append(out, e)
			}
		}
		b, _ := json.Marshal(out)
		return string(b)
	}
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE session_operations SET undo_json=?, redo_json=? WHERE id=?`,
		filter(undoJSON), filter(redoJSON), opID); err != nil {
		t.Fatal(err)
	}
	if r, err := st.Undo(ctx, sample.SessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo: %v %v", r, err)
	}
	coverageAt(t, st, sample.SessionID, 0, 1000)
	if r, err := st.Redo(ctx, sample.SessionID); err != nil || r["redone"] != true {
		t.Fatalf("redo: %v %v", r, err)
	}
	coverageAt(t, st, sample.SessionID, 0, 500)
	assertVersionInvariant(t, st)
}

func TestManualNegativeReplacesCoverageAndUndoRestores(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	manual, err := st.CreateManualNegative(ctx, sample.SessionID, 0, 1000, "idle", "manual override")
	if err != nil {
		t.Fatalf("manual negative over automatic coverage: %v", err)
	}
	coverageAt(t, st, sample.SessionID, 7000, 9000)
	for _, n := range activeNegatives(t, st, sample.SessionID) {
		if n.StartMs != nil && n.EndMs != nil && *n.StartMs == 0 && *n.EndMs == 1000 && n.EditSource == "automatic" {
			t.Fatalf("automatic row still active under manual override: %+v", n)
		}
	}
	if r, err := st.Undo(ctx, sample.SessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo manual: %v %v", r, err)
	}
	coverageAt(t, st, sample.SessionID, 0, 1000)
	afterUndo, _ := st.GetSample(ctx, manual.ID)
	if afterUndo.State != "invalid" {
		t.Fatalf("manual negative not undone: %+v", afterUndo.Sample)
	}
	if r, err := st.Redo(ctx, sample.SessionID); err != nil || r["redone"] != true {
		t.Fatalf("redo manual: %v %v", r, err)
	}
	coverageAt(t, st, sample.SessionID, 7000, 9000)
	afterRedo, _ := st.GetSample(ctx, manual.ID)
	if afterRedo.State != "proposed" || afterRedo.EditSource != "manual" {
		t.Fatalf("manual negative not restored: %+v", afterRedo.Sample)
	}
	assertVersionInvariant(t, st)
}

func TestAutomaticCoverageDoesNotRecordOperation(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	res, err := st.ReconcileNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if res.Created != 2 {
		t.Fatalf("unexpected quiet coverage: %+v", res)
	}
	for _, n := range activeNegatives(t, st, sample.SessionID) {
		if n.NegativeClass != "unknown" {
			t.Fatalf("default coverage class must be unknown: %+v", n)
		}
	}
	if got := opKinds(t, st, sample.SessionID)["negative_coverage"]; got != 0 {
		t.Fatalf("automatic proposal path recorded %d coverage operations", got)
	}
	if _, err := st.ReconcileNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	if got := opKinds(t, st, sample.SessionID)["negative_coverage"]; got != 0 {
		t.Fatalf("idempotent automatic path recorded an operation")
	}
}

func TestApplyProposalRejectsProtectedNegativeAndSyncsCoverage(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	manual, err := st.CreateManualNegative(ctx, sample.SessionID, 0, 1000, "idle", "human negative")
	if err != nil {
		t.Fatal(err)
	}
	reviewed := "reviewed"
	curManual, _ := st.GetSample(ctx, manual.ID)
	if _, err := st.UpdateSample(ctx, manual.ID, store.SampleUpdate{ExpectedVersion: curManual.Version, State: &reviewed}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET state='pending' WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	before, _ := st.GetSample(ctx, sample.ID)
	if err := st.ApplyProposal(ctx, sample.ID, 0, 4000, 0, 4000, 0.8, 500, "", "test-proposal"); !errors.Is(err, store.ErrProposalSkipped) {
		t.Fatalf("overlap skip not surfaced: %v", err)
	}
	after, _ := st.GetSample(ctx, sample.ID)
	if after.State != "pending" || after.StartMs == nil || *after.StartMs != *before.StartMs || after.Version != before.Version {
		t.Fatalf("proposal overlapped an approved negative: before=%+v after=%+v", before.Sample, after.Sample)
	}
	approved, _ := st.GetSample(ctx, manual.ID)
	if approved.State != "reviewed" || approved.EditSource != "manual" {
		t.Fatalf("approved negative was modified: %+v", approved.Sample)
	}

	// A valid proposal may overlap automatic coverage; reconciliation happens in
	// the same ApplyProposal transaction and shrinks it to the new gap.
	list, _, _ := st.ListSamples(ctx, sample.SessionID, "", "", 50, 0)
	var second *store.Sample
	for i := range list {
		if list[i].LabelOrdinal > 0 && list[i].StartMs != nil && *list[i].StartMs == 4000 {
			second = &list[i]
		}
	}
	if second == nil {
		t.Fatalf("second positive sample missing: %+v", list)
	}
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET state='pending' WHERE id=?`, second.ID); err != nil {
		t.Fatal(err)
	}
	if err := st.ApplyProposal(ctx, second.ID, 4000, 8000, 4000, 8000, 0.7, 400, "", "test-proposal"); err != nil {
		t.Fatal(err)
	}
	got, _ := st.GetSample(ctx, second.ID)
	if got.State != "proposed" || got.StartMs == nil || *got.StartMs != 4000 || got.EndMs == nil || *got.EndMs != 8000 {
		t.Fatalf("valid proposal not applied: %+v", got.Sample)
	}
	coverageAt(t, st, sample.SessionID, 8000, 9000)
	assertVersionInvariant(t, st)
}

func TestRepairBoundariesPreservesHumanAndAutomaticCoverage(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	manual, err := st.CreateManualNegative(ctx, sample.SessionID, 0, 1000, "idle", "human negative")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RepairBoundaries(ctx, sample.SessionID); err != nil {
		t.Fatal(err)
	}
	afterManual, _ := st.GetSample(ctx, manual.ID)
	if afterManual.State != "proposed" || afterManual.EditSource != "manual" || afterManual.NegativeClass != "idle" {
		t.Fatalf("RepairBoundaries invalidated a human negative: %+v", afterManual.Sample)
	}
	coverageAt(t, st, sample.SessionID, 7000, 9000)
}

func TestRepairBoundariesDoesNotCreateProtectedNegativeOverlap(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	now := store.NowMs()
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms,
		 start_source, end_source, negative_class, note, edit_source, version, created_at_ms, updated_at_ms)
		 VALUES('smp_test_manual', ?, 0, 99, 'proposed', 1500, 2000, 'manual','manual', 'idle', 'human overlap', 'manual', 1, ?, ?)`,
		sample.SessionID, now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, created_at_ms)
		 VALUES('svs_test_manual', 'smp_test_manual', 1, 1500, 2000, 'proposed', 'idle', 'human overlap', 'manual', ?)`, now); err != nil {
		t.Fatal(err)
	}
	// Force repair to reconsider the first positive so it would normally select
	// [1000,4000], which now intersects the human negative [1500,2000].
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET start_ms=1100, state='reviewed' WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	before, _ := st.GetSample(ctx, sample.ID)
	if before.State != "reviewed" {
		t.Fatalf("fixture must be reviewed: %+v", before.Sample)
	}
	if _, err := st.RepairBoundaries(ctx, sample.SessionID); !errors.Is(err, store.ErrRepairConflict) {
		t.Fatalf("existing protected conflict must return ErrRepairConflict, got %v", err)
	}
	after, _ := st.GetSample(ctx, sample.ID)
	if after.State != before.State || after.Version != before.Version || after.StartMs == nil || *after.StartMs != *before.StartMs {
		t.Fatalf("conflict changed the positive: before=%+v after=%+v", before.Sample, after.Sample)
	}
	manual, _ := st.GetSample(ctx, "smp_test_manual")
	if manual.State != "proposed" || manual.EditSource != "manual" {
		t.Fatalf("human negative was modified: %+v", manual.Sample)
	}
}

func blankSessionFixture(t *testing.T) (*store.Store, string) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureDefaultVolume(context.Background(), dir); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	p, _ := st.CreateParticipant(ctx, "", "")
	if _, err := st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true, ScopeRetention: true}); err != nil {
		t.Fatal(err)
	}
	imp, _ := st.SaveVocabularyImport(ctx, "v.csv", "s", "csv", []store.VocabularyRow{{Ordinal: 1, SignID: "S1", LabelNe: "घर"}})
	d, _, err := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p.ID, VocabularyImportID: imp.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.StartSession(ctx, d.ID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	return st, d.ID
}

func TestRepairBoundariesPreservesAmbiguousLegacyCandidate(t *testing.T) {
	st, sessionID := blankSessionFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	now := store.NowMs()
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms,
		 start_source, end_source, negative_class, note, edit_source, algorithm_version, version, created_at_ms, updated_at_ms)
		 VALUES('smp_legacy_auto', ?, 0, 1, 'proposed', 1000, 2000, 'proposal','proposal', 'idle', 'negative candidate; review required', 'automatic', '', 1, ?, ?)`,
		sessionID, now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx, `INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, created_at_ms) VALUES('svs_legacy_auto', 'smp_legacy_auto', 1, 1000, 2000, 'proposed', 'idle', 'negative candidate; review required', 'proposal', ?)`, now); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RepairBoundaries(ctx, sessionID); err != nil {
		t.Fatal(err)
	}
	got, _ := st.GetSample(ctx, "smp_legacy_auto")
	if got.State != "proposed" || got.Note != "negative candidate; review required" {
		t.Fatalf("ambiguous legacy negative changed: %+v", got.Sample)
	}
	assertVersionInvariant(t, st)
}

func TestRepairBoundariesPreservesReviewedNegativeWithMigrationProvenance(t *testing.T) {
	st, sessionID := blankSessionFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	now := store.NowMs()
	// Migration v5 defaulted edit_source to automatic and algorithm_version is
	// empty for legacy negatives; reviewed state must still protect the row.
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms,
		 start_source, end_source, negative_class, note, edit_source, version, created_at_ms, updated_at_ms)
		 VALUES('smp_legacy_reviewed', ?, 0, 1, 'reviewed', 1000, 2000, 'proposal','proposal', 'idle', 'human reviewed', 'automatic', 1, ?, ?)`,
		sessionID, now, now); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RepairBoundaries(ctx, sessionID); err != nil {
		t.Fatal(err)
	}
	got, _ := st.GetSample(ctx, "smp_legacy_reviewed")
	if got.State != "reviewed" || got.NegativeClass != "idle" {
		t.Fatalf("reviewed legacy negative was invalidated: %+v", got.Sample)
	}
}

func TestRepairBoundariesUsesRepeatAsPredecessor(t *testing.T) {
	st, sessionID := blankSessionFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(12000)}); err != nil {
		t.Fatal(err)
	}
	label, rep := 1, 1
	m1 := int64(4000)
	if _, _, err := st.AppendEvent(ctx, store.Event{SessionID: sessionID, Seq: 1, ClientEventID: "e1", Type: "repeat", ClientWallMs: 1, LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &m1}); err != nil {
		t.Fatal(err)
	}
	rep2 := 2
	m2 := int64(6000)
	if _, _, err := st.AppendEvent(ctx, store.Event{SessionID: sessionID, Seq: 2, ClientEventID: "e2", Type: "next", ClientWallMs: 1, LabelOrdinal: &label, RepetitionIndex: &rep2, ClientMediaMs: &m2}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RepairBoundaries(ctx, sessionID); err != nil {
		t.Fatal(err)
	}
	list, _, _ := st.ListSamples(ctx, sessionID, "", "", 10, 0)
	byRep := map[int]store.Sample{}
	for _, s := range list {
		byRep[s.RepetitionIndex] = s
	}
	first, second := byRep[1], byRep[2]
	if first.StartMs == nil || first.EndMs == nil || *first.StartMs != 0 || *first.EndMs != 4000 {
		t.Fatalf("repeat anchor interval wrong: %+v", first)
	}
	if second.StartMs == nil || second.EndMs == nil || *second.StartMs != 4000 || *second.EndMs != 6000 {
		t.Fatalf("repeat predecessor was omitted: %+v", second)
	}
}

func TestRepairBoundariesDoesNotResurrectSkipped(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	list, _, _ := st.ListSamples(ctx, sample.SessionID, "", "", 10, 0)
	if len(list) < 2 {
		t.Fatal("fixture needs two samples")
	}
	target := list[1]
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET state='skipped', note='operator skip' WHERE id=?`, target.ID); err != nil {
		t.Fatal(err)
	}
	before, _ := st.GetSample(ctx, target.ID)
	if _, err := st.RepairBoundaries(ctx, sample.SessionID); err != nil {
		t.Fatal(err)
	}
	after, _ := st.GetSample(ctx, target.ID)
	if after.State != "skipped" || after.Version != before.Version || after.Note != "operator skip" {
		t.Fatalf("repair resurrected a skipped sample: before=%+v after=%+v", before.Sample, after.Sample)
	}
}

func TestRepairBoundariesExcludeWritesRevision(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET anchor_event_id='missing-anchor' WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RepairBoundaries(ctx, sample.SessionID); err != nil {
		t.Fatal(err)
	}
	after, _ := st.GetSample(ctx, sample.ID)
	if after.State != "invalid" {
		t.Fatalf("missing anchor was not excluded: %+v", after.Sample)
	}
	var maxVer, curVer int
	if err := st.DB().QueryRowContext(ctx, `SELECT COALESCE(MAX(version),0) FROM sample_versions WHERE sample_id=?`, sample.ID).Scan(&maxVer); err != nil {
		t.Fatal(err)
	}
	if err := st.DB().QueryRowContext(ctx, `SELECT version FROM samples WHERE id=?`, sample.ID).Scan(&curVer); err != nil {
		t.Fatal(err)
	}
	if curVer != maxVer {
		t.Fatalf("exclude bumped version without revision: samples=%d maxRevision=%d", curVer, maxVer)
	}
	var revision int
	if err := st.DB().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM sample_versions WHERE sample_id=? AND version=? AND state='invalid' AND note LIKE '%trustworthy timeline anchor%'`,
		sample.ID, curVer).Scan(&revision); err != nil {
		t.Fatal(err)
	}
	if revision != 1 {
		t.Fatalf("exclude revision missing or wrong: %d", revision)
	}
	assertVersionInvariant(t, st)
}

func TestRepairBoundariesEqualTimeAnchorsConflict(t *testing.T) {
	st, sessionID := blankSessionFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(12000)}); err != nil {
		t.Fatal(err)
	}
	label := 1
	media := int64(4000)
	for rep := 1; rep <= 2; rep++ {
		if _, _, err := st.AppendEvent(ctx, store.Event{SessionID: sessionID, Seq: rep, ClientEventID: fmt.Sprintf("eq-%d", rep), Type: "next", ClientWallMs: 1,
			LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.RepairBoundaries(ctx, sessionID); !errors.Is(err, store.ErrRepairConflict) {
		t.Fatalf("equal-time anchors must conflict, got %v", err)
	}
	list, _, _ := st.ListSamples(ctx, sessionID, "", "", 10, 0)
	for _, s := range list {
		if s.State != "pending" {
			t.Fatalf("conflict committed a partial repair: %+v", s)
		}
	}
}

func TestRepairBoundariesRecordsReversibleOperation(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	cur, _ := st.GetSample(ctx, sample.ID)
	preStart, preEnd := cur.StartMs, cur.EndMs
	note := "pre-repair human note"
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: cur.Version, Note: &note}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET anchor_event_id='missing-anchor' WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RepairBoundaries(ctx, sample.SessionID); err != nil {
		t.Fatal(err)
	}
	excluded, _ := st.GetSample(ctx, sample.ID)
	if excluded.State != "invalid" {
		t.Fatalf("repair did not exclude sample: %+v", excluded.Sample)
	}
	var kind string
	var undone bool
	if err := st.DB().QueryRowContext(ctx,
		`SELECT kind, undone FROM session_operations WHERE session_id=? ORDER BY seq DESC LIMIT 1`, sample.SessionID).Scan(&kind, &undone); err != nil {
		t.Fatal(err)
	}
	if kind != "repair_boundaries" || undone {
		t.Fatalf("repair operation not recorded: kind=%s undone=%v", kind, undone)
	}
	if r, err := st.Undo(ctx, sample.SessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo repair: %v %v", r, err)
	}
	restored, _ := st.GetSample(ctx, sample.ID)
	if restored.State != "proposed" || restored.Note != note ||
		restored.StartMs == nil || restored.EndMs == nil || *restored.StartMs != *preStart || *restored.EndMs != *preEnd {
		t.Fatalf("repair undo did not restore prior annotation: %+v", restored.Sample)
	}
	if err := st.DB().QueryRowContext(ctx,
		`SELECT kind, undone FROM session_operations WHERE session_id=? ORDER BY seq DESC LIMIT 1`, sample.SessionID).Scan(&kind, &undone); err != nil {
		t.Fatal(err)
	}
	if kind != "repair_boundaries" || !undone {
		t.Fatalf("older operation was undone instead of repair: kind=%s undone=%v", kind, undone)
	}
	assertVersionInvariant(t, st)
}

func TestRepairBoundariesUndoRedoRestoresAllWindowsAndSources(t *testing.T) {
	st, sessionID := blankSessionFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(12000)}); err != nil {
		t.Fatal(err)
	}
	label := 1
	for rep, media := range []int64{4000, 6000} {
		r := rep + 1
		m := media
		if _, _, err := st.AppendEvent(ctx, store.Event{SessionID: sessionID, Seq: r, ClientEventID: fmt.Sprintf("w-%d", r), Type: "next", ClientWallMs: 1,
			LabelOrdinal: &label, RepetitionIndex: &r, ClientMediaMs: &m}); err != nil {
			t.Fatal(err)
		}
	}
	list, _, _ := st.ListSamples(ctx, sessionID, "", "", 10, 0)
	var target store.Sample
	for _, s := range list {
		if s.RepetitionIndex == 1 {
			target = s
		}
	}
	if target.ID == "" {
		t.Fatal("target sample missing")
	}
	if _, err := st.RepairBoundaries(ctx, sessionID); err != nil {
		t.Fatal(err)
	}
	afterRepair, _ := st.GetSample(ctx, target.ID)
	if afterRepair.StartMs == nil || afterRepair.EndMs == nil || *afterRepair.StartMs != 0 || *afterRepair.EndMs != 4000 ||
		afterRepair.AutoStartMs == nil || *afterRepair.AutoStartMs != 0 || afterRepair.AutoEndMs == nil || *afterRepair.AutoEndMs != 4000 ||
		afterRepair.AttemptStartMs == nil || *afterRepair.AttemptStartMs != 0 || afterRepair.AttemptEndMs == nil || *afterRepair.AttemptEndMs != 4000 ||
		afterRepair.StartSource != "event_anchor" || afterRepair.EndSource != "event_anchor" {
		t.Fatalf("repair did not set all windows/sources: %+v", afterRepair.Sample)
	}
	if r, err := st.Undo(ctx, sessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo repair: %v %v", r, err)
	}
	restored, _ := st.GetSample(ctx, target.ID)
	var undoSource string
	if err := st.DB().QueryRowContext(ctx, `SELECT source FROM sample_versions WHERE sample_id=? ORDER BY version DESC LIMIT 1`, target.ID).Scan(&undoSource); err != nil || undoSource != "undo" {
		t.Fatalf("undo revision source=%q err=%v", undoSource, err)
	}
	if restored.State != "pending" || restored.StartMs != nil || restored.EndMs != nil ||
		restored.AutoStartMs != nil || restored.AutoEndMs != nil ||
		restored.AttemptStartMs != nil || restored.AttemptEndMs != nil ||
		restored.StartSource != "" || restored.EndSource != "" {
		t.Fatalf("undo did not restore complete windows/sources: %+v", restored.Sample)
	}
	if r, err := st.Redo(ctx, sessionID); err != nil || r["redone"] != true {
		t.Fatalf("redo repair: %v %v", r, err)
	}
	redone, _ := st.GetSample(ctx, target.ID)
	var redoSource string
	if err := st.DB().QueryRowContext(ctx, `SELECT source FROM sample_versions WHERE sample_id=? ORDER BY version DESC LIMIT 1`, target.ID).Scan(&redoSource); err != nil || redoSource != "redo" {
		t.Fatalf("redo revision source=%q err=%v", redoSource, err)
	}
	if redone.StartMs == nil || *redone.StartMs != 0 || redone.EndMs == nil || *redone.EndMs != 4000 ||
		redone.AutoStartMs == nil || *redone.AutoStartMs != 0 || redone.AutoEndMs == nil || *redone.AutoEndMs != 4000 ||
		redone.AttemptStartMs == nil || *redone.AttemptStartMs != 0 || redone.AttemptEndMs == nil || *redone.AttemptEndMs != 4000 ||
		redone.StartSource != "event_anchor" || redone.EndSource != "event_anchor" {
		t.Fatalf("redo did not restore complete windows/sources: %+v", redone.Sample)
	}
	assertVersionInvariant(t, st)
}

func TestRepairBoundariesUndoRedoKeepsReadyOutdated(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	// Force a repair change and start from a ready processing state.
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET start_ms=900, processing_state='ready' WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RepairBoundaries(ctx, sample.SessionID); err != nil {
		t.Fatal(err)
	}
	after, _ := st.GetSample(ctx, sample.ID)
	if after.ProcessingState != "outdated" {
		t.Fatalf("repair left stale ready processing state: %+v", after.Sample)
	}
	if r, err := st.Undo(ctx, sample.SessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo repair: %v %v", r, err)
	}
	undo, _ := st.GetSample(ctx, sample.ID)
	if undo.ProcessingState != "outdated" {
		t.Fatalf("undo restored stale ready processing state: %+v", undo.Sample)
	}
	if r, err := st.Redo(ctx, sample.SessionID); err != nil || r["redone"] != true {
		t.Fatalf("redo repair: %v %v", r, err)
	}
	redo, _ := st.GetSample(ctx, sample.ID)
	if redo.ProcessingState != "outdated" {
		t.Fatalf("redo left stale ready processing state: %+v", redo.Sample)
	}
	assertVersionInvariant(t, st)
}

func TestUndoOlderOperationPreservesUnmentionedSnapshotFields(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	before, _ := st.GetSample(ctx, sample.ID)
	cur, _ := st.GetSample(ctx, sample.ID)
	note := "note-only edit"
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: cur.Version, Note: &note}); err != nil {
		t.Fatal(err)
	}
	if r, err := st.Undo(ctx, sample.SessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo note edit: %v %v", r, err)
	}
	after, _ := st.GetSample(ctx, sample.ID)
	if after.AutoStartMs == nil || before.AutoStartMs == nil || *after.AutoStartMs != *before.AutoStartMs ||
		after.AutoEndMs == nil || before.AutoEndMs == nil || *after.AutoEndMs != *before.AutoEndMs ||
		after.AttemptStartMs == nil || before.AttemptStartMs == nil || *after.AttemptStartMs != *before.AttemptStartMs ||
		after.AttemptEndMs == nil || before.AttemptEndMs == nil || *after.AttemptEndMs != *before.AttemptEndMs ||
		after.StartSource != before.StartSource || after.EndSource != before.EndSource {
		t.Fatalf("older operation undo changed unmentioned snapshot fields: before=%+v after=%+v", before.Sample, after.Sample)
	}
	assertVersionInvariant(t, st)
}

func TestApplyProposalSkipsEqualTimeRejectedAttempt(t *testing.T) {
	st, sessionID := blankSessionFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	label, rep := 1, 1
	media := int64(4000)
	if _, _, err := st.AppendEvent(ctx, store.Event{SessionID: sessionID, Seq: 1, ClientEventID: "next-eq", Type: "next", ClientWallMs: 1,
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.AppendEvent(ctx, store.Event{SessionID: sessionID, Seq: 2, ClientEventID: "error-eq", Type: "error", ClientWallMs: 1,
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media}); err != nil {
		t.Fatal(err)
	}
	list, _, err := st.ListSamples(ctx, sessionID, "", "", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 {
		t.Fatalf("fixture requires one sample, got %d", len(list))
	}
	sample := list[0]
	before, _ := st.GetSample(ctx, sample.ID)
	if err := st.ApplyProposal(ctx, sample.ID, 0, 4000, 0, 4000, 0.8, 100, "", "test-proposal"); !errors.Is(err, store.ErrProposalSkipped) {
		t.Fatalf("proposal over equal-time rejected attempt err=%v, want ErrProposalSkipped", err)
	}
	after, _ := st.GetSample(ctx, sample.ID)
	if after.State != "pending" || after.Version != before.Version ||
		after.StartMs != nil || after.EndMs != nil ||
		after.AutoStartMs != nil || after.AutoEndMs != nil ||
		after.AttemptStartMs != nil || after.AttemptEndMs != nil {
		t.Fatalf("skipped proposal changed the sample: before=%+v after=%+v", before.Sample, after.Sample)
	}
	assertVersionInvariant(t, st)
}

func TestRepairBoundariesDoesNotWriteOverRejectedAttempt(t *testing.T) {
	ctx := context.Background()
	const duration = int64(9000)
	newEqualTimeFixture := func(t *testing.T) (*store.Store, string, store.Sample) {
		t.Helper()
		st, sessionID := blankSessionFixture(t)
		if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(duration)}); err != nil {
			t.Fatal(err)
		}
		label, rep := 1, 1
		media := int64(4000)
		if _, _, err := st.AppendEvent(ctx, store.Event{SessionID: sessionID, Seq: 1, ClientEventID: "next-eq", Type: "next", ClientWallMs: 1,
			LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media}); err != nil {
			t.Fatal(err)
		}
		if _, _, err := st.AppendEvent(ctx, store.Event{SessionID: sessionID, Seq: 2, ClientEventID: "error-eq", Type: "error", ClientWallMs: 1,
			LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media}); err != nil {
			t.Fatal(err)
		}
		list, _, err := st.ListSamples(ctx, sessionID, "", "", 10, 0)
		if err != nil {
			t.Fatal(err)
		}
		if len(list) != 1 {
			t.Fatalf("fixture requires one sample, got %d", len(list))
		}
		return st, sessionID, list[0]
	}

	t.Run("pending stays pending", func(t *testing.T) {
		st, sessionID, sample := newEqualTimeFixture(t)
		before, _ := st.GetSample(ctx, sample.ID)
		for i := 0; i < 2; i++ {
			repaired, err := st.RepairBoundaries(ctx, sessionID)
			if err != nil {
				t.Fatalf("repair over rejected attempt: %v", err)
			}
			if repaired != 0 {
				t.Fatalf("repair %d wrote rejected-overlapping target: repaired=%d", i+1, repaired)
			}
		}
		after, _ := st.GetSample(ctx, sample.ID)
		if after.State != "pending" || after.Version != before.Version ||
			after.StartMs != nil || after.EndMs != nil ||
			after.AutoStartMs != nil || after.AutoEndMs != nil ||
			after.AttemptStartMs != nil || after.AttemptEndMs != nil {
			t.Fatalf("pending sample changed: before=%+v after=%+v", before.Sample, after.Sample)
		}
		assertVersionInvariant(t, st)
	})

	t.Run("existing nonconflicting positive preserved", func(t *testing.T) {
		st, sessionID, sample := newEqualTimeFixture(t)
		if _, err := st.DB().ExecContext(ctx,
			`UPDATE samples SET state='proposed', start_ms=4000, end_ms=5000,
			 start_source='event_anchor', end_source='event_anchor' WHERE id=?`, sample.ID); err != nil {
			t.Fatal(err)
		}
		before, _ := st.GetSample(ctx, sample.ID)
		repaired, err := st.RepairBoundaries(ctx, sessionID)
		if err != nil {
			t.Fatalf("repair over rejected attempt with safe current row: %v", err)
		}
		if repaired != 0 {
			t.Fatalf("repair rewrote safe current row: repaired=%d", repaired)
		}
		after, _ := st.GetSample(ctx, sample.ID)
		if after.State != "proposed" || after.Version != before.Version ||
			after.StartMs == nil || *after.StartMs != 4000 || after.EndMs == nil || *after.EndMs != 5000 {
			t.Fatalf("existing nonconflicting positive changed: before=%+v after=%+v", before.Sample, after.Sample)
		}
	})

	t.Run("existing active overlap conflicts", func(t *testing.T) {
		st, sessionID := blankSessionFixture(t)
		if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(duration)}); err != nil {
			t.Fatal(err)
		}
		label, rep := 1, 1
		media := int64(4000)
		if _, _, err := st.AppendEvent(ctx, store.Event{SessionID: sessionID, Seq: 1, ClientEventID: "next-only", Type: "next", ClientWallMs: 1,
			LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media}); err != nil {
			t.Fatal(err)
		}
		if _, err := st.RepairBoundaries(ctx, sessionID); err != nil {
			t.Fatal(err)
		}
		list, _, err := st.ListSamples(ctx, sessionID, "", "", 10, 0)
		if err != nil || len(list) != 1 {
			t.Fatalf("setup repair samples=%d err=%v", len(list), err)
		}
		if _, _, err := st.AppendEvent(ctx, store.Event{SessionID: sessionID, Seq: 2, ClientEventID: "error-eq", Type: "error", ClientWallMs: 1,
			LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media}); err != nil {
			t.Fatal(err)
		}
		before, _ := st.GetSample(ctx, list[0].ID)
		if _, err := st.RepairBoundaries(ctx, sessionID); !errors.Is(err, store.ErrRepairConflict) {
			t.Fatalf("existing active overlap with rejected attempt err=%v, want ErrRepairConflict", err)
		}
		after, _ := st.GetSample(ctx, list[0].ID)
		if after.State != before.State || after.Version != before.Version ||
			after.StartMs == nil || before.StartMs == nil || *after.StartMs != *before.StartMs ||
			after.EndMs == nil || before.EndMs == nil || *after.EndMs != *before.EndMs {
			t.Fatalf("conflicting repair changed the sample: before=%+v after=%+v", before.Sample, after.Sample)
		}
		assertVersionInvariant(t, st)
	})
}

func TestRepairBoundariesIdempotentWithPreservedAutomaticBounds(t *testing.T) {
	ctx := context.Background()
	setup := func(t *testing.T) (*store.Store, string, string) {
		t.Helper()
		st, sessionID := blankSessionFixture(t)
		if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
			t.Fatal(err)
		}
		label, rep := 1, 1
		media := int64(4000)
		if _, _, err := st.AppendEvent(ctx, store.Event{SessionID: sessionID, Seq: 1, ClientEventID: "next-1", Type: "next", ClientWallMs: 1,
			LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media}); err != nil {
			t.Fatal(err)
		}
		list, _, err := st.ListSamples(ctx, sessionID, "", "", 10, 0)
		if err != nil || len(list) != 1 {
			t.Fatalf("fixture samples=%d err=%v", len(list), err)
		}
		return st, sessionID, list[0].ID
	}
	revisionCount := func(t *testing.T, st *store.Store, sampleID string) int {
		t.Helper()
		var n int
		if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM sample_versions WHERE sample_id=?`, sampleID).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	t.Run("existing automatic bounds differ from canonical", func(t *testing.T) {
		st, sessionID, sampleID := setup(t)
		if _, err := st.DB().ExecContext(ctx,
			`UPDATE samples SET auto_start_ms=1200, auto_end_ms=3500 WHERE id=?`, sampleID); err != nil {
			t.Fatal(err)
		}
		repaired, err := st.RepairBoundaries(ctx, sessionID)
		if err != nil {
			t.Fatal(err)
		}
		if repaired != 1 {
			t.Fatalf("first repair repaired=%d, want 1", repaired)
		}
		first, _ := st.GetSample(ctx, sampleID)
		if first.State != "proposed" ||
			first.StartMs == nil || *first.StartMs != 0 || first.EndMs == nil || *first.EndMs != 4000 ||
			first.AttemptStartMs == nil || *first.AttemptStartMs != 0 || first.AttemptEndMs == nil || *first.AttemptEndMs != 4000 ||
			first.AutoStartMs == nil || *first.AutoStartMs != 1200 || first.AutoEndMs == nil || *first.AutoEndMs != 3500 {
			t.Fatalf("first repair state wrong: %+v", first.Sample)
		}
		firstRevisions := revisionCount(t, st, sampleID)
		for i := 0; i < 2; i++ {
			repaired, err = st.RepairBoundaries(ctx, sessionID)
			if err != nil {
				t.Fatal(err)
			}
			if repaired != 0 {
				t.Fatalf("re-repair %d repaired=%d, want idempotent 0", i+1, repaired)
			}
		}
		after, _ := st.GetSample(ctx, sampleID)
		if after.Version != first.Version || revisionCount(t, st, sampleID) != firstRevisions ||
			after.AutoStartMs == nil || *after.AutoStartMs != 1200 || after.AutoEndMs == nil || *after.AutoEndMs != 3500 {
			t.Fatalf("re-repair added revisions or replaced automatic bounds: first=%+v after=%+v revisions=%d->%d",
				first.Sample, after.Sample, firstRevisions, revisionCount(t, st, sampleID))
		}
		assertVersionInvariant(t, st)
	})

	t.Run("existing attempt bounds differ from canonical", func(t *testing.T) {
		st, sessionID, sampleID := setup(t)
		if _, err := st.DB().ExecContext(ctx,
			`UPDATE samples SET state='proposed', start_ms=0, end_ms=4000,
			 auto_start_ms=0, auto_end_ms=4000, attempt_start_ms=500, attempt_end_ms=3500 WHERE id=?`, sampleID); err != nil {
			t.Fatal(err)
		}
		before, _ := st.GetSample(ctx, sampleID)
		repaired, err := st.RepairBoundaries(ctx, sessionID)
		if err != nil {
			t.Fatal(err)
		}
		if repaired != 1 {
			t.Fatalf("attempt mismatch repair repaired=%d, want 1", repaired)
		}
		first, _ := st.GetSample(ctx, sampleID)
		if first.Version == before.Version ||
			first.AttemptStartMs == nil || *first.AttemptStartMs != 0 ||
			first.AttemptEndMs == nil || *first.AttemptEndMs != 4000 ||
			first.StartMs == nil || *first.StartMs != 0 || first.EndMs == nil || *first.EndMs != 4000 ||
			first.AutoStartMs == nil || *first.AutoStartMs != 0 || first.AutoEndMs == nil || *first.AutoEndMs != 4000 {
			t.Fatalf("attempt mismatch repair wrong: before=%+v after=%+v", before.Sample, first.Sample)
		}
		firstRevisions := revisionCount(t, st, sampleID)
		repaired, err = st.RepairBoundaries(ctx, sessionID)
		if err != nil {
			t.Fatal(err)
		}
		if repaired != 0 || revisionCount(t, st, sampleID) != firstRevisions {
			t.Fatalf("second repair not idempotent: repaired=%d revisions=%d->%d",
				repaired, firstRevisions, revisionCount(t, st, sampleID))
		}
		assertVersionInvariant(t, st)
	})
}

func TestNegativeCoverageRejectsUnknownClassWithoutWrites(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sample.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000)}); err != nil {
		t.Fatal(err)
	}
	before := countNegativeOps(t, st, sample.SessionID)
	if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{Class: "bogus"}); err == nil {
		t.Fatal("unknown class must be rejected")
	}
	if got := len(activeNegatives(t, st, sample.SessionID)); got != 0 {
		t.Fatalf("failed call created %d negatives", got)
	}
	if got := countNegativeOps(t, st, sample.SessionID); got != before {
		t.Fatalf("failed call created an operation")
	}
}
