package store_test

import (
	"context"
	"errors"
	"testing"

	"nslcollector/internal/store"
)

func TestTrustedWindowPriorityAndExposure(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()

	got, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.EditWindowSource != "attempt" || got.EditWindowStartMs == nil || *got.EditWindowStartMs != 1000 ||
		got.EditWindowEndMs == nil || *got.EditWindowEndMs != 4000 {
		t.Fatalf("attempt window not exposed: %+v", got.Sample)
	}

	// Stored attempt bounds missing: the anchor-derived capture window is next.
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET attempt_start_ms=NULL, attempt_end_ms=NULL WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	got, _ = st.GetSample(ctx, sample.ID)
	if got.EditWindowSource != "capture" || *got.EditWindowStartMs != 1000 || *got.EditWindowEndMs != 4000 {
		t.Fatalf("capture window not exposed: %+v", got.Sample)
	}

	// No anchor: the stored automatic proposal is the conservative fallback.
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET anchor_event_id='' WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	got, _ = st.GetSample(ctx, sample.ID)
	if got.EditWindowSource != "proposal" || *got.EditWindowStartMs != 1000 || *got.EditWindowEndMs != 4000 {
		t.Fatalf("proposal window not exposed: %+v", got.Sample)
	}
}

func TestTrustedWindowIntersectionNeverBroadens(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()

	// Attempt bounds broader than the capture window are intersected.
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET attempt_start_ms=500, attempt_end_ms=4500 WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	got, _ := st.GetSample(ctx, sample.ID)
	if *got.EditWindowStartMs != 1000 || *got.EditWindowEndMs != 4000 || got.EditWindowSource != "attempt" {
		t.Fatalf("intersection wrong: %+v", got.Sample)
	}
	// Expanding beyond the intersected window is rejected.
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
		ExpectedVersion: got.Version, StartMs: ptrInt64(900), EndMs: ptrInt64(4000),
	}); !errors.Is(err, store.ErrOutsideWindow) {
		t.Fatalf("want outside window, got %v", err)
	}
	// A narrower attempt window wins.
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET attempt_start_ms=3000, attempt_end_ms=5000 WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	got, _ = st.GetSample(ctx, sample.ID)
	if *got.EditWindowStartMs != 3000 || *got.EditWindowEndMs != 4000 {
		t.Fatalf("narrow attempt window not used: %+v", got.Sample)
	}
	// Disjoint attempt bounds contradict the verified capture window: no
	// trusted window, no fallback to the broader capture range, no edit or
	// approval.
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET attempt_start_ms=5000, attempt_end_ms=6000 WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	got, _ = st.GetSample(ctx, sample.ID)
	if got.EditWindowSource != "" || got.EditWindowStartMs != nil || got.EditWindowEndMs != nil {
		t.Fatalf("disjoint attempt must not expose a window: %+v", got.Sample)
	}
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
		ExpectedVersion: got.Version, StartMs: ptrInt64(1000), EndMs: ptrInt64(3900),
	}); !errors.Is(err, store.ErrWindowUnavailable) {
		t.Fatalf("disjoint attempt edit err = %v, want ErrWindowUnavailable", err)
	}
	reviewed := "reviewed"
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
		ExpectedVersion: got.Version, State: &reviewed,
	}); !errors.Is(err, store.ErrWindowUnavailable) {
		t.Fatalf("disjoint attempt approval err = %v, want ErrWindowUnavailable", err)
	}
	assertNoRevision(t, st, sample.ID, got.Version, got.State)
}

func TestTrustedWindowMalformedAttemptNeverFallsBack(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()

	cases := []struct {
		name       string
		start, end any
	}{
		{"partial start only", int64(2000), nil},
		{"partial end only", nil, int64(4000)},
		{"inverted", int64(3000), int64(2000)},
		{"negative start", int64(-100), int64(2000)},
		{"beyond source", int64(2000), int64(9500)},
		{"zero-length", int64(2000), int64(2000)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := st.DB().ExecContext(ctx,
				`UPDATE samples SET attempt_start_ms=?, attempt_end_ms=? WHERE id=?`, tc.start, tc.end, sample.ID); err != nil {
				t.Fatal(err)
			}
			got, err := st.GetSample(ctx, sample.ID)
			if err != nil {
				t.Fatal(err)
			}
			if got.EditWindowSource != "" || got.EditWindowStartMs != nil || got.EditWindowEndMs != nil {
				t.Fatalf("malformed attempt must not expose a window: %+v", got.Sample)
			}
			reviewed := "reviewed"
			if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{
				ExpectedVersion: got.Version, State: &reviewed,
			}); !errors.Is(err, store.ErrWindowUnavailable) {
				t.Fatalf("approval err = %v, want ErrWindowUnavailable", err)
			}
		})
	}

	// Truly absent attempt bounds still fall back to verified capture metadata
	// and, without capture, to the stored automatic proposal.
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET attempt_start_ms=NULL, attempt_end_ms=NULL WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	got, _ := st.GetSample(ctx, sample.ID)
	if got.EditWindowSource != "capture" || got.EditWindowStartMs == nil || *got.EditWindowStartMs != 1000 ||
		got.EditWindowEndMs == nil || *got.EditWindowEndMs != 4000 {
		t.Fatalf("absent attempt must fall back to capture: %+v", got.Sample)
	}
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET anchor_event_id='' WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	got, _ = st.GetSample(ctx, sample.ID)
	if got.EditWindowSource != "proposal" || got.EditWindowStartMs == nil || *got.EditWindowStartMs != 1000 ||
		got.EditWindowEndMs == nil || *got.EditWindowEndMs != 4000 {
		t.Fatalf("absent attempt and capture must fall back to proposal: %+v", got.Sample)
	}
}

