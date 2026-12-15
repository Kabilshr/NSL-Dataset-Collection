package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nslcollector/internal/store"
)

func readSample(t *testing.T, h *harness, id string) store.SampleDetail {
	t.Helper()
	return decode[store.SampleDetail](t, h.do("GET", "/api/v1/samples/"+id, nil, nil))
}

func readFileBytes(t *testing.T, path string) []byte {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return raw
}

// Human-readable clip filenames are stable across annotation revisions, change
// only when the effective label changes, preserve repetition separately, keep
// old physical assets/registrations readable, and export only current bytes.
func TestHumanClipNamesAcrossRevisionsCorrectionsAndExport(t *testing.T) {
	h := newHarness(t)
	video := makeColorWebM(t)
	imp := h.uploadVocabulary("sign_id,label_ne,label_en\nS1,क,Ka\nS2,ख,Kha\n")
	p := h.participant()
	sess := recordSession(t, h, p, imp.ID, video, 1, 2000)
	proposed := waitPositiveSample(t, h, sess.ID)
	approved := approveSample(t, h, proposed.ID, 1000, 2000)

	processResponse(t, h, sess.ID, map[string]any{"scope": "approved"})
	waitProcessed(t, h, sess.ID, 1)
	first := readSample(t, h, approved.ID)
	wantFirst := "NSL01_Ka.mp4"
	if first.ClipPath == "" || filepath.Base(filepath.FromSlash(first.ClipPath)) != wantFirst {
		t.Fatalf("first clip path = %q, want basename %q", first.ClipPath, wantFirst)
	}
	if !strings.HasPrefix(first.ClipPath, "sessions/"+sess.ID+"/clips/"+approved.ID+"/v"+itoaDetail(first.Version)+"/") {
		t.Fatalf("clip path is not in the sample/version internal directory: %q", first.ClipPath)
	}
	root, err := h.st.SessionVolumeRoot(context.Background(), sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	firstAbs := filepath.Join(root, filepath.FromSlash(first.ClipPath))
	firstBytes := readFileBytes(t, firstAbs)
	firstSHA := sha256Bytes(firstBytes)
	resp := h.do("GET", "/api/v1/samples/"+approved.ID+"/clip", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("current clip GET = %d", resp.StatusCode)
	}
	served, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if sha256Bytes(served) != firstSHA {
		t.Fatalf("clip endpoint does not serve current structured bytes")
	}

	// Annotation revision keeps the allocated vocabulary token; old file and row stay.
	revised := approveSample(t, h, approved.ID, 1100, 1900)
	if revised.Version <= approved.Version {
		t.Fatalf("revision did not bump version: %d -> %d", approved.Version, revised.Version)
	}
	between := readSample(t, h, approved.ID)
	if between.ClipPath != "" {
		t.Fatalf("edited sample exposed stale clip path %q", between.ClipPath)
	}
	if resp := h.do("GET", "/api/v1/samples/"+approved.ID+"/clip", nil, nil); resp.StatusCode != http.StatusConflict {
		t.Fatalf("stale clip GET = %d, want 409", resp.StatusCode)
	} else {
		resp.Body.Close()
	}
	if _, err := os.Stat(firstAbs); err != nil {
		t.Fatalf("old physical clip was removed: %v", err)
	}
	if got := readFileBytes(t, firstAbs); !bytes.Equal(got, firstBytes) {
		t.Fatal("old physical clip bytes changed")
	}
	var oldRows int
	if err := h.st.DB().QueryRowContext(context.Background(),
		`SELECT COUNT(*) FROM media_assets WHERE sample_id=? AND kind='clip' AND relpath=?`, approved.ID, first.ClipPath).
		Scan(&oldRows); err != nil || oldRows != 1 {
		t.Fatalf("old clip registration retained=%d err=%v", oldRows, err)
	}

	processResponse(t, h, sess.ID, map[string]any{"scope": "approved"})
	waitProcessed(t, h, sess.ID, 1)
	second := readSample(t, h, approved.ID)
	wantSecond := "NSL01_Ka.mp4"
	if filepath.Base(filepath.FromSlash(second.ClipPath)) != wantSecond || second.ClipPath == first.ClipPath {
		t.Fatalf("revised clip path = %q, want same basename %q in a new version directory", second.ClipPath, wantSecond)
	}
	if !strings.Contains(second.ClipPath, "/v"+itoaDetail(second.Version)+"/") {
		t.Fatalf("revised clip path lacks version directory: %q", second.ClipPath)
	}
	secondBytes := readFileBytes(t, filepath.Join(root, filepath.FromSlash(second.ClipPath)))
	secondSHA := sha256Bytes(secondBytes)
	if bytes.Equal(secondBytes, firstBytes) {
		t.Fatal("revision did not produce a new clip product")
	}

	// Corrected label allocates a new human-readable token and version.
	labelBody, _ := json.Marshal(map[string]any{"signId": "S2", "expectedVersion": second.Version})
	lresp := h.do("POST", "/api/v1/samples/"+approved.ID+"/label", bytes.NewReader(labelBody), map[string]string{"Content-Type": "application/json"})
	if lresp.StatusCode != http.StatusOK {
		t.Fatalf("correct label = %d: %s", lresp.StatusCode, readBody(lresp))
	}
	corrected := decode[store.SampleDetail](t, lresp)
	if corrected.CorrectedLabel != "S2" || corrected.State != "proposed" {
		t.Fatalf("correction result = %+v", corrected)
	}
	reapproved := patchSample(t, h, approved.ID, map[string]any{"expectedVersion": corrected.Version, "state": "reviewed"})
	processResponse(t, h, sess.ID, map[string]any{"scope": "approved"})
	waitProcessed(t, h, sess.ID, 1)
	third := readSample(t, h, approved.ID)
	wantThird := "NSL01_Kha.mp4"
	if filepath.Base(filepath.FromSlash(third.ClipPath)) != wantThird {
		t.Fatalf("corrected clip path = %q, want %q", third.ClipPath, wantThird)
	}
	if !strings.Contains(third.ClipPath, "/v"+itoaDetail(third.Version)+"/") {
		t.Fatalf("corrected clip path lacks version directory: %q", third.ClipPath)
	}
	if _, err := os.Stat(firstAbs); err != nil {
		t.Fatalf("old label physical clip was removed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(second.ClipPath))); err != nil {
		t.Fatalf("previous revision physical clip was removed: %v", err)
	}
	var oldLabelRows int
	if err := h.st.DB().QueryRowContext(context.Background(),
		`SELECT COUNT(*) FROM media_assets WHERE sample_id=? AND kind='clip' AND relpath IN (?,?)`,
		approved.ID, first.ClipPath, second.ClipPath).Scan(&oldLabelRows); err != nil || oldLabelRows != 2 {
		t.Fatalf("old label registrations retained=%d err=%v", oldLabelRows, err)
	}
	if third.Version != reapproved.Version {
		t.Fatalf("corrected clip version = %d, want %d", third.Version, reapproved.Version)
	}
	thirdBytes := readFileBytes(t, filepath.Join(root, filepath.FromSlash(third.ClipPath)))
	if len(thirdBytes) == 0 || sha256Bytes(thirdBytes) == "" || secondSHA == "" {
		t.Fatal("corrected clip was not produced")
	}

	out := runExport(t, h, map[string]any{
		"name": "Human names",
		"filters": map[string]any{
			"format": "videos", "sessionIds": []string{sess.ID},
			"includeStates": []string{"reviewed"},
		},
	})
	if out.Export.SampleCount != 1 || len(out.Manifest.Clips) != 1 {
		t.Fatalf("export did not include exactly current sample: %+v %+v", out.Export, out.Manifest)
	}
	clip := out.Manifest.Clips[0]
	if clip.SampleID != approved.ID || clip.AnnotationVersion != third.Version {
		t.Fatalf("export used non-current annotation: %+v", clip)
	}
	if clip.RelPath != "clips/NSL01_Kha.mp4" {
		t.Fatalf("export path = %q, want exact allocated basename clips/NSL01_Kha.mp4", clip.RelPath)
	}
	if strings.Contains(clip.RelPath, "S1") || strings.Contains(clip.RelPath, "Ka") ||
		strings.Contains(clip.RelPath, "-v") || strings.Contains(clip.RelPath, "_r") ||
		strings.Contains(clip.RelPath, approved.ID) {
		t.Fatalf("export path leaked old label/version/sample fragments: %q", clip.RelPath)
	}
	if clip.RepetitionIndex != 1 {
		t.Fatalf("repetition metadata changed in manifest: %+v", clip)
	}
	exportedBytes := readFileBytes(t, filepath.Join(out.Dir, filepath.FromSlash(clip.RelPath)))
	if sha256Bytes(exportedBytes) != clip.SHA256 || clip.SHA256 != sha256Bytes(thirdBytes) {
		t.Fatalf("exported bytes do not match current registered clip")
	}
}

// Legacy -vN clip rows with NULL sample_version remain readable for their
// matching annotation version but never satisfy a newer version.
func TestLegacyClipReadRemainsVersionGated(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
	id := insertSample(t, h, sess.ID, 1, 1, "reviewed", 0, 1000, "")
	root, err := h.st.SessionVolumeRoot(context.Background(), sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	legacyRel := "sessions/" + sess.ID + "/clips/" + id + "-v1.mp4"
	body := []byte("legacy-clip-bytes")
	legacyAbs := filepath.Join(root, filepath.FromSlash(legacyRel))
	if err := os.MkdirAll(filepath.Dir(legacyAbs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacyAbs, body, 0o644); err != nil {
		t.Fatal(err)
	}
	dur := int64(1000)
	if err := h.st.InsertAsset(context.Background(), store.MediaAsset{
		SessionID: sess.ID, SampleID: id, Kind: "clip", RelPath: legacyRel,
		Bytes: int64(len(body)), SHA256: sha256Bytes(body), DurationMs: &dur, Format: "mp4",
	}); err != nil {
		t.Fatal(err)
	}
	resp := h.do("GET", "/api/v1/samples/"+id+"/clip", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("legacy clip GET = %d: %s", resp.StatusCode, readBody(resp))
	}
	got, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !bytes.Equal(got, body) {
		t.Fatalf("legacy clip bytes mismatch")
	}
	if _, err := h.st.DB().ExecContext(context.Background(), `UPDATE samples SET version=2 WHERE id=?`, id); err != nil {
		t.Fatal(err)
	}
	resp = h.do("GET", "/api/v1/samples/"+id+"/clip", nil, nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("legacy v1 clip served for v2: %d", resp.StatusCode)
	}
	resp.Body.Close()
}

func itoaDetail(n int) string {
	if n == 0 {
		return "0"
	}
	var digits []byte
	for n > 0 {
		digits = append([]byte{byte('0' + n%10)}, digits...)
		n /= 10
	}
	return string(digits)
}
