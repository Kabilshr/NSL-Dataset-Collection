package store_test

import (
	"context"
	"errors"
	"reflect"
	"testing"

	"nslcollector/internal/store"
)

func clearSourceAssets(t *testing.T, st *store.Store, sessionID string) {
	t.Helper()
	if _, err := st.DB().Exec(`DELETE FROM media_assets WHERE session_id=? AND kind='source'`, sessionID); err != nil {
		t.Fatal(err)
	}
}

// setSourceDurationState replaces source registrations with one of the legacy
// duration states under test. Only synthetic temp databases are used.
func setSourceDurationState(t *testing.T, st *store.Store, sessionID, mode string) {
	t.Helper()
	clearSourceAssets(t, st, sessionID)
	ctx := context.Background()
	switch mode {
	case "missing":
		return
	case "null":
		if err := st.InsertAsset(ctx, store.MediaAsset{
			SessionID: sessionID, Kind: "source", RelPath: "sessions/" + sessionID + "/source/source.webm",
			Bytes: 10, SHA256: "source-null", Format: "webm",
		}); err != nil {
			t.Fatal(err)
		}
	case "zero":
		if err := st.InsertAsset(ctx, store.MediaAsset{
			SessionID: sessionID, Kind: "source", RelPath: "sessions/" + sessionID + "/source/source.webm",
			Bytes: 10, SHA256: "source-zero", DurationMs: ptrInt64(0), Format: "webm",
		}); err != nil {
			t.Fatal(err)
		}
	case "valid":
		if err := st.InsertAsset(ctx, store.MediaAsset{
			SessionID: sessionID, Kind: "source", RelPath: "sessions/" + sessionID + "/source/source.webm",
			Bytes: 10, SHA256: "source-valid", DurationMs: ptrInt64(9000), Format: "webm",
		}); err != nil {
			t.Fatal(err)
		}
	default:
		t.Fatalf("unknown source duration mode %q", mode)
	}
}