func TestBoundaryEditRequiresTrustedWindow(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
		DurationMs: ptrInt64(9000), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	id := insertSampleWithNoWindow(t, st, sess.ID, 1, 1, "proposed", 100, 900)
	if _, err := st.UpdateSample(ctx, id, store.SampleUpdate{
		ExpectedVersion: 1, StartMs: ptrInt64(200), EndMs: ptrInt64(800),
	}); !errors.Is(err, store.ErrWindowUnavailable) {
		t.Fatalf("want window unavailable, got %v", err)
	}
	// Metadata-only edits remain possible on active rows.
	got, err := st.UpdateSample(ctx, id, store.SampleUpdate{ExpectedVersion: 1, Note: ptrStr("note only")})
	if err != nil || got.Note != "note only" {
		t.Fatalf("metadata edit: %+v %v", got, err)
	}
}

func TestStateOnlyReviewRequiresTrustedBounds(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
		DurationMs: ptrInt64(9000), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	reviewed := "reviewed"

	noWindow := insertSampleWithNoWindow(t, st, sess.ID, 1, 1, "proposed", 100, 900)
	if _, err := st.UpdateSample(ctx, noWindow, store.SampleUpdate{ExpectedVersion: 1, State: &reviewed}); !errors.Is(err, store.ErrWindowUnavailable) {
		t.Fatalf("want window unavailable, got %v", err)
	}
	assertNoRevision(t, st, noWindow, 1, "proposed")

	nullBounds := insertSampleWithNoWindow(t, st, sess.ID, 1, 2, "proposed", 0, 0)
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET start_ms=NULL, end_ms=NULL WHERE id=?`, nullBounds); err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpdateSample(ctx, nullBounds, store.SampleUpdate{ExpectedVersion: 1, State: &reviewed}); !errors.Is(err, store.ErrInvalidBoundary) {
		t.Fatalf("want bounded interval required, got %v", err)
	}

	outside := insertSampleWithNoWindow(t, st, sess.ID, 1, 3, "proposed", 100, 900)
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET attempt_start_ms=200, attempt_end_ms=800 WHERE id=?`, outside); err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpdateSample(ctx, outside, store.SampleUpdate{ExpectedVersion: 1, State: &reviewed}); !errors.Is(err, store.ErrOutsideWindow) {
		t.Fatalf("want outside window, got %v", err)
	}
	assertNoRevision(t, st, outside, 1, "proposed")
}

func TestTerminalStatesAndNoOpStatus(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	invalid := "invalid"
	cur, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: sample.Version, State: &invalid})
	if err != nil {
		t.Fatal(err)
	}
	if cur.State != "invalid" {
		t.Fatalf("state not invalid: %+v", cur)
	}
	// Terminal no-op does not create a revision.
	noop, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: cur.Version, State: &invalid})
	if err != nil || noop.Version != cur.Version {
		t.Fatalf("terminal no-op: %+v %v", noop, err)
	}
	// Any real change or reactivation attempt is refused.
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: cur.Version, Note: ptrStr("nope")}); !errors.Is(err, store.ErrInvalidTransition) {
		t.Fatalf("want invalid transition, got %v", err)
	}
	proposed := "proposed"
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: cur.Version, State: &proposed}); !errors.Is(err, store.ErrInvalidTransition) {
		t.Fatalf("want invalid transition, got %v", err)
	}
}

func TestReviewedNoOpDoesNotCreateRevision(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	reviewed := "reviewed"
	cur, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: sample.Version, State: &reviewed})
	if err != nil {
		t.Fatal(err)
	}
	again, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: cur.Version, State: &reviewed})
	if err != nil || again.Version != cur.Version {
		t.Fatalf("review no-op must not revise: %+v %v", again, err)
	}
}

