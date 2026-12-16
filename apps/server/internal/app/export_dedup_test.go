package app

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"testing"

	"nslcollector/internal/events"
	"nslcollector/internal/media"
	"nslcollector/internal/store"
)

// Duplicate source asset registrations must not duplicate a logical sample in
// the exported manifest or sample_count.
func TestBuildExportDeduplicatesDuplicateSourceAssetRows(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	vol, err := st.EnsureDefaultVolume(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.CreateParticipant(ctx, "NSL01", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true, ScopeRetention: true}); err != nil {
		t.Fatal(err)
	}
	imp, err := st.SaveVocabularyImport(ctx, "v.csv", "s", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क", LabelEn: "Ka"},
	})
	if err != nil {
		t.Fatal(err)
	}
	sess, _, err := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p.ID, VocabularyImportID: imp.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.StartSession(ctx, sess.ID); err != nil {
		t.Fatal(err)
	}
	label, rep := 1, 1
	mediaMs := int64(1000)
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sess.ID, Seq: 1, ClientEventID: "e1", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &mediaMs, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	samples, _, err := st.ListSamples(ctx, sess.ID, "", "", 10, 0)
	if err != nil || len(samples) != 1 {
		t.Fatalf("samples=%d err=%v", len(samples), err)
	}
	sourceDur := int64(1000)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
		Bytes: 10, SHA256: "source-initial", DurationMs: &sourceDur, Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	start, end := int64(100), int64(900)
	detail, err := st.UpdateSample(ctx, samples[0].ID, store.SampleUpdate{ExpectedVersion: 1, StartMs: &start, EndMs: &end})
	if err != nil {
		t.Fatal(err)
	}
	state := "reviewed"
	detail, err = st.UpdateSample(ctx, detail.ID, store.SampleUpdate{ExpectedVersion: detail.Version, State: &state})
	if err != nil {
		t.Fatal(err)
	}

	alloc, err := st.AllocateClipName(ctx, detail.ID)
	if err != nil {
		t.Fatal(err)
	}
	body := []byte("synthetic clip bytes")
	clipRel := store.ClipAssetRelPath(sess.ID, detail.ID, detail.Version, alloc)
	writeFile(t, filepath.Join(vol.RootPath, filepath.FromSlash(clipRel)), body)
	version := detail.Version
	dur := int64(800)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: detail.ID, Kind: "clip", RelPath: clipRel,
		Bytes: int64(len(body)), SHA256: sha(body), DurationMs: &dur, Format: "mp4",
		SampleVersion: &version, AllocationID: alloc.ID,
	}); err != nil {
		t.Fatal(err)
	}
	// Simulate duplicate source registrations left by a retried finalize.
	for i := 0; i < 2; i++ {
		if err := st.InsertAsset(ctx, store.MediaAsset{
			SessionID: sess.ID, Kind: "source",
			RelPath: "sessions/" + sess.ID + "/source/source.webm",
			Bytes:   10, SHA256: fmt.Sprintf("source-%d", i), DurationMs: &sourceDur, Format: "webm",
		}); err != nil {
			t.Fatal(err)
		}
	}

	exp, err := st.CreateExport(ctx, "Dedup", "", store.ExportFilters{Format: "videos"})
	if err != nil {
		t.Fatal(err)
	}
	a := &App{Store: st, Tools: media.Locate("", ""), DataDir: dir, Bus: events.NewBus(),
		Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	if err := a.buildExport(ctx, store.Job{
		ID: "job_dedup", Kind: "build_export",
		PayloadJSON: fmt.Sprintf(`{"exportId":%q}`, exp.ID),
	}); err != nil {
		t.Fatal(err)
	}
	done, err := st.GetExport(ctx, exp.ID)
	if err != nil || done.State != "succeeded" || done.SampleCount != 1 {
		t.Fatalf("export = %+v err=%v, want succeeded with 1 sample", done, err)
	}
	raw, err := os.ReadFile(filepath.Join(vol.RootPath, filepath.FromSlash(done.RelPath), "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var manifest store.Manifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	if len(manifest.Clips) != 1 || manifest.Clips[0].SampleID != detail.ID {
		t.Fatalf("manifest clips = %+v, want exactly one entry for %s", manifest.Clips, detail.ID)
	}
	entries, err := os.ReadDir(filepath.Join(vol.RootPath, filepath.FromSlash(done.RelPath), "clips"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Fatalf("exported clip files = %d, want 1", len(entries))
	}
}

func TestExportRowsGuardRejectsDuplicateSampleAndSameIDDestinationCollision(t *testing.T) {
	g := newExportRowsGuard()
	if err := g.claimSample("smp_1"); err != nil {
		t.Fatalf("first claim failed: %v", err)
	}
	if err := g.claimSample("smp_1"); err == nil {
		t.Fatal("duplicate sample row must be rejected")
	}
	if err := g.claimClipDestination("clips/NSL01_Ka.mp4", "smp_1"); err != nil {
		t.Fatalf("first clip destination claim failed: %v", err)
	}
	if err := g.claimClipDestination("clips/NSL01_Ka.mp4", "smp_1"); err == nil {
		t.Fatal("same-sample clip destination collision must be rejected, not treated as harmless")
	}
	if err := g.claimLandmarkDestination("landmarks/NSL01_Ka.jsonl", "smp_1"); err != nil {
		t.Fatalf("first landmark destination claim failed: %v", err)
	}
	if err := g.claimLandmarkDestination("landmarks/NSL01_Ka.jsonl", "smp_1"); err == nil {
		t.Fatal("same-sample landmark destination collision must be rejected, not treated as harmless")
	}
}
