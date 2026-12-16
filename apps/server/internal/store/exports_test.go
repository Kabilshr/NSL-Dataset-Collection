package store_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"nslcollector/internal/store"
)

// approvedSample creates one reviewed sample in the fixture session.
func approvedSample(t *testing.T, st *store.Store, sessionID string) store.SampleDetail {
	t.Helper()
	ctx := context.Background()
	label, rep := 1, 1
	media := int64(1000)
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sessionID, Seq: 1, ClientEventID: "e1", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	samples, _, err := st.ListSamples(ctx, sessionID, "", "", 10, 0)
	if err != nil || len(samples) != 1 {
		t.Fatalf("samples = %d err=%v", len(samples), err)
	}
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sessionID, Kind: "source", RelPath: "sessions/" + sessionID + "/source/source.webm",
		DurationMs: ptrInt64(9000), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	start, end := int64(100), int64(900)
	d, err := st.UpdateSample(ctx, samples[0].ID, store.SampleUpdate{ExpectedVersion: 1, StartMs: &start, EndMs: &end})
	if err != nil {
		t.Fatal(err)
	}
	state := "reviewed"
	d, err = st.UpdateSample(ctx, samples[0].ID, store.SampleUpdate{ExpectedVersion: d.Version, State: &state})
	if err != nil {
		t.Fatal(err)
	}
	return d
}

// Publication re-reads the annotation inside the publishing transaction. A
// sample edited while an export was building must never be published as if the
// export still described it.
func TestPublishExportRejectsChangedAnnotation(t *testing.T) {
	ctx := context.Background()
	st, sess := fixture(t)
	sample := approvedSample(t, st, sess.ID)

	exp, err := st.CreateExport(ctx, "publish ok", "", store.ExportFilters{})
	if err != nil {
		t.Fatal(err)
	}
	manifest := store.Manifest{
		DatasetID: exp.ID, FormatVersion: "manifest-v3",
		Clips: []store.ManifestClip{{SampleID: sample.ID, AnnotationVersion: sample.Version}},
	}
	published := 0
	if err := st.PublishExport(ctx, exp.ID, "exports/ok", "sha-ok", manifest, func() error {
		published++
		return nil
	}); err != nil {
		t.Fatalf("publish current annotation: %v", err)
	}
	if published != 1 {
		t.Fatalf("publishFiles called %d times, want 1", published)
	}
	got, err := st.GetExport(ctx, exp.ID)
	if err != nil || got.State != "succeeded" || got.ManifestSHA256 != "sha-ok" {
		t.Fatalf("export not published: %+v err=%v", got, err)
	}

	// Edit the annotation without reprocessing, then try to publish the stale
	// manifest snapshot.
	exp2, err := st.CreateExport(ctx, "publish stale", "", store.ExportFilters{})
	if err != nil {
		t.Fatal(err)
	}
	note := "edited while exporting"
	if _, err := st.UpdateSample(ctx, sample.ID, store.SampleUpdate{ExpectedVersion: sample.Version, Note: &note}); err != nil {
		t.Fatal(err)
	}
	stale := store.Manifest{
		DatasetID: exp2.ID, FormatVersion: "manifest-v3",
		Clips: []store.ManifestClip{{SampleID: sample.ID, AnnotationVersion: sample.Version}},
	}
	published = 0
	err = st.PublishExport(ctx, exp2.ID, "exports/stale", "sha-stale", stale, func() error {
		published++
		return nil
	})
	if err == nil || !strings.Contains(err.Error(), "changed while exporting") {
		t.Fatalf("stale publish err = %v, want changed while exporting", err)
	}
	if published != 0 {
		t.Fatal("stale publication renamed files")
	}
	if got, _ := st.GetExport(ctx, exp2.ID); got.State == "succeeded" {
		t.Fatalf("stale export marked succeeded: %+v", got)
	}

	// A rename failure must not mark the export succeeded either.
	exp3, err := st.CreateExport(ctx, "publish failure", "", store.ExportFilters{})
	if err != nil {
		t.Fatal(err)
	}
	latest, err := st.GetSample(ctx, sample.ID)
	if err != nil {
		t.Fatal(err)
	}
	current := store.Manifest{
		DatasetID: exp3.ID, FormatVersion: "manifest-v3",
		Clips: []store.ManifestClip{{SampleID: sample.ID, AnnotationVersion: latest.Version}},
	}
	if err := st.PublishExport(ctx, exp3.ID, "exports/fail", "sha-fail", current, func() error {
		return errors.New("rename blocked")
	}); err == nil {
		t.Fatal("publish with failing rename should error")
	}
	if got, _ := st.GetExport(ctx, exp3.ID); got.State == "succeeded" {
		t.Fatalf("failed publish marked succeeded: %+v", got)
	}
}
