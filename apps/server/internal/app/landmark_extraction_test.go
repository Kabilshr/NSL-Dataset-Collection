package app

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nslcollector/internal/events"
	"nslcollector/internal/media"
	"nslcollector/internal/store"
)

// Generated landmark extraction must write the allocated basename inside
// per-sample/per-version directories, record allocation/version metadata, and
// retain previous registrations/files so history and exports stay associated.
func TestLandmarkExtractionUsesAllocatedPathRetainsHistoryAndExportsCurrent(t *testing.T) {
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
	sampleID := "smp_landmark_history"
	now := store.NowMs()
	if _, err := st.DB().ExecContext(ctx, `
		INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms,
		  start_source, end_source, attempt_start_ms, attempt_end_ms, version, created_at_ms, updated_at_ms)
		VALUES(?,?,1,1,'reviewed',0,1000,'manual','manual',0,1000,1,?,?)`,
		sampleID, sess.ID, now, now); err != nil {
		t.Fatal(err)
	}
	sourceDur := int64(5000)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
		DurationMs: &sourceDur, Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	alloc, err := st.AllocateClipName(ctx, sampleID)
	if err != nil {
		t.Fatal(err)
	}
	if alloc.Token != "NSL01_Ka" {
		t.Fatalf("allocation = %+v", alloc)
	}

	// Features file spanning both v1 [0,1000) and v2 [100,900) intervals.
	var features strings.Builder
	for _, tms := range []int{0, 500, 1000} {
		features.WriteString(fmt.Sprintf(`{"tMs":%d,"hands":{"left":[],"right":[]}}`+"\n", tms))
	}
	featuresRel := "sessions/" + sess.ID + "/features/features-v1.jsonl"
	writeFile(t, filepath.Join(vol.RootPath, filepath.FromSlash(featuresRel)), []byte(features.String()))
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "features", RelPath: featuresRel,
		Bytes: int64(features.Len()), SHA256: sha([]byte(features.String())), Format: "jsonl",
		Model: "test-model", ModelVersion: "test-v1",
	}); err != nil {
		t.Fatal(err)
	}

	// Register the v1 clip so the format-both export can include the sample.
	clip1Body := []byte("synthetic clip v1")
	clip1Rel := store.ClipAssetRelPath(sess.ID, sampleID, 1, alloc)
	writeFile(t, filepath.Join(vol.RootPath, filepath.FromSlash(clip1Rel)), clip1Body)
	v1 := 1
	dur1 := int64(1000)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: sampleID, Kind: "clip", RelPath: clip1Rel,
		Bytes: int64(len(clip1Body)), SHA256: sha(clip1Body), DurationMs: &dur1, Format: "mp4",
		SampleVersion: &v1, AllocationID: alloc.ID,
	}); err != nil {
		t.Fatal(err)
	}

	a := &App{Store: st, Tools: media.Locate("", ""), DataDir: dir, Bus: events.NewBus(),
		Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	if err := a.handleJob(ctx, store.Job{
		ID: "job_lm_v1", Kind: "extract_sample_landmarks",
		PayloadJSON: fmt.Sprintf(`{"sampleId":%q,"version":1}`, sampleID),
	}); err != nil {
		t.Fatal(err)
	}

	wantV1Rel := filepath.ToSlash(filepath.Join("sessions", sess.ID, "landmarks", sampleID, "v1", "NSL01_Ka.jsonl"))
	if got := store.LandmarkAssetRelPath(sess.ID, sampleID, 1, alloc); got != wantV1Rel {
		t.Fatalf("LandmarkAssetRelPath = %q, want %q", got, wantV1Rel)
	}
	land1, err := st.CurrentSampleAsset(ctx, sess.ID, sampleID, "landmarks", 1)
	if err != nil {
		t.Fatalf("v1 landmark asset: %v", err)
	}
	if land1.RelPath != wantV1Rel || land1.SampleVersion == nil || *land1.SampleVersion != 1 ||
		land1.AllocationID != alloc.ID {
		t.Fatalf("v1 landmark metadata = %+v", land1)
	}
	v1Bytes, err := os.ReadFile(filepath.Join(vol.RootPath, filepath.FromSlash(land1.RelPath)))
	if err != nil {
		t.Fatal(err)
	}
	if sha(v1Bytes) != land1.SHA256 || len(strings.Split(strings.TrimSpace(string(v1Bytes)), "\n")) != 2 {
		t.Fatalf("v1 landmark bytes/hash mismatch: sha=%s len=%d", land1.SHA256, len(v1Bytes))
	}

	// Advance to annotation version 2 with a narrower interval.
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET version=2, start_ms=100, end_ms=900, updated_at_ms=? WHERE id=?`,
		store.NowMs(), sampleID); err != nil {
		t.Fatal(err)
	}
	clip2Body := []byte("synthetic clip v2")
	clip2Rel := store.ClipAssetRelPath(sess.ID, sampleID, 2, alloc)
	writeFile(t, filepath.Join(vol.RootPath, filepath.FromSlash(clip2Rel)), clip2Body)
	v2 := 2
	dur2 := int64(800)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: sampleID, Kind: "clip", RelPath: clip2Rel,
		Bytes: int64(len(clip2Body)), SHA256: sha(clip2Body), DurationMs: &dur2, Format: "mp4",
		SampleVersion: &v2, AllocationID: alloc.ID,
	}); err != nil {
		t.Fatal(err)
	}
	if err := a.handleJob(ctx, store.Job{
		ID: "job_lm_v2", Kind: "extract_sample_landmarks",
		PayloadJSON: fmt.Sprintf(`{"sampleId":%q,"version":2}`, sampleID),
	}); err != nil {
		t.Fatal(err)
	}

	wantV2Rel := filepath.ToSlash(filepath.Join("sessions", sess.ID, "landmarks", sampleID, "v2", "NSL01_Ka.jsonl"))
	land2, err := st.CurrentSampleAsset(ctx, sess.ID, sampleID, "landmarks", 2)
	if err != nil {
		t.Fatalf("v2 landmark asset: %v", err)
	}
	if land2.RelPath != wantV2Rel || land2.SampleVersion == nil || *land2.SampleVersion != 2 ||
		land2.AllocationID != alloc.ID {
		t.Fatalf("v2 landmark metadata = %+v", land2)
	}
	v2Bytes, err := os.ReadFile(filepath.Join(vol.RootPath, filepath.FromSlash(land2.RelPath)))
	if err != nil {
		t.Fatal(err)
	}
	if sha(v2Bytes) != land2.SHA256 || sha(v2Bytes) == sha(v1Bytes) {
		t.Fatalf("v2 landmark bytes/hash mismatch")
	}
	// History: prior file and registration remain readable.
	stillV1, err := st.CurrentSampleAsset(ctx, sess.ID, sampleID, "landmarks", 1)
	if err != nil || stillV1.RelPath != land1.RelPath || stillV1.SHA256 != land1.SHA256 {
		t.Fatalf("v1 landmark registration lost: %+v err=%v", stillV1, err)
	}
	preserved, err := os.ReadFile(filepath.Join(vol.RootPath, filepath.FromSlash(wantV1Rel)))
	if err != nil || sha(preserved) != land1.SHA256 {
		t.Fatalf("v1 landmark file changed/removed: %v", err)
	}
	var landRows int
	if err := st.DB().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM media_assets WHERE sample_id=? AND kind='landmarks'`, sampleID).Scan(&landRows); err != nil {
		t.Fatal(err)
	}
	if landRows != 2 {
		t.Fatalf("retained landmark registrations = %d, want 2", landRows)
	}

	exp, err := st.CreateExport(ctx, "Landmark History", "", store.ExportFilters{
		Format: "both", SessionIDs: []string{sess.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.buildExport(ctx, store.Job{
		ID: "job_land_export", Kind: "build_export",
		PayloadJSON: fmt.Sprintf(`{"exportId":%q}`, exp.ID),
	}); err != nil {
		t.Fatal(err)
	}
	done, err := st.GetExport(ctx, exp.ID)
	if err != nil || done.State != "succeeded" || done.SampleCount != 1 {
		t.Fatalf("export = %+v err=%v", done, err)
	}
	raw, err := os.ReadFile(filepath.Join(vol.RootPath, filepath.FromSlash(done.RelPath), "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var manifest store.Manifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	if len(manifest.Clips) != 1 {
		t.Fatalf("manifest clips = %d, want 1", len(manifest.Clips))
	}
	clip := manifest.Clips[0]
	if clip.SampleID != sampleID || clip.AnnotationVersion != 2 ||
		clip.RelPath != "clips/NSL01_Ka.mp4" ||
		clip.LandmarkPath != "landmarks/NSL01_Ka.jsonl" ||
		clip.LandmarkSHA256 != land2.SHA256 || clip.LandmarkFrames != 1 {
		t.Fatalf("manifest clip association = %+v", clip)
	}
	exportedLand, err := os.ReadFile(filepath.Join(vol.RootPath, filepath.FromSlash(done.RelPath), filepath.FromSlash(clip.LandmarkPath)))
	if err != nil || sha(exportedLand) != sha(v2Bytes) {
		t.Fatalf("exported landmarks are not current v2 bytes: %v", err)
	}
	exportedClip, err := os.ReadFile(filepath.Join(vol.RootPath, filepath.FromSlash(done.RelPath), filepath.FromSlash(clip.RelPath)))
	if err != nil || string(exportedClip) != string(clip2Body) {
		t.Fatalf("exported clip is not current v2 bytes: %v", err)
	}
}
