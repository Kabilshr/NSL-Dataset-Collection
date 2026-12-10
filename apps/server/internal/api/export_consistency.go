package api

import (
	"encoding/csv"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/xuri/excelize/v2"
	"nslcollector/internal/store"
)

// checkExportRepresentations compares the v3 derivative manifests with the
// authoritative, checksum-verified JSON. Legacy layouts are deliberately not
// inferred or rewritten.
func checkExportRepresentations(dir string, m store.Manifest) []string {
	if m.FormatVersion != "manifest-v3" {
		return nil
	}
	header := []string{"sample_id", "participant_code", "sign_id", "label_ne", "label_en", "repetition", "negative_class", "start_ms", "end_ms", "relpath", "sha256", "landmark_relpath", "landmark_sha256"}
	expected := [][]string{header}
	var checks strings.Builder
	for _, c := range m.Clips {
		expected = append(expected, []string{c.SampleID, c.ParticipantCode, c.SignID, c.LabelNe, c.LabelEn, fmt.Sprint(c.RepetitionIndex), c.NegativeClass, fmt.Sprint(c.StartMs), fmt.Sprint(c.EndMs), c.RelPath, c.SHA256, c.LandmarkPath, c.LandmarkSHA256})
		if c.RelPath != "" && c.SHA256 != "" {
			fmt.Fprintf(&checks, "%s  %s\n", c.SHA256, filepath.ToSlash(c.RelPath))
		}
		if c.LandmarkPath != "" && c.LandmarkSHA256 != "" {
			fmt.Fprintf(&checks, "%s  %s\n", c.LandmarkSHA256, filepath.ToSlash(c.LandmarkPath))
		}
	}
	issues := []string{}
	readFile := func(name string) ([]byte, error) {
		path, info, err := registeredFile(dir, name)
		if err != nil {
			return nil, err
		}
		if info.Size() > explorerExportManifestMax {
			return nil, fmt.Errorf("file exceeds size limit")
		}
		return os.ReadFile(path)
	}
	if data, err := readFile("checksums.sha256"); err != nil || string(data) != checks.String() {
		issues = append(issues, "checksums.sha256 missing or inconsistent with JSON manifest")
	}
	if data, err := readFile("manifest.csv"); err != nil {
		issues = append(issues, "manifest.csv missing or unreadable")
	} else {
		rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(string(data), "\ufeff"))).ReadAll()
		if err != nil || !sameManifestRows(rows, expected) {
			issues = append(issues, "manifest.csv inconsistent with JSON manifest")
		}
	}
	if data, err := readFile("manifest.xlsx"); err != nil {
		issues = append(issues, "manifest.xlsx missing or unreadable")
	} else if f, err := excelize.OpenReader(strings.NewReader(string(data))); err != nil {
		issues = append(issues, "manifest.xlsx unreadable")
	} else {
		rows, err := f.GetRows("clips")
		_ = f.Close()
		if err != nil || !sameManifestRows(rows, expected) {
			issues = append(issues, "manifest.xlsx inconsistent with JSON manifest")
		}
	}
	return issues
}

func sameManifestRows(actual, expected [][]string) bool {
	if len(actual) != len(expected) {
		return false
	}
	for i, want := range expected {
		if len(actual[i]) > len(want) {
			return false
		}
		for j, value := range want {
			if j < len(actual[i]) {
				if actual[i][j] != value {
					return false
				}
			} else if value != "" {
				return false
			}
		}
	}
	return true
}
