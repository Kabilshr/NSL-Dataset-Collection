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
	"testing"
	"time"

	"nslcollector/internal/api"
	"nslcollector/internal/app"
	"nslcollector/internal/events"
	"nslcollector/internal/jobs"
	"nslcollector/internal/media"
	"nslcollector/internal/store"
)

type harness struct {
	t      *testing.T
	dir    string
	st     *store.Store
	srv    *httptest.Server
	client *http.Client
	state  *app.App
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.EnsureDefaultVolume(context.Background(), dir); err != nil {
		t.Fatal(err)
	}
	a := &app.App{Store: st, Tools: media.Locate("", ""), Bus: events.NewBus(), DataDir: dir, Version: "test", Log: discardLogger()}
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
	t.Helper()
	tools := media.Locate("", "")
	if !tools.Available() {
		t.Skip("ffmpeg not available")
	}
	out := filepath.Join(t.TempDir(), "clip.webm")
	cmd := exec.Command(tools.FFmpeg, "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc=size=320x240:rate=15", "-t", "2",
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

	chunkURL := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=1&sha256=%s&mediaMs=0&wallMs=%d", detail.ID, sum(video), time.Now().UnixMilli())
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
	badURL := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=3&sha256=%s&mediaMs=0&wallMs=1", detail.ID, sum(video))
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
		if samples.Total > 0 && samples.Samples[0].State == "proposed" {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if samples.Total != 1 || samples.Samples[0].State != "proposed" {
		t.Fatalf("proposal not produced: %+v", samples)
	}
	s := samples.Samples[0]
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
