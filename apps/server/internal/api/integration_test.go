package api_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nslcollector/internal/api"
	"nslcollector/internal/app"
	"nslcollector/internal/events"
	"nslcollector/internal/jobs"
	"nslcollector/internal/media"
	"nslcollector/internal/store"
	"nslcollector/internal/vision"
)

type harness struct {
	t      *testing.T
	dir    string
	st     *store.Store
	srv    *httptest.Server
	client *http.Client
	state  *app.App
}

func newHarness(t *testing.T) *harness { return newHarnessWith(t, vision.Client{}) }

func newHarnessWith(t *testing.T, vc vision.Client) *harness {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureDefaultVolume(context.Background(), dir); err != nil {
		t.Fatal(err)
	}
	a := &app.App{Store: st, Tools: media.Locate("", ""), Vision: vc, Bus: events.NewBus(), DataDir: dir, Version: "test", Log: discardLogger()}
	runner := jobs.NewRunner(st, a.HandleJob, discardLogger(), "test-worker")
	ctx, cancel := context.WithCancel(context.Background())
	runner.Start(ctx)
	t.Cleanup(func() { cancel(); runner.Stop(); st.Close() })
	srv, err := api.New(a, "test", "", dir, discardLogger())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return &harness{t: t, dir: dir, st: st, srv: ts, client: ts.Client(), state: a}
}