func TestStateOnlyReviewRejectsOverlap(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
		DurationMs: ptrInt64(9000), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	id := insertSampleWithNoWindow(t, st, sess.ID, 1, 3, "proposed", 3000, 5000)
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET attempt_start_ms=3000, attempt_end_ms=5000 WHERE id=?`, id); err != nil {
		t.Fatal(err)
	}
	// Create two active neighbours that the candidate overlaps.
	insertSampleWithNoWindow(t, st, sess.ID, 1, 1, "proposed", 1000, 4000)
	insertSampleWithNoWindow(t, st, sess.ID, 1, 2, "proposed", 4000, 7000)
	reviewed := "reviewed"
	if _, err := st.UpdateSample(ctx, id, store.SampleUpdate{ExpectedVersion: 1, State: &reviewed}); !errors.Is(err, store.ErrAnnotationConflict) {
		t.Fatalf("want overlap conflict, got %v", err)
	}
	assertNoRevision(t, st, id, 1, "proposed")
}

func TestExportExcludesUntrustedOrOverlappingReviewed(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000),
	}); err != nil {
		t.Fatal(err)
	}
	trusted := insertSampleWithNoWindow(t, st, sess.ID, 1, 1, "reviewed", 1000, 2000)
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET attempt_start_ms=1000, attempt_end_ms=2000 WHERE id=?`, trusted); err != nil {
		t.Fatal(err)
	}
	untrusted := insertSampleWithNoWindow(t, st, sess.ID, 1, 2, "reviewed", 3000, 4000)
	rows, excluded, err := st.ExportCandidates(ctx, store.ExportFilters{})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0].ID != trusted {
		t.Fatalf("trusted row missing: %+v", rows)
	}
	reason := ""
	for _, e := range excluded {
		if e.SampleID == untrusted {
			reason = e.Reason
		}
	}
	if reason != "no trusted edit window" {
		t.Fatalf("untrusted exclusion = %q", reason)
	}

	// Overlapping reviewed rows are excluded even when each has a window.
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET start_ms=1500, end_ms=2000, attempt_start_ms=1500, attempt_end_ms=2000 WHERE id=?`, untrusted); err != nil {
		t.Fatal(err)
	}
	_, excluded, err = st.ExportCandidates(ctx, store.ExportFilters{})
	if err != nil {
		t.Fatal(err)
	}
	overlap := false
	for _, e := range excluded {
		if e.SampleID == untrusted && e.Reason == "overlapping annotation" {
			overlap = true
		}
	}
	if !overlap {
		t.Fatalf("overlap not excluded: %+v", excluded)
	}
}

func TestExportExcludesMalformedAndOutOfSourceIntervals(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: "sessions/x/source/source.webm", DurationMs: ptrInt64(9000),
	}); err != nil {
		t.Fatal(err)
	}
	inverted := insertSampleWithNoWindow(t, st, sess.ID, 1, 1, "reviewed", 3000, 2000)
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET attempt_start_ms=1000, attempt_end_ms=4000 WHERE id=?`, inverted); err != nil {
		t.Fatal(err)
	}
	outOfSource := insertSampleWithNoWindow(t, st, sess.ID, 0, 1, "reviewed", 5000, 9001)

	rows, excluded, err := st.ExportCandidates(ctx, store.ExportFilters{})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 0 {
		t.Fatalf("malformed source intervals were export candidates: %+v", rows)
	}
	reasons := make(map[string]string, len(excluded))
	for _, item := range excluded {
		reasons[item.SampleID] = item.Reason
	}
	if reasons[inverted] != "invalid boundary interval" || reasons[outOfSource] != "boundary outside source duration" {
		t.Fatalf("malformed intervals need explicit exclusion reasons: %+v", excluded)
	}
}