func countSampleVersions(t *testing.T, st *store.Store, sampleID string) int {
	t.Helper()
	var n int
	if err := st.DB().QueryRow(`SELECT COUNT(*) FROM sample_versions WHERE sample_id=?`, sampleID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func countAllJobs(t *testing.T, st *store.Store) int {
	t.Helper()
	var n int
	if err := st.DB().QueryRow(`SELECT COUNT(*) FROM jobs`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestSourceDurationUnavailableBlocksIntervalMutationsAndApproval(t *testing.T) {
	for _, mode := range []string{"missing", "null", "zero"} {
		t.Run(mode, func(t *testing.T) {
			st, sample := editorFixture(t)
			ctx := context.Background()
			setSourceDurationState(t, st, sample.SessionID, mode)

			if _, err := st.SourceDuration(ctx, sample.SessionID); !errors.Is(err, store.ErrSourceDurationUnavailable) {
				t.Fatalf("SourceDuration err = %v, want ErrSourceDurationUnavailable", err)
			}

			// Existing stored annotations stay visible and unchanged, but no
			// editable window is exposed without an authoritative duration.
			before, err := st.GetSample(ctx, sample.ID)
			if err != nil {
				t.Fatal(err)
			}
			if before.StartMs == nil || before.EndMs == nil || *before.StartMs != 1000 || *before.EndMs != 4000 {
				t.Fatalf("legacy bounds not readable: %+v", before.Sample)
			}
			if before.EditWindowStartMs != nil || before.EditWindowEndMs != nil || before.EditWindowSource != "" {
				t.Fatalf("edit window exposed without source duration: %+v", before.Sample)
			}
			listed, _, err := st.ListSamples(ctx, sample.SessionID, "", "", 10, 0)
			if err != nil || len(listed) == 0 {
				t.Fatalf("ListSamples failed: %v rows=%d", err, len(listed))
			}
			if listed[0].StartMs == nil || *listed[0].StartMs != 1000 || listed[0].EditWindowStartMs != nil {
				t.Fatalf("listed legacy sample changed visibility/edit window: %+v", listed[0])
			}

			versionsBefore := countSampleVersions(t, st, sample.ID)
			jobsBefore := countAllJobs(t, st)
			assetBefore, _ := st.Asset(ctx, sample.SessionID, "source", "")

			// Boundary edit and state-only approval both fail closed.
			if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
				ExpectedVersion: before.Version, StartMs: ptrInt64(1500), EndMs: ptrInt64(3500),
			}); !errors.Is(err, store.ErrWindowUnavailable) {
				t.Fatalf("boundary edit err = %v, want ErrWindowUnavailable", err)
			}
			if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
				ExpectedVersion: before.Version, State: ptrStr("reviewed"),
			}); !errors.Is(err, store.ErrWindowUnavailable) {
				t.Fatalf("state approval err = %v, want ErrWindowUnavailable", err)
			}
			if _, err := st.ShiftAnnotation(ctx, sample.ID, 100, before.Version); !errors.Is(err, store.ErrWindowUnavailable) {
				t.Fatalf("shift err = %v, want ErrWindowUnavailable", err)
			}
			if _, err := st.ResetAnnotation(ctx, sample.ID, before.Version); !errors.Is(err, store.ErrWindowUnavailable) {
				t.Fatalf("reset err = %v, want ErrWindowUnavailable", err)
			}

			// Other interval-producing operations also fail closed.
			if _, err := st.BulkTrimPreview(ctx, sample.SessionID, store.BulkTrimOptions{StartOffsetMs: 100, EndOffsetMs: 100}); !errors.Is(err, store.ErrSourceDurationUnavailable) {
				t.Fatalf("bulk preview err = %v, want ErrSourceDurationUnavailable", err)
			}
			if _, err := st.CreateManualNegative(ctx, sample.SessionID, 100, 800, "idle", ""); !errors.Is(err, store.ErrSourceDurationUnavailable) {
				t.Fatalf("manual negative err = %v, want ErrSourceDurationUnavailable", err)
			}
			if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{}); !errors.Is(err, store.ErrSourceDurationUnavailable) {
				t.Fatalf("coverage err = %v, want ErrSourceDurationUnavailable", err)
			}
			if _, err := st.RepairBoundaries(ctx, sample.SessionID); !errors.Is(err, store.ErrSourceDurationUnavailable) {
				t.Fatalf("repair err = %v, want ErrSourceDurationUnavailable", err)
			}

			// Nothing committed, no extra revisions or jobs, and the source
			// registration was not rewritten.
			after, err := st.GetSample(ctx, sample.ID)
			if err != nil {
				t.Fatal(err)
			}
			if after.Version != before.Version || after.State != before.State || after.UpdatedAtMs != before.UpdatedAtMs ||
				after.StartMs == nil || *after.StartMs != 1000 || after.EndMs == nil || *after.EndMs != 4000 {
				t.Fatalf("failed mutations changed sample: before=%+v after=%+v", before.Sample, after.Sample)
			}
			if got := countSampleVersions(t, st, sample.ID); got != versionsBefore {
				t.Fatalf("sample revisions changed: %d -> %d", versionsBefore, got)
			}
			if got := countAllJobs(t, st); got != jobsBefore {
				t.Fatalf("failed mutations enqueued jobs: %d -> %d", jobsBefore, got)
			}
			assetAfter, assetErr := st.Asset(ctx, sample.SessionID, "source", "")
			if mode == "missing" {
				if assetErr == nil || assetAfter.Kind != "" {
					t.Fatalf("missing source mode unexpectedly has asset: %+v err=%v", assetAfter, assetErr)
				}
			} else if assetErr != nil || assetAfter.ID != assetBefore.ID || assetAfter.SHA256 != assetBefore.SHA256 {
				t.Fatalf("failed mutations rewrote source registration: before=%+v after=%+v err=%v", assetBefore, assetAfter, assetErr)
			}
		})
	}
}

func TestNegativeApprovalAndBoundaryEditFailClosedWithoutSourceDuration(t *testing.T) {
	for _, mode := range []string{"missing", "null", "zero"} {
		t.Run(mode, func(t *testing.T) {
			st, sample := editorFixture(t)
			ctx := context.Background()
			manual, err := st.CreateManualNegative(ctx, sample.SessionID, 100, 800, "idle", "synthetic")
			if err != nil {
				t.Fatal(err)
			}
			setSourceDurationState(t, st, sample.SessionID, mode)
			before, err := st.GetSample(ctx, manual.ID)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := st.UpdateSample(ctx, manual.ID, store.SampleUpdate{
				ExpectedVersion: before.Version, State: ptrStr("reviewed"),
			}); !errors.Is(err, store.ErrSourceDurationUnavailable) {
				t.Fatalf("negative approval err = %v, want ErrSourceDurationUnavailable", err)
			}
			if _, err := st.UpdateSample(ctx, manual.ID, store.SampleUpdate{
				ExpectedVersion: before.Version, StartMs: ptrInt64(150), EndMs: ptrInt64(700),
			}); !errors.Is(err, store.ErrSourceDurationUnavailable) {
				t.Fatalf("negative boundary edit err = %v, want ErrSourceDurationUnavailable", err)
			}
			after, _ := st.GetSample(ctx, manual.ID)
			if after.Version != before.Version || after.State != before.State ||
				after.StartMs == nil || *after.StartMs != 100 || after.EndMs == nil || *after.EndMs != 800 {
				t.Fatalf("failed negative mutations changed row: before=%+v after=%+v", before.Sample, after.Sample)
			}
		})
	}
}

