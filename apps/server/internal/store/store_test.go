package store_test

import (
	"context"
	"fmt"
	"path/filepath"
	"testing"

	"nslcollector/internal/store"
)

func fixture(t *testing.T) (*store.Store, store.Session) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	ctx := context.Background()
	if _, err := st.EnsureDefaultVolume(ctx, dir); err != nil {
		t.Fatal(err)
	}
	p, err := st.CreateParticipant(ctx, "", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true, ScopeRetention: true}); err != nil {
		t.Fatal(err)
	}
	imp, err := st.SaveVocabularyImport(ctx, "v.csv", "s", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क"},
	})
	if err != nil {
		t.Fatal(err)
	}
	d, _, err := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p.ID, VocabularyImportID: imp.ID, TargetRepetitions: 2})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.StartSession(ctx, d.ID); err != nil {
		t.Fatal(err)
	}
	return st, d.Session
}

func TestConsentRequiredForSession(t *testing.T) {
	dir := t.TempDir()
	st, _ := store.Open(filepath.Join(dir, "nsl.db"))
	defer st.Close()
	ctx := context.Background()
	st.EnsureDefaultVolume(ctx, dir)
	p, _ := st.CreateParticipant(ctx, "P-1", "")
	imp, _ := st.SaveVocabularyImport(ctx, "v.csv", "s", "csv", []store.VocabularyRow{{Ordinal: 1, SignID: "S1", LabelNe: "क"}})
	if _, _, err := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p.ID, VocabularyImportID: imp.ID}); err != store.ErrConsentRequired {
		t.Fatalf("want consent required, got %v", err)
	}
}

func TestEventIdempotencyAndProvisionalSample(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	label, rep := 1, 1
	media := int64(1500)
	ev := store.Event{SessionID: sess.ID, Seq: 1, ClientEventID: "c1", Type: "next", LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 100}
	if _, _, err := st.AppendEvent(ctx, ev); err != nil {
		t.Fatal(err)
	}
	stored, dup, err := st.AppendEvent(ctx, ev)
	if err != nil || !dup {
		t.Fatalf("expected idempotent replay, err=%v dup=%v", err, dup)
	}
	_ = stored
	samples, total, err := st.ListSamples(ctx, sess.ID, "", "", 10, 0)
	if err != nil || total != 1 {
		t.Fatalf("expected one provisional sample, total=%d err=%v", total, err)
	}
	if samples[0].State != "pending" {
		t.Fatalf("state %q", samples[0].State)
	}
}

func TestSkipMarksSampleSkipped(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	label, rep := 1, 2
	ev := store.Event{SessionID: sess.ID, Seq: 1, ClientEventID: "s1", Type: "skip", LabelOrdinal: &label, RepetitionIndex: &rep, ClientWallMs: 1}
	if _, _, err := st.AppendEvent(ctx, ev); err != nil {
		t.Fatal(err)
	}
	samples, _, _ := st.ListSamples(ctx, sess.ID, "", "", 10, 0)
	if len(samples) != 1 || samples[0].State != "skipped" {
		t.Fatalf("skip not recorded: %+v", samples)
	}
}

func TestSampleVersionOptimisticConcurrency(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	label, rep := 1, 1
	media := int64(1000)
	ev := store.Event{SessionID: sess.ID, Seq: 1, ClientEventID: "c1", Type: "next", LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1}
	st.AppendEvent(ctx, ev)
	samples, _, _ := st.ListSamples(ctx, sess.ID, "", "", 10, 0)
	id := samples[0].ID
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
		DurationMs: ptrInt64(9000), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	start, end := int64(100), int64(900)
	d, err := st.UpdateSample(ctx, id, store.SampleUpdate{ExpectedVersion: 1, StartMs: &start, EndMs: &end})
	if err != nil {
		t.Fatal(err)
	}
	if d.Version != 2 {
		t.Fatalf("bad update: %+v", d)
	}
	// Trim invalidates approval; approve as a separate step.
	state := "reviewed"
	d, err = st.UpdateSample(ctx, id, store.SampleUpdate{ExpectedVersion: d.Version, State: &state})
	if err != nil {
		t.Fatal(err)
	}
	if d.State != "reviewed" {
		t.Fatalf("approve: %+v", d)
	}
	if _, err := st.UpdateSample(ctx, id, store.SampleUpdate{ExpectedVersion: 1}); err != store.ErrVersionConflict {
		t.Fatalf("want version conflict, got %v", err)
	}
	versions, _ := st.SampleVersions(ctx, id)
	if len(versions) != 3 {
		t.Fatalf("expected 3 versions (edit+approve), got %d", len(versions))
	}
}

func TestExportExcludesRevokedConsent(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	label, rep := 1, 1
	media := int64(1000)
	ev := store.Event{SessionID: sess.ID, Seq: 1, ClientEventID: "c1", Type: "next", LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1}
	st.AppendEvent(ctx, ev)
	samples, _, _ := st.ListSamples(ctx, sess.ID, "", "", 10, 0)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
		DurationMs: ptrInt64(9000), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	start, end := int64(0), int64(1000)
	d, err := st.UpdateSample(ctx, samples[0].ID, store.SampleUpdate{ExpectedVersion: 1, StartMs: &start, EndMs: &end})
	if err != nil {
		t.Fatal(err)
	}
	state := "reviewed"
	if _, err := st.UpdateSample(ctx, samples[0].ID, store.SampleUpdate{ExpectedVersion: d.Version, State: &state}); err != nil {
		t.Fatal(err)
	}
	rows, excluded, err := st.ExportCandidates(ctx, store.ExportFilters{})
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected eligible row, rows=%d err=%v", len(rows), err)
	}
	consents, _ := st.ListConsents(ctx, sess.ParticipantID)
	if _, err := st.RevokeConsent(ctx, consents[0].ID, "withdrawn"); err != nil {
		t.Fatal(err)
	}
	rows, excluded, _ = st.ExportCandidates(ctx, store.ExportFilters{})
	if len(rows) != 0 || len(excluded) != 1 {
		t.Fatalf("revoked consent must exclude: rows=%d excluded=%d", len(rows), len(excluded))
	}
}

