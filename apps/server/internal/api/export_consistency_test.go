package api

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/xuri/excelize/v2"
	"nslcollector/internal/store"
)

func TestExportRepresentationsDetectModification(t *testing.T) {
	dir := t.TempDir()
	m := store.Manifest{FormatVersion: "manifest-v3", Clips: []store.ManifestClip{{SampleID: "smp_synthetic", SignID: "S1", RepetitionIndex: 1, StartMs: 0, EndMs: 1000, RelPath: "clips/a.mp4", SHA256: "video", LandmarkPath: "landmarks/a.jsonl", LandmarkSHA256: "land"}}}
	header := "sample_id,participant_code,sign_id,label_ne,label_en,repetition,negative_class,start_ms,end_ms,relpath,sha256,landmark_relpath,landmark_sha256\n"
	row := "smp_synthetic,,S1,,,1,,0,1000,clips/a.mp4,video,landmarks/a.jsonl,land\n"
	if err := os.WriteFile(filepath.Join(dir, "manifest.csv"), []byte("\ufeff"+header+row), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "checksums.sha256"), []byte("video  clips/a.mp4\nland  landmarks/a.jsonl\n"), 0600); err != nil {
		t.Fatal(err)
	}
	f := excelize.NewFile()
	f.SetSheetName("Sheet1", "clips")
	for i, values := range [][]any{
		{"sample_id", "participant_code", "sign_id", "label_ne", "label_en", "repetition", "negative_class", "start_ms", "end_ms", "relpath", "sha256", "landmark_relpath", "landmark_sha256"},
		{"smp_synthetic", "", "S1", "", "", 1, "", 0, 1000, "clips/a.mp4", "video", "landmarks/a.jsonl", "land"},
	} {
		cell, _ := excelize.CoordinatesToCellName(1, i+1)
		if err := f.SetSheetRow("clips", cell, &values); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.SaveAs(filepath.Join(dir, "manifest.xlsx")); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()
	if issues := checkExportRepresentations(dir, m); len(issues) != 0 {
		t.Fatalf("unexpected issues: %v", issues)
	}
	if err := os.WriteFile(filepath.Join(dir, "checksums.sha256"), []byte("tampered\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if issues := checkExportRepresentations(dir, m); len(issues) != 1 {
		t.Fatalf("expected one inconsistency, got %v", issues)
	}
}