func TestRedoManualNegativeRequiresCurrentSourceDuration(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	manual, err := st.CreateManualNegative(ctx, sample.SessionID, 100, 800, "idle", "synthetic")
	if err != nil {
		t.Fatal(err)
	}
	if result, err := st.Undo(ctx, sample.SessionID); err != nil || result["undone"] != true {
		t.Fatalf("undo manual negative = %v, %v", result, err)
	}
	undone, err := st.GetSample(ctx, manual.ID)
	if err != nil {
		t.Fatal(err)
	}
	setSourceDurationState(t, st, sample.SessionID, "missing")

	if result, err := st.Redo(ctx, sample.SessionID); !errors.Is(err, store.ErrSourceDurationUnavailable) {
		t.Fatalf("redo manual negative = %v, %v; want unavailable source duration", result, err)
	}
	after, err := st.GetSample(ctx, manual.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.State != "invalid" || after.Version != undone.Version {
		t.Fatalf("failed redo changed manual negative: %+v", after.Sample)
	}
}

func TestRedoManualNegativeRevalidatesOverlapAndRejectedAttempts(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	manual, err := st.CreateManualNegative(ctx, sample.SessionID, 100, 800, "idle", "synthetic")
	if err != nil {
		t.Fatal(err)
	}
	if result, err := st.Undo(ctx, sample.SessionID); err != nil || result["undone"] != true {
		t.Fatalf("undo manual negative = %v, %v", result, err)
	}

	var otherID string
	if err := st.DB().QueryRowContext(ctx,
		`SELECT id FROM samples WHERE session_id=? AND id<>? LIMIT 1`, sample.SessionID, manual.ID).Scan(&otherID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET start_ms=200, end_ms=400, state='proposed' WHERE id=?`, otherID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Redo(ctx, sample.SessionID); !errors.Is(err, store.ErrAnnotationConflict) {
		t.Fatalf("redo overlapping manual negative err = %v, want ErrAnnotationConflict", err)
	}

	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET start_ms=5000, end_ms=6000 WHERE id=?`, otherID); err != nil {
		t.Fatal(err)
	}
	now := store.NowMs()
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO events(id, session_id, seq, client_event_id, type, client_media_ms, client_wall_ms, server_received_ms, payload_json)
		 VALUES('evt_synthetic_manual_negative_error', ?, 4, 'evt_synthetic_manual_negative_error', 'error', 800, 1, ?, '{}')`,
		sample.SessionID, now); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Redo(ctx, sample.SessionID); !errors.Is(err, store.ErrAnnotationConflict) {
		t.Fatalf("redo rejected-attempt manual negative err = %v, want ErrAnnotationConflict", err)
	}
	after, err := st.GetSample(ctx, manual.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.State != "invalid" {
		t.Fatalf("failed redo reactivated manual negative: %+v", after.Sample)
	}
}

func TestValidSourceDurationAllowsEditsAndApproval(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	setSourceDurationState(t, st, sample.SessionID, "valid")
	dur, err := st.SourceDuration(ctx, sample.SessionID)
	if err != nil || dur != 9000 {
		t.Fatalf("SourceDuration = %d, %v", dur, err)
	}
	before, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	if before.EditWindowStartMs == nil || before.EditWindowEndMs == nil || before.EditWindowSource != "attempt" {
		t.Fatalf("valid duration did not expose window: %+v", before.Sample)
	}
	jobsBefore := countAllJobs(t, st)
	versionsBefore := countSampleVersions(t, st, sample.ID)
	edited, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
		ExpectedVersion: before.Version, StartMs: ptrInt64(1500), EndMs: ptrInt64(3500),
	})
	if err != nil {
		t.Fatalf("valid edit rejected: %v", err)
	}
	if edited.Version != before.Version+1 || edited.StartMs == nil || *edited.StartMs != 1500 {
		t.Fatalf("valid edit not applied: %+v", edited.Sample)
	}
	approved, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
		ExpectedVersion: edited.Version, State: ptrStr("reviewed"),
	})
	if err != nil {
		t.Fatalf("valid approval rejected: %v", err)
	}
	if approved.State != "reviewed" || approved.Version != edited.Version+1 {
		t.Fatalf("valid approval not applied: %+v", approved.Sample)
	}
	if got := countSampleVersions(t, st, sample.ID); got != versionsBefore+2 {
		t.Fatalf("revisions = %d, want %d (edit + approval)", got, versionsBefore+2)
	}
	if got := countAllJobs(t, st); got != jobsBefore {
		t.Fatalf("edit/approval enqueued jobs: %d -> %d", jobsBefore, got)
	}
}

func TestMetadataAndExclusionRemainAvailableWithoutSourceDuration(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	setSourceDurationState(t, st, sample.SessionID, "null")
	before, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	note := "legacy metadata note"
	noted, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: before.Version, Note: &note})
	if err != nil {
		t.Fatalf("metadata-only edit must stay available: %v", err)
	}
	if noted.Note != note || noted.State != before.State || noted.StartMs == nil || *noted.StartMs != 1000 || *noted.EndMs != 4000 {
		t.Fatalf("metadata edit changed unexpected fields: %+v", noted.Sample)
	}
	if res, err := st.Undo(ctx, sample.SessionID); err != nil || res["undone"] != true {
		t.Fatalf("metadata undo without source duration failed: %+v %v", res, err)
	}
	undone, _ := st.GetSample(ctx, sample.ID)
	if undone.Note != before.Note || undone.StartMs == nil || *undone.StartMs != 1000 {
		t.Fatalf("metadata undo wrong: %+v", undone.Sample)
	}
	if res, err := st.Redo(ctx, sample.SessionID); err != nil || res["redone"] != true {
		t.Fatalf("metadata redo without source duration failed: %+v %v", res, err)
	}
	redone, _ := st.GetSample(ctx, sample.ID)
	if redone.Note != note {
		t.Fatalf("metadata redo wrong: %+v", redone.Sample)
	}
	excluded, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: redone.Version, State: ptrStr("skipped")})
	if err != nil {
		t.Fatalf("exclusion must stay available: %v", err)
	}
	if excluded.State != "skipped" || excluded.StartMs == nil || *excluded.StartMs != 1000 || *excluded.EndMs != 4000 {
		t.Fatalf("exclusion changed bounds/state unexpectedly: %+v", excluded.Sample)
	}
}

func TestMetadataUndoRedoWithActiveAutomaticCoverageWithoutSourceDuration(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if _, err := st.EnsureNegativeCoverage(ctx, sample.SessionID, store.NegativeCoverageOptions{}); err != nil {
		t.Fatal(err)
	}
	coverageBefore := activeNegatives(t, st, sample.SessionID)
	if len(coverageBefore) == 0 {
		t.Fatal("fixture needs active automatic coverage")
	}
	before, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	note := "metadata with active coverage"
	noted, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: before.Version, Note: &note})
	if err != nil {
		t.Fatal(err)
	}
	setSourceDurationState(t, st, sample.SessionID, "null")
	if res, err := st.Undo(ctx, sample.SessionID); err != nil || res["undone"] != true {
		t.Fatalf("metadata undo with active coverage failed: %+v %v", res, err)
	}
	undone, _ := st.GetSample(ctx, sample.ID)
	if undone.Note != before.Note || undone.StartMs == nil || *undone.StartMs != *before.StartMs ||
		undone.EndMs == nil || *undone.EndMs != *before.EndMs || undone.State != before.State {
		t.Fatalf("metadata undo changed bounds/state: before=%+v after=%+v", before.Sample, undone.Sample)
	}
	if coverageAfter := activeNegatives(t, st, sample.SessionID); !reflect.DeepEqual(coverageBefore, coverageAfter) {
		t.Fatalf("metadata undo changed automatic coverage: before=%+v after=%+v", coverageBefore, coverageAfter)
	}
	if res, err := st.Redo(ctx, sample.SessionID); err != nil || res["redone"] != true {
		t.Fatalf("metadata redo with active coverage failed: %+v %v", res, err)
	}
	redone, _ := st.GetSample(ctx, sample.ID)
	if redone.Note != noted.Note || redone.StartMs == nil || *redone.StartMs != *before.StartMs ||
		redone.EndMs == nil || *redone.EndMs != *before.EndMs || redone.State != before.State {
		t.Fatalf("metadata redo changed bounds/state: before=%+v after=%+v", before.Sample, redone.Sample)
	}
	if coverageAfter := activeNegatives(t, st, sample.SessionID); !reflect.DeepEqual(coverageBefore, coverageAfter) {
		t.Fatalf("metadata redo changed automatic coverage: before=%+v after=%+v", coverageBefore, coverageAfter)
	}

	// Boundary-changing history remains refused while coverage exists.
	setSourceDurationState(t, st, sample.SessionID, "valid")
	cur, _ := st.GetSample(ctx, sample.ID)
	edited, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
		ExpectedVersion: cur.Version, StartMs: ptrInt64(1500), EndMs: ptrInt64(4000),
	})
	if err != nil {
		t.Fatalf("valid boundary edit failed: %v", err)
	}
	coverageAfterEdit := activeNegatives(t, st, sample.SessionID)
	setSourceDurationState(t, st, sample.SessionID, "null")
	if _, err := st.Undo(ctx, sample.SessionID); !errors.Is(err, store.ErrSourceDurationUnavailable) {
		t.Fatalf("boundary undo err = %v, want ErrSourceDurationUnavailable", err)
	}
	still, _ := st.GetSample(ctx, sample.ID)
	if still.Version != edited.Version || still.StartMs == nil || *still.StartMs != 1500 || still.EndMs == nil || *still.EndMs != 4000 {
		t.Fatalf("refused boundary undo changed sample: %+v", still.Sample)
	}
	if coverageAfter := activeNegatives(t, st, sample.SessionID); !reflect.DeepEqual(coverageAfterEdit, coverageAfter) {
		t.Fatalf("refused boundary undo changed coverage: before=%+v after=%+v", coverageAfterEdit, coverageAfter)
	}
}

func TestUndoRedoBoundaryChangeFailsClosedWithoutSourceDuration(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	before, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	edited, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
		ExpectedVersion: before.Version, StartMs: ptrInt64(1500), EndMs: ptrInt64(3500),
	})
	if err != nil {
		t.Fatal(err)
	}
	setSourceDurationState(t, st, sample.SessionID, "null")
	if _, err := st.Undo(ctx, sample.SessionID); !errors.Is(err, store.ErrSourceDurationUnavailable) {
		t.Fatalf("boundary undo err = %v, want ErrSourceDurationUnavailable", err)
	}
	still, _ := st.GetSample(ctx, sample.ID)
	if still.StartMs == nil || *still.StartMs != 1500 || still.EndMs == nil || *still.EndMs != 3500 || still.Version != edited.Version {
		t.Fatalf("failed boundary undo changed sample: %+v", still.Sample)
	}
	setSourceDurationState(t, st, sample.SessionID, "valid")
	if res, err := st.Undo(ctx, sample.SessionID); err != nil || res["undone"] != true {
		t.Fatalf("undo with valid source failed: %+v %v", res, err)
	}
	restored, _ := st.GetSample(ctx, sample.ID)
	if restored.StartMs == nil || *restored.StartMs != 1000 || restored.EndMs == nil || *restored.EndMs != 4000 {
		t.Fatalf("undo with valid source wrong: %+v", restored.Sample)
	}
}

func TestUndoRedoApprovalRestorationFailsClosedWithoutSourceDuration(t *testing.T) {
	for _, mode := range []string{"missing", "null", "zero"} {
		t.Run(mode, func(t *testing.T) {
			st, sample := editorFixture(t)
			ctx := context.Background()
			before, err := st.GetSample(ctx, sample.ID)
			if err != nil {
				t.Fatal(err)
			}
			approved, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
				ExpectedVersion: before.Version, State: ptrStr("reviewed"),
			})
			if err != nil || approved.State != "reviewed" {
				t.Fatalf("approval failed: %+v %v", approved.Sample, err)
			}
			setSourceDurationState(t, st, sample.SessionID, mode)

			// Undoing the approval is a safe approval downgrade with unchanged
			// boundaries and remains available without source duration.
			res, err := st.Undo(ctx, sample.SessionID)
			if err != nil || res["undone"] != true {
				t.Fatalf("approval downgrade undo failed: %+v %v", res, err)
			}
			downgraded, err := st.GetSample(ctx, sample.ID)
			if err != nil {
				t.Fatal(err)
			}
			if downgraded.State != "proposed" || downgraded.Version <= approved.Version ||
				downgraded.StartMs == nil || *downgraded.StartMs != 1000 || downgraded.EndMs == nil || *downgraded.EndMs != 4000 {
				t.Fatalf("approval downgrade changed unexpected state: %+v", downgraded.Sample)
			}
			versionsBefore := countSampleVersions(t, st, sample.ID)
			jobsBefore := countAllJobs(t, st)

			// Redo would restore reviewed state and must fail closed until
			// authoritative source duration is available again.
			if _, err := st.Redo(ctx, sample.SessionID); !errors.Is(err, store.ErrSourceDurationUnavailable) {
				t.Fatalf("approval restoration redo err = %v, want ErrSourceDurationUnavailable", err)
			}
			still, err := st.GetSample(ctx, sample.ID)
			if err != nil {
				t.Fatal(err)
			}
			if still.State != "proposed" || still.Version != downgraded.Version ||
				still.StartMs == nil || *still.StartMs != 1000 || still.EndMs == nil || *still.EndMs != 4000 {
				t.Fatalf("failed approval restoration mutated sample: %+v", still.Sample)
			}
			if got := countSampleVersions(t, st, sample.ID); got != versionsBefore {
				t.Fatalf("failed approval restoration changed revisions: %d -> %d", versionsBefore, got)
			}
			if got := countAllJobs(t, st); got != jobsBefore {
				t.Fatalf("failed approval restoration enqueued jobs: %d -> %d", jobsBefore, got)
			}

			// Returning an authoritative duration re-enables the redo.
			setSourceDurationState(t, st, sample.SessionID, "valid")
			res, err = st.Redo(ctx, sample.SessionID)
			if err != nil || res["redone"] != true {
				t.Fatalf("approval restoration with valid source failed: %+v %v", res, err)
			}
			restored, err := st.GetSample(ctx, sample.ID)
			if err != nil {
				t.Fatal(err)
			}
			if restored.State != "reviewed" || restored.Version <= downgraded.Version {
				t.Fatalf("approval restoration wrong: %+v", restored.Sample)
			}
		})
	}
}

func TestReviewedMetadataUndoRedoRemainsAvailableWithoutSourceDuration(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	before, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	approved, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
		ExpectedVersion: before.Version, State: ptrStr("reviewed"),
	})
	if err != nil {
		t.Fatal(err)
	}
	note := "reviewed metadata"
	noted, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
		ExpectedVersion: approved.Version, Note: &note,
	})
	if err != nil {
		t.Fatal(err)
	}
	if noted.State != "reviewed" || noted.Note != note {
		t.Fatalf("metadata edit did not preserve approval: %+v", noted.Sample)
	}
	setSourceDurationState(t, st, sample.SessionID, "null")
	if res, err := st.Undo(ctx, sample.SessionID); err != nil || res["undone"] != true {
		t.Fatalf("reviewed metadata undo without source duration failed: %+v %v", res, err)
	}
	undone, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	if undone.State != "reviewed" || undone.Note != before.Note ||
		undone.StartMs == nil || *undone.StartMs != 1000 || undone.EndMs == nil || *undone.EndMs != 4000 {
		t.Fatalf("reviewed metadata undo changed approval/bounds: %+v", undone.Sample)
	}
	if res, err := st.Redo(ctx, sample.SessionID); err != nil || res["redone"] != true {
		t.Fatalf("reviewed metadata redo without source duration failed: %+v %v", res, err)
	}
	redone, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	if redone.State != "reviewed" || redone.Note != note {
		t.Fatalf("reviewed metadata redo wrong: %+v", redone.Sample)
	}
}

func TestUndoRedoApprovalRestorationRevalidatesWindowOverlapAndRejection(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	before, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
		ExpectedVersion: before.Version, State: ptrStr("reviewed"),
	}); err != nil {
		t.Fatal(err)
	}
	if res, err := st.Undo(ctx, sample.SessionID); err != nil || res["undone"] != true {
		t.Fatalf("setup undo: %+v %v", res, err)
	}
	downgraded, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	if downgraded.State != "proposed" {
		t.Fatalf("setup state = %q", downgraded.State)
	}
	versionsBefore := countSampleVersions(t, st, sample.ID)

	// Out-of-window restoration: attempt [2000,5000] intersected with capture
	// [1000,4000] yields [2000,4000], excluding the stored start 1000.
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET attempt_start_ms=2000, attempt_end_ms=5000 WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Redo(ctx, sample.SessionID); !errors.Is(err, store.ErrOutsideWindow) {
		t.Fatalf("out-of-window restoration err = %v, want ErrOutsideWindow", err)
	}
	still, _ := st.GetSample(ctx, sample.ID)
	if still.State != "proposed" || still.Version != downgraded.Version || countSampleVersions(t, st, sample.ID) != versionsBefore {
		t.Fatalf("failed out-of-window restoration mutated sample: %+v", still.Sample)
	}
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET attempt_start_ms=1000, attempt_end_ms=4000 WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}

	// Overlap conflict: another active sample occupies part of the target.
	samples, _, err := st.ListSamples(ctx, sample.SessionID, "", "", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	otherID := ""
	for _, s := range samples {
		if s.ID != sample.ID {
			otherID = s.ID
			break
		}
	}
	if otherID == "" {
		t.Fatal("fixture requires a second sample")
	}
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET start_ms=2000, end_ms=2500, state='proposed' WHERE id=?`, otherID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Redo(ctx, sample.SessionID); !errors.Is(err, store.ErrAnnotationConflict) {
		t.Fatalf("overlapping restoration err = %v, want ErrAnnotationConflict", err)
	}
	if still, _ := st.GetSample(ctx, sample.ID); still.State != "proposed" || still.Version != downgraded.Version ||
		countSampleVersions(t, st, sample.ID) != versionsBefore {
		t.Fatalf("failed overlapping restoration mutated sample: %+v", still.Sample)
	}
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET start_ms=5000, end_ms=6000 WHERE id=?`, otherID); err != nil {
		t.Fatal(err)
	}

	// Rejected-attempt conflict: an error event at the anchor creates a
	// rejected [1000,4000] window covering the target.
	now := store.NowMs()
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO events(id, session_id, seq, client_event_id, type, client_media_ms, client_wall_ms, server_received_ms, payload_json)
		 VALUES('evt_synthetic_error', ?, 4, 'evt_synthetic_error', 'error', 4000, 1, ?, '{}')`,
		sample.SessionID, now); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Redo(ctx, sample.SessionID); !errors.Is(err, store.ErrAnnotationConflict) {
		t.Fatalf("rejected-attempt restoration err = %v, want ErrAnnotationConflict", err)
	}
	if still, _ := st.GetSample(ctx, sample.ID); still.State != "proposed" || still.Version != downgraded.Version ||
		countSampleVersions(t, st, sample.ID) != versionsBefore {
		t.Fatalf("failed rejected-attempt restoration mutated sample: %+v", still.Sample)
	}
}

