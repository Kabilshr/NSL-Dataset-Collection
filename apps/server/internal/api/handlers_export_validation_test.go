package api

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nslcollector/internal/app"
	"nslcollector/internal/store"
)

// These tests exercise export validation with synthetic local files only. They
// never use participant data, FFmpeg or MediaPipe.

const validationExportID = "exp_validate1"
const validationExportRel = "exports/validation-set-1"

type validationFixture struct {
	t    *testing.T
	st   *store.Store
	root string
	dir  string
	srv  *httptest.Server
}

func newValidationFixture(t *testing.T) *validationFixture {
	t.Helper()
	dataDir := t.TempDir()
	st, err := store.Open(filepath.Join(dataDir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	vol, err := st.EnsureDefaultVolume(ctx, dataDir)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(vol.RootPath, filepath.FromSlash(validationExportRel))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO exports(id, name, volume_id, relpath, filters_json, state, sample_count, excluded_count, manifest_sha256, last_error, created_at_ms, completed_at_ms)
		 VALUES(?,?,?,?,'{}','succeeded',1,0,'','',1700000000000,1700000001000)`,
		validationExportID, "Synthetic validation set", vol.ID, validationExportRel); err != nil {
		t.Fatal(err)
	}
	s := &Server{
		App: &app.App{Store: st},
		Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/v1/exports/{exportId}/validate", s.handleValidateExport)
	ts := httptest.NewServer(mux)
	t.Cleanup(func() { ts.Close(); _ = st.Close() })
	return &validationFixture{t: t, st: st, root: vol.RootPath, dir: dir, srv: ts}
}

// writeFile writes a synthetic artifact and returns its SHA-256.
func (f *validationFixture) writeFile(rel, body string) string {
	f.t.Helper()
	full := filepath.Join(f.dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		f.t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
		f.t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(body))
	return hex.EncodeToString(sum[:])
}

// writeManifest writes manifest.json and registers its checksum unless register
// is false, which simulates an old export created before manifest hashes
// existed.
func (f *validationFixture) writeManifest(m store.Manifest, register bool) string {
	f.t.Helper()
	raw, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		f.t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.dir, "manifest.json"), raw, 0o644); err != nil {
		f.t.Fatal(err)
	}
	sum := sha256.Sum256(raw)
	sha := hex.EncodeToString(sum[:])
	registered := sha
	if !register {
		registered = ""
	}
	if _, err := f.st.DB().Exec(`UPDATE exports SET manifest_sha256=? WHERE id=?`, registered, validationExportID); err != nil {
		f.t.Fatal(err)
	}
	return sha
}

func (f *validationFixture) setRegisteredManifestSHA(sha string) {
	f.t.Helper()
	if _, err := f.st.DB().Exec(`UPDATE exports SET manifest_sha256=? WHERE id=?`, sha, validationExportID); err != nil {
		f.t.Fatal(err)
	}
}

type validationResult struct {
	Valid             bool   `json:"valid"`
	Checked           int    `json:"checked"`
	LandmarksChecked  int    `json:"landmarksChecked"`
	Clips             int    `json:"clips"`
	ManifestIntegrity string `json:"manifestIntegrity"`
	Issues            []struct {
		SampleID string `json:"sampleId"`
		Problem  string `json:"problem"`
	} `json:"issues"`
}

func TestValidateUnknownNegativeWithoutSignID(t *testing.T) {
	f := newValidationFixture(t)
	sum := f.writeFile("landmarks/negative.jsonl", "{\"tMs\":0}\n")
	f.writeManifest(store.Manifest{
		FormatVersion: "manifest-v2",
		Clips: []store.ManifestClip{{
			SampleID: "smp_negative", NegativeClass: "unknown",
			LandmarkPath: "landmarks/negative.jsonl", LandmarkSHA256: sum, LandmarkFrames: 1,
		}},
	}, true)
	status, result := f.validate()
	if status != http.StatusOK || !result.Valid {
		t.Fatalf("approved negative should validate without positive sign ID: status=%d result=%+v", status, result)
	}
}

func (f *validationFixture) validate() (int, validationResult) {
	f.t.Helper()
	resp, err := http.Post(f.srv.URL+"/api/v1/exports/"+validationExportID+"/validate", "application/json", nil)
	if err != nil {
		f.t.Fatal(err)
	}
	defer resp.Body.Close()
	var out validationResult
	if resp.StatusCode == http.StatusOK {
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			f.t.Fatal(err)
		}
	}
	return resp.StatusCode, out
}

func (f *validationFixture) problems(result validationResult) string {
	parts := []string{}
	for _, is := range result.Issues {
		parts = append(parts, is.Problem)
	}
	return strings.Join(parts, " | ")
}

func landmarkOnlyManifest(landPath, landSHA string, frames int) store.Manifest {
	return store.Manifest{
		DatasetID:     validationExportID,
		FormatVersion: "manifest-v2",
		CreatedAtMs:   1700000000000,
		Clips: []store.ManifestClip{{
			SampleID: "smp_validate1", ParticipantCode: "NSL01",
			ExpectedSignID: "S1", EffectiveSignID: "S1", SignID: "S1",
			LabelNe: "नमस्ते", StartMs: 0, EndMs: 1000, RepetitionIndex: 1,
			RelPath: "", SHA256: landSHA,
			LandmarkPath: landPath, LandmarkFrames: frames,
			ProcessingState: "ready",
		}},
	}
}

func TestValidateExportRejectsUnverifiableManifest(t *testing.T) {
	f := newValidationFixture(t)
	landSHA := f.writeFile("landmarks/sample.jsonl", "{\"tMs\":0}\n")
	f.writeManifest(landmarkOnlyManifest("landmarks/sample.jsonl", landSHA, 1), false)

	status, result := f.validate()
	if status != http.StatusOK {
		t.Fatalf("status=%d", status)
	}
	if result.Valid || !strings.Contains(f.problems(result), "manifest checksum is not registered") {
		t.Fatalf("unverified manifest accepted: %+v (%s)", result, f.problems(result))
	}
}

func TestValidateExportRejectsRegisteredManifestMismatch(t *testing.T) {
	f := newValidationFixture(t)
	landSHA := f.writeFile("landmarks/sample.jsonl", "{\"tMs\":0}\n")
	f.writeManifest(landmarkOnlyManifest("landmarks/sample.jsonl", landSHA, 1), true)
	f.setRegisteredManifestSHA("deadbeef")

	if status, _ := f.validate(); status != http.StatusConflict {
		t.Fatalf("status=%d want %d", status, http.StatusConflict)
	}
}

func TestValidateExportRejectsTraversalWithoutTouchingOutside(t *testing.T) {
	f := newValidationFixture(t)
	// Files exist one level above the registered export directory: the old
	// filepath.Join implementation could validate them as if they were exported.
	outsideDir := filepath.Dir(f.dir)
	if err := os.WriteFile(filepath.Join(outsideDir, "outside.mp4"), []byte("OUTSIDE-VIDEO"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideDir, "outside.jsonl"), []byte("{\"tMs\":0}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	videoSum := sha256.Sum256([]byte("OUTSIDE-VIDEO"))
	landSum := sha256.Sum256([]byte("{\"tMs\":0}\n"))
	m := store.Manifest{
		DatasetID: validationExportID, FormatVersion: "manifest-v2", CreatedAtMs: 1700000000000,
		Clips: []store.ManifestClip{{
			SampleID: "smp_validate1", ParticipantCode: "NSL01", EffectiveSignID: "S1", SignID: "S1",
			StartMs: 0, EndMs: 1000, RepetitionIndex: 1,
			RelPath: "../outside.mp4", SHA256: hex.EncodeToString(videoSum[:]),
			LandmarkPath: "../outside.jsonl", LandmarkFrames: 1,
			LandmarkSHA256: hex.EncodeToString(landSum[:]),
		}},
	}
	f.writeManifest(m, true)

	status, result := f.validate()
	if status != http.StatusOK {
		t.Fatalf("status=%d", status)
	}
	if result.Valid {
		t.Fatalf("traversal paths validated: %+v", result)
	}
	problems := f.problems(result)
	if !strings.Contains(problems, "outside export") {
		t.Fatalf("expected outside-export issues, got %s", problems)
	}
}

func TestValidateExportAcceptsLegacyLandmarkOnlyChecksum(t *testing.T) {
	f := newValidationFixture(t)
	landSHA := f.writeFile("landmarks/legacy.jsonl", "{\"tMs\":0}\n")
	// Legacy landmarks-only manifests stored the landmark hash in sha256 and
	// left relpath empty.
	f.writeManifest(landmarkOnlyManifest("landmarks/legacy.jsonl", landSHA, 1), true)

	status, result := f.validate()
	if status != http.StatusOK || !result.Valid {
		t.Fatalf("legacy landmark-only export rejected: status=%d %+v (%s)", status, result, f.problems(result))
	}
	if result.Checked != 0 || result.LandmarksChecked != 1 {
		t.Fatalf("counts: %+v", result)
	}
}

func TestValidateExportRequiresLandmarkChecksum(t *testing.T) {
	f := newValidationFixture(t)
	// A new-style landmarks-only entry with neither an independent landmark hash
	// nor the legacy sha256 fallback cannot be verified.
	f.writeFile("landmarks/unhashed.jsonl", "{\"tMs\":0}\n")
	m := landmarkOnlyManifest("landmarks/unhashed.jsonl", "", 1)
	f.writeManifest(m, true)

	status, result := f.validate()
	if status != http.StatusOK {
		t.Fatalf("status=%d", status)
	}
	if result.Valid || !strings.Contains(f.problems(result), "landmark checksum unavailable") {
		t.Fatalf("unhashed landmark accepted: %+v (%s)", result, f.problems(result))
	}
}

func TestValidateExportVerifiesIndependentLandmarkChecksum(t *testing.T) {
	f := newValidationFixture(t)
	body := "{\"tMs\":0}\n{\"tMs\":33}\n"
	landSHA := f.writeFile("landmarks/independent.jsonl", body)
	m := landmarkOnlyManifest("landmarks/independent.jsonl", "", 2)
	m.Clips[0].LandmarkSHA256 = landSHA
	f.writeManifest(m, true)

	status, result := f.validate()
	if status != http.StatusOK || !result.Valid {
		t.Fatalf("independent landmark checksum rejected: status=%d %+v (%s)", status, result, f.problems(result))
	}

	// A mismatch must fail even though the file and frame count are valid.
	m.Clips[0].LandmarkSHA256 = "deadbeef"
	f.writeManifest(m, true)
	status, result = f.validate()
	if status != http.StatusOK || result.Valid || !strings.Contains(f.problems(result), "landmark checksum mismatch") {
		t.Fatalf("landmark checksum mismatch accepted: status=%d %+v (%s)", status, result, f.problems(result))
	}
}

func TestValidateExportRejectsMissingLandmarkFile(t *testing.T) {
	f := newValidationFixture(t)
	m := landmarkOnlyManifest("landmarks/missing.jsonl", "deadbeef", 1)
	f.writeManifest(m, true)

	status, result := f.validate()
	if status != http.StatusOK || result.Valid {
		t.Fatalf("missing landmark accepted: status=%d %+v", status, result)
	}
	if !strings.Contains(f.problems(result), "landmark file missing") {
		t.Fatalf("problems: %s", f.problems(result))
	}
}