func TestPresentationAndRepetitionEventsValidateLabels(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	label := 1
	shown := store.Event{SessionID: sess.ID, Seq: 1, ClientEventID: "l1", Type: "label_shown", LabelOrdinal: &label, ClientWallMs: 1}
	if _, _, err := st.AppendEvent(ctx, shown); err != nil {
		t.Fatalf("label_shown should be accepted: %v", err)
	}
	bad := store.Event{SessionID: sess.ID, Seq: 2, ClientEventID: "l2", Type: "label_dismissed", ClientWallMs: 1}
	if _, _, err := st.AppendEvent(ctx, bad); err != store.ErrBadEvent {
		t.Fatalf("label_dismissed without ordinal must be rejected, got %v", err)
	}
	repDone := store.Event{SessionID: sess.ID, Seq: 2, ClientEventID: "r1", Type: "repetition_done", LabelOrdinal: &label, ClientWallMs: 1}
	if _, _, err := st.AppendEvent(ctx, repDone); err != nil {
		t.Fatalf("repetition_done accepted: %v", err)
	}
	samples, total, _ := st.ListSamples(ctx, sess.ID, "", "", 10, 0)
	if total != 0 {
		t.Fatalf("presentation events must not create samples: %+v", samples)
	}
}

func TestCreateSessionHonorsSelectedOrdinals(t *testing.T) {
	dir := t.TempDir()
	st, _ := store.Open(filepath.Join(dir, "nsl.db"))
	defer st.Close()
	ctx := context.Background()
	st.EnsureDefaultVolume(ctx, dir)
	p, _ := st.CreateParticipant(ctx, "P-SEL", "")
	st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true, ScopeRetention: true})
	imp, _ := st.SaveVocabularyImport(ctx, "v.csv", "s", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क"},
		{Ordinal: 2, SignID: "S2", LabelNe: "ख"},
	})
	d, _, err := st.CreateSession(ctx, store.SessionCreateInput{
		ParticipantID: p.ID, VocabularyImportID: imp.ID, TargetRepetitions: 2, SelectedOrdinals: []int{2},
	})
	if err != nil {
		t.Fatal(err)
	}
	labels, _ := st.SessionLabels(ctx, d.ID)
	if len(labels) != 1 || labels[0].SignID != "S2" {
		t.Fatalf("subset snapshot wrong: %+v", labels)
	}
}

func TestDefaultSettingsUseTwoRepetitions(t *testing.T) {
	dir := t.TempDir()
	st, _ := store.Open(filepath.Join(dir, "nsl.db"))
	defer st.Close()
	settings, _ := st.GetSettings(context.Background())
	if settings.TargetRepetitions != 2 {
		t.Fatalf("default repetitions = %d, want 2", settings.TargetRepetitions)
	}
}

func TestListSessionsCarriesMediaDuration(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{SessionID: sess.ID, Kind: "source", RelPath: "sessions/x/source/source.webm", Format: "webm", DurationMs: ptrInt64(66023)}); err != nil {
		t.Fatal(err)
	}
	list, err := st.ListSessions(ctx, "", 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].DurationMs == nil || *list[0].DurationMs != 66023 {
		t.Fatalf("list must expose media duration, got %+v", list)
	}
}

func TestErrorEventsDoNotCreateSamples(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	label, rep := 1, 1
	// Volunteer rejection marker: must not create a positive sample.
	ev := store.Event{SessionID: sess.ID, Seq: 1, ClientEventID: "r1", Type: "error", LabelOrdinal: &label, RepetitionIndex: &rep, ClientWallMs: 1}
	if _, _, err := st.AppendEvent(ctx, ev); err != nil {
		t.Fatal(err)
	}
	_, total, _ := st.ListSamples(ctx, sess.ID, "", "", 10, 0)
	if total != 0 {
		t.Fatalf("rejected attempt created %d samples", total)
	}
}

func ptrInt64(v int64) *int64 { return &v }

func TestRepairUsesRejectedAttemptAsBoundary(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	mk := func(seq int, typ string, label, rep int, media int64) {
		l, r, m := label, rep, media
		ev := store.Event{SessionID: sess.ID, Seq: seq, ClientEventID: fmt.Sprintf("e%d", seq), Type: typ, ClientWallMs: 1}
		if label > 0 {
			ev.LabelOrdinal = &l
			ev.ClientMediaMs = &m
		}
		if rep > 0 {
			ev.RepetitionIndex = &r
		}
		if _, _, err := st.AppendEvent(ctx, ev); err != nil {
			t.Fatal(err)
		}
	}
	mk(1, "label_dismissed", 1, 0, 2000)
	mk(2, "error", 1, 1, 6000) // volunteer rejected an attempt; no sample yet
	mk(3, "next", 1, 1, 9000)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
		DurationMs: ptrInt64(9000), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RepairBoundaries(ctx, sess.ID); err != nil {
		t.Fatal(err)
	}
	samples, _, _ := st.ListSamples(ctx, sess.ID, "", "", 10, 0)
	for _, s := range samples {
		if s.RepetitionIndex == 1 && s.StartMs != nil && *s.StartMs < 6000 {
			t.Fatalf("accepted interval must start at the rejection boundary, got %d", *s.StartMs)
		}
	}
}
