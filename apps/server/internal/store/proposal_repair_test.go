package store_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"nslcollector/internal/store"
)

func pendingPositiveFixture(t *testing.T, sourceMs, mediaMs int64) (*store.Store, string, string) {
	t.Helper()
	st, sessionID := blankSessionFixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sessionID, Kind: "source",
		RelPath:    "sessions/" + sessionID + "/source/source.webm",
		DurationMs: ptrInt64(sourceMs), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	label, rep, media := 1, 1, mediaMs
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sessionID, Seq: 1, ClientEventID: "next-1", Type: "next",
		ClientWallMs: 1, LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media,
	}); err != nil {
		t.Fatal(err)
	}
	list, _, err := st.ListSamples(ctx, sessionID, "", "", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].LabelOrdinal != 1 {
		t.Fatalf("fixture samples = %+v", list)
	}
	return st, sessionID, list[0].ID
}

func sampleRevisionCount(t *testing.T, st *store.Store, sampleID string) int {
	t.Helper()
	var n int
	if err := st.DB().QueryRow(`SELECT COUNT(*) FROM sample_versions WHERE sample_id=?`, sampleID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func assertProposalSkippedWithoutMutation(t *testing.T, st *store.Store, sampleID, wantState string, wantStart, wantEnd int64, wantEditSource string, wantVersion, wantRevisions int) {
	t.Helper()
	err := st.ApplyProposal(context.Background(), sampleID, 0, 2000, 0, 2000, 0.8, 100, "", "test-proposal")
	if !errors.Is(err, store.ErrProposalSkipped) {
		t.Fatalf("ApplyProposal err = %v, want ErrProposalSkipped", err)
	}
	after, err := st.GetSample(context.Background(), sampleID)
	if err != nil {
		t.Fatal(err)
	}
	if after.State != wantState || after.EditSource != wantEditSource || after.Version != wantVersion {
		t.Fatalf("skipped proposal mutated reviewer annotation: %+v", after.Sample)
	}
	if after.StartMs == nil || after.EndMs == nil || *after.StartMs != wantStart || *after.EndMs != wantEnd {
		t.Fatalf("skipped proposal mutated reviewer bounds: %+v", after.Sample)
	}
	if got := sampleRevisionCount(t, st, sampleID); got != wantRevisions {
		t.Fatalf("skipped proposal added a revision: %d (want %d)", got, wantRevisions)
	}
}

func TestApplyProposalProtectsManualAndBulkProvenance(t *testing.T) {
	ctx := context.Background()
	for _, state := range []string{"pending", "provisional"} {
		t.Run("manual/"+state, func(t *testing.T) {
			st, _, sampleID := pendingPositiveFixture(t, 9000, 2000)
			if state == "provisional" {
				if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET state='provisional' WHERE id=?`, sampleID); err != nil {
					t.Fatal(err)
				}
			}
			before, err := st.GetSample(ctx, sampleID)
			if err != nil {
				t.Fatal(err)
			}
			edited, err := st.UpdateSample(ctx, sampleID, store.SampleUpdate{
				ExpectedVersion: before.Version, StartMs: ptrInt64(300), EndMs: ptrInt64(1500),
			})
			if err != nil {
				t.Fatalf("manual bounds-only edit: %v", err)
			}
			if edited.State != state || edited.EditSource != "manual" {
				t.Fatalf("bounds-only edit unexpectedly changed provenance/state: %+v", edited.Sample)
			}
			revisions := sampleRevisionCount(t, st, sampleID)
			assertProposalSkippedWithoutMutation(t, st, sampleID, state, 300, 1500, "manual", edited.Version, revisions)
		})

		t.Run("bulk/"+state, func(t *testing.T) {
			st, sessionID, sampleID := pendingPositiveFixture(t, 9000, 2000)
			if err := st.ApplyProposal(ctx, sampleID, 0, 2000, 0, 2000, 0.8, 100, "", "test-proposal"); err != nil {
				t.Fatalf("setup proposal: %v", err)
			}
			// Synthesize a legacy/reopened row that remains pending or provisional
			// while carrying automatic proposal bounds eligible for bulk trim.
			if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET state=? WHERE id=?`, state, sampleID); err != nil {
				t.Fatal(err)
			}
			preview, err := st.BulkTrimPreview(ctx, sessionID, store.BulkTrimOptions{
				StartOffsetMs: 100, EndOffsetMs: 100, SelectedIDs: []string{sampleID},
			})
			if err != nil {
				t.Fatalf("bulk preview: %v", err)
			}
			if len(preview.Affected) != 1 {
				t.Fatalf("bulk preview did not select pending row: %+v", preview)
			}
			entries := []store.BulkTrimEntry{{
				ID: sampleID, Version: preview.Affected[0].Version,
				StartMs: preview.Affected[0].StartMs, EndMs: preview.Affected[0].EndMs,
			}}
			policy := preview.Policy
			if _, err := st.BulkTrimApply(ctx, sessionID, store.BulkTrimApplyInput{
				BulkTrimOptions: store.BulkTrimOptions{StartOffsetMs: 100, EndOffsetMs: 100, SelectedIDs: []string{sampleID}},
				Token:           preview.Token, Policy: &policy, Scope: preview.Scope, Entries: entries,
			}); err != nil {
				t.Fatalf("bulk apply: %v", err)
			}
			edited, err := st.GetSample(ctx, sampleID)
			if err != nil {
				t.Fatal(err)
			}
			if edited.State != state || edited.EditSource != "bulk" ||
				edited.StartMs == nil || *edited.StartMs != 100 || edited.EndMs == nil || *edited.EndMs != 1900 {
				t.Fatalf("bulk edit not applied as expected: %+v", edited.Sample)
			}
			revisions := sampleRevisionCount(t, st, sampleID)
			assertProposalSkippedWithoutMutation(t, st, sampleID, state, 100, 1900, "bulk", edited.Version, revisions)
		})
	}
}

func TestApplyProposalPreservesAutomaticPendingAndProvisionalProposals(t *testing.T) {
	ctx := context.Background()
	for _, state := range []string{"pending", "provisional"} {
		t.Run(state, func(t *testing.T) {
			st, _, sampleID := pendingPositiveFixture(t, 9000, 2000)
			if state == "provisional" {
				if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET state='provisional' WHERE id=?`, sampleID); err != nil {
					t.Fatal(err)
				}
			}
			before, err := st.GetSample(ctx, sampleID)
			if err != nil {
				t.Fatal(err)
			}
			revisions := sampleRevisionCount(t, st, sampleID)
			if err := st.ApplyProposal(ctx, sampleID, 0, 2000, 0, 2000, 0.8, 100, "", "test-proposal"); err != nil {
				t.Fatalf("automatic first proposal rejected: %v", err)
			}
			after, err := st.GetSample(ctx, sampleID)
			if err != nil {
				t.Fatal(err)
			}
			if after.State != "proposed" || after.Version != before.Version+1 || after.EditSource != "automatic" {
				t.Fatalf("automatic proposal not applied: %+v", after.Sample)
			}
			if after.StartMs == nil || *after.StartMs != 0 || after.EndMs == nil || *after.EndMs != 2000 ||
				after.AttemptStartMs == nil || *after.AttemptStartMs != 0 || after.AttemptEndMs == nil || *after.AttemptEndMs != 2000 ||
				after.AutoStartMs == nil || *after.AutoStartMs != 0 || after.AutoEndMs == nil || *after.AutoEndMs != 2000 {
				t.Fatalf("automatic proposal bounds wrong: %+v", after.Sample)
			}
			if got := sampleRevisionCount(t, st, sampleID); got != revisions+1 {
				t.Fatalf("automatic proposal revisions = %d, want %d", got, revisions+1)
			}
		})
	}
}

func TestRepairBoundariesKeepsShortCanonicalProposals(t *testing.T) {
	ctx := context.Background()

	t.Run("short pending anchor repairs to proposed", func(t *testing.T) {
		st, sessionID, sampleID := pendingPositiveFixture(t, 9000, 100)
		repaired, err := st.RepairBoundaries(ctx, sessionID)
		if err != nil {
			t.Fatalf("repair short interval: %v", err)
		}
		if repaired != 1 {
			t.Fatalf("repaired = %d, want 1", repaired)
		}
		after, err := st.GetSample(ctx, sampleID)
		if err != nil {
			t.Fatal(err)
		}
		if after.State != "proposed" || after.StartMs == nil || *after.StartMs != 0 ||
			after.EndMs == nil || *after.EndMs != 100 ||
			after.AttemptStartMs == nil || *after.AttemptStartMs != 0 ||
			after.AttemptEndMs == nil || *after.AttemptEndMs != 100 {
			t.Fatalf("short canonical proposal wrong: %+v", after.Sample)
		}
		revisions := sampleRevisionCount(t, st, sampleID)
		repaired, err = st.RepairBoundaries(ctx, sessionID)
		if err != nil {
			t.Fatal(err)
		}
		if repaired != 0 {
			t.Fatalf("second repair = %d, want idempotent 0", repaired)
		}
		again, _ := st.GetSample(ctx, sampleID)
		if again.State != "proposed" || again.Version != after.Version || sampleRevisionCount(t, st, sampleID) != revisions {
			t.Fatalf("idempotent repair changed short proposal: before=%+v after=%+v", after.Sample, again.Sample)
		}
	})

	t.Run("short automatic proposal survives repair", func(t *testing.T) {
		st, sessionID, sampleID := pendingPositiveFixture(t, 9000, 100)
		if err := st.ApplyProposal(ctx, sampleID, 0, 100, 0, 100, 0.25, 750, "", "test-proposal"); err != nil {
			t.Fatalf("short proposal rejected: %v", err)
		}
		before, _ := st.GetSample(ctx, sampleID)
		revisions := sampleRevisionCount(t, st, sampleID)
		repaired, err := st.RepairBoundaries(ctx, sessionID)
		if err != nil {
			t.Fatalf("repair after short proposal: %v", err)
		}
		if repaired != 0 {
			t.Fatalf("repair rewrote short automatic proposal: repaired=%d", repaired)
		}
		after, _ := st.GetSample(ctx, sampleID)
		if after.State != "proposed" || after.Version != before.Version ||
			after.StartMs == nil || *after.StartMs != 0 || after.EndMs == nil || *after.EndMs != 100 ||
			sampleRevisionCount(t, st, sampleID) != revisions {
			t.Fatalf("repair invalidated short proposal: before=%+v after=%+v", before.Sample, after.Sample)
		}
	})

	t.Run("manual short bounds remain protected", func(t *testing.T) {
		st, sessionID, sampleID := pendingPositiveFixture(t, 9000, 4000)
		before, _ := st.GetSample(ctx, sampleID)
		edited, err := st.UpdateSample(ctx, sampleID, store.SampleUpdate{
			ExpectedVersion: before.Version, StartMs: ptrInt64(100), EndMs: ptrInt64(200),
		})
		if err != nil {
			t.Fatalf("manual short edit: %v", err)
		}
		revisions := sampleRevisionCount(t, st, sampleID)
		repaired, err := st.RepairBoundaries(ctx, sessionID)
		if err != nil {
			t.Fatalf("repair after manual short edit: %v", err)
		}
		if repaired != 0 {
			t.Fatalf("repair rewrote manual short bounds: repaired=%d", repaired)
		}
		after, _ := st.GetSample(ctx, sampleID)
		if after.State != "pending" || after.EditSource != "manual" || after.Version != edited.Version ||
			after.StartMs == nil || *after.StartMs != 100 || after.EndMs == nil || *after.EndMs != 200 ||
			sampleRevisionCount(t, st, sampleID) != revisions {
			t.Fatalf("manual short bounds changed: before=%+v after=%+v", edited.Sample, after.Sample)
		}
	})

	t.Run("truly empty clipped interval remains rejected", func(t *testing.T) {
		st, sessionID := blankSessionFixture(t)
		if err := st.InsertAsset(ctx, store.MediaAsset{
			SessionID: sessionID, Kind: "source",
			RelPath:    "sessions/" + sessionID + "/source/source.webm",
			DurationMs: ptrInt64(9000), Format: "webm",
		}); err != nil {
			t.Fatal(err)
		}
		label := 1
		for rep, media := range []int64{9000, 10000} {
			r, m := rep+1, media
			if _, _, err := st.AppendEvent(ctx, store.Event{
				SessionID: sessionID, Seq: r, ClientEventID: "next-" + itoaT(r), Type: "next",
				ClientWallMs: 1, LabelOrdinal: &label, RepetitionIndex: &r, ClientMediaMs: &m,
			}); err != nil {
				t.Fatal(err)
			}
		}
		list, _, err := st.ListSamples(ctx, sessionID, "", "", 10, 0)
		if err != nil {
			t.Fatal(err)
		}
		if len(list) != 2 {
			t.Fatalf("fixture samples = %d, want 2", len(list))
		}
		if _, err := st.RepairBoundaries(ctx, sessionID); err != nil {
			t.Fatalf("repair with clipped empty interval: %v", err)
		}
		for _, s := range list {
			after, _ := st.GetSample(ctx, s.ID)
			if after.RepetitionIndex == 1 {
				if after.State != "proposed" || after.StartMs == nil || *after.StartMs != 0 || after.EndMs == nil || *after.EndMs != 9000 {
					t.Fatalf("first canonical interval wrong: %+v", after.Sample)
				}
				continue
			}
			if after.State != "invalid" || !strings.Contains(after.Note, "empty or inverted") {
				t.Fatalf("empty clipped interval was not rejected: %+v", after.Sample)
			}
		}
	})
}
