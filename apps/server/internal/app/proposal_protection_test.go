package app

import (
	"context"
	"fmt"
	"testing"

	"nslcollector/internal/store"
)

func proposalRevisionCount(t *testing.T, ctx context.Context, st *store.Store, sampleID string) int {
	t.Helper()
	var n int
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM sample_versions WHERE sample_id=?`, sampleID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestProposeBoundariesSkipsManualPendingAndContinuesJob(t *testing.T) {
	ctx, a, st, sess, _ := newFinalizationApp(t)
	const sourceMs int64 = 9000
	dur := sourceMs
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source",
		RelPath:    "sessions/" + sess.ID + "/source/source.webm",
		DurationMs: &dur, Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	appendProposalEvent(t, ctx, st, sess.ID, proposalEvent{1, "next", 1, 1, 3000})
	appendProposalEvent(t, ctx, st, sess.ID, proposalEvent{2, "next", 1, 2, 6000})
	list, _, err := st.ListSamples(ctx, sess.ID, "", "", 50, 0)
	if err != nil {
		t.Fatal(err)
	}
	var manualTarget, autoTarget store.Sample
	for _, s := range list {
		if s.LabelOrdinal != 1 {
			continue
		}
		switch s.RepetitionIndex {
		case 1:
			manualTarget = s
		case 2:
			autoTarget = s
		}
	}
	if manualTarget.ID == "" || autoTarget.ID == "" {
		t.Fatalf("fixture positives missing: %+v", list)
	}

	// A bounds-only reviewer edit keeps the sample pending while establishing
	// manual provenance; the background proposal job must not overwrite it.
	start, end := int64(400), int64(1500)
	edited, err := st.UpdateSample(ctx, manualTarget.ID, store.SampleUpdate{
		ExpectedVersion: manualTarget.Version, StartMs: &start, EndMs: &end,
	})
	if err != nil {
		t.Fatalf("manual pending edit: %v", err)
	}
	if edited.State != "pending" || edited.EditSource != "manual" {
		t.Fatalf("manual pending edit changed state/provenance: %+v", edited.Sample)
	}
	manualRevisions := proposalRevisionCount(t, ctx, st, manualTarget.ID)

	if err := a.proposeBoundaries(ctx, store.Job{
		ID: "job_propose_manual_pending", Kind: "propose_boundaries",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	}); err != nil {
		t.Fatalf("proposal job failed after skipping manual pending annotation: %v", err)
	}

	manualAfter, err := st.GetSample(ctx, manualTarget.ID)
	if err != nil {
		t.Fatal(err)
	}
	if manualAfter.State != "pending" || manualAfter.EditSource != "manual" ||
		manualAfter.Version != edited.Version ||
		manualAfter.StartMs == nil || *manualAfter.StartMs != start ||
		manualAfter.EndMs == nil || *manualAfter.EndMs != end ||
		proposalRevisionCount(t, ctx, st, manualTarget.ID) != manualRevisions {
		t.Fatalf("background proposal overwrote manual pending bounds: before=%+v after=%+v", edited.Sample, manualAfter.Sample)
	}

	autoAfter, err := st.GetSample(ctx, autoTarget.ID)
	if err != nil {
		t.Fatal(err)
	}
	if autoAfter.State != "proposed" || autoAfter.Version != autoTarget.Version+1 ||
		autoAfter.StartMs == nil || *autoAfter.StartMs != 4500 ||
		autoAfter.EndMs == nil || *autoAfter.EndMs != 6000 {
		t.Fatalf("proposal job did not continue to automatic sample: before=%+v after=%+v", autoTarget, autoAfter.Sample)
	}
}