func TestResetFailsWhenProposalOutsideWindow(t *testing.T) {
	st, sample := editorFixture(t)
	ctx := context.Background()
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET attempt_start_ms=2000, attempt_end_ms=3000 WHERE id=?`, sample.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.ResetAnnotation(ctx, sample.ID, sample.Version); !errors.Is(err, store.ErrOutsideWindow) {
		t.Fatalf("want outside window, got %v", err)
	}
	after, _ := st.GetSample(ctx, sample.ID)
	if after.Version != sample.Version || *after.StartMs != 1000 || *after.EndMs != 4000 {
		t.Fatalf("reset mutated the sample: %+v", after.Sample)
	}
}

func TestAnchorWindowsExcludeNegativeTimelineTimestamps(t *testing.T) {
	st, sessionID := blankSessionFixture(t)
	ctx := context.Background()
	label, rep1, rep2 := 1, 1, 2
	negative := int64(-50)
	negativeEvent, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sessionID, Seq: 1, ClientEventID: "neg-1", Type: "next",
		ClientWallMs: 1, LabelOrdinal: &label, RepetitionIndex: &rep1, ClientMediaMs: &negative,
	})
	if err != nil {
		t.Fatal(err)
	}
	positive := int64(8815)
	positiveEvent, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sessionID, Seq: 2, ClientEventID: "pos-2", Type: "next",
		ClientWallMs: 1, LabelOrdinal: &label, RepetitionIndex: &rep2, ClientMediaMs: &positive,
	})
	if err != nil {
		t.Fatal(err)
	}
	windows, err := st.AnchorWindows(ctx, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := windows[negativeEvent.ID]; ok {
		t.Fatalf("negative anchor timestamp entered proposal anchoring: %+v", windows)
	}
	got, ok := windows[positiveEvent.ID]
	if !ok || got.Start != 0 || got.End != positive {
		t.Fatalf("positive anchor window = %+v (ok=%v), want 0-%d", got, ok, positive)
	}
}

func TestRepairBoundariesUsesCanonicalCompletionBoundary(t *testing.T) {
	st, sessionID := blankSessionFixture(t)
	ctx := context.Background()
	dur := int64(22000)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sessionID, Kind: "source", RelPath: "sessions/x/source/source.webm",
		DurationMs: &dur, Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	label, rep1, rep2 := 1, 1, 2
	firstEnd, completion, secondEnd := int64(4693), int64(4694), int64(8815)
	events := []store.Event{
		{SessionID: sessionID, Seq: 1, ClientEventID: "e1", Type: "next", ClientWallMs: 1, LabelOrdinal: &label, RepetitionIndex: &rep1, ClientMediaMs: &firstEnd},
		{SessionID: sessionID, Seq: 2, ClientEventID: "e2", Type: "repetition_done", ClientWallMs: 1, LabelOrdinal: &label, RepetitionIndex: &rep1, ClientMediaMs: &completion},
		{SessionID: sessionID, Seq: 3, ClientEventID: "e3", Type: "next", ClientWallMs: 1, LabelOrdinal: &label, RepetitionIndex: &rep2, ClientMediaMs: &secondEnd},
	}
	for _, ev := range events {
		if _, _, err := st.AppendEvent(ctx, ev); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := st.RepairBoundaries(ctx, sessionID); err != nil {
		t.Fatal(err)
	}
	list, _, err := st.ListSamples(ctx, sessionID, "", "", 10, 0)
	if err != nil {
		t.Fatal(err)
	}
	byRep := map[int]store.Sample{}
	for _, s := range list {
		byRep[s.RepetitionIndex] = s
	}
	first, second := byRep[1], byRep[2]
	if first.StartMs == nil || first.EndMs == nil || *first.StartMs != 0 || *first.EndMs != firstEnd {
		t.Fatalf("first repaired interval = %+v, want 0-%d", first, firstEnd)
	}
	if second.StartMs == nil || second.EndMs == nil || *second.StartMs != completion || *second.EndMs != secondEnd {
		t.Fatalf("second repaired interval = %+v, want %d-%d", second, completion, secondEnd)
	}
	if second.AttemptStartMs == nil || *second.AttemptStartMs != completion ||
		second.EditWindowStartMs == nil || *second.EditWindowStartMs != completion ||
		second.EditWindowEndMs == nil || *second.EditWindowEndMs != secondEnd {
		t.Fatalf("second repaired windows = %+v, want %d-%d", second, completion, secondEnd)
	}
}

func insertSampleWithNoWindow(t *testing.T, st *store.Store, sessionID string, ordinal, rep int, state string, start, end int64) string {
	t.Helper()
	id := "smp_test_" + itoaT(ordinal) + "_" + itoaT(rep)
	now := store.NowMs()
	_, err := st.DB().ExecContext(context.Background(),
		`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms,
		   start_source, end_source, edit_source, version, created_at_ms, updated_at_ms)
		 VALUES(?,?,?,?,?,?,?,'manual','manual','manual',1,?,?)`,
		id, sessionID, ordinal, rep, state, start, end, now, now)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func assertNoRevision(t *testing.T, st *store.Store, sampleID string, wantVersion int, wantState string) {
	t.Helper()
	var version int
	var state string
	if err := st.DB().QueryRow(`SELECT version, state FROM samples WHERE id=?`, sampleID).Scan(&version, &state); err != nil {
		t.Fatal(err)
	}
	if version != wantVersion || state != wantState {
		t.Fatalf("sample changed: version=%d state=%q, want %d/%q", version, state, wantVersion, wantState)
	}
}
