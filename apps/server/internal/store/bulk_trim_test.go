package store_test

import (
	"context"
	"errors"
	"testing"

	"nslcollector/internal/store"
)

func bulkFixture(t *testing.T) (*store.Store, store.Sample, store.Sample) {
	t.Helper()
	st, first := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: first.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000),
	}); err != nil {
		t.Fatal(err)
	}
	samples, _, err := st.ListSamples(ctx, first.SessionID, "", "", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	var positives []store.Sample
	for _, s := range samples {
		if s.LabelOrdinal > 0 {
			positives = append(positives, s)
		}
	}
	if len(positives) < 2 {
		t.Fatalf("bulk fixture needs two positives, got %+v", positives)
	}
	return st, positives[0], positives[1]
}

func countBulkOps(t *testing.T, st *store.Store, sessionID string) int {
	t.Helper()
	var n int
	if err := st.DB().QueryRow(`SELECT COUNT(*) FROM session_operations WHERE session_id=? AND kind='bulk_trim'`, sessionID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func sampleVersion(t *testing.T, st *store.Store, id string) int {
	t.Helper()
	var v int
	if err := st.DB().QueryRow(`SELECT version FROM samples WHERE id=?`, id).Scan(&v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestBulkTrimPreviewIsReadOnlyAndBindsVersions(t *testing.T) {
	st, first, second := bulkFixture(t)
	ctx := context.Background()
	if _, err := st.EnsureNegativeCoverage(ctx, first.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	opsBefore := countBulkOps(t, st, first.SessionID)
	versionsBefore := map[string]int{first.ID: sampleVersion(t, st, first.ID), second.ID: sampleVersion(t, st, second.ID)}
	negativesBefore := activeNegatives(t, st, first.SessionID)

	preview, err := st.BulkTrimPreview(ctx, first.SessionID, store.BulkTrimOptions{
		StartOffsetMs: 100, EndOffsetMs: 100,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !preview.Preview || len(preview.Affected) == 0 {
		t.Fatalf("empty preview: %+v", preview)
	}
	for _, a := range preview.Affected {
		if a.EditWindowSource == "" || a.EditWindowStartMs == nil {
			t.Fatalf("preview missing window: %+v", a)
		}
	}
	if countBulkOps(t, st, first.SessionID) != opsBefore {
		t.Fatal("preview wrote an operation")
	}
	if sampleVersion(t, st, first.ID) != versionsBefore[first.ID] || sampleVersion(t, st, second.ID) != versionsBefore[second.ID] {
		t.Fatal("preview changed sample versions")
	}
	if len(activeNegatives(t, st, first.SessionID)) != len(negativesBefore) {
		t.Fatal("preview changed UNKNOWN coverage")
	}

	// A version change after preview makes the whole apply stale.
	cur, _ := st.GetSample(ctx, first.ID)
	if _, err := st.UpdateSample(ctx, first.ID, store.SampleUpdate{ExpectedVersion: cur.Version, Note: ptrStr("changed after preview")}); err != nil {
		t.Fatal(err)
	}
	entries := make([]store.BulkTrimEntry, 0, len(preview.Affected))
	for _, a := range preview.Affected {
		entries = append(entries, store.BulkTrimEntry{ID: a.ID, Version: a.Version, StartMs: a.StartMs, EndMs: a.EndMs})
	}
	policy := preview.Policy
	_, err = st.BulkTrimApply(ctx, first.SessionID, store.BulkTrimApplyInput{
		BulkTrimOptions: store.BulkTrimOptions{StartOffsetMs: 100, EndOffsetMs: 100},
		Token:           preview.Token, Policy: &policy, Scope: preview.Scope, Entries: entries,
	})
	if !errors.Is(err, store.ErrBulkConflict) {
		t.Fatalf("want bulk conflict, got %v", err)
	}
	if countBulkOps(t, st, first.SessionID) != opsBefore {
		t.Fatal("stale apply wrote an operation")
	}
	if sampleVersion(t, st, second.ID) != versionsBefore[second.ID] {
		t.Fatal("stale apply modified another sample")
	}
}

func TestBulkTrimApplyAllOrNothing(t *testing.T) {
	st, first, second := bulkFixture(t)
	ctx := context.Background()
	preview, err := st.BulkTrimPreview(ctx, first.SessionID, store.BulkTrimOptions{StartOffsetMs: 100, EndOffsetMs: 100})
	if err != nil {
		t.Fatal(err)
	}
	if len(preview.Affected) == 0 {
		t.Fatal("preview has no affected rows")
	}
	versions := map[string]int{}
	for _, a := range preview.Affected {
		versions[a.ID] = sampleVersion(t, st, a.ID)
	}
	entries := make([]store.BulkTrimEntry, 0, len(preview.Affected))
	for _, a := range preview.Affected {
		entries = append(entries, store.BulkTrimEntry{ID: a.ID, Version: a.Version, StartMs: a.StartMs, EndMs: a.EndMs})
	}
	// Corrupt one target boundary; nothing may be written.
	entries[0].StartMs++
	policy := preview.Policy
	_, err = st.BulkTrimApply(ctx, first.SessionID, store.BulkTrimApplyInput{
		BulkTrimOptions: store.BulkTrimOptions{StartOffsetMs: 100, EndOffsetMs: 100},
		Token:           preview.Token, Policy: &policy, Scope: preview.Scope, Entries: entries,
	})
	if !errors.Is(err, store.ErrBulkConflict) {
		t.Fatalf("want conflict, got %v", err)
	}
	for id, want := range versions {
		if got := sampleVersion(t, st, id); got != want {
			t.Fatalf("%s version changed on failed apply: %d -> %d", id, want, got)
		}
	}
	if countBulkOps(t, st, first.SessionID) != 0 {
		t.Fatal("failed apply wrote an operation")
	}
	// Dropping an entry is also all-or-nothing.
	entries[0].StartMs--
	if _, err := st.BulkTrimApply(ctx, first.SessionID, store.BulkTrimApplyInput{
		BulkTrimOptions: store.BulkTrimOptions{StartOffsetMs: 100, EndOffsetMs: 100},
		Token:           preview.Token, Policy: &policy, Scope: preview.Scope, Entries: entries[1:],
	}); !errors.Is(err, store.ErrBulkConflict) {
		t.Fatalf("want conflict for missing entry, got %v", err)
	}
	if sampleVersion(t, st, second.ID) != versions[second.ID] {
		t.Fatal("missing-entry apply modified a sample")
	}
}

func TestBulkTrimApplyBindsPreviewPolicy(t *testing.T) {
	st, first, second := bulkFixture(t)
	ctx := context.Background()
	reviewed := "reviewed"
	approved, err := st.UpdateSample(ctx, first.ID, store.SampleUpdate{ExpectedVersion: first.Version, State: &reviewed})
	if err != nil {
		t.Fatal(err)
	}
	preview, err := st.BulkTrimPreview(ctx, first.SessionID, store.BulkTrimOptions{
		StartOffsetMs: 100, EndOffsetMs: 100, SelectedIDs: []string{first.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	if preview.Policy.IncludeApproved || len(preview.Affected) != 0 || len(preview.Protected) == 0 {
		t.Fatalf("preview did not protect the approved row: %+v", preview)
	}
	policy := preview.Policy
	entries := []store.BulkTrimEntry{{ID: first.ID, Version: approved.Version, StartMs: 1100, EndMs: 3900}}
	// Toggling includeApproved after preview must not reopen the approved row.
	_, err = st.BulkTrimApply(ctx, first.SessionID, store.BulkTrimApplyInput{
		BulkTrimOptions: store.BulkTrimOptions{StartOffsetMs: 100, EndOffsetMs: 100, IncludeApproved: true},
		Policy:          &policy, Scope: preview.Scope, Entries: entries,
	})
	if !errors.Is(err, store.ErrBulkConflict) {
		t.Fatalf("policy toggle must conflict, got %v", err)
	}
	// Even with the top-level flag false, the preview policy keeps it protected.
	_, err = st.BulkTrimApply(ctx, first.SessionID, store.BulkTrimApplyInput{
		BulkTrimOptions: store.BulkTrimOptions{StartOffsetMs: 100, EndOffsetMs: 100},
		Token:           preview.Token, Policy: &policy, Scope: preview.Scope, Entries: entries,
	})
	if !errors.Is(err, store.ErrBulkConflict) {
		t.Fatalf("approved row must stay protected, got %v", err)
	}
	after, _ := st.GetSample(ctx, first.ID)
	if after.State != "reviewed" || after.Version != approved.Version || countBulkOps(t, st, first.SessionID) != 0 {
		t.Fatalf("policy conflict wrote data: %+v", after.Sample)
	}

	// includeEdited is bound the same way.
	cur, _ := st.GetSample(ctx, second.ID)
	edited, err := st.UpdateSample(ctx, second.ID, store.SampleUpdate{
		ExpectedVersion: cur.Version, StartMs: ptrInt64(4100), EndMs: ptrInt64(7000),
	})
	if err != nil {
		t.Fatal(err)
	}
	editedPreview, err := st.BulkTrimPreview(ctx, first.SessionID, store.BulkTrimOptions{
		StartOffsetMs: 100, EndOffsetMs: 100, SelectedIDs: []string{second.ID},
		IncludeApproved: true, IncludeEdited: false,
	})
	if err != nil {
		t.Fatal(err)
	}
	if editedPreview.Policy.IncludeEdited || len(editedPreview.Affected) != 0 || len(editedPreview.Protected) == 0 {
		t.Fatalf("preview did not protect the edited row: %+v", editedPreview)
	}
	editedPolicy := editedPreview.Policy
	_, err = st.BulkTrimApply(ctx, first.SessionID, store.BulkTrimApplyInput{
		BulkTrimOptions: store.BulkTrimOptions{StartOffsetMs: 100, EndOffsetMs: 100, IncludeApproved: true, IncludeEdited: true},
		Token:           editedPreview.Token, Policy: &editedPolicy, Scope: editedPreview.Scope,
		Entries: []store.BulkTrimEntry{{ID: second.ID, Version: edited.Version, StartMs: 4200, EndMs: 6900}},
	})
	if !errors.Is(err, store.ErrBulkConflict) {
		t.Fatalf("includeEdited toggle must conflict, got %v", err)
	}
	afterSecond, _ := st.GetSample(ctx, second.ID)
	if afterSecond.Version != edited.Version || countBulkOps(t, st, first.SessionID) != 0 {
		t.Fatalf("includeEdited conflict wrote data: %+v", afterSecond.Sample)
	}
}

func TestBulkTrimApplyRejectsForgedPolicyAndEntries(t *testing.T) {
	st, first, _ := bulkFixture(t)
	ctx := context.Background()
	reviewed := "reviewed"
	approved, err := st.UpdateSample(ctx, first.ID, store.SampleUpdate{ExpectedVersion: first.Version, State: &reviewed})
	if err != nil {
		t.Fatal(err)
	}
	preview, err := st.BulkTrimPreview(ctx, first.SessionID, store.BulkTrimOptions{
		StartOffsetMs: 100, EndOffsetMs: 100, SelectedIDs: []string{first.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	if preview.Policy.IncludeApproved || len(preview.Affected) != 0 || preview.Token == "" {
		t.Fatalf("unexpected preview: %+v", preview)
	}
	// Forge both the policy and the top-level flags, and add the protected row
	// to entries. The preview token must still reject the request.
	forgedPolicy := store.BulkTrimPolicy{IncludeApproved: true}
	_, err = st.BulkTrimApply(ctx, first.SessionID, store.BulkTrimApplyInput{
		BulkTrimOptions: store.BulkTrimOptions{StartOffsetMs: 100, EndOffsetMs: 100, IncludeApproved: true},
		Token:           preview.Token,
		Policy:          &forgedPolicy,
		Scope:           preview.Scope,
		Entries:         []store.BulkTrimEntry{{ID: first.ID, Version: approved.Version, StartMs: 1100, EndMs: 3900}},
	})
	if !errors.Is(err, store.ErrBulkConflict) {
		t.Fatalf("forged preview must conflict, got %v", err)
	}
	after, _ := st.GetSample(ctx, first.ID)
	if after.State != "reviewed" || after.Version != approved.Version {
		t.Fatalf("forged apply wrote data: %+v", after.Sample)
	}
	if countBulkOps(t, st, first.SessionID) != 0 {
		t.Fatal("forged apply wrote an operation")
	}
}

func TestBulkTrimApplyRequiresPreviewToken(t *testing.T) {
	st, first, _ := bulkFixture(t)
	ctx := context.Background()
	preview, err := st.BulkTrimPreview(ctx, first.SessionID, store.BulkTrimOptions{
		StartOffsetMs: 100, EndOffsetMs: 100, SelectedIDs: []string{first.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	policy := preview.Policy
	entries := make([]store.BulkTrimEntry, 0, len(preview.Affected))
	for _, a := range preview.Affected {
		entries = append(entries, store.BulkTrimEntry{ID: a.ID, Version: a.Version, StartMs: a.StartMs, EndMs: a.EndMs})
	}
	_, err = st.BulkTrimApply(ctx, first.SessionID, store.BulkTrimApplyInput{
		BulkTrimOptions: store.BulkTrimOptions{StartOffsetMs: 100, EndOffsetMs: 100},
		Policy:          &policy, Scope: preview.Scope, Entries: entries,
	})
	if !errors.Is(err, store.ErrBulkConflict) {
		t.Fatalf("missing token must conflict, got %v", err)
	}
	if countBulkOps(t, st, first.SessionID) != 0 {
		t.Fatal("missing token wrote an operation")
	}
}

func TestBulkTrimPreservesHistoryAndInvalidatesApproval(t *testing.T) {
	st, first, _ := bulkFixture(t)
	ctx := context.Background()
	reviewed := "reviewed"
	cur, err := st.UpdateSample(ctx, first.ID, store.SampleUpdate{ExpectedVersion: first.Version, State: &reviewed})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET note='keep me', confidence=0.66, processing_state='ready' WHERE id=?`, first.ID); err != nil {
		t.Fatal(err)
	}
	cur, _ = st.GetSample(ctx, first.ID)
	out, err := bulkApply(t, st, first.SessionID, 50, 50, []string{first.ID}, true, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Affected) != 1 {
		t.Fatalf("affected = %+v", out.Affected)
	}
	after, _ := st.GetSample(ctx, first.ID)
	if after.State != "proposed" || after.EditSource != "bulk" || after.ProcessingState != "outdated" {
		t.Fatalf("bulk state wrong: %+v", after.Sample)
	}
	if after.Version != cur.Version+1 {
		t.Fatalf("version = %d, want %d", after.Version, cur.Version+1)
	}
	versions, _ := st.SampleVersions(ctx, first.ID)
	if len(versions) == 0 {
		t.Fatal("missing history")
	}
	latest := versions[0]
	if latest.Source != "bulk" || latest.Note != "keep me" || latest.Confidence == nil || *latest.Confidence != 0.66 {
		t.Fatalf("history lost provenance: %+v", latest)
	}
	if countBulkOps(t, st, first.SessionID) != 1 {
		t.Fatal("bulk trim must record one operation")
	}
	if got := opKinds(t, st, first.SessionID)["negative_coverage"]; got != 0 {
		t.Fatalf("bulk trim recorded a separate coverage operation: %d", got)
	}
}

func TestBulkTrimNewEditTruncatesRedo(t *testing.T) {
	st, first, _ := bulkFixture(t)
	ctx := context.Background()
	if _, err := bulkApply(t, st, first.SessionID, 100, 100, []string{first.ID}, false, false); err != nil {
		t.Fatal(err)
	}
	if r, err := st.Undo(ctx, first.SessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo: %v %v", r, err)
	}
	cur, _ := st.GetSample(ctx, first.ID)
	if _, err := st.UpdateSample(ctx, first.ID, store.SampleUpdate{ExpectedVersion: cur.Version, Note: ptrStr("new edit")}); err != nil {
		t.Fatal(err)
	}
	if r, err := st.Redo(ctx, first.SessionID); err != nil || r["redone"] != false {
		t.Fatalf("redo branch not truncated: %v %v", r, err)
	}
}

func TestBulkTrimForwardOnlyMerge(t *testing.T) {
	st, first, second := bulkFixture(t)
	ctx := context.Background()
	if _, err := st.EnsureNegativeCoverage(ctx, first.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}

	// Beginning trim: released footage before the positive must NOT expand the
	// preceding UNKNOWN. It becomes a separate proposed row.
	if _, err := bulkApply(t, st, first.SessionID, 200, 0, []string{first.ID}, false, false); err != nil {
		t.Fatal(err)
	}
	coverageAt(t, st, first.SessionID, 0, 1000)
	coverageAt(t, st, first.SessionID, 1000, 1200)
	coverageAbsent(t, st, first.SessionID, 0, 1200)
	if got, _ := st.GetSample(ctx, second.ID); *got.StartMs != 4000 || *got.EndMs != 7000 {
		t.Fatalf("adjacent sample moved: %+v", got.Sample)
	}

	if _, err := st.ResetAnnotation(ctx, first.ID, sampleVersion(t, st, first.ID)); err != nil {
		t.Fatal(err)
	}

	// End trim of the last positive: the immediately subsequent UNKNOWN that
	// touches the release absorbs it (expands backward).
	if _, err := bulkApply(t, st, first.SessionID, 0, 300, []string{second.ID}, false, false); err != nil {
		t.Fatal(err)
	}
	coverageAt(t, st, first.SessionID, 6700, 9000)
	coverageAbsent(t, st, first.SessionID, 7000, 9000)

	if _, err := st.ResetAnnotation(ctx, second.ID, sampleVersion(t, st, second.ID)); err != nil {
		t.Fatal(err)
	}

	// Both trims in one operation: beginning creates a separate row, end merges
	// into the subsequent row.
	if _, err := bulkApply(t, st, first.SessionID, 200, 300, []string{first.ID, second.ID}, false, false); err != nil {
		t.Fatal(err)
	}
	coverageAt(t, st, first.SessionID, 0, 1000)
	coverageAt(t, st, first.SessionID, 1000, 1200)
	coverageAt(t, st, first.SessionID, 6700, 9000)
	coverageAbsent(t, st, first.SessionID, 0, 1200)

	// Undo restores the pre-bulk coverage; redo re-applies the forward rows.
	if r, err := st.Undo(ctx, first.SessionID); err != nil || r["undone"] != true {
		t.Fatalf("undo: %v %v", r, err)
	}
	coverageAt(t, st, first.SessionID, 0, 1000)
	coverageAt(t, st, first.SessionID, 7000, 9000)
	if r, err := st.Redo(ctx, first.SessionID); err != nil || r["redone"] != true {
		t.Fatalf("redo: %v %v", r, err)
	}
	coverageAt(t, st, first.SessionID, 1000, 1200)
	coverageAt(t, st, first.SessionID, 6700, 9000)
}

func activeOverlapCount(t *testing.T, st *store.Store, sessionID string) int {
	t.Helper()
	var n int
	if err := st.DB().QueryRow(
		`SELECT COUNT(*) FROM samples a JOIN samples b
		   ON a.session_id=b.session_id AND a.id<b.id
		 WHERE a.session_id=? AND a.state IN ('pending','provisional','proposed','reviewed','exported')
		   AND b.state IN ('pending','provisional','proposed','reviewed','exported')
		   AND a.start_ms IS NOT NULL AND a.end_ms IS NOT NULL
		   AND b.start_ms IS NOT NULL AND b.end_ms IS NOT NULL
		   AND a.start_ms < b.end_ms AND a.end_ms > b.start_ms`, sessionID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestTrimBeginningNeverMergesCorruptOverlappingUnknown(t *testing.T) {
	for _, corruptStart := range []int64{1200, 1500} {
		t.Run(itoaT(int(corruptStart)), func(t *testing.T) {
			st, first := editorFixture(t)
			ctx := context.Background()
			if err := st.InsertAsset(ctx, store.MediaAsset{
				SessionID: first.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000),
			}); err != nil {
				t.Fatal(err)
			}
			if _, err := st.EnsureNegativeCoverage(ctx, first.SessionID, store.NegativeCoverageOptions{}); err != nil {
				t.Fatal(err)
			}
			// Corrupt/legacy automatic UNKNOWN overlapping the positive.
			var corruptID string
			if err := st.DB().QueryRow(
				`SELECT id FROM samples WHERE session_id=? AND label_ordinal=0 AND state='proposed'
				   AND edit_source='automatic' AND start_ms=0 ORDER BY id LIMIT 1`, first.SessionID).Scan(&corruptID); err != nil {
				t.Fatal(err)
			}
			if _, err := st.DB().ExecContext(ctx,
				`UPDATE samples SET start_ms=?, end_ms=2000 WHERE id=?`, corruptStart, corruptID); err != nil {
				t.Fatal(err)
			}
			cur, _ := st.GetSample(ctx, first.ID)
			if _, err := st.UpdateSample(ctx, first.ID, store.SampleUpdate{
				ExpectedVersion: cur.Version, StartMs: ptrInt64(1500), EndMs: ptrInt64(4000),
			}); err != nil {
				t.Fatalf("trim must not commit an overlap: %v", err)
			}
			if n := activeOverlapCount(t, st, first.SessionID); n != 0 {
				t.Fatalf("%d active overlaps remain", n)
			}
			after, _ := st.GetSample(ctx, first.ID)
			if *after.StartMs != 1500 || *after.EndMs != 4000 {
				t.Fatalf("positive moved: %+v", after.Sample)
			}
			var state string
			if err := st.DB().QueryRow(`SELECT state FROM samples WHERE id=?`, corruptID).Scan(&state); err != nil {
				t.Fatal(err)
			}
			if state != "invalid" {
				t.Fatalf("corrupt UNKNOWN state = %q, want invalid", state)
			}
		})
	}
}

func TestBulkTrimBeginningNeverMergesCorruptOverlappingUnknown(t *testing.T) {
	st, first := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: first.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureNegativeCoverage(ctx, first.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	var corruptID string
	if err := st.DB().QueryRow(
		`SELECT id FROM samples WHERE session_id=? AND label_ordinal=0 AND state='proposed'
		   AND edit_source='automatic' AND start_ms=0 ORDER BY id LIMIT 1`, first.SessionID).Scan(&corruptID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET start_ms=1200, end_ms=2000 WHERE id=?`, corruptID); err != nil {
		t.Fatal(err)
	}
	if _, err := bulkApply(t, st, first.SessionID, 500, 0, []string{first.ID}, false, false); err != nil {
		t.Fatalf("bulk trim must not commit an overlap: %v", err)
	}
	if n := activeOverlapCount(t, st, first.SessionID); n != 0 {
		t.Fatalf("%d active overlaps remain", n)
	}
	after, _ := st.GetSample(ctx, first.ID)
	if *after.StartMs != 1500 {
		t.Fatalf("positive start = %d", *after.StartMs)
	}
}

func TestTrimBeginningKeepsProtectedUnknownAndRejectsCorruptMerge(t *testing.T) {
	st, first := editorFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: first.SessionID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureNegativeCoverage(ctx, first.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	protected := coverageAt(t, st, first.SessionID, 0, 1000)
	reviewed := "reviewed"
	if _, err := st.UpdateSample(ctx, protected.ID, store.SampleUpdate{ExpectedVersion: protected.Version, State: &reviewed}); err != nil {
		t.Fatal(err)
	}
	var idx int
	if err := st.DB().QueryRow(`SELECT COALESCE(MAX(repetition_index),0)+1 FROM samples WHERE session_id=? AND label_ordinal=0`, first.SessionID).Scan(&idx); err != nil {
		t.Fatal(err)
	}
	now := store.NowMs()
	corruptID := "smp_corrupt_unknown"
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms,
		   start_source, end_source, negative_class, note, edit_source, algorithm_version, version, created_at_ms, updated_at_ms)
		 VALUES(?,?,0,?,'proposed',1200,2000,'proposal','proposal','unknown','automatic','automatic',?,1,?,?)`,
		corruptID, first.SessionID, idx, store.NegativeCoverageAlgorithm, now, now); err != nil {
		t.Fatal(err)
	}
	cur, _ := st.GetSample(ctx, first.ID)
	if _, err := st.UpdateSample(ctx, first.ID, store.SampleUpdate{
		ExpectedVersion: cur.Version, StartMs: ptrInt64(1500), EndMs: ptrInt64(4000),
	}); err != nil {
		t.Fatalf("trim failed: %v", err)
	}
	if n := activeOverlapCount(t, st, first.SessionID); n != 0 {
		t.Fatalf("%d active overlaps remain", n)
	}
	after, _ := st.GetSample(ctx, protected.ID)
	if after.State != "reviewed" || *after.StartMs != 0 || *after.EndMs != 1000 {
		t.Fatalf("protected UNKNOWN changed: %+v", after.Sample)
	}
	var state string
	if err := st.DB().QueryRow(`SELECT state FROM samples WHERE id=?`, corruptID).Scan(&state); err != nil {
		t.Fatal(err)
	}
	if state != "invalid" {
		t.Fatalf("corrupt row state = %q", state)
	}
}

func TestBulkTrimExpansionConsumesOnlyEligibleUnknown(t *testing.T) {
	st, first, _ := bulkFixture(t)
	ctx := context.Background()
	if _, err := st.EnsureNegativeCoverage(ctx, first.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, err := bulkApply(t, st, first.SessionID, 200, 0, []string{first.ID}, false, false); err != nil {
		t.Fatal(err)
	}
	coverageAt(t, st, first.SessionID, 1000, 1200)
	// Re-applying with zero offsets expands back to the proposal. The eligible
	// automatic UNKNOWN in the released range is shrunk/invalidated, not kept.
	if _, err := bulkApply(t, st, first.SessionID, 0, 0, []string{first.ID}, false, false); err != nil {
		t.Fatal(err)
	}
	coverageAt(t, st, first.SessionID, 0, 1000)
	coverageAbsent(t, st, first.SessionID, 1000, 1200)
	got, _ := st.GetSample(ctx, first.ID)
	if *got.StartMs != 1000 || *got.EndMs != 4000 {
		t.Fatalf("expansion wrong: %+v", got.Sample)
	}
}

func TestBulkTrimNeverMergesProtectedUnknown(t *testing.T) {
	st, _, second := bulkFixture(t)
	ctx := context.Background()
	if _, err := st.EnsureNegativeCoverage(ctx, second.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	protected := coverageAt(t, st, second.SessionID, 7000, 9000)
	reviewed := "reviewed"
	if _, err := st.UpdateSample(ctx, protected.ID, store.SampleUpdate{ExpectedVersion: protected.Version, State: &reviewed}); err != nil {
		t.Fatal(err)
	}
	if _, err := bulkApply(t, st, second.SessionID, 0, 300, []string{second.ID}, false, false); err != nil {
		t.Fatal(err)
	}
	coverageAt(t, st, second.SessionID, 6700, 7000)
	after, _ := st.GetSample(ctx, protected.ID)
	if after.State != "reviewed" || *after.StartMs != 7000 || *after.EndMs != 9000 {
		t.Fatalf("protected UNKNOWN changed: %+v", after.Sample)
	}
}

func TestBulkTrimEndReleaseWithLabeledSubsequentCreatesSeparate(t *testing.T) {
	st, first, second := bulkFixture(t)
	ctx := context.Background()
	if _, err := st.EnsureNegativeCoverage(ctx, first.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	// A trimmed end whose next neighbour is a labeled positive must create a
	// separate UNKNOWN rather than touching the neighbour or its coverage.
	if _, err := bulkApply(t, st, first.SessionID, 0, 300, []string{first.ID}, false, false); err != nil {
		t.Fatal(err)
	}
	coverageAt(t, st, first.SessionID, 3700, 4000)
	after, _ := st.GetSample(ctx, second.ID)
	if *after.StartMs != 4000 || *after.EndMs != 7000 {
		t.Fatalf("adjacent labeled sample moved: %+v", after.Sample)
	}
	coverageAbsent(t, st, first.SessionID, 3700, 9000)
}

func TestBulkTrimSkipsRejectedAttempt(t *testing.T) {
	st, first, _ := bulkFixture(t)
	ctx := context.Background()
	label := 1
	media := int64(3900)
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: first.SessionID, Seq: 4, ClientEventID: "reject-window", Type: "error",
		LabelOrdinal: &label, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	preview, err := st.BulkTrimPreview(ctx, first.SessionID, store.BulkTrimOptions{
		StartOffsetMs: 0, EndOffsetMs: 200, SelectedIDs: []string{first.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(preview.Affected) != 0 {
		t.Fatalf("rejected-window trim was affected: %+v", preview.Affected)
	}
	found := false
	for _, e := range preview.Skipped {
		if e.ID == first.ID && e.Code == "rejected_attempt" {
			found = true
		}
	}
	if !found {
		t.Fatalf("missing rejected-attempt skip: %+v", preview.Skipped)
	}
	// All-or-nothing apply with no entries is a no-op, not a partial write.
	policy := preview.Policy
	if _, err := st.BulkTrimApply(ctx, first.SessionID, store.BulkTrimApplyInput{
		BulkTrimOptions: store.BulkTrimOptions{StartOffsetMs: 0, EndOffsetMs: 200, SelectedIDs: []string{first.ID}},
		Token:           preview.Token, Policy: &policy, Scope: preview.Scope,
	}); err != nil {
		t.Fatalf("no-op apply: %v", err)
	}
	if sampleVersion(t, st, first.ID) != first.Version {
		t.Fatal("skipped trim changed the sample version")
	}
}

func TestHalfOpenAdjacencyAllowedOnEdit(t *testing.T) {
	st, first, second := bulkFixture(t)
	ctx := context.Background()
	// Widen the synthetic attempt window beyond the neighbour so the overlap
	// guard, not the window guard, decides the adjacent endpoint case.
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET anchor_event_id='', attempt_start_ms=1000, attempt_end_ms=4500 WHERE id=?`, first.ID); err != nil {
		t.Fatal(err)
	}
	cur, _ := st.GetSample(ctx, first.ID)
	if _, err := st.UpdateSample(ctx, first.ID, store.SampleUpdate{
		ExpectedVersion: cur.Version, StartMs: ptrInt64(1100), EndMs: ptrInt64(4000),
	}); err != nil {
		t.Fatalf("adjacent endpoint rejected: %v", err)
	}
	cur, _ = st.GetSample(ctx, first.ID)
	if _, err := st.UpdateSample(ctx, first.ID, store.SampleUpdate{
		ExpectedVersion: cur.Version, StartMs: ptrInt64(1100), EndMs: ptrInt64(4001),
	}); !errors.Is(err, store.ErrAnnotationConflict) {
		t.Fatalf("overlap must be a conflict, got %v", err)
	}
	if got, _ := st.GetSample(ctx, second.ID); *got.StartMs != 4000 {
		t.Fatalf("adjacent sample moved: %+v", got.Sample)
	}
}