func TestUndoActiveBoundaryEditRejectsNewOverlap(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	before, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	edited, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
		ExpectedVersion: before.Version, StartMs: ptrInt64(3000), EndMs: ptrInt64(4000),
	})
	if err != nil {
		t.Fatal(err)
	}
	rows, _, err := st.ListSamples(ctx, sample.SessionID, "", "", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	var other string
	for _, row := range rows {
		if row.ID != sample.ID {
			other = row.ID
			break
		}
	}
	if other == "" {
		t.Fatal("fixture requires another sample")
	}
	// Simulate a later independent proposal claiming the freed region. This
	// does not add a session operation and therefore leaves the trim undoable.
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET start_ms=1500,end_ms=2500,state='proposed' WHERE id=?`, other); err != nil {
		t.Fatal(err)
	}
	if result, err := st.Undo(ctx, sample.SessionID); !errors.Is(err, store.ErrAnnotationConflict) {
		t.Fatalf("undo would restore overlap: result=%v err=%v", result, err)
	}
	after, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.Version != edited.Version || after.StartMs == nil || *after.StartMs != 3000 {
		t.Fatalf("rejected undo changed annotation: %+v", after.Sample)
	}
}

func TestUndoUsesOneContiguousAnnotationRevision(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	before, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	edited, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
		ExpectedVersion: before.Version, StartMs: ptrInt64(1200), EndMs: ptrInt64(3500),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.Undo(ctx, sample.SessionID); err != nil {
		t.Fatal(err)
	}
	after, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	if after.Version != edited.Version+1 {
		t.Fatalf("Undo version = %d, want next contiguous version %d", after.Version, edited.Version+1)
	}
	var count, maxVersion int
	if err := st.DB().QueryRowContext(ctx,
		`SELECT COUNT(*), MAX(version) FROM sample_versions WHERE sample_id=?`, sample.ID).
		Scan(&count, &maxVersion); err != nil {
		t.Fatal(err)
	}
	if count != after.Version || maxVersion != after.Version {
		t.Fatalf("sample/history revisions are not contiguous: sample=%d rows=%d max=%d", after.Version, count, maxVersion)
	}
}

func TestProposalMutationsFailClosedWithoutSourceDuration(t *testing.T) {
	st, sessionID := blankSessionFixture(t)
	ctx := context.Background()
	label, rep, media := 1, 1, int64(1000)
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sessionID, Seq: 1, ClientEventID: "e1", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	samples, _, err := st.ListSamples(ctx, sessionID, "", "", 10, 0)
	if err != nil || len(samples) != 1 {
		t.Fatalf("pending sample missing: %d %v", len(samples), err)
	}
	pendingID := samples[0].ID
	if err := st.ApplyProposal(ctx, pendingID, 100, 900, 0, 1000, 0.8, 100, "", "test-proposal"); !errors.Is(err, store.ErrSourceDurationUnavailable) {
		t.Fatalf("ApplyProposal err = %v, want ErrSourceDurationUnavailable", err)
	}
	if _, err := st.CreateNegativeCandidate(ctx, sessionID, 0, 500, "idle", 0.4, 50, "test"); !errors.Is(err, store.ErrSourceDurationUnavailable) {
		t.Fatalf("CreateNegativeCandidate err = %v, want ErrSourceDurationUnavailable", err)
	}
	after, err := st.GetSample(ctx, pendingID)
	if err != nil {
		t.Fatal(err)
	}
	if after.State != "pending" || after.Version != 1 || after.StartMs != nil || after.EndMs != nil {
		t.Fatalf("failed proposal mutated pending sample: %+v", after.Sample)
	}
	if list, _, _ := st.ListSamples(ctx, sessionID, "", "", 10, 0); len(list) != 1 {
		t.Fatalf("failed candidate created rows: %d", len(list))
	}
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sessionID, Kind: "source", RelPath: "sessions/" + sessionID + "/source/source.webm",
		DurationMs: ptrInt64(5000), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.ApplyProposal(ctx, pendingID, 100, 900, 0, 1000, 0.8, 100, "", "test-proposal"); err != nil {
		t.Fatalf("valid duration proposal rejected: %v", err)
	}
	got, _ := st.GetSample(ctx, pendingID)
	if got.State != "proposed" || got.StartMs == nil || *got.StartMs != 100 || got.EndMs == nil || *got.EndMs != 900 {
		t.Fatalf("valid duration proposal not applied: %+v", got.Sample)
	}
}

func TestLegacyRenderedSampleReadableButExportExcludedWithoutSourceDuration(t *testing.T) {
	for _, mode := range []string{"missing", "null", "zero"} {
		t.Run(mode, func(t *testing.T) {
			st, sess := fixture(t)
			ctx := context.Background()
			setSourceDurationState(t, st, sess.ID, mode)
			now := store.NowMs()
			const id = "smp_legacy_rendered"
			if _, err := st.DB().ExecContext(ctx,
				`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms,
				   start_source, end_source, attempt_start_ms, attempt_end_ms, edit_source, version, created_at_ms, updated_at_ms)
				 VALUES(?,?,1,1,'reviewed',1000,3000,'proposal','proposal',1000,3000,'automatic',2,?,?)`,
				id, sess.ID, now, now); err != nil {
				t.Fatal(err)
			}
			if _, err := st.DB().ExecContext(ctx,
				`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, source, created_at_ms)
				 VALUES('svs_legacy_rendered', ?, 2, 1000, 3000, 'reviewed', 'manual', ?)`, id, now); err != nil {
				t.Fatal(err)
			}
			const negID = "smp_legacy_negative"
			if _, err := st.DB().ExecContext(ctx,
				`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms,
				   start_source, end_source, negative_class, edit_source, version, created_at_ms, updated_at_ms)
				 VALUES(?,?,0,1,'reviewed',4000,5000,'manual','manual','idle','manual',1,?,?)`,
				negID, sess.ID, now, now); err != nil {
				t.Fatal(err)
			}
			got, err := st.GetSample(ctx, id)
			if err != nil {
				t.Fatal(err)
			}
			if got.StartMs == nil || got.EndMs == nil || *got.StartMs != 1000 || *got.EndMs != 3000 ||
				got.State != "reviewed" || got.Version != 2 {
				t.Fatalf("legacy rendered sample not returned intact: %+v", got.Sample)
			}
			if got.EditWindowStartMs != nil || got.EditWindowEndMs != nil {
				t.Fatalf("legacy sample exposed a window without duration: %+v", got.Sample)
			}
			rows, excluded, err := st.ExportCandidates(ctx, store.ExportFilters{})
			if err != nil {
				t.Fatalf("ExportCandidates failed: %v", err)
			}
			if len(rows) != 0 {
				t.Fatalf("export included untrusted legacy rows: %+v", rows)
			}
			reasons := map[string]string{}
			for _, ex := range excluded {
				reasons[ex.SampleID] = ex.Reason
			}
			if len(excluded) != 2 || reasons[id] != "no trusted edit window" || reasons[negID] != "source duration unavailable" {
				t.Fatalf("unexpected exclusions: %+v", excluded)
			}
		})
	}
}