func (h *harness) do(method, path string, body io.Reader, headers map[string]string) *http.Response {
	h.t.Helper()
	req, err := http.NewRequest(method, h.srv.URL+path, body)
	if err != nil {
		h.t.Fatal(err)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := h.client.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	return resp
}

func decode[T any](t *testing.T, resp *http.Response) T {
	t.Helper()
	defer resp.Body.Close()
	var out T
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return out
}

func (h *harness) uploadVocabulary(csv string) store.VocabularyImport {
	h.t.Helper()
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	fw, _ := w.CreateFormFile("file", "vocab.csv")
	fw.Write([]byte(csv))
	w.Close()
	resp := h.do("POST", "/api/v1/vocabulary/imports", &buf, map[string]string{"Content-Type": w.FormDataContentType()})
	if resp.StatusCode != 201 {
		b, _ := io.ReadAll(resp.Body)
		h.t.Fatalf("vocabulary import %d: %s", resp.StatusCode, b)
	}
	return decode[store.VocabularyImport](h.t, resp)
}

func (h *harness) participant() store.Participant {
	p := decode[store.Participant](h.t, h.do("POST", "/api/v1/participants", bytes.NewBufferString(`{}`), map[string]string{"Content-Type": "application/json"}))
	consent := map[string]any{"version": "consent-v1", "scopeTraining": true, "scopeRetention": true, "scopeSharing": false}
	b, _ := json.Marshal(consent)
	resp := h.do("POST", "/api/v1/participants/"+p.ID+"/consents", bytes.NewReader(b), map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != 201 {
		body, _ := io.ReadAll(resp.Body)
		h.t.Fatalf("consent %d: %s", resp.StatusCode, body)
	}
	resp.Body.Close()
	return p
}

func makeWebM(t *testing.T) []byte {
	return makeWebMSeconds(t, 2)
}

func makeWebMSeconds(t *testing.T, seconds int) []byte {
	t.Helper()
	tools := media.Locate("", "")
	if !tools.Available() {
		t.Skip("ffmpeg not available")
	}
	out := filepath.Join(t.TempDir(), "clip.webm")
	cmd := exec.Command(tools.FFmpeg, "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc=size=320x240:rate=15", "-t", fmt.Sprint(seconds),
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

func positiveSamples(list []store.Sample) []store.Sample {
	out := []store.Sample{}
	for _, s := range list {
		if s.LabelOrdinal > 0 {
			out = append(out, s)
		}
	}
	return out
}

func hasUnknownCoverage(list []store.Sample) bool {
	for _, s := range list {
		if s.LabelOrdinal == 0 && s.NegativeClass == "unknown" && s.State == "proposed" {
			return true
		}
	}
	return false
}

func sum(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func TestEndToEndSyntheticCollection(t *testing.T) {
	h := newHarness(t)
	video := makeWebM(t)
	imp := h.uploadVocabulary("sign_id,label_ne,label_en\nS1,नमस्ते,Hello\nS2,धन्यवाद,Thanks\n")
	p := h.participant()

	createBody, _ := json.Marshal(map[string]any{"participantId": p.ID, "vocabularyImportId": imp.ID, "targetRepetitions": 2})
	resp := h.do("POST", "/api/v1/sessions", bytes.NewReader(createBody), map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != 201 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("create session %d: %s", resp.StatusCode, b)
	}
	detail := decode[store.SessionDetail](t, resp)
	if detail.IngestToken == "" || len(detail.Labels) != 2 {
		t.Fatalf("bad session detail: %+v", detail)
	}
	resp = h.do("POST", "/api/v1/sessions/"+detail.ID+"/start", nil, nil)
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("start %d: %s", resp.StatusCode, b)
	}
	started := decode[store.SessionDetail](t, resp)
	token := started.IngestToken
	if token == "" {
		t.Fatal("start must return ingest token")
	}

	chunkURL := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=1&sha256=%s&mediaMs=1500&wallMs=%d", detail.ID, sum(video), time.Now().UnixMilli())
	resp = h.do("POST", chunkURL, bytes.NewReader(video), map[string]string{"X-NSL-Ingest": token, "Content-Type": "application/octet-stream"})
	if resp.StatusCode != 201 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("chunk %d: %s", resp.StatusCode, b)
	}
	ack := decode[store.ChunkAck](t, resp)
	if !ack.Durable || ack.Bytes != int64(len(video)) {
		t.Fatalf("bad ack %+v", ack)
	}
	// Idempotent replay
	resp = h.do("POST", chunkURL, bytes.NewReader(video), map[string]string{"X-NSL-Ingest": token, "Content-Type": "application/octet-stream"})
	if resp.StatusCode != 200 {
		t.Fatalf("duplicate chunk should be 200, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	// Reject sequence gap
	badURL := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=3&sha256=%s&mediaMs=1500&wallMs=1", detail.ID, sum(video))
	resp = h.do("POST", badURL, bytes.NewReader(video), map[string]string{"X-NSL-Ingest": token, "Content-Type": "application/octet-stream"})
	if resp.StatusCode != 422 {
		t.Fatalf("gap should be 422, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	// Reject upload without token
	resp = h.do("POST", chunkURL, bytes.NewReader(video), map[string]string{"Content-Type": "application/octet-stream"})
	if resp.StatusCode != 403 {
		t.Fatalf("missing token should be 403, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	ev := map[string]any{"seq": 1, "clientEventId": "e1", "type": "next", "labelOrdinal": 1, "repetitionIndex": 1, "mediaMs": 1500, "wallMs": time.Now().UnixMilli()}
	b, _ := json.Marshal(ev)
	resp = h.do("POST", "/api/v1/sessions/"+detail.ID+"/events", bytes.NewReader(b), map[string]string{"X-NSL-Ingest": token, "Content-Type": "application/json"})
	if resp.StatusCode != 201 {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("event %d: %s", resp.StatusCode, body)
	}
	resp.Body.Close()

	resp = h.do("POST", "/api/v1/sessions/"+detail.ID+"/finish", nil, nil)
	if resp.StatusCode != 202 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("finish %d: %s", resp.StatusCode, b)
	}
	resp.Body.Close()

	deadline := time.Now().Add(25 * time.Second)
	var sess store.SessionDetail
	for time.Now().Before(deadline) {
		r := h.do("GET", "/api/v1/sessions/"+detail.ID, nil, nil)
		sess = decode[store.SessionDetail](t, r)
		if sess.State == "completed" {
			break
		}
		if sess.State == "failed" {
			t.Fatalf("finalization failed: %+v", sess)
		}
		time.Sleep(200 * time.Millisecond)
	}
	if sess.State != "completed" {
		t.Fatalf("session did not complete: %+v", sess)
	}
	if sess.DurationMs == nil || *sess.DurationMs < 1500 {
		t.Fatalf("ffprobe duration missing/short: %+v", sess.DurationMs)
	}

	var samples struct {
		Samples []store.Sample `json:"samples"`
		Total   int            `json:"total"`
	}
	for time.Now().Before(deadline) {
		r := h.do("GET", "/api/v1/samples?sessionId="+detail.ID, nil, nil)
		samples = decode[struct {
			Samples []store.Sample `json:"samples"`
			Total   int            `json:"total"`
		}](t, r)
		if samples.Total > 0 {
			pos := positiveSamples(samples.Samples)
			if len(pos) == 1 && pos[0].State == "proposed" {
				break
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	pos := positiveSamples(samples.Samples)
	if len(pos) != 1 || pos[0].State != "proposed" {
		t.Fatalf("proposal not produced: %+v", samples)
	}
	if !hasUnknownCoverage(samples.Samples) {
		t.Fatalf("automatic coverage missing for featureless session: %+v", samples.Samples)
	}
	s := pos[0]
	if s.StartMs == nil || s.EndMs == nil || *s.EndMs <= *s.StartMs {
		t.Fatalf("invalid proposed bounds: %+v", s)
	}
	if s.Confidence == nil || *s.Confidence > 0.9 {
		t.Fatalf("confidence must be bounded: %+v", s.Confidence)
	}

	r := h.do("GET", "/api/v1/sessions/"+detail.ID+"/source", nil, nil)
	if r.StatusCode != 200 {
		t.Fatalf("source %d", r.StatusCode)
	}
	got, _ := io.ReadAll(r.Body)
	r.Body.Close()
	if !bytes.Equal(got, video) {
		t.Fatalf("source bytes differ from chunks: %d vs %d", len(got), len(video))
	}

	// Stats and timeline are readable.
	r = h.do("GET", "/api/v1/stats", nil, nil)
	if r.StatusCode != 200 {
		t.Fatalf("stats %d", r.StatusCode)
	}
	r.Body.Close()
	r = h.do("GET", "/api/v1/sessions/"+detail.ID+"/timeline", nil, nil)
	if r.StatusCode != 200 {
		t.Fatalf("timeline %d", r.StatusCode)
	}
	r.Body.Close()
}

func TestRecoverDropsMissingChunkRows(t *testing.T) {
	h := newHarness(t)
	video := makeWebM(t)
	imp := h.uploadVocabulary("sign_id,label_ne\nS1,क\n")
	p := h.participant()
	createBody, _ := json.Marshal(map[string]any{"participantId": p.ID, "vocabularyImportId": imp.ID})
	resp := h.do("POST", "/api/v1/sessions", bytes.NewReader(createBody), map[string]string{"Content-Type": "application/json"})
	detail := decode[store.SessionDetail](t, resp)
	resp = h.do("POST", "/api/v1/sessions/"+detail.ID+"/start", nil, nil)
	started := decode[store.SessionDetail](t, resp)

	// Two chunks: split the webm bytes (not independently decodable, but recovery
	// only reconciles durable bytes, which is what this test covers).
	half := len(video) / 2
	for seq, part := range [][]byte{video[:half], video[half:]} {
		url := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=%d&sha256=%s&mediaMs=%d&wallMs=%d", detail.ID, seq+1, sum(part), seq*1000, time.Now().UnixMilli())
		r := h.do("POST", url, bytes.NewReader(part), map[string]string{"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/octet-stream"})
		if r.StatusCode != 201 {
			b, _ := io.ReadAll(r.Body)
			t.Fatalf("chunk %d: %d %s", seq+1, r.StatusCode, b)
		}
		r.Body.Close()
	}
	root, _ := h.st.SessionVolumeRoot(context.Background(), detail.ID)
	missing := filepath.Join(root, "sessions", detail.ID, "chunks", "000002.webm")
	if err := os.Remove(missing); err != nil {
		t.Fatal(err)
	}
	r := h.do("POST", "/api/v1/sessions/"+detail.ID+"/recover", nil, nil)
	if r.StatusCode != 200 {
		b, _ := io.ReadAll(r.Body)
		t.Fatalf("recover %d: %s", r.StatusCode, b)
	}
	recovered := decode[store.SessionDetail](t, r)
	if recovered.LastSeq != 1 {
		t.Fatalf("lastSeq after recovery = %d, want 1", recovered.LastSeq)
	}
	if recovered.State != "interrupted" {
		t.Fatalf("state after recovery = %s, want interrupted", recovered.State)
	}
}

func discardLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func TestExportRoundTripWithExactCutAndPrivacy(t *testing.T) {
	h := newHarness(t)
	video := makeWebM(t)
	imp := h.uploadVocabulary("sign_id,label_ne,label_en\nS1,नमस्ते,Hello\n")
	p := h.participant()
	createBody, _ := json.Marshal(map[string]any{"participantId": p.ID, "vocabularyImportId": imp.ID})
	resp := h.do("POST", "/api/v1/sessions", bytes.NewReader(createBody), map[string]string{"Content-Type": "application/json"})
	detail := decode[store.SessionDetail](t, resp)
	resp = h.do("POST", "/api/v1/sessions/"+detail.ID+"/start", nil, nil)
	started := decode[store.SessionDetail](t, resp)

	url := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=1&sha256=%s&mediaMs=1500&wallMs=%d", detail.ID, sum(video), time.Now().UnixMilli())
	r := h.do("POST", url, bytes.NewReader(video), map[string]string{"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/octet-stream"})
	if r.StatusCode != 201 {
		b, _ := io.ReadAll(r.Body)
		t.Fatalf("chunk %d: %s", r.StatusCode, b)
	}
	r.Body.Close()
	ev := map[string]any{"seq": 1, "clientEventId": "e1", "type": "next", "labelOrdinal": 1, "repetitionIndex": 1, "mediaMs": 1500, "wallMs": time.Now().UnixMilli()}
	b, _ := json.Marshal(ev)
	r = h.do("POST", "/api/v1/sessions/"+detail.ID+"/events", bytes.NewReader(b), map[string]string{"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/json"})
	if r.StatusCode != 201 {
		body, _ := io.ReadAll(r.Body)
		t.Fatalf("event %d: %s", r.StatusCode, body)
	}
	r.Body.Close()
	r = h.do("POST", "/api/v1/sessions/"+detail.ID+"/finish", nil, nil)
	r.Body.Close()

	deadline := time.Now().Add(25 * time.Second)
	var samples struct {
		Samples []store.Sample `json:"samples"`
		Total   int            `json:"total"`
	}
	for time.Now().Before(deadline) {
		rr := h.do("GET", "/api/v1/samples?sessionId="+detail.ID, nil, nil)
		samples = decode[struct {
			Samples []store.Sample `json:"samples"`
			Total   int            `json:"total"`
		}](t, rr)
		if samples.Total > 0 {
			pos := positiveSamples(samples.Samples)
			if len(pos) == 1 && pos[0].State == "proposed" {
				break
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	pos := positiveSamples(samples.Samples)
	if len(pos) != 1 {
		t.Fatalf("sample missing: %+v", samples)
	}
	sampleID := pos[0].ID
	start, end := int64(500), int64(1500)
	// Trim first (invalidates approval), then approve as a separate revision.
	trim, _ := json.Marshal(map[string]any{"expectedVersion": pos[0].Version, "startMs": start, "endMs": end})
	if r := h.do("PATCH", "/api/v1/samples/"+pos[0].ID, bytes.NewReader(trim), map[string]string{"Content-Type": "application/json"}); r.StatusCode != 200 {
		b, _ := io.ReadAll(r.Body)
		t.Fatalf("trim %d: %s", r.StatusCode, b)
	}
	r.Body.Close()
	cur := decode[store.SampleDetail](t, h.do("GET", "/api/v1/samples/"+pos[0].ID, nil, nil))
	state := "reviewed"
	patch, _ := json.Marshal(map[string]any{"expectedVersion": cur.Version, "state": state})
	r = h.do("PATCH", "/api/v1/samples/"+sampleID, bytes.NewReader(patch), map[string]string{"Content-Type": "application/json"})
	if r.StatusCode != 200 {
		body, _ := io.ReadAll(r.Body)
		t.Fatalf("review %d: %s", r.StatusCode, body)
	}
	r.Body.Close()

	// GET clip is now read-only: without an explicit processing pass it must
	// report 409 and must not enqueue FFmpeg work.
	var jobsBefore int
	h.st.DB().QueryRowContext(context.Background(), `SELECT COUNT(*) FROM jobs WHERE kind='export_sample_clip'`).Scan(&jobsBefore)
	rr := h.do("GET", "/api/v1/samples/"+sampleID+"/clip", nil, nil)
	if rr.StatusCode != 409 {
		t.Fatalf("unprocessed clip must be 409, got %d", rr.StatusCode)
	}
	rr.Body.Close()
	var jobsAfter int
	h.st.DB().QueryRowContext(context.Background(), `SELECT COUNT(*) FROM jobs WHERE kind='export_sample_clip'`).Scan(&jobsAfter)
	if jobsAfter != jobsBefore {
		t.Fatalf("GET clip enqueued generation (%d -> %d)", jobsBefore, jobsAfter)
	}

	h.processApproved(t, detail.ID)
	// GET clip is now a validated read after explicit processing.
	if rr := h.do("GET", "/api/v1/samples/"+sampleID+"/clip", nil, nil); rr.StatusCode != 200 {
		t.Fatalf("processed clip must be 200, got %d", rr.StatusCode)
	} else {
		rr.Body.Close()
	}
	expBody, _ := json.Marshal(map[string]any{"name": "smoke export", "filters": map[string]any{}})
	r = h.do("POST", "/api/v1/exports", bytes.NewReader(expBody), map[string]string{"Content-Type": "application/json"})
	if r.StatusCode != 202 {
		body, _ := io.ReadAll(r.Body)
		t.Fatalf("export %d: %s", r.StatusCode, body)
	}
	exp := decode[store.Export](t, r)

	var done store.Export
	for time.Now().Before(deadline) {
		rr := h.do("GET", "/api/v1/exports/"+exp.ID, nil, nil)
		done = decode[store.Export](t, rr)
		if done.State == "succeeded" || done.State == "failed" {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if done.State != "succeeded" || done.SampleCount != 1 {
		t.Fatalf("export did not succeed: %+v", done)
	}

	r = h.do("GET", "/api/v1/exports/"+exp.ID+"/manifest", nil, nil)
	if r.StatusCode != 200 {
		t.Fatalf("manifest %d", r.StatusCode)
	}
	var manifest store.Manifest
	raw, _ := io.ReadAll(r.Body)
	r.Body.Close()
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	if len(manifest.Clips) != 1 {
		t.Fatalf("manifest clips = %d", len(manifest.Clips))
	}
	clip := manifest.Clips[0]
	if clip.ParticipantCode != p.Code || clip.LabelNe != "नमस्ते" {
		t.Fatalf("manifest content wrong: %+v", clip)
	}
	if bytes.Contains(raw, []byte("participantId")) {
		t.Fatalf("manifest leaks internal participant id")
	}

	root, _ := h.st.VolumeRoot(context.Background(), done.VolumeID)
	clipPath := filepath.Join(root, filepath.FromSlash(done.RelPath), filepath.FromSlash(clip.RelPath))
	info, err := os.Stat(clipPath)
	if err != nil || info.Size() == 0 {
		t.Fatalf("clip missing: %v", err)
	}
	tools := media.Locate("", "")
	dur, err := tools.ProbeDurationMs(context.Background(), clipPath)
	if err != nil {
		t.Fatal(err)
	}
	if dur < 850 || dur > 1200 {
		t.Fatalf("clip duration %dms not near requested 1000ms", dur)
	}
	// Checksums must match bytes and be reproducible from the manifest.
	f, err := os.Open(clipPath)
	if err != nil {
		t.Fatal(err)
	}
	hasher := sha256.New()
	if _, err := io.Copy(hasher, f); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if got := hex.EncodeToString(hasher.Sum(nil)); got != clip.SHA256 {
		t.Fatalf("manifest checksum mismatch: %s vs %s", got, clip.SHA256)
	}
	checks, _ := os.ReadFile(filepath.Join(root, filepath.FromSlash(done.RelPath), "checksums.sha256"))
	if !bytes.Contains(checks, []byte(clip.SHA256)) {
		t.Fatalf("checksums.sha256 missing clip hash")
	}

	for _, name := range []string{"manifest.json", "manifest.csv", "manifest.xlsx", "checksums.sha256", "README.txt"} {
		if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(done.RelPath), name)); err != nil {
			t.Fatalf("missing %s", name)
		}
	}
}

func TestExportExcludesAfterConsentRevocation(t *testing.T) {
	h := newHarness(t)
	video := makeWebM(t)
	imp := h.uploadVocabulary("sign_id,label_ne\nS1,क\n")
	p := h.participant()
	createBody, _ := json.Marshal(map[string]any{"participantId": p.ID, "vocabularyImportId": imp.ID})
	resp := h.do("POST", "/api/v1/sessions", bytes.NewReader(createBody), map[string]string{"Content-Type": "application/json"})
	detail := decode[store.SessionDetail](t, resp)
	resp = h.do("POST", "/api/v1/sessions/"+detail.ID+"/start", nil, nil)
	started := decode[store.SessionDetail](t, resp)
	url := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=1&sha256=%s&mediaMs=1500&wallMs=1", detail.ID, sum(video))
	h.do("POST", url, bytes.NewReader(video), map[string]string{"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/octet-stream"}).Body.Close()
	ev := map[string]any{"seq": 1, "clientEventId": "e1", "type": "next", "labelOrdinal": 1, "repetitionIndex": 1, "mediaMs": 1400, "wallMs": 1}
	b, _ := json.Marshal(ev)
	h.do("POST", "/api/v1/sessions/"+detail.ID+"/events", bytes.NewReader(b), map[string]string{"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/json"}).Body.Close()
	h.do("POST", "/api/v1/sessions/"+detail.ID+"/finish", nil, nil).Body.Close()

	deadline := time.Now().Add(25 * time.Second)
	var sample store.Sample
	for time.Now().Before(deadline) {
		var s struct {
			Samples []store.Sample `json:"samples"`
		}
		rr := h.do("GET", "/api/v1/samples?sessionId="+detail.ID, nil, nil)
		s = decode[struct {
			Samples []store.Sample `json:"samples"`
		}](t, rr)
		if len(s.Samples) > 0 {
			pos := positiveSamples(s.Samples)
			if len(pos) == 1 && pos[0].State == "proposed" {
				sample = pos[0]
				break
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	if sample.ID == "" {
		t.Fatal("sample not proposed")
	}
	start, end := int64(100), int64(1000)
	trim, _ := json.Marshal(map[string]any{"expectedVersion": sample.Version, "startMs": start, "endMs": end})
	if r := h.do("PATCH", "/api/v1/samples/"+sample.ID, bytes.NewReader(trim), map[string]string{"Content-Type": "application/json"}); r.StatusCode != 200 {
		b, _ := io.ReadAll(r.Body)
		t.Fatalf("trim %d: %s", r.StatusCode, b)
	}
	cur := decode[store.SampleDetail](t, h.do("GET", "/api/v1/samples/"+sample.ID, nil, nil))
	state := "reviewed"
	patch, _ := json.Marshal(map[string]any{"expectedVersion": cur.Version, "state": state})
	if r := h.do("PATCH", "/api/v1/samples/"+sample.ID, bytes.NewReader(patch), map[string]string{"Content-Type": "application/json"}); r.StatusCode != 200 {
		b, _ := io.ReadAll(r.Body)
		t.Fatalf("approve %d: %s", r.StatusCode, b)
	}

	// Generate the local derived clip while both consent scopes are active,
	// then verify that revocation still excludes it from a later export.
	h.processApproved(t, detail.ID)
	consents, _ := h.st.ListConsents(context.Background(), p.ID)
	if _, err := h.st.RevokeConsent(context.Background(), consents[0].ID, "test revocation"); err != nil {
		t.Fatal(err)
	}
	_, processAfterRevocation := processResponse(t, h, detail.ID, map[string]any{"scope": "approved"})
	if processAfterRevocation["eligible"] != float64(0) || processAfterRevocation["queued"] != float64(0) {
		t.Fatalf("processing accepted a revoked-consent sample: %+v", processAfterRevocation)
	}
	excluded, ok := processAfterRevocation["excluded"].([]any)
	exclusion, hasExclusion := map[string]any{}, false
	if ok && len(excluded) == 1 {
		exclusion, hasExclusion = excluded[0].(map[string]any)
	}
	if !hasExclusion || exclusion["reason"] != "no active training consent" {
		t.Fatalf("processing did not report the revoked consent exclusion: %+v", processAfterRevocation)
	}
	expBody, _ := json.Marshal(map[string]any{"name": "revoked export"})
	r := h.do("POST", "/api/v1/exports", bytes.NewReader(expBody), map[string]string{"Content-Type": "application/json"})
	exp := decode[store.Export](t, r)
	for time.Now().Before(deadline) {
		rr := h.do("GET", "/api/v1/exports/"+exp.ID, nil, nil)
		done := decode[store.Export](t, rr)
		if done.State == "succeeded" {
			if done.SampleCount != 0 || done.ExcludedCount != 1 {
				t.Fatalf("revoked consent not excluded: %+v", done)
			}
			return
		}
		if done.State == "failed" {
			t.Fatalf("export failed: %+v", done)
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatal("export timed out")
}

func TestSessionStateMachineAndPauseResume(t *testing.T) {
	h := newHarness(t)
	video := makeWebM(t)
	imp := h.uploadVocabulary("sign_id,label_ne\nS1,क\n")
	p := h.participant()
	body, _ := json.Marshal(map[string]any{"participantId": p.ID, "vocabularyImportId": imp.ID})
	resp := h.do("POST", "/api/v1/sessions", bytes.NewReader(body), map[string]string{"Content-Type": "application/json"})
	detail := decode[store.SessionDetail](t, resp)

	if r := h.do("POST", "/api/v1/sessions/"+detail.ID+"/pause", nil, nil); r.StatusCode != 409 {
		t.Fatalf("pause from draft must be 409, got %d", r.StatusCode)
	}
	resp = h.do("POST", "/api/v1/sessions/"+detail.ID+"/start", nil, nil)
	started := decode[store.SessionDetail](t, resp)
	if r := h.do("POST", "/api/v1/sessions/"+detail.ID+"/start", nil, nil); r.StatusCode != 200 {
		t.Fatalf("start is idempotent while recording, got %d", r.StatusCode)
	}
	if r := h.do("POST", "/api/v1/sessions/"+detail.ID+"/pause", nil, nil); r.StatusCode != 200 {
		t.Fatalf("pause %d", r.StatusCode)
	}
	if r := h.do("POST", "/api/v1/sessions/"+detail.ID+"/pause", nil, nil); r.StatusCode != 409 {
		t.Fatalf("double pause must be 409, got %d", r.StatusCode)
	}
	// In-flight chunk is accepted while paused (recorder drain), then resume.
	url := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=1&sha256=%s&mediaMs=1500&wallMs=1", detail.ID, sum(video))
	if r := h.do("POST", url, bytes.NewReader(video), map[string]string{"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/octet-stream"}); r.StatusCode != 201 {
		t.Fatalf("in-flight chunk while paused: %d", r.StatusCode)
	}
	if r := h.do("POST", "/api/v1/sessions/"+detail.ID+"/resume", nil, nil); r.StatusCode != 200 {
		t.Fatalf("resume %d", r.StatusCode)
	}
	if r := h.do("POST", "/api/v1/sessions/"+detail.ID+"/finish", nil, nil); r.StatusCode != 202 {
		t.Fatalf("finish %d", r.StatusCode)
	}
	if r := h.do("POST", "/api/v1/sessions/"+detail.ID+"/finish", nil, nil); r.StatusCode != 409 {
		t.Fatalf("double finish must be 409, got %d", r.StatusCode)
	}
	// Uploads after finalization are rejected.
	url2 := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=2&sha256=%s&mediaMs=1500&wallMs=1", detail.ID, sum(video))
	if r := h.do("POST", url2, bytes.NewReader(video), map[string]string{"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/octet-stream"}); r.StatusCode != 409 {
		t.Fatalf("chunk after finish must be 409, got %d", r.StatusCode)
	}
}

func TestEventOrderingRejected(t *testing.T) {
	h := newHarness(t)
	video := makeWebM(t)
	imp := h.uploadVocabulary("sign_id,label_ne\nS1,क\n")
	p := h.participant()
	body, _ := json.Marshal(map[string]any{"participantId": p.ID, "vocabularyImportId": imp.ID})
	resp := h.do("POST", "/api/v1/sessions", bytes.NewReader(body), map[string]string{"Content-Type": "application/json"})
	detail := decode[store.SessionDetail](t, resp)
	resp = h.do("POST", "/api/v1/sessions/"+detail.ID+"/start", nil, nil)
	started := decode[store.SessionDetail](t, resp)
	_ = video
	ev := map[string]any{"seq": 3, "clientEventId": "e3", "type": "next", "labelOrdinal": 1, "repetitionIndex": 1, "wallMs": 1}
	b, _ := json.Marshal(ev)
	r := h.do("POST", "/api/v1/sessions/"+detail.ID+"/events", bytes.NewReader(b), map[string]string{"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/json"})
	if r.StatusCode != 409 {
		t.Fatalf("out-of-order event must be 409, got %d", r.StatusCode)
	}
}

func TestVolunteerEventSequence(t *testing.T) {
	h := newHarness(t)
	video := makeWebMSeconds(t, 10)
	imp := h.uploadVocabulary("sign_id,label_ne,label_en\nS1,घर,House\nS2,खाना,Food\n")
	p := h.participant()
	body, _ := json.Marshal(map[string]any{
		"participantId": p.ID, "vocabularyImportId": imp.ID, "targetRepetitions": 2, "selectedOrdinals": []int{1, 2},
	})
	resp := h.do("POST", "/api/v1/sessions", bytes.NewReader(body), map[string]string{"Content-Type": "application/json"})
	detail := decode[store.SessionDetail](t, resp)
	if len(detail.Labels) != 2 {
		t.Fatalf("selected labels lost: %+v", detail.Labels)
	}
	resp = h.do("POST", "/api/v1/sessions/"+detail.ID+"/start", nil, nil)
	started := decode[store.SessionDetail](t, resp)
	token := started.IngestToken
	url := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=1&sha256=%s&mediaMs=1500&wallMs=1", detail.ID, sum(video))
	h.do("POST", url, bytes.NewReader(video), map[string]string{"X-NSL-Ingest": token, "Content-Type": "application/octet-stream"}).Body.Close()

	// Exact sequence the volunteer UI produces: presentation, dismiss, reps.
	type step struct {
		typ          string
		labelOrdinal int
		rep          int
		mediaMs      int64
	}
	seq := 0
	send := func(s step) {
		seq++
		ev := map[string]any{"seq": seq, "clientEventId": fmt.Sprintf("ev-%d", seq), "type": s.typ, "wallMs": 1}
		if s.labelOrdinal > 0 {
			ev["labelOrdinal"] = s.labelOrdinal
		}
		if s.rep > 0 {
			ev["repetitionIndex"] = s.rep
			ev["mediaMs"] = s.mediaMs
		}
		b, _ := json.Marshal(ev)
		r := h.do("POST", "/api/v1/sessions/"+detail.ID+"/events", bytes.NewReader(b), map[string]string{"X-NSL-Ingest": token, "Content-Type": "application/json"})
		if r.StatusCode != 201 {
			body, _ := io.ReadAll(r.Body)
			t.Fatalf("event %s (%d): %d %s", s.typ, seq, r.StatusCode, body)
		}
		r.Body.Close()
	}
	send(step{"label_shown", 1, 0, 0})
	send(step{"label_dismissed", 1, 0, 0})
	send(step{"next", 1, 1, 1500})
	send(step{"repetition_done", 1, 1, 1600})
	send(step{"next", 1, 2, 3600})
	send(step{"repetition_done", 1, 2, 3700})
	send(step{"label_shown", 2, 0, 4000})
	send(step{"next", 2, 1, 6000})
	send(step{"next", 2, 2, 8200})

	h.do("POST", "/api/v1/sessions/"+detail.ID+"/finish", nil, nil).Body.Close()
	deadline := time.Now().Add(25 * time.Second)
	var samples struct {
		Samples []store.Sample `json:"samples"`
		Total   int            `json:"total"`
	}
	for time.Now().Before(deadline) {
		r := h.do("GET", "/api/v1/samples?sessionId="+detail.ID, nil, nil)
		samples = decode[struct {
			Samples []store.Sample `json:"samples"`
			Total   int            `json:"total"`
		}](t, r)
		if samples.Total > 0 {
			pos := positiveSamples(samples.Samples)
			if len(pos) == 4 {
				allProposed := true
				for _, s := range pos {
					if s.State != "proposed" {
						allProposed = false
					}
				}
				if allProposed {
					break
				}
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	pos := positiveSamples(samples.Samples)
	if len(pos) != 4 {
		t.Fatalf("expected 4 positive samples from the volunteer sequence, got %d: %+v", len(pos), samples.Samples)
	}
	byRep := map[int]store.Sample{}
	for _, s := range pos {
		byRep[s.LabelOrdinal*10+s.RepetitionIndex] = s
	}
	if len(byRep) != 4 {
		t.Fatalf("expected distinct label/rep samples: %+v", byRep)
	}
	for _, s := range byRep {
		if s.State != "proposed" {
			t.Fatalf("sample %s state %s", s.ID, s.State)
		}
	}
	if !hasUnknownCoverage(samples.Samples) {
		t.Fatalf("featureless proposal pass did not create automatic coverage: %+v", samples.Samples)
	}
}

func TestCollectionFlowAndPrivacy(t *testing.T) {
	h := newHarness(t)
	video := makeWebM(t)
	imp := h.uploadVocabulary("sign_id,label_ne,label_en\nS1,घर,House\nS2,खाना,Food\nS3,पानी,Water\n")

	// Configure once.
	cfgBody, _ := json.Marshal(map[string]any{"importId": imp.ID, "ordinals": []int{1, 2}})
	if r := h.do("PUT", "/api/v1/collection/config", bytes.NewReader(cfgBody), map[string]string{"Content-Type": "application/json"}); r.StatusCode != 200 {
		b, _ := io.ReadAll(r.Body)
		t.Fatalf("config %d: %s", r.StatusCode, b)
	}
	r := h.do("GET", "/api/v1/collection/config", nil, nil)
	cfgState := decode[struct {
		Configured bool                   `json:"configured"`
		Config     store.CollectionConfig `json:"config"`
	}](t, r)
	if !cfgState.Configured || cfgState.Config.ImportID != imp.ID || len(cfgState.Config.Ordinals) != 2 {
		t.Fatalf("config not persisted: %+v", cfgState)
	}

	// Reserve the participant ID twice; must be idempotent.
	reserveBody := []byte(`{"clientRequestId":"reserve-abc-123"}`)
	r = h.do("POST", "/api/v1/collection/reserve", bytes.NewReader(reserveBody), map[string]string{"Content-Type": "application/json"})
	if r.StatusCode != 201 {
		b, _ := io.ReadAll(r.Body)
		t.Fatalf("reserve %d: %s", r.StatusCode, b)
	}
	reserved := decode[store.Participant](t, r)
	if reserved.Code != "NSL01" {
		t.Fatalf("first reserved code %s", reserved.Code)
	}
	r = h.do("POST", "/api/v1/collection/reserve", bytes.NewReader(reserveBody), map[string]string{"Content-Type": "application/json"})
	if r.StatusCode != 200 {
		t.Fatalf("reserve replay must be 200, got %d", r.StatusCode)
	}
	reserved2 := decode[store.Participant](t, r)
	if reserved2.ID != reserved.ID || reserved2.Code != reserved.Code {
		t.Fatalf("reservation replay changed: %+v vs %+v", reserved2, reserved)
	}

	// Atomic start with operator-attested external consent.
	startBody, _ := json.Marshal(map[string]any{
		"clientRequestId": "start-abc-123",
		"participantId":   reserved.ID,
		"participantName": "राम बहादुर",
		"permissions":     map[string]any{"version": "external-v1", "scopeTraining": true, "scopeRetention": true},
	})
	r = h.do("POST", "/api/v1/collection/start", bytes.NewReader(startBody), map[string]string{"Content-Type": "application/json"})
	if r.StatusCode != 201 {
		b, _ := io.ReadAll(r.Body)
		t.Fatalf("start %d: %s", r.StatusCode, b)
	}
	started := decode[struct {
		Session     store.SessionDetail `json:"session"`
		Participant store.Participant   `json:"participant"`
	}](t, r)
	if started.Participant.Code != "NSL01" || started.Participant.Name != "राम बहादुर" {
		t.Fatalf("participant wrong: %+v", started.Participant)
	}
	if len(started.Session.Labels) != 2 {
		t.Fatalf("session snapshot wrong: %+v", started.Session.Labels)
	}
	// Replay returns the same session, no duplicates.
	r = h.do("POST", "/api/v1/collection/start", bytes.NewReader(startBody), map[string]string{"Content-Type": "application/json"})
	replayed := decode[struct {
		Session store.SessionDetail `json:"session"`
	}](t, r)
	if replayed.Session.ID != started.Session.ID {
		t.Fatalf("start replay created a new session %s vs %s", replayed.Session.ID, started.Session.ID)
	}
	r = h.do("GET", "/api/v1/sessions?limit=50", nil, nil)
	list := decode[struct {
		Sessions []store.Session `json:"sessions"`
	}](t, r)
	if len(list.Sessions) != 1 {
		t.Fatalf("expected exactly one session after replay, got %d", len(list.Sessions))
	}

	// Record one repetition so the sample can be reviewed and exported.
	token := started.Session.IngestToken
	if r := h.do("POST", "/api/v1/sessions/"+started.Session.ID+"/start", nil, nil); r.StatusCode != 200 {
		bb, _ := io.ReadAll(r.Body)
		t.Fatalf("session start %d: %s", r.StatusCode, bb)
	}
	url := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=1&sha256=%s&mediaMs=1500&wallMs=1", started.Session.ID, sum(video))
	if r := h.do("POST", url, bytes.NewReader(video), map[string]string{"X-NSL-Ingest": token, "Content-Type": "application/octet-stream"}); r.StatusCode != 201 {
		bb, _ := io.ReadAll(r.Body)
		t.Fatalf("chunk %d: %s", r.StatusCode, bb)
	}
	ev := map[string]any{"seq": 1, "clientEventId": "e1", "type": "next", "labelOrdinal": 1, "repetitionIndex": 1, "mediaMs": 1500, "wallMs": 1}
	b, _ := json.Marshal(ev)
	if r := h.do("POST", "/api/v1/sessions/"+started.Session.ID+"/events", bytes.NewReader(b), map[string]string{"X-NSL-Ingest": token, "Content-Type": "application/json"}); r.StatusCode != 201 {
		bb, _ := io.ReadAll(r.Body)
		t.Fatalf("event %d: %s", r.StatusCode, bb)
	}
	if r := h.do("POST", "/api/v1/sessions/"+started.Session.ID+"/finish", nil, nil); r.StatusCode != 202 {
		bb, _ := io.ReadAll(r.Body)
		t.Fatalf("finish %d: %s", r.StatusCode, bb)
	}

	deadline := time.Now().Add(25 * time.Second)
	var samples struct {
		Samples []store.Sample `json:"samples"`
	}
	for time.Now().Before(deadline) {
		rr := h.do("GET", "/api/v1/samples?sessionId="+started.Session.ID, nil, nil)
		samples = decode[struct {
			Samples []store.Sample `json:"samples"`
		}](t, rr)
		if len(samples.Samples) > 0 {
			pos := positiveSamples(samples.Samples)
			if len(pos) == 1 && pos[0].State == "proposed" {
				break
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	pos := positiveSamples(samples.Samples)
	if len(pos) != 1 || pos[0].State != "proposed" {
		t.Fatalf("no proposal: %+v", samples)
	}
	sampleID := pos[0].ID
	start, end := int64(500), int64(1500)
	trim, _ := json.Marshal(map[string]any{"expectedVersion": pos[0].Version, "startMs": start, "endMs": end})
	if r := h.do("PATCH", "/api/v1/samples/"+pos[0].ID, bytes.NewReader(trim), map[string]string{"Content-Type": "application/json"}); r.StatusCode != 200 {
		b, _ := io.ReadAll(r.Body)
		t.Fatalf("trim %d: %s", r.StatusCode, b)
	}
	r.Body.Close()
	cur := decode[store.SampleDetail](t, h.do("GET", "/api/v1/samples/"+pos[0].ID, nil, nil))
	state := "reviewed"
	patch, _ := json.Marshal(map[string]any{"expectedVersion": cur.Version, "state": state})
	if r := h.do("PATCH", "/api/v1/samples/"+sampleID, bytes.NewReader(patch), map[string]string{"Content-Type": "application/json"}); r.StatusCode != 200 {
		b, _ := io.ReadAll(r.Body)
		t.Fatalf("review %d: %s", r.StatusCode, b)
	}
	r.Body.Close()

	h.processApproved(t, started.Session.ID)
	expBody, _ := json.Marshal(map[string]any{"name": "privacy-export"})
	r = h.do("POST", "/api/v1/exports", bytes.NewReader(expBody), map[string]string{"Content-Type": "application/json"})
	exp := decode[store.Export](t, r)
	var done store.Export
	for time.Now().Before(deadline) {
		rr := h.do("GET", "/api/v1/exports/"+exp.ID, nil, nil)
		done = decode[store.Export](t, rr)
		if done.State == "succeeded" || done.State == "failed" {
			if done.State != "succeeded" {
				t.Fatalf("export failed: %+v", done)
			}
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	r = h.do("GET", "/api/v1/exports/"+exp.ID+"/manifest", nil, nil)
	raw, _ := io.ReadAll(r.Body)
	r.Body.Close()
	if !bytes.Contains(raw, []byte("NSL01")) {
		t.Fatalf("manifest must use the participant code: %s", raw)
	}
	if bytes.Contains(raw, []byte("राम बहादुर")) || bytes.Contains(raw, []byte("participantName")) {
		t.Fatalf("participant name leaked into the manifest")
	}
	// The export directory must not contain the name either.
	root, _ := h.st.VolumeRoot(context.Background(), done.VolumeID)
	entries, err := os.ReadDir(filepath.Join(root, filepath.FromSlash(done.RelPath)))
	if err != nil {
		t.Fatal(err)
	}
	_ = entries
	for _, name := range []string{"manifest.csv", "manifest.xlsx", "manifest.json", "README.txt", "checksums.sha256"} {
		data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(done.RelPath), name))
		if err != nil {
			t.Fatalf("missing %s: %v (dir=%s rel=%s)", name, err, root, exp.RelPath)
		}
		if bytes.Contains(data, []byte("राम बहादुर")) {
			t.Fatalf("participant name leaked into %s", name)
		}
	}
}

func TestSessionStartIssuesIngestToken(t *testing.T) {
	// Regression: the volunteer flow must be able to obtain a token after a
	// page reload. Plain getSession never carries the token; start does.
	h := newHarness(t)
	imp := h.uploadVocabulary("sign_id,label_ne\nS1,घर\n")
	p := h.participant()
	body, _ := json.Marshal(map[string]any{"participantId": p.ID, "vocabularyImportId": imp.ID})
	detail := decode[store.SessionDetail](t, h.do("POST", "/api/v1/sessions", bytes.NewReader(body), map[string]string{"Content-Type": "application/json"}))

	r := h.do("GET", "/api/v1/sessions/"+detail.ID, nil, nil)
	get := decode[store.SessionDetail](t, r)
	if get.IngestToken != "" {
		t.Fatal("getSession must not expose the ingest token")
	}
	started := decode[store.SessionDetail](t, h.do("POST", "/api/v1/sessions/"+detail.ID+"/start", nil, nil))
	if len(started.IngestToken) != 64 {
		t.Fatalf("start must return a 64-hex ingest token, got %d chars", len(started.IngestToken))
	}
	again := decode[store.SessionDetail](t, h.do("POST", "/api/v1/sessions/"+detail.ID+"/start", nil, nil))
	if again.IngestToken != started.IngestToken {
		t.Fatal("idempotent re-start must return the same token")
	}
}

func TestFullFiveLabelSyntheticSession(t *testing.T) {
	// Complete pilot workflow: 5 labels x 2 repetitions through the real API,
	// producing exactly 10 distinct proposed positive samples plus automatic
	// unrecognized coverage.
	h := newHarness(t)
	video := makeWebMSeconds(t, 30)
	imp := h.uploadVocabulary("sign_id,label_ne,label_en\n" +
		"SIGN001,नमस्ते,Hello\nSIGN002,घर,House\nSIGN003,पानी,Water\nSIGN004,खाना,Food\nSIGN005,धन्यवाद,Thank you\n")
	p := h.participant()
	_ = p
	cfgBody, _ := json.Marshal(map[string]any{"importId": imp.ID})
	h.do("PUT", "/api/v1/collection/config", bytes.NewReader(cfgBody), map[string]string{"Content-Type": "application/json"}).Body.Close()
	reserve, _ := json.Marshal(map[string]any{"clientRequestId": "reserve-five-01"})
	r := h.do("POST", "/api/v1/collection/reserve", bytes.NewReader(reserve), map[string]string{"Content-Type": "application/json"})
	participant := decode[store.Participant](t, r)
	startBody, _ := json.Marshal(map[string]any{
		"clientRequestId": "start-five-01", "participantId": participant.ID,
		"permissions": map[string]any{"version": "external-v1", "scopeTraining": true, "scopeRetention": true},
	})
	r = h.do("POST", "/api/v1/collection/start", bytes.NewReader(startBody), map[string]string{"Content-Type": "application/json"})
	started := decode[struct {
		Session     store.SessionDetail `json:"session"`
		Participant store.Participant   `json:"participant"`
	}](t, r)
	if len(started.Session.Labels) != 5 || started.Participant.Code != participant.Code {
		t.Fatalf("session snapshot wrong: %d labels", len(started.Session.Labels))
	}
	token := started.Session.IngestToken
	h.do("POST", "/api/v1/sessions/"+started.Session.ID+"/start", nil, nil).Body.Close()
	url := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=1&sha256=%s&mediaMs=1500&wallMs=1", started.Session.ID, sum(video))
	h.do("POST", url, bytes.NewReader(video), map[string]string{"X-NSL-Ingest": token, "Content-Type": "application/octet-stream"}).Body.Close()

	// Exactly the volunteer event sequence: presentation, dismissal, 2 reps each.
	seq := 0
	send := func(typ string, label, rep int, media int64) {
		seq++
		ev := map[string]any{"seq": seq, "clientEventId": fmt.Sprintf("ev-%d", seq), "type": typ, "wallMs": 1}
		if label > 0 {
			ev["labelOrdinal"] = label
			ev["mediaMs"] = media
		}
		if rep > 0 {
			ev["repetitionIndex"] = rep
		}
		b, _ := json.Marshal(ev)
		rr := h.do("POST", "/api/v1/sessions/"+started.Session.ID+"/events", bytes.NewReader(b), map[string]string{"X-NSL-Ingest": token, "Content-Type": "application/json"})
		if rr.StatusCode != 201 {
			bb, _ := io.ReadAll(rr.Body)
			t.Fatalf("event %s(%d): %d %s", typ, seq, rr.StatusCode, bb)
		}
		rr.Body.Close()
	}
	media := int64(1000)
	for label := 1; label <= 5; label++ {
		send("label_shown", label, 0, media)
		send("label_dismissed", label, 0, media)
		for rep := 1; rep <= 2; rep++ {
			send("next", label, rep, media)
			send("repetition_done", label, rep, media)
			media += 2200
		}
	}
	r = h.do("GET", "/api/v1/sessions/"+started.Session.ID+"/timeline", nil, nil)
	timeline := decode[store.Timeline](t, r)
	if len(timeline.Events) != 30 || len(timeline.Chunks) != 1 {
		t.Fatalf("timeline integrity: %d events, %d chunks", len(timeline.Events), len(timeline.Chunks))
	}
	r.Body.Close()

	h.do("POST", "/api/v1/sessions/"+started.Session.ID+"/finish", nil, nil).Body.Close()
	deadline := time.Now().Add(30 * time.Second)
	var samples struct {
		Samples []store.Sample `json:"samples"`
		Total   int            `json:"total"`
	}
	for time.Now().Before(deadline) {
		rr := h.do("GET", "/api/v1/samples?sessionId="+started.Session.ID+"&limit=100", nil, nil)
		samples = decode[struct {
			Samples []store.Sample `json:"samples"`
			Total   int            `json:"total"`
		}](t, rr)
		all := len(positiveSamples(samples.Samples)) == 10
		if all {
			for _, s := range positiveSamples(samples.Samples) {
				if s.State != "proposed" {
					all = false
				}
			}
		}
		if all {
			break
		}
		time.Sleep(250 * time.Millisecond)
	}
	pos := positiveSamples(samples.Samples)
	if len(pos) != 10 {
		t.Fatalf("expected 10 positive samples, got total=%d len=%d", samples.Total, len(samples.Samples))
	}
	if !hasUnknownCoverage(samples.Samples) {
		t.Fatalf("featureless five-label pass did not create automatic coverage: %+v", samples.Samples)
	}
	seen := map[string]bool{}
	for _, s := range pos {
		key := fmt.Sprintf("%d:%d", s.LabelOrdinal, s.RepetitionIndex)
		if seen[key] {
			t.Fatalf("duplicate sample for %s", key)
		}
		seen[key] = true
		if s.State != "proposed" || s.StartMs == nil || s.EndMs == nil {
			t.Fatalf("sample %s not properly proposed: %+v", s.ID, s)
		}
	}
	// Participant association is traceable from sample to session to participant.
	r = h.do("GET", "/api/v1/sessions/"+started.Session.ID, nil, nil)
	final := decode[store.SessionDetail](t, r)
	if final.State != "completed" || final.ParticipantID != participant.ID || final.ParticipantCode != participant.Code {
		t.Fatalf("session associations broken: %+v", final.Session)
	}
}

func TestStorageFailureSurfacesClearly(t *testing.T) {
	// A session whose volume row is gone must fail chunk ingest with a clear
	// storage error instead of a generic 500 or silent data loss.
	h := newHarness(t)
	video := makeWebM(t)
	imp := h.uploadVocabulary("sign_id,label_ne\nS1,घर\n")
	p := h.participant()
	body, _ := json.Marshal(map[string]any{"participantId": p.ID, "vocabularyImportId": imp.ID})
	detail := decode[store.SessionDetail](t, h.do("POST", "/api/v1/sessions", bytes.NewReader(body), map[string]string{"Content-Type": "application/json"}))
	started := decode[store.SessionDetail](t, h.do("POST", "/api/v1/sessions/"+detail.ID+"/start", nil, nil))
	// Simulate drive removal: create a transient volume row, move the session to
	// it, then remove it so the session points at a volume that no longer
	// resolves (as if the registered drive vanished).
	db := h.st.DB()
	_, _ = db.ExecContext(context.Background(),
		`INSERT INTO volumes(id, label, root_path, mode, created_at_ms) VALUES('vol_missing','gone','/nowhere','external',0)`)
	_, _ = db.ExecContext(context.Background(), `UPDATE sessions SET volume_id='vol_missing' WHERE id=?`, detail.ID)
	_, _ = db.ExecContext(context.Background(), `DELETE FROM volumes WHERE id='vol_missing'`)
	url := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=1&sha256=%s&mediaMs=1500&wallMs=1", detail.ID, sum(video))
	r := h.do("POST", url, bytes.NewReader(video), map[string]string{"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/octet-stream"})
	if r.StatusCode != 503 {
		b, _ := io.ReadAll(r.Body)
		t.Fatalf("missing volume must be 503 storage_unavailable, got %d %s", r.StatusCode, b)
	}
	r.Body.Close()
}

// processApproved explicitly runs the processing pipeline and waits for the
// sample's clip/landmark assets to become ready.
func (h *harness) processApproved(t *testing.T, sessionID string) {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"scope": "approved"})
	r := h.do("POST", "/api/v1/sessions/"+sessionID+"/process", bytes.NewReader(body), map[string]string{"Content-Type": "application/json"})
	if r.StatusCode != 202 {
		b, _ := io.ReadAll(r.Body)
		t.Fatalf("process %d: %s", r.StatusCode, b)
	}
	resp := decode[struct {
		Queued int `json:"queued"`
	}](t, r)
	_ = resp
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		r := h.do("GET", "/api/v1/sessions/"+sessionID+"/processing-summary", nil, nil)
		counts := decode[map[string]int](t, r)
		if counts["queued"] == 0 && counts["processing"] == 0 && counts["ready"] > 0 {
			return
		}
		time.Sleep(250 * time.Millisecond)
	}
	t.Fatal("processing did not reach ready")
}

func TestProcessingVersionSafetyAndLandmarks(t *testing.T) {
	h := newHarness(t)
	video := makeWebM(t)
	imp := h.uploadVocabulary("sign_id,label_ne,label_en\nS1,घर,House\nS2,खाना,Food\n")
	p := h.participant()
	body, _ := json.Marshal(map[string]any{"participantId": p.ID, "vocabularyImportId": imp.ID})
	detail := decode[store.SessionDetail](t, h.do("POST", "/api/v1/sessions", bytes.NewReader(body), map[string]string{"Content-Type": "application/json"}))
	started := decode[store.SessionDetail](t, h.do("POST", "/api/v1/sessions/"+detail.ID+"/start", nil, nil))
	url := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=1&sha256=%s&mediaMs=1500&wallMs=1", detail.ID, sum(video))
	h.do("POST", url, bytes.NewReader(video), map[string]string{"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/octet-stream"}).Body.Close()
	ev := map[string]any{"seq": 1, "clientEventId": "e1", "type": "next", "labelOrdinal": 1, "repetitionIndex": 1, "mediaMs": 1500, "wallMs": 1}
	b, _ := json.Marshal(ev)
	h.do("POST", "/api/v1/sessions/"+detail.ID+"/events", bytes.NewReader(b), map[string]string{"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/json"}).Body.Close()
	h.do("POST", "/api/v1/sessions/"+detail.ID+"/finish", nil, nil).Body.Close()
	deadline := time.Now().Add(30 * time.Second)
	var sample store.Sample
	for time.Now().Before(deadline) {
		var s struct {
			Samples []store.Sample `json:"samples"`
		}
		r := h.do("GET", "/api/v1/samples?sessionId="+detail.ID, nil, nil)
		s = decode[struct {
			Samples []store.Sample `json:"samples"`
		}](t, r)
		if len(s.Samples) > 0 {
			pos := positiveSamples(s.Samples)
			if len(pos) == 1 && pos[0].State == "proposed" {
				sample = pos[0]
				break
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	if sample.ID == "" {
		t.Fatal("no proposed sample")
	}
	// Approve then explicitly process.
	cur := decode[store.SampleDetail](t, h.do("GET", "/api/v1/samples/"+sample.ID, nil, nil))
	patch, _ := json.Marshal(map[string]any{"expectedVersion": cur.Version, "state": "reviewed"})
	if r := h.do("PATCH", "/api/v1/samples/"+sample.ID, bytes.NewReader(patch), map[string]string{"Content-Type": "application/json"}); r.StatusCode != 200 {
		b, _ := io.ReadAll(r.Body)
		t.Fatalf("approve %d %s", r.StatusCode, b)
	}
	// Seed a synthetic features artifact so landmark slicing is exercised.
	root, _ := h.st.SessionVolumeRoot(context.Background(), detail.ID)
	featDir := filepath.Join(root, "sessions", detail.ID, "features")
	if err := os.MkdirAll(featDir, 0o755); err != nil {
		t.Fatal(err)
	}
	var feat strings.Builder
	for tms := 0; tms <= 3000; tms += 100 {
		feat.WriteString(fmt.Sprintf(`{"tMs":%d,"hands":{"left":[{"x":0.4,"y":0.5,"z":0}],"right":[{"x":0.6,"y":0.5,"z":0}]},"pose":[{"x":0.5,"y":0.5,"z":0}],"face":[{"x":0.5,"y":0.4,"z":0}],"coverage":{"hands":1,"pose":1,"face":1}}`+"\n", tms))
	}
	featPath := filepath.Join(featDir, "features-v1.jsonl")
	if err := os.WriteFile(featPath, []byte(feat.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := h.st.InsertAsset(context.Background(), store.MediaAsset{
		SessionID: detail.ID, Kind: "features", RelPath: "sessions/" + detail.ID + "/features/features-v1.jsonl",
		Format: "jsonl", Model: "test-model", ModelVersion: "test-v1",
	}); err != nil {
		t.Fatal(err)
	}
	h.processApproved(t, detail.ID)
	if a, err := h.st.Asset(context.Background(), detail.ID, "landmarks", sample.ID); err != nil || a.Bytes == 0 {
		t.Fatalf("landmark asset missing: %v", err)
	}
	// Editing the processed annotation must mark processing outdated and make the
	// old clip ineligible for the new version.
	cur = decode[store.SampleDetail](t, h.do("GET", "/api/v1/samples/"+sample.ID, nil, nil))
	trim, _ := json.Marshal(map[string]any{"expectedVersion": cur.Version, "startMs": *cur.StartMs + 100, "endMs": *cur.EndMs - 100})
	if r := h.do("PATCH", "/api/v1/samples/"+sample.ID, bytes.NewReader(trim), map[string]string{"Content-Type": "application/json"}); r.StatusCode != 200 {
		b, _ := io.ReadAll(r.Body)
		t.Fatalf("trim %d %s", r.StatusCode, b)
	}
	if r := h.do("GET", "/api/v1/samples/"+sample.ID+"/clip", nil, nil); r.StatusCode != 409 {
		t.Fatalf("stale clip must be 409 after edit, got %d", r.StatusCode)
	} else {
		r.Body.Close()
	}
	// Re-approve without processing: export must exclude (actionable reason), not render.
	cur = decode[store.SampleDetail](t, h.do("GET", "/api/v1/samples/"+sample.ID, nil, nil))
	reapprove, _ := json.Marshal(map[string]any{"expectedVersion": cur.Version, "state": "reviewed"})
	h.do("PATCH", "/api/v1/samples/"+sample.ID, bytes.NewReader(reapprove), map[string]string{"Content-Type": "application/json"}).Body.Close()
	expBody, _ := json.Marshal(map[string]any{"name": "no assets", "filters": map[string]any{}})
	r := h.do("POST", "/api/v1/exports", bytes.NewReader(expBody), map[string]string{"Content-Type": "application/json"})
	exp := decode[store.Export](t, r)
	var done store.Export
	for time.Now().Before(deadline) {
		done = decode[store.Export](t, h.do("GET", "/api/v1/exports/"+exp.ID, nil, nil))
		if done.State == "succeeded" || done.State == "failed" {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if done.State != "succeeded" || done.SampleCount != 0 || done.ExcludedCount == 0 {
		t.Fatalf("unprocessed sample must be excluded, got %+v", done)
	}
	// Reprocess and export again: now eligible, and validation passes.
	h.processApproved(t, detail.ID)
	exp2Body, _ := json.Marshal(map[string]any{"name": "valid export", "filters": map[string]any{"format": "both", "includeNegatives": true}})
	exp2 := decode[store.Export](t, h.do("POST", "/api/v1/exports", bytes.NewReader(exp2Body), map[string]string{"Content-Type": "application/json"}))
	var done2 store.Export
	for time.Now().Before(deadline) {
		done2 = decode[store.Export](t, h.do("GET", "/api/v1/exports/"+exp2.ID, nil, nil))
		if done2.State == "succeeded" || done2.State == "failed" {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if done2.State != "succeeded" || done2.SampleCount != 1 {
		t.Fatalf("reprocessed export failed: %+v", done2)
	}
	validation := decode[struct {
		Valid bool `json:"valid"`
	}](t, h.do("POST", "/api/v1/exports/"+exp2.ID+"/validate", nil, nil))
	if !validation.Valid {
		t.Fatal("dataset validation failed")
	}
}
