package api_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nslcollector/internal/media"
	"nslcollector/internal/store"
)

// makeColorWebM builds a 3s synthetic source with one second each of red,
// green and blue. The distinct segments let the export test verify exact-cut
// content, not only duration.
func makeColorWebM(t *testing.T) []byte {
	t.Helper()
	tools := media.Locate("", "")
	if !tools.Available() {
		t.Skip("ffmpeg not available")
	}
	out := filepath.Join(t.TempDir(), "color.webm")
	cmd := exec.Command(tools.FFmpeg, "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "color=c=red:s=160x120:r=10:d=1",
		"-f", "lavfi", "-i", "color=c=lime:s=160x120:r=10:d=1",
		"-f", "lavfi", "-i", "color=c=blue:s=160x120:r=10:d=1",
		"-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]",
		"-c:v", "libvpx-vp9", "-b:v", "300k", "-an", out)
	if b, err := cmd.CombinedOutput(); err != nil {
		t.Skipf("no usable webm encoder: %v %s", err, b)
	}
	data, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// averageFrameRGB decodes one frame at atMs and returns channel means in 0..255.
func averageFrameRGB(t *testing.T, ffmpegPath, clip string, atMs int) (float64, float64, float64) {
	t.Helper()
	cmd := exec.Command(ffmpegPath, "-hide_banner", "-loglevel", "error",
		"-ss", fmt.Sprintf("%.3f", float64(atMs)/1000.0), "-i", clip,
		"-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-")
	out, err := cmd.Output()
	if err != nil || len(out) < 3 {
		t.Fatalf("decode frame at %dms: %v (%d bytes)", atMs, err, len(out))
	}
	var rs, gs, bs float64
	n := len(out) / 3
	for i := 0; i+2 < len(out); i += 3 {
		rs += float64(out[i])
		gs += float64(out[i+1])
		bs += float64(out[i+2])
	}
	return rs / float64(n), gs / float64(n), bs / float64(n)
}

func recordSession(t *testing.T, h *harness, p store.Participant, importID string, video []byte, labelOrdinal int, mediaMs int64) store.SessionDetail {
	t.Helper()
	body, _ := json.Marshal(map[string]any{
		"participantId": p.ID, "vocabularyImportId": importID, "targetRepetitions": 1,
	})
	resp := h.do("POST", "/api/v1/sessions", bytes.NewReader(body), map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != 201 {
		t.Fatalf("create session %d: %s", resp.StatusCode, readBody(resp))
	}
	detail := decode[store.SessionDetail](t, resp)
	started := decode[store.SessionDetail](t, h.do("POST", "/api/v1/sessions/"+detail.ID+"/start", nil, nil))

	url := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=1&sha256=%s&mediaMs=%d&wallMs=%d",
		detail.ID, sum(video), mediaMs, time.Now().UnixMilli())
	if r := h.do("POST", url, bytes.NewReader(video), map[string]string{
		"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/octet-stream",
	}); r.StatusCode != 201 {
		t.Fatalf("chunk %d: %s", r.StatusCode, readBody(r))
	}
	ev := map[string]any{"seq": 1, "clientEventId": "e1", "type": "next",
		"labelOrdinal": labelOrdinal, "repetitionIndex": 1, "mediaMs": mediaMs, "wallMs": time.Now().UnixMilli()}
	evb, _ := json.Marshal(ev)
	if r := h.do("POST", "/api/v1/sessions/"+detail.ID+"/events", bytes.NewReader(evb), map[string]string{
		"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/json",
	}); r.StatusCode != 201 {
		t.Fatalf("event %d: %s", r.StatusCode, readBody(r))
	}
	if r := h.do("POST", "/api/v1/sessions/"+detail.ID+"/finish", nil, nil); r.StatusCode != 202 {
		t.Fatalf("finish %d: %s", r.StatusCode, readBody(r))
	}

	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		sess := decode[store.SessionDetail](t, h.do("GET", "/api/v1/sessions/"+detail.ID, nil, nil))
		if sess.State == "completed" {
			return sess
		}
		if sess.State == "failed" {
			t.Fatalf("finalization failed: %+v", sess)
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatal("session did not complete")
	return store.SessionDetail{}
}

func waitPositiveSample(t *testing.T, h *harness, sessionID string) store.Sample {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		var page struct {
			Samples []store.Sample `json:"samples"`
		}
		page = decode[struct {
			Samples []store.Sample `json:"samples"`
		}](t, h.do("GET", "/api/v1/samples?sessionId="+sessionID+"&limit=500", nil, nil))
		pos := positiveSamples(page.Samples)
		if len(pos) == 1 && pos[0].State != "pending" {
			return pos[0]
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatal("no proposed positive sample")
	return store.Sample{}
}

func patchSample(t *testing.T, h *harness, id string, patch map[string]any) store.SampleDetail {
	t.Helper()
	body, _ := json.Marshal(patch)
	resp := h.do("PATCH", "/api/v1/samples/"+id, bytes.NewReader(body), map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != 200 {
		t.Fatalf("patch sample %d: %s", resp.StatusCode, readBody(resp))
	}
	return decode[store.SampleDetail](t, resp)
}

// approveSample trims to the exact requested interval and approves it as a
// separate revision, matching the editor contract.
func approveSample(t *testing.T, h *harness, id string, start, end int64) store.SampleDetail {
	t.Helper()
	cur := decode[store.SampleDetail](t, h.do("GET", "/api/v1/samples/"+id, nil, nil))
	patchSample(t, h, id, map[string]any{"expectedVersion": cur.Version, "startMs": start, "endMs": end})
	cur = decode[store.SampleDetail](t, h.do("GET", "/api/v1/samples/"+id, nil, nil))
	return patchSample(t, h, id, map[string]any{"expectedVersion": cur.Version, "state": "reviewed"})
}

func waitProcessed(t *testing.T, h *harness, sessionID string, wantReady int) {
	t.Helper()
	deadline := time.Now().Add(90 * time.Second)
	for time.Now().Before(deadline) {
		counts := summary(t, h, sessionID)
		if counts["failed"] > 0 || counts["outdated"] > 0 {
			t.Fatalf("processing failed: %+v", counts)
		}
		if counts["queued"] == 0 && counts["processing"] == 0 && counts["ready"] >= wantReady {
			return
		}
		time.Sleep(250 * time.Millisecond)
	}
	t.Fatalf("processing did not reach %d ready samples: %+v", wantReady, summary(t, h, sessionID))
}

func sha256Bytes(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func sourceBytes(t *testing.T, h *harness, sessionID string) ([]byte, store.MediaAsset) {
	t.Helper()
	asset, err := h.st.Asset(context.Background(), sessionID, "source", "")
	if err != nil {
		t.Fatalf("source asset: %v", err)
	}
	root, err := h.st.SessionVolumeRoot(context.Background(), sessionID)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(asset.RelPath)))
	if err != nil {
		t.Fatalf("read source: %v", err)
	}
	return raw, asset
}

type exportOutcome struct {
	Export   store.Export
	Manifest store.Manifest
	Dir      string
}

func runExport(t *testing.T, h *harness, body map[string]any) exportOutcome {
	t.Helper()
	raw, _ := json.Marshal(body)
	resp := h.do("POST", "/api/v1/exports", bytes.NewReader(raw), map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != 202 {
		t.Fatalf("create export %d: %s", resp.StatusCode, readBody(resp))
	}
	exp := decode[store.Export](t, resp)
	deadline := time.Now().Add(90 * time.Second)
	var done store.Export
	for time.Now().Before(deadline) {
		done = decode[store.Export](t, h.do("GET", "/api/v1/exports/"+exp.ID, nil, nil))
		if done.State == "succeeded" || done.State == "failed" {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if done.State != "succeeded" {
		t.Fatalf("export did not succeed: %+v", done)
	}
	mresp := h.do("GET", "/api/v1/exports/"+exp.ID+"/manifest", nil, nil)
	if mresp.StatusCode != 200 {
		t.Fatalf("manifest %d: %s", mresp.StatusCode, readBody(mresp))
	}
	var manifest store.Manifest
	manifestRaw, _ := io.ReadAll(mresp.Body)
	mresp.Body.Close()
	if err := json.Unmarshal(manifestRaw, &manifest); err != nil {
		t.Fatal(err)
	}
	root, err := h.st.VolumeRoot(context.Background(), done.VolumeID)
	if err != nil {
		t.Fatal(err)
	}
	return exportOutcome{Export: done, Manifest: manifest, Dir: filepath.Join(root, filepath.FromSlash(done.RelPath))}
}

// TestVideosExportOnSyntheticStorage exercises the exact user-MVP export:
// reviewed + current-version processed clips only, session filter, consent
// filter, negatives excluded, no landmarks/worker prerequisite, exact interval
// content and timing, and independently validated checksums. It also covers
// source immutability across processing and export.
func TestVideosExportOnSyntheticStorage(t *testing.T) {
	h := newHarness(t)
	video := makeColorWebM(t)
	tools := media.Locate("", "")
	imp := h.uploadVocabulary("sign_id,label_ne,label_en\nS1,क,Ka\nS2,ख,Kha\n")
	p1 := h.participant()

	// --- Session 1: eligible sample, unprocessed, rejected, negative, outdated.
	s1 := recordSession(t, h, p1, imp.ID, video, 1, 2000)
	sourceBefore, sourceAssetBefore := sourceBytes(t, h, s1.ID)
	proposed := waitPositiveSample(t, h, s1.ID)
	sampleA := approveSample(t, h, proposed.ID, 1000, 2000)

	// Sample E is approved at [500,900] and processed, then edited. Its clip is
	// version-keyed to v1 and must not satisfy the v3 annotation.
	sampleE := insertSample(t, h, s1.ID, 2, 1, "reviewed", 500, 900, "")

	processResponse(t, h, s1.ID, map[string]any{"scope": "approved"})
	waitProcessed(t, h, s1.ID, 2)

	// Approved but never processed -> excluded, never rendered.
	insertSample(t, h, s1.ID, 3, 1, "reviewed", 2000, 2400, "")
	// Reviewed negative -> excluded by includeNegatives=false.
	insertSample(t, h, s1.ID, 0, 900, "reviewed", 2400, 2600, "unknown")
	// Proposed -> not an export candidate at all.
	insertSample(t, h, s1.ID, 4, 1, "proposed", 2600, 2800, "")

	// Invalidate E's processed clip: trim + re-approve, do not reprocess.
	curE := decode[store.SampleDetail](t, h.do("GET", "/api/v1/samples/"+sampleE, nil, nil))
	patchSample(t, h, sampleE, map[string]any{"expectedVersion": curE.Version, "startMs": int64(550), "endMs": int64(900)})
	curE = decode[store.SampleDetail](t, h.do("GET", "/api/v1/samples/"+sampleE, nil, nil))
	patchSample(t, h, sampleE, map[string]any{"expectedVersion": curE.Version, "state": "reviewed"})
	curE = decode[store.SampleDetail](t, h.do("GET", "/api/v1/samples/"+sampleE, nil, nil))

	// --- Session 2: consent revoked after processing -> excluded.
	p2 := h.participant()
	s2 := recordSession(t, h, p2, imp.ID, video, 1, 2000)
	proposed2 := waitPositiveSample(t, h, s2.ID)
	approveSample(t, h, proposed2.ID, 1000, 2000)
	processResponse(t, h, s2.ID, map[string]any{"scope": "approved"})
	waitProcessed(t, h, s2.ID, 1)
	consents, _ := h.st.ListConsents(context.Background(), p2.ID)
	if _, err := h.st.RevokeConsent(context.Background(), consents[0].ID, "synthetic revocation"); err != nil {
		t.Fatal(err)
	}

	// --- Session 3: processed and eligible, but excluded by the session filter.
	p3 := h.participant()
	s3 := recordSession(t, h, p3, imp.ID, video, 1, 2000)
	proposed3 := waitPositiveSample(t, h, s3.ID)
	approveSample(t, h, proposed3.ID, 1000, 2000)
	processResponse(t, h, s3.ID, map[string]any{"scope": "approved"})
	waitProcessed(t, h, s3.ID, 1)

	out := runExport(t, h, map[string]any{
		"name": "MVP videos",
		"filters": map[string]any{
			"format":           "videos",
			"sessionIds":       []string{s1.ID, s2.ID},
			"includeStates":    []string{"reviewed"},
			"includeNegatives": false,
		},
	})

	if out.Export.SampleCount != 1 || out.Export.ExcludedCount != 4 {
		t.Fatalf("export counts = %d included / %d excluded: %+v",
			out.Export.SampleCount, out.Export.ExcludedCount, out.Manifest.Excluded)
	}
	if len(out.Manifest.Clips) != 1 {
		t.Fatalf("manifest clips = %d, want 1", len(out.Manifest.Clips))
	}
	clip := out.Manifest.Clips[0]
	if clip.SampleID != sampleA.ID {
		t.Fatalf("exported %s, want the processed approved sample %s", clip.SampleID, sampleA.ID)
	}
	if clip.ParticipantCode != p1.Code || clip.EffectiveSignID != "S1" || clip.SignID != "S1" ||
		clip.TrainingLabel != "S1" || clip.LabelNe != "क" || clip.LabelEn != "Ka" || clip.RepetitionIndex != 1 {
		t.Fatalf("sign identity not preserved: %+v", clip)
	}
	if clip.ProcessingState != "ready" {
		t.Fatalf("manifest processing state = %q, want ready", clip.ProcessingState)
	}
	if clip.StartMs != 1000 || clip.EndMs != 2000 {
		t.Fatalf("interval not exact: %d..%d", clip.StartMs, clip.EndMs)
	}
	if clip.AnnotationVersion != sampleA.Version {
		t.Fatalf("annotation version = %d, want %d", clip.AnnotationVersion, sampleA.Version)
	}
	if clip.LandmarkPath != "" || clip.LandmarkFrames != 0 || clip.LandmarkSHA256 != "" {
		t.Fatalf("videos export must not depend on landmarks: %+v", clip)
	}
	if want := "clips/" + safeTestName(p1.Code) + "_Ka.mp4"; clip.RelPath != want {
		t.Fatalf("clip path = %q, want allocated participant+label basename %q", clip.RelPath, want)
	}
	if strings.Contains(clip.RelPath, "S1") || strings.Contains(clip.RelPath, "-v") || strings.Contains(clip.RelPath, "_r") {
		t.Fatalf("clip path leaked internal sign/version/repetition fragment: %s", clip.RelPath)
	}
	if strings.Contains(clip.RelPath, s2.ID) || strings.Contains(clip.RelPath, s3.ID) {
		t.Fatalf("filtered session leaked into export: %s", clip.RelPath)
	}

	// Exclusions are actionable and identify the right samples.
	reasons := map[string]string{}
	for _, ex := range out.Manifest.Excluded {
		reasons[ex.SampleID] = ex.Reason
	}
	if got := reasons[sampleE]; !strings.Contains(got, "missing or outdated") {
		t.Fatalf("outdated clip not excluded by current version: %q", got)
	}
	if got := reasons[proposed2.ID]; !strings.Contains(got, "consent") {
		t.Fatalf("revoked consent not excluded: %q", got)
	}
	for _, id := range []string{"", proposed.ID, proposed3.ID} {
		if _, ok := reasons[id]; ok && id != "" {
			t.Fatalf("sample %s should not be an exclusion of this export", id)
		}
	}
	for _, entry := range out.Manifest.Excluded {
		if entry.SampleID == proposed3.ID {
			t.Fatalf("session filter leaked an out-of-scope sample: %+v", entry)
		}
		if strings.Contains(entry.Reason, "negative") && !strings.Contains(entry.Reason, "negative sample") {
			t.Fatalf("unexpected negative reason: %q", entry.Reason)
		}
	}

	// Files: exactly one clip, no landmarks, checksums reproducible.
	clipPath := filepath.Join(out.Dir, filepath.FromSlash(clip.RelPath))
	raw, err := os.ReadFile(clipPath)
	if err != nil || len(raw) == 0 {
		t.Fatalf("exported clip missing: %v", err)
	}
	if sha256Bytes(raw) != clip.SHA256 {
		t.Fatalf("exported clip checksum mismatch")
	}
	checks, err := os.ReadFile(filepath.Join(out.Dir, "checksums.sha256"))
	if err != nil || !bytes.Contains(checks, []byte(clip.SHA256+"  "+filepath.ToSlash(clip.RelPath))) {
		t.Fatalf("checksums.sha256 does not cover the clip: %v", err)
	}
	entries, err := os.ReadDir(filepath.Join(out.Dir, "clips"))
	if err != nil || len(entries) != 1 {
		t.Fatalf("clips dir has %d entries: %v", len(entries), err)
	}
	if entries, err := os.ReadDir(filepath.Join(out.Dir, "landmarks")); err != nil || len(entries) != 0 {
		t.Fatalf("videos export wrote landmark files: %d %v", len(entries), err)
	}

	// Exact-cut content: the interval [1000,2000) of the color source is green.
	dur, err := tools.ProbeDurationMs(context.Background(), clipPath)
	if err != nil {
		t.Fatalf("exported clip does not decode: %v", err)
	}
	if dur < 880 || dur > 1120 {
		t.Fatalf("exported clip duration = %dms, want ~1000ms", dur)
	}
	r, g, b := averageFrameRGB(t, tools.FFmpeg, clipPath, 300)
	if !(g > 90 && g > r+40 && g > b+40) {
		t.Fatalf("clip frame is not the green source segment: rgb = %.1f/%.1f/%.1f", r, g, b)
	}

	// Source bytes are untouched by processing and export.
	sourceAfter, sourceAssetAfter := sourceBytes(t, h, s1.ID)
	if !bytes.Equal(sourceBefore, sourceAfter) || sha256Bytes(sourceAfter) != sourceAssetBefore.SHA256 ||
		sourceAssetAfter.Bytes != sourceAssetBefore.Bytes {
		t.Fatalf("source recording changed across processing/export")
	}

	// Independent validation accepts the dataset.
	vresp := h.do("POST", "/api/v1/exports/"+out.Export.ID+"/validate", nil, nil)
	validation := decode[struct {
		Valid    bool `json:"valid"`
		Checked  int  `json:"checked"`
		Clips    int  `json:"clips"`
		Excluded int  `json:"excluded"`
		Issues   []struct {
			SampleID string `json:"sampleId"`
			Problem  string `json:"problem"`
		} `json:"issues"`
	}](t, vresp)
	if !validation.Valid || validation.Checked != 1 || validation.Clips != 1 || validation.Excluded != 4 {
		t.Fatalf("validation failed: %+v", validation)
	}

	// Normal browsing: the manifest-verified export lists the clip and serves
	// exactly those bytes.
	filesResp := h.do("GET", "/api/v1/explorer/exports/"+out.Export.ID+"/files", nil, nil)
	listing := decode[struct {
		ManifestIntegrity string `json:"manifestIntegrity"`
		Files             []struct {
			Path    string `json:"path"`
			Kind    string `json:"kind"`
			Present bool   `json:"present"`
			Bytes   int64  `json:"bytes"`
			SHA256  string `json:"sha256"`
		} `json:"files"`
	}](t, filesResp)
	if listing.ManifestIntegrity != "verified" {
		t.Fatalf("export manifest integrity = %q", listing.ManifestIntegrity)
	}
	found := false
	for _, f := range listing.Files {
		if f.Path != filepath.ToSlash(clip.RelPath) {
			continue
		}
		found = true
		if f.Kind != "clip" || !f.Present || f.Bytes != int64(len(raw)) || f.SHA256 != clip.SHA256 {
			t.Fatalf("export listing does not match the clip: %+v", f)
		}
	}
	if !found {
		t.Fatalf("browsable export files do not include %s", clip.RelPath)
	}
	fileResp := h.do("GET", "/api/v1/explorer/exports/"+out.Export.ID+"/file?path="+clip.RelPath, nil, nil)
	if fileResp.StatusCode != 200 {
		t.Fatalf("export file %d: %s", fileResp.StatusCode, readBody(fileResp))
	}
	served, _ := io.ReadAll(fileResp.Body)
	fileResp.Body.Close()
	if sha256Bytes(served) != clip.SHA256 {
		t.Fatal("served export clip bytes differ from the manifest")
	}
}

func safeTestName(s string) string {
	return strings.NewReplacer("/", "_", "\\", "_", ":", "_", " ", "_").Replace(s)
}
