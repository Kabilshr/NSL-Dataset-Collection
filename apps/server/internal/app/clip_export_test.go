package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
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

// Export filenames are exactly the persisted allocated basename for videos and
// landmarks in every format: PARTICIPANT_LABEL.mp4 / (1).mp4 etc. No repetition,
// annotation version, sample id or vocabulary id is appended, and names stay
// unique and sanitized across distinct samples. Manifests match copied bytes.
func TestBuildExportUsesAllocatedBasenamesForAllFormats(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, err := st.EnsureDefaultVolume(ctx, dir); err != nil {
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
		{Ordinal: 1, SignID: "S/1", LabelNe: "नमस्ते", LabelEn: "Hello/World"},
	})
	if err != nil {
		t.Fatal(err)
	}
	a := &App{Store: st, Tools: media.Locate("", ""), DataDir: dir, Bus: events.NewBus(),
		Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	type sessionFixture struct {
		id       string
		sampleID string
		body     []byte
		alloc    store.ClipNameAllocation
	}
	var fixtures []sessionFixture
	for i := 0; i < 2; i++ {
		sess, _, err := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p.ID, VocabularyImportID: imp.ID})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := st.StartSession(ctx, sess.ID); err != nil {
			t.Fatal(err)
		}
		sampleID := "smp_unique_" + string(rune('a'+i))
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
		wantToken := "NSL01_Hello_World"
		if i == 1 {
			wantToken = "NSL01_Hello_World(1)"
		}
		if alloc.Token != wantToken || alloc.FilenameSequence != i {
			t.Fatalf("allocation %d = %+v, want token %q sequence %d", i, alloc, wantToken, i)
		}
		rel := store.ClipAssetRelPath(sess.ID, sampleID, 1, alloc)
		if filepath.Base(filepath.FromSlash(rel)) != wantToken+".mp4" ||
			!strings.Contains(rel, "/v1/") || strings.Contains(rel, "-v") {
			t.Fatalf("internal clip path violates per-version basename contract: %q", rel)
		}
		body := []byte("synthetic clip " + sampleID)
		volRoot, err := st.SessionVolumeRoot(ctx, sess.ID)
		if err != nil {
			t.Fatal(err)
		}
		writeFile(t, filepath.Join(volRoot, filepath.FromSlash(rel)), body)
		version := 1
		dur := int64(1000)
		if err := st.InsertAsset(ctx, store.MediaAsset{
			SessionID: sess.ID, SampleID: sampleID, Kind: "clip", RelPath: rel,
			Bytes: int64(len(body)), SHA256: sha(body), DurationMs: &dur, Format: "mp4",
			SampleVersion: &version, AllocationID: alloc.ID,
		}); err != nil {
			t.Fatal(err)
		}
		// Generate the landmark slice through the real extraction path rather
		// than fabricating an incompatible internal path.
		features := []byte("{\"tMs\":0,\"hands\":{\"left\":[],\"right\":[]}}\n")
		featuresRel := "sessions/" + sess.ID + "/features/features-v1.jsonl"
		writeFile(t, filepath.Join(volRoot, filepath.FromSlash(featuresRel)), features)
		if err := st.InsertAsset(ctx, store.MediaAsset{
			SessionID: sess.ID, Kind: "features", RelPath: featuresRel,
			Bytes: int64(len(features)), SHA256: sha(features), Format: "jsonl",
			Model: "test-model", ModelVersion: "test-v1",
		}); err != nil {
			t.Fatal(err)
		}
		if err := a.handleJob(ctx, store.Job{
			ID: "job_landmarks_" + sampleID, Kind: "extract_sample_landmarks",
			PayloadJSON: fmt.Sprintf(`{"sampleId":%q,"version":1}`, sampleID),
		}); err != nil {
			t.Fatalf("extract landmarks %s: %v", sampleID, err)
		}
		land, err := st.CurrentSampleAsset(ctx, sess.ID, sampleID, "landmarks", version)
		if err != nil {
			t.Fatalf("extracted landmarks %s: %v", sampleID, err)
		}
		wantLandRel := "sessions/" + sess.ID + "/landmarks/" + sampleID + "/v1/" + wantToken + ".jsonl"
		if land.RelPath != wantLandRel || land.SampleVersion == nil || *land.SampleVersion != version ||
			land.AllocationID != alloc.ID {
			t.Fatalf("extracted landmark asset %s = %+v, want path %q allocation %s", sampleID, land, wantLandRel, alloc.ID)
		}
		fixtures = append(fixtures, sessionFixture{id: sess.ID, sampleID: sampleID, body: body, alloc: alloc})
	}
	if fixtures[0].alloc.ID == fixtures[1].alloc.ID {
		t.Fatalf("distinct samples must get distinct allocations: %+v vs %+v", fixtures[0].alloc, fixtures[1].alloc)
	}
	exp, err := st.CreateExport(ctx, "Human Names", "", store.ExportFilters{Format: "both"})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.buildExport(ctx, store.Job{
		ID: "job_names", Kind: "build_export",
		PayloadJSON: `{"exportId":"` + exp.ID + `"}`,
	}); err != nil {
		t.Fatal(err)
	}
	done, err := st.GetExport(ctx, exp.ID)
	if err != nil || done.State != "succeeded" || done.SampleCount != 2 {
		t.Fatalf("export = %+v err=%v", done, err)
	}
	volRoot, err := st.VolumeRoot(ctx, done.VolumeID)
	if err != nil {
		t.Fatal(err)
	}
	expDir := filepath.Join(volRoot, filepath.FromSlash(done.RelPath))
	rawManifest, err := os.ReadFile(filepath.Join(expDir, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(rawManifest)
	if hex.EncodeToString(sum[:]) != done.ManifestSHA256 {
		t.Fatalf("manifest hash mismatch")
	}
	var manifest store.Manifest
	if err := json.Unmarshal(rawManifest, &manifest); err != nil {
		t.Fatal(err)
	}
	if len(manifest.Clips) != 2 {
		t.Fatalf("manifest clips = %d", len(manifest.Clips))
	}
	wantBySample := map[string]string{}
	for _, f := range fixtures {
		wantBySample[f.sampleID] = f.alloc.Token
	}
	seen := map[string]bool{}
	for _, clip := range manifest.Clips {
		wantBase := wantBySample[clip.SampleID]
		wantClip := "clips/" + wantBase + ".mp4"
		wantLand := "landmarks/" + wantBase + ".jsonl"
		if clip.RelPath != wantClip || clip.LandmarkPath != wantLand {
			t.Fatalf("export paths = %q %q, want exactly %q %q", clip.RelPath, clip.LandmarkPath, wantClip, wantLand)
		}
		for _, forbidden := range []string{"_r", "-v", clip.SampleID, "S_1"} {
			if strings.Contains(clip.RelPath, forbidden) || strings.Contains(clip.LandmarkPath, forbidden) {
				t.Fatalf("export path contains forbidden fragment %q: %q %q", forbidden, clip.RelPath, clip.LandmarkPath)
			}
		}
		if seen[clip.RelPath] || seen[clip.LandmarkPath] {
			t.Fatalf("duplicate export path for %s", clip.SampleID)
		}
		seen[clip.RelPath] = true
		seen[clip.LandmarkPath] = true
		got, err := os.ReadFile(filepath.Join(expDir, filepath.FromSlash(clip.RelPath)))
		if err != nil || strings.TrimPrefix(string(got), "synthetic clip ") != clip.SampleID || sha(got) != clip.SHA256 {
			t.Fatalf("exported clip %s bytes mismatch: %v", clip.RelPath, err)
		}
		gotLand, err := os.ReadFile(filepath.Join(expDir, filepath.FromSlash(clip.LandmarkPath)))
		if err != nil || sha(gotLand) != clip.LandmarkSHA256 || clip.LandmarkFrames != 1 {
			t.Fatalf("exported landmarks %s mismatch: %v", clip.LandmarkPath, err)
		}
	}
	if len(seen) != 4 {
		t.Fatalf("expected 2 unique clips + 2 unique landmarks, got %v", seen)
	}
	var allocRows int
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM clip_filename_allocations`).Scan(&allocRows); err != nil {
		t.Fatal(err)
	}
	if allocRows != 2 {
		t.Fatalf("allocation rows = %d, want 2 distinct-sample allocations", allocRows)
	}
}
