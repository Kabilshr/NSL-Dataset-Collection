package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"nslcollector/internal/app"
	"nslcollector/internal/media"
	"nslcollector/internal/store"
)

// Synthetic fixtures only: the renderer is replaced with a writer of fake JPEG
// bytes so the tests never need a real video, and one optional test exercises
// the real FFmpeg command when a local binary exists.

var thumbFakeJPEG = []byte{0xFF, 0xD8, 0xFF, 0xE0, 'N', 'S', 'L', 0xFF, 0xD9}

type thumbHarness struct {
	t             *testing.T
	st            *store.Store
	root          string
	volumeID      string
	sessionID     string
	sampleID      string
	sourceRel     string
	sourcePath    string
	participantID string
	vocabImportID string
	srv           *httptest.Server
	client        *http.Client
	host          *Server
}

func thumbPtr(v int64) *int64 { return &v }

func newThumbHarness(t *testing.T) *thumbHarness {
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
	p, err := st.CreateParticipant(ctx, "TH01", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true, ScopeRetention: true}); err != nil {
		t.Fatal(err)
	}
	imp, err := st.SaveVocabularyImport(ctx, "v.csv", "sha", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "नमस्ते", LabelEn: "Hello"},
	})
	if err != nil {
		t.Fatal(err)
	}
	detail, _, err := st.CreateSession(ctx, store.SessionCreateInput{
		ParticipantID: p.ID, VocabularyImportID: imp.ID, TargetRepetitions: 2,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.StartSession(ctx, detail.ID); err != nil {
		t.Fatal(err)
	}
	sourceRel := "sessions/" + detail.ID + "/source/source.webm"
	sourcePath := filepath.Join(vol.RootPath, filepath.FromSlash(sourceRel))
	if err := os.MkdirAll(filepath.Dir(sourcePath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sourcePath, []byte("SYNTHETIC SOURCE BYTES"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: detail.ID, Kind: "source", RelPath: sourceRel,
		Bytes: 22, SHA256: "source-sha-0000000000000000", Format: "webm",
		DurationMs: thumbPtr(10000),
	}); err != nil {
		t.Fatal(err)
	}
	label, rep, mediaMs := 1, 1, int64(1200)
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: detail.ID, Seq: 1, ClientEventID: "e1", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &mediaMs, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	samples, _, err := st.ListSamples(ctx, detail.ID, "", "", 10, 0)
	if err != nil || len(samples) != 1 {
		t.Fatalf("samples=%d err=%v", len(samples), err)
	}
	sampleID := samples[0].ID
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE samples SET start_ms=2000, end_ms=4000, state='reviewed' WHERE id=?`, sampleID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE sessions SET state='completed' WHERE id=?`, detail.ID); err != nil {
		t.Fatal(err)
	}

	host := &Server{App: &app.App{Store: st, Tools: media.Tool{FFmpeg: "/synthetic/ffmpeg"}},
		Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	mux := http.NewServeMux()
	host.registerExplorerThumbnailRoutes(mux)
	ts := httptest.NewServer(mux)
	t.Cleanup(func() { ts.Close(); _ = st.Close() })
	return &thumbHarness{
		t: t, st: st, root: vol.RootPath, volumeID: vol.ID, sessionID: detail.ID, sampleID: sampleID,
		sourceRel: sourceRel, sourcePath: sourcePath,
		participantID: p.ID, vocabImportID: imp.ID,
		srv: ts, client: ts.Client(), host: host,
	}
}

type thumbCall struct {
	Src   string
	Out   string
	AtMs  int64
	Width int
}

// stubThumbRenderer installs the fake renderer and returns an accessor plus a
// counter reset helper. Calls are recorded under a mutex because handlers run
// on their own goroutines.
func stubThumbRenderer(t *testing.T, body []byte, err error) func() []thumbCall {
	t.Helper()
	var mu sync.Mutex
	calls := []thumbCall{}
	previous := explorerThumbnailRender
	explorerThumbnailRender = func(_ context.Context, _ media.Tool, src, out string, atMs int64, width int) error {
		mu.Lock()
		calls = append(calls, thumbCall{Src: src, Out: out, AtMs: atMs, Width: width})
		mu.Unlock()
		if err != nil {
			return err
		}
		return os.WriteFile(out, body, 0o644)
	}
	t.Cleanup(func() { explorerThumbnailRender = previous })
	snapshot := func() []thumbCall {
		mu.Lock()
		defer mu.Unlock()
		out := make([]thumbCall, len(calls))
		copy(out, calls)
		return out
	}
	return snapshot
}

func (h *thumbHarness) postJSON(path, body string) *http.Response {
	h.t.Helper()
	req, err := http.NewRequest("POST", h.srv.URL+path, strings.NewReader(body))
	if err != nil {
		h.t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := h.client.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	return resp
}

func (h *thumbHarness) get(path string, headers map[string]string) *http.Response {
	h.t.Helper()
	req, err := http.NewRequest("GET", h.srv.URL+path, nil)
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

func (h *thumbHarness) status(path string) (int, string, http.Header) {
	h.t.Helper()
	resp := h.get(path, nil)
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		h.t.Fatal(err)
	}
	return resp.StatusCode, string(raw), resp.Header
}

// startOtherRecording creates a second session in the recording state. It has
// no source asset and is never the target of the thumbnail request.
func (h *thumbHarness) startOtherRecording(t *testing.T) string {
	t.Helper()
	ctx := context.Background()
	detail, _, err := h.st.CreateSession(ctx, store.SessionCreateInput{
		ParticipantID: h.participantID, VocabularyImportID: h.vocabImportID, TargetRepetitions: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.StartSession(ctx, detail.ID); err != nil {
		t.Fatal(err)
	}
	return detail.ID
}

func (h *thumbHarness) setSessionState(t *testing.T, sessionID, state string) {
	t.Helper()
	if _, err := h.st.DB().Exec(`UPDATE sessions SET state=? WHERE id=?`, state, sessionID); err != nil {
		t.Fatal(err)
	}
}

func (h *thumbHarness) sampleURL() string {
	return "/api/v1/explorer/samples/" + h.sampleID + "/thumbnail"
}

func (h *thumbHarness) sessionURL() string {
	return "/api/v1/explorer/sessions/" + h.sessionID + "/thumbnail"
}

func thumbCacheFiles(t *testing.T, root string) []string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(root, "cache", "explorer-thumbs"))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		t.Fatal(err)
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

func TestExplorerThumbnailSampleAndSession(t *testing.T) {
	h := newThumbHarness(t)
	calls := stubThumbRenderer(t, thumbFakeJPEG, nil)

	status, body, header := h.status(h.sampleURL())
	if status != http.StatusOK {
		t.Fatalf("sample thumbnail status %d", status)
	}
	if body != string(thumbFakeJPEG) {
		t.Fatalf("sample thumbnail body %q", body)
	}
	if ct := header.Get("Content-Type"); ct != "image/jpeg" {
		t.Fatalf("content type %q", ct)
	}
	if got := header.Get("Cache-Control"); got != "private, no-store" {
		t.Fatalf("derived imagery must not be browser-cached: %q", got)
	}
	if header.Get("X-NSL-Thumbnail-From") != "source-recording" {
		t.Fatalf("source provenance missing: %v", header)
	}
	if header.Get("X-NSL-Thumbnail-Provenance") != "source-midpoint" {
		t.Fatalf("sample provenance %q", header.Get("X-NSL-Thumbnail-Provenance"))
	}
	if got := header.Get("X-NSL-Thumbnail-Frame-Ms"); got != "3000" {
		t.Fatalf("sample frame %q", got)
	}
	etag := header.Get("ETag")
	if etag == "" {
		t.Fatalf("etag missing")
	}

	callsNow := calls()
	if len(callsNow) != 1 {
		t.Fatalf("render calls=%d", len(callsNow))
	}
	if callsNow[0].AtMs != 3000 || callsNow[0].Width != explorerThumbnailWidth {
		t.Fatalf("render args: %+v", callsNow[0])
	}
	wantSrc, err := filepath.EvalSymlinks(h.sourcePath)
	if err != nil {
		t.Fatal(err)
	}
	if callsNow[0].Src != wantSrc {
		t.Fatalf("rendered from %q, want registered source %q", callsNow[0].Src, wantSrc)
	}
	if !strings.HasSuffix(callsNow[0].Out, ".part.jpg") {
		t.Fatalf("render target is not an atomic temp file: %q", callsNow[0].Out)
	}

	cached := thumbCacheFiles(t, h.root)
	if len(cached) != 1 || !strings.HasSuffix(cached[0], "-3000.jpg") {
		t.Fatalf("cache files: %v", cached)
	}
	if runtime.GOOS != "windows" {
		dirInfo, err := os.Stat(filepath.Join(h.root, "cache", "explorer-thumbs"))
		if err != nil {
			t.Fatal(err)
		}
		if dirInfo.Mode().Perm()&0o077 != 0 {
			t.Fatalf("cache directory is group/other accessible: %v", dirInfo.Mode().Perm())
		}
		fileInfo, err := os.Stat(filepath.Join(h.root, "cache", "explorer-thumbs", cached[0]))
		if err != nil {
			t.Fatal(err)
		}
		if fileInfo.Mode().Perm()&0o077 != 0 {
			t.Fatalf("cached thumbnail is group/other accessible: %v", fileInfo.Mode().Perm())
		}
	}

	// Cached stills are served without another FFmpeg invocation.
	status, body, header = h.status(h.sampleURL())
	if status != http.StatusOK || body != string(thumbFakeJPEG) || len(calls()) != 1 {
		t.Fatalf("cache hit: status=%d calls=%d", status, len(calls()))
	}
	resp := h.get(h.sampleURL(), map[string]string{"If-None-Match": header.Get("ETag")})
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotModified {
		t.Fatalf("conditional status %d", resp.StatusCode)
	}

	// Session still: midpoint of the registered source duration.
	status, _, header = h.status(h.sessionURL())
	if status != http.StatusOK {
		t.Fatalf("session thumbnail status %d", status)
	}
	if header.Get("X-NSL-Thumbnail-Provenance") != "session-midpoint" {
		t.Fatalf("session provenance %q", header.Get("X-NSL-Thumbnail-Provenance"))
	}
	if got := header.Get("X-NSL-Thumbnail-Frame-Ms"); got != "5000" {
		t.Fatalf("session frame %q", got)
	}
	callsNow = calls()
	if len(callsNow) != 2 || callsNow[1].AtMs != 5000 {
		t.Fatalf("session render: %+v", callsNow)
	}

	// Browsing thumbnails must not enqueue jobs (and never creates clips).
	jobs, err := h.st.ListJobs(context.Background(), "", 500)
	if err != nil {
		t.Fatal(err)
	}
	if len(jobs) != 0 {
		t.Fatalf("thumbnail requests enqueued %d jobs", len(jobs))
	}
}

func TestExplorerThumbnailBoundsAndRegistration(t *testing.T) {
	h := newThumbHarness(t)
	stubThumbRenderer(t, thumbFakeJPEG, nil)
	ctx := context.Background()

	// Unknown ids never resolve to a file.
	for _, path := range []string{
		"/api/v1/explorer/samples/smp_unknown/thumbnail",
		"/api/v1/explorer/sessions/ses_unknown/thumbnail",
	} {
		if status, _, _ := h.status(path); status != http.StatusNotFound {
			t.Fatalf("%s: status %d", path, status)
		}
	}

	// Active recordings are refused before any decode starts.
	for _, state := range []string{"recording", "paused", "finalizing"} {
		if _, err := h.st.DB().ExecContext(ctx, `UPDATE sessions SET state=? WHERE id=?`, state, h.sessionID); err != nil {
			t.Fatal(err)
		}
		if status, _, _ := h.status(h.sampleURL()); status != http.StatusConflict {
			t.Fatalf("state %s: status %d", state, status)
		}
	}
	if _, err := h.st.DB().ExecContext(ctx, `UPDATE sessions SET state='completed' WHERE id=?`, h.sessionID); err != nil {
		t.Fatal(err)
	}
	if files := thumbCacheFiles(t, h.root); len(files) != 0 {
		t.Fatalf("refused requests wrote cache: %v", files)
	}

	// Unknown source duration is a conflict, not a guess.
	if _, err := h.st.DB().ExecContext(ctx, `UPDATE media_assets SET duration_ms=NULL WHERE session_id=? AND kind='source'`, h.sessionID); err != nil {
		t.Fatal(err)
	}
	if status, _, _ := h.status(h.sampleURL()); status != http.StatusConflict {
		t.Fatalf("unknown duration status %d", status)
	}
	if _, err := h.st.DB().ExecContext(ctx, `UPDATE media_assets SET duration_ms=10000 WHERE session_id=? AND kind='source'`, h.sessionID); err != nil {
		t.Fatal(err)
	}

	// Unset and malformed sample intervals are rejected.
	for _, tc := range []struct{ name, set string }{
		{"missing bounds", "start_ms=NULL, end_ms=NULL"},
		{"inverted bounds", "start_ms=4000, end_ms=4000"},
		{"outside source", "start_ms=12000, end_ms=13000"},
		{"negative start", "start_ms=-5, end_ms=1000"},
	} {
		if _, err := h.st.DB().ExecContext(ctx, `UPDATE samples SET `+tc.set+` WHERE id=?`, h.sampleID); err != nil {
			t.Fatal(err)
		}
		if status, _, _ := h.status(h.sampleURL()); status != http.StatusConflict {
			t.Fatalf("%s: status %d", tc.name, status)
		}
	}
	if _, err := h.st.DB().ExecContext(ctx, `UPDATE samples SET start_ms=2000, end_ms=4000 WHERE id=?`, h.sampleID); err != nil {
		t.Fatal(err)
	}

	// A registered source that resolves through a symlink outside the volume is
	// not decoded.
	outside := filepath.Join(t.TempDir(), "outside.webm")
	if err := os.WriteFile(outside, []byte("OUTSIDE"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(h.sourcePath); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, h.sourcePath); err != nil {
		t.Fatal(err)
	}
	if status, body, _ := h.status(h.sampleURL()); status != http.StatusNotFound {
		t.Fatalf("symlink escape: status %d body %s", status, body)
	}
}

func TestExplorerThumbnailBusyAndNoQueue(t *testing.T) {
	h := newThumbHarness(t)
	started := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	previous := explorerThumbnailRender
	explorerThumbnailRender = func(_ context.Context, _ media.Tool, _, out string, _ int64, _ int) error {
		once.Do(func() { close(started) })
		<-release
		return os.WriteFile(out, thumbFakeJPEG, 0o644)
	}
	t.Cleanup(func() { explorerThumbnailRender = previous })

	firstDone := make(chan int, 1)
	go func() {
		resp, err := h.client.Get(h.srv.URL + h.sampleURL())
		if err != nil {
			firstDone <- -1
			return
		}
		resp.Body.Close()
		firstDone <- resp.StatusCode
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("renderer never started")
	}

	// A concurrent request is shed immediately: no wait, no queue.
	status, body, header := h.status(h.sessionURL())
	if status != http.StatusServiceUnavailable {
		t.Fatalf("busy status %d body %s", status, body)
	}
	if header.Get("Retry-After") == "" {
		t.Fatalf("busy response lacks Retry-After")
	}
	var apiErr struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(body), &apiErr); err != nil || apiErr.Error.Code != "busy" {
		t.Fatalf("busy error body: %s", body)
	}

	close(release)
	if got := <-firstDone; got != http.StatusOK {
		t.Fatalf("first request status %d", got)
	}

	// A cached still is served even while the generation slot is held.
	explorerThumbnailSem <- struct{}{}
	status, _, _ = h.status(h.sampleURL())
	<-explorerThumbnailSem
	if status != http.StatusOK {
		t.Fatalf("cache hit while busy: status %d", status)
	}
}

func TestExplorerThumbnailYieldsToAnyActiveRecording(t *testing.T) {
	h := newThumbHarness(t)
	calls := stubThumbRenderer(t, thumbFakeJPEG, nil)

	other := h.startOtherRecording(t)
	status, body, _ := h.status(h.sampleURL())
	if status != http.StatusConflict {
		t.Fatalf("active other session: status %d body %s", status, body)
	}
	if !strings.Contains(body, "recording is in progress") {
		t.Fatalf("active other session: unexpected body %s", body)
	}
	if got := calls(); len(got) != 0 {
		t.Fatalf("generation ran while another session recorded: %+v", got)
	}
	if files := thumbCacheFiles(t, h.root); len(files) != 0 {
		t.Fatalf("refused request wrote cache: %v", files)
	}

	// The target guard still applies to the recording session itself.
	if status, _, _ := h.status("/api/v1/explorer/sessions/" + other + "/thumbnail"); status != http.StatusConflict {
		t.Fatalf("recording target status %d", status)
	}

	// Settle the other session, populate the cache, then let it record again:
	// the cached still keeps being served because no FFmpeg is spawned.
	h.setSessionState(t, other, "completed")
	if status, body, _ := h.status(h.sampleURL()); status != http.StatusOK {
		t.Fatalf("settled status %d body %s", status, body)
	}
	if got := calls(); len(got) != 1 {
		t.Fatalf("render calls after settle: %d", len(got))
	}
	h.setSessionState(t, other, "recording")
	if status, _, _ := h.status(h.sampleURL()); status != http.StatusOK {
		t.Fatalf("cached serve while recording: status %d", status)
	}
	if got := calls(); len(got) != 1 {
		t.Fatalf("cache hit spawned FFmpeg while recording: %d", len(got))
	}
	// A different, uncached still needs generation and is refused even though
	// the target session itself is settled.
	status, _, _ = h.status("/api/v1/explorer/sessions/" + h.sessionID + "/thumbnail")
	if status != http.StatusConflict {
		t.Fatalf("uncached still while another session records: status %d", status)
	}
	if got := calls(); len(got) != 1 {
		t.Fatalf("global guard did not prevent FFmpeg: %d calls", len(got))
	}
}

func TestExplorerThumbnailRenderFailure(t *testing.T) {
	h := newThumbHarness(t)
	stubThumbRenderer(t, nil, errors.New("ffmpeg exploded"))
	if status, body, _ := h.status(h.sampleURL()); status != http.StatusConflict {
		t.Fatalf("render failure status %d body %s", status, body)
	}
	if files := thumbCacheFiles(t, h.root); len(files) != 0 {
		t.Fatalf("failed render published cache entries: %v", files)
	}

	// Zero-byte output is not published either.
	stubThumbRenderer(t, []byte{}, nil)
	if status, _, _ := h.status(h.sessionURL()); status != http.StatusConflict {
		t.Fatalf("empty render status %d", status)
	}
	if files := thumbCacheFiles(t, h.root); len(files) != 0 {
		t.Fatalf("empty render published cache entries: %v", files)
	}

	// Missing FFmpeg is surfaced as unavailable, not as a broken image.
	h.host.App.Tools = media.Tool{}
	if status, _, header := h.status(h.sampleURL()); status != http.StatusServiceUnavailable || header.Get("Retry-After") == "" {
		t.Fatalf("unavailable status %d", status)
	}
}

func TestExplorerThumbnailRenderRealSource(t *testing.T) {
	tools := media.Locate("", "")
	if !tools.Available() {
		t.Skip("ffmpeg not available")
	}
	dir := t.TempDir()
	src := filepath.Join(dir, "source.mp4")
	cmd := exec.Command(tools.FFmpeg, "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "testsrc=size=160x120:rate=10", "-t", "2",
		"-c:v", "mpeg4", "-an", src)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Skipf("no usable mpeg4 encoder: %v %s", err, out)
	}
	out := filepath.Join(dir, "still.part.jpg")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := renderExplorerThumbnail(ctx, tools, src, out, 1000, explorerThumbnailWidth); err != nil {
		t.Fatalf("render: %v", err)
	}
	info, err := os.Stat(out)
	if err != nil {
		t.Fatal(err)
	}
	if info.Size() < 512 {
		t.Fatalf("still too small: %d bytes", info.Size())
	}
	raw, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	if len(raw) < 2 || raw[0] != 0xFF || raw[1] != 0xD8 {
		t.Fatalf("not a JPEG: %x", raw[:2])
	}
}

func writeThumbCacheFile(t *testing.T, dir, name string, size int, modified time.Time) string {
	t.Helper()
	full := filepath.Join(dir, name)
	if err := os.WriteFile(full, make([]byte, size), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(full, modified, modified); err != nil {
		t.Fatal(err)
	}
	return full
}

func TestExplorerThumbnailCacheCleanupRetention(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "cache", "explorer-thumbs")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	writeThumbCacheFile(t, dir, "a-1-1000.jpg", 100, now.Add(-48*time.Hour)) // over TTL
	writeThumbCacheFile(t, dir, "b-2-2000.jpg", 100, now.Add(-12*time.Hour))
	writeThumbCacheFile(t, dir, "c-3-3000.jpg", 100, now.Add(-2*time.Hour))
	writeThumbCacheFile(t, dir, "d-4-4000.jpg", 100, now.Add(-time.Hour))
	writeThumbCacheFile(t, dir, "f-5-5000.jpg", 100, now.Add(-30*time.Minute))
	writeThumbCacheFile(t, dir, "e-6-6000.jpg", 100, now.Add(-5*time.Minute))
	writeThumbCacheFile(t, dir, "crashed.deadbeef.part.jpg", 10, now.Add(-2*time.Hour))
	writeThumbCacheFile(t, dir, "inflight.cafebabe.part.jpg", 10, now.Add(-5*time.Minute))
	notes := writeThumbCacheFile(t, dir, "notes.txt", 10, now.Add(-72*time.Hour))
	subdir := filepath.Join(dir, "subdir")
	if err := os.Mkdir(subdir, 0o700); err != nil {
		t.Fatal(err)
	}
	outsideDir := t.TempDir()
	outside := filepath.Join(outsideDir, "outside.jpg")
	if err := os.WriteFile(outside, []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link.jpg")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}

	limits := explorerThumbnailCacheLimits{
		MaxAge: 24 * time.Hour, TempMaxAge: time.Hour,
		MaxEntries: 3, MaxBytes: 1 << 20, ScanLimit: 128,
	}
	if removed := cleanupExplorerThumbnailCache(root, now, limits); removed != 5 {
		t.Fatalf("removed=%d want 5 (aged entry, aged temp, symlink, two over count)", removed)
	}
	remaining, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]bool{}
	for _, e := range remaining {
		names[e.Name()] = true
	}
	for _, want := range []string{"d-4-4000.jpg", "f-5-5000.jpg", "e-6-6000.jpg", "inflight.cafebabe.part.jpg", "notes.txt", "subdir"} {
		if !names[want] {
			t.Fatalf("missing retained entry %q in %v", want, names)
		}
	}
	for _, gone := range []string{"a-1-1000.jpg", "b-2-2000.jpg", "c-3-3000.jpg", "crashed.deadbeef.part.jpg", "link.jpg"} {
		if names[gone] {
			t.Fatalf("entry %q was not removed: %v", gone, names)
		}
	}
	if names["notes.txt"] == false {
		t.Fatalf("non-JPEG file was removed")
	}
	if _, err := os.Stat(outside); err != nil {
		t.Fatalf("symlink target was modified: %v", err)
	}
	if info, err := os.Stat(notes); err != nil || !info.Mode().IsRegular() {
		t.Fatalf("non-JPEG entry changed: %v", err)
	}
}

func TestExplorerThumbnailCacheCleanupByteBound(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "cache", "explorer-thumbs")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	writeThumbCacheFile(t, dir, "a-1-1.jpg", 500, now.Add(-4*time.Minute))
	writeThumbCacheFile(t, dir, "b-2-2.jpg", 500, now.Add(-3*time.Minute))
	writeThumbCacheFile(t, dir, "c-3-3.jpg", 500, now.Add(-2*time.Minute))
	writeThumbCacheFile(t, dir, "d-4-4.jpg", 500, now.Add(-time.Minute))
	limits := explorerThumbnailCacheLimits{
		MaxAge: time.Hour, TempMaxAge: time.Hour,
		MaxEntries: 10, MaxBytes: 1200, ScanLimit: 128,
	}
	if removed := cleanupExplorerThumbnailCache(root, now, limits); removed != 2 {
		t.Fatalf("removed=%d want 2", removed)
	}
	remaining, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(remaining) != 2 || remaining[0].Name() != "c-3-3.jpg" || remaining[1].Name() != "d-4-4.jpg" {
		t.Fatalf("remaining=%v want c,d", remaining)
	}
}

func TestExplorerThumbnailCacheCleanupRefusesLinkedCacheDir(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	outsideFile := filepath.Join(outside, "keep.jpg")
	if err := os.WriteFile(outsideFile, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "cache"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "cache", "explorer-thumbs")); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	if removed := cleanupExplorerThumbnailCache(root, now, explorerThumbnailDefaultLimits); removed != 0 {
		t.Fatalf("cleanup removed %d entries through a linked cache directory", removed)
	}
	if _, err := os.Stat(outsideFile); err != nil {
		t.Fatalf("outside file was removed: %v", err)
	}
}

func TestExplorerThumbnailExpiredCacheRegenerates(t *testing.T) {
	h := newThumbHarness(t)
	calls := stubThumbRenderer(t, thumbFakeJPEG, nil)
	if status, _, _ := h.status(h.sampleURL()); status != http.StatusOK {
		t.Fatalf("first status %d", status)
	}
	files := thumbCacheFiles(t, h.root)
	if len(files) != 1 {
		t.Fatalf("cache files: %v", files)
	}
	full := filepath.Join(h.root, "cache", "explorer-thumbs", files[0])
	old := time.Now().Add(-30 * 24 * time.Hour)
	if err := os.Chtimes(full, old, old); err != nil {
		t.Fatal(err)
	}
	// The request path throttles scans; reset the per-volume gate to exercise
	// the call site deterministically.
	explorerThumbnailCleanupGate.mu.Lock()
	explorerThumbnailCleanupGate.last[h.root] = time.Time{}
	explorerThumbnailCleanupGate.mu.Unlock()

	if status, _, _ := h.status(h.sampleURL()); status != http.StatusOK {
		t.Fatalf("second status %d", status)
	}
	if got := calls(); len(got) != 2 {
		t.Fatalf("expired cache was served instead of regenerated: calls=%d", len(got))
	}
}

func TestExplorerThumbnailCancelsWhenRecordingStarts(t *testing.T) {
	h := newThumbHarness(t)
	started := make(chan struct{})
	previous := explorerThumbnailRender
	explorerThumbnailRender = func(ctx context.Context, _ media.Tool, _, _ string, _ int64, _ int) error {
		close(started)
		<-ctx.Done()
		return ctx.Err()
	}
	t.Cleanup(func() { explorerThumbnailRender = previous })

	type result struct {
		status int
		body   string
	}
	done := make(chan result, 1)
	go func() {
		resp := h.get(h.sampleURL(), nil)
		raw, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		done <- result{status: resp.StatusCode, body: string(raw)}
	}()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("renderer never started")
	}
	h.startOtherRecording(t)
	if _, release, err := h.st.BeginBackgroundMedia(context.Background()); !errors.Is(err, store.ErrBackgroundBusy) {
		if release != nil {
			release()
		}
		t.Fatalf("new background work admitted during recording: %v", err)
	}
	select {
	case got := <-done:
		if got.status != http.StatusConflict || !strings.Contains(got.body, "recording started") {
			t.Fatalf("cancelled generation status=%d body=%s", got.status, got.body)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("in-flight generation was not cancelled after recording started")
	}
	if files := thumbCacheFiles(t, h.root); len(files) != 0 {
		t.Fatalf("cancelled generation published cache: %v", files)
	}
}

type thumbClearResult struct {
	VolumeID  string `json:"volumeId"`
	Removed   int    `json:"removed"`
	Scanned   int    `json:"scanned"`
	Failed    int    `json:"failed"`
	Truncated bool   `json:"truncated"`
	Note      string `json:"note"`
}

func (h *thumbHarness) clearCache(t *testing.T, body string) (int, thumbClearResult) {
	t.Helper()
	resp := h.postJSON("/api/v1/explorer/thumbnail-cache/clear", body)
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	var out thumbClearResult
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("clear response %q: %v", raw, err)
		}
	}
	return resp.StatusCode, out
}

func TestExplorerThumbnailCacheClearExplicitPOST(t *testing.T) {
	h := newThumbHarness(t)
	stubThumbRenderer(t, thumbFakeJPEG, nil)
	if status, _, _ := h.status(h.sampleURL()); status != http.StatusOK {
		t.Fatalf("seed thumbnail status %d", status)
	}
	cacheDir := filepath.Join(h.root, "cache", "explorer-thumbs")
	if files := thumbCacheFiles(t, h.root); len(files) != 1 {
		t.Fatalf("seed cache files: %v", files)
	}
	// Derived temporary, an unrelated non-JPEG in the same cache directory, a
	// cache-internal symlink, and a different cache namespace.
	writeThumbCacheFile(t, cacheDir, "crashed.deadbeef.part.jpg", 8, time.Now())
	keep := writeThumbCacheFile(t, cacheDir, "operator-note.txt", 8, time.Now())
	outsideDir := t.TempDir()
	outside := filepath.Join(outsideDir, "outside.jpg")
	if err := os.WriteFile(outside, []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(cacheDir, "linked.jpg")); err != nil {
		t.Fatal(err)
	}
	otherCache := filepath.Join(h.root, "cache", "thumbs", "keep.jpg")
	if err := os.MkdirAll(filepath.Dir(otherCache), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(otherCache, []byte("other"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Another registered volume must not be touched.
	otherRoot := t.TempDir()
	if _, err := h.st.CreateVolume(context.Background(), "secondary", otherRoot, "local"); err != nil {
		t.Fatal(err)
	}
	otherVolumeThumb := filepath.Join(otherRoot, "cache", "explorer-thumbs", "other.jpg")
	if err := os.MkdirAll(filepath.Dir(otherVolumeThumb), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(otherVolumeThumb, thumbFakeJPEG, 0o600); err != nil {
		t.Fatal(err)
	}

	// GET is not the explicit action and must not clear anything.
	if status, _, _ := h.status("/api/v1/explorer/thumbnail-cache/clear"); status != http.StatusMethodNotAllowed {
		t.Fatalf("GET clear status %d", status)
	}
	if files := thumbCacheFiles(t, h.root); len(files) != 4 {
		t.Fatalf("GET clear changed cache: %v", files)
	}

	status, out := h.clearCache(t, `{"volumeId":"`+h.volumeID+`"}`)
	if status != http.StatusOK {
		t.Fatalf("clear status %d", status)
	}
	if out.VolumeID != h.volumeID || out.Removed != 3 || out.Failed != 0 || out.Truncated {
		t.Fatalf("clear result: %+v", out)
	}
	remaining := thumbCacheFiles(t, h.root)
	if len(remaining) != 1 || remaining[0] != "operator-note.txt" {
		t.Fatalf("cache after clear: %v", remaining)
	}
	if _, err := os.Stat(keep); err != nil {
		t.Fatalf("non-JPEG cache entry was removed: %v", err)
	}
	if _, err := os.Stat(outside); err != nil {
		t.Fatalf("symlink target was touched: %v", err)
	}
	if _, err := os.Stat(otherCache); err != nil {
		t.Fatalf("other cache namespace was touched: %v", err)
	}
	if _, err := os.Stat(otherVolumeThumb); err != nil {
		t.Fatalf("another volume's cache was touched: %v", err)
	}
	if _, err := os.Stat(h.sourcePath); err != nil {
		t.Fatalf("source recording was touched: %v", err)
	}

	// Explicit volume validation.
	for _, tc := range []struct {
		body string
		want int
	}{
		{`{}`, http.StatusBadRequest},
		{`{"volumeId":""}`, http.StatusBadRequest},
		{`{"volumeId":"../../etc"}`, http.StatusBadRequest},
		{`{"volumeId":"vol_missing"}`, http.StatusNotFound},
	} {
		if status, _ := h.clearCache(t, tc.body); status != tc.want {
			t.Fatalf("body %s: status %d want %d", tc.body, status, tc.want)
		}
	}
}

func TestExplorerThumbnailCacheClearRefusesLinkedCache(t *testing.T) {
	h := newThumbHarness(t)
	stubThumbRenderer(t, thumbFakeJPEG, nil)
	if status, _, _ := h.status(h.sampleURL()); status != http.StatusOK {
		t.Fatalf("seed thumbnail status %d", status)
	}
	cacheDir := filepath.Join(h.root, "cache", "explorer-thumbs")
	if err := os.RemoveAll(cacheDir); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	outsideFile := filepath.Join(outside, "keep.jpg")
	if err := os.WriteFile(outsideFile, thumbFakeJPEG, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, cacheDir); err != nil {
		t.Fatal(err)
	}
	status, out := h.clearCache(t, `{"volumeId":"`+h.volumeID+`"}`)
	if status != http.StatusConflict || out.Removed != 0 {
		t.Fatalf("linked cache clear: status=%d result=%+v", status, out)
	}
	if _, err := os.Stat(outsideFile); err != nil {
		t.Fatalf("outside file was removed through linked cache: %v", err)
	}
	if _, err := os.Stat(h.sourcePath); err != nil {
		t.Fatalf("source recording was touched: %v", err)
	}
}

func TestExplorerThumbnailCacheClearBusy(t *testing.T) {
	h := newThumbHarness(t)
	stubThumbRenderer(t, thumbFakeJPEG, nil)
	if status, _, _ := h.status(h.sampleURL()); status != http.StatusOK {
		t.Fatalf("seed thumbnail status %d", status)
	}
	explorerThumbnailSem <- struct{}{}
	status, _ := h.clearCache(t, `{"volumeId":"`+h.volumeID+`"}`)
	<-explorerThumbnailSem
	if status != http.StatusConflict {
		t.Fatalf("busy clear status %d", status)
	}
	if files := thumbCacheFiles(t, h.root); len(files) != 1 {
		t.Fatalf("busy clear changed cache: %v", files)
	}
}

func TestExplorerThumbnailCacheClearBoundedRetry(t *testing.T) {
	root := t.TempDir()
	cacheDir := filepath.Join(root, "cache", "explorer-thumbs")
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	writeThumbCacheFile(t, cacheDir, "a-1-1.jpg", 16, now)
	writeThumbCacheFile(t, cacheDir, "b-2-2.jpg", 16, now)
	writeThumbCacheFile(t, cacheDir, "c-3-3.jpg", 16, now)
	keep := writeThumbCacheFile(t, cacheDir, "keep.txt", 8, now)
	removed, scanned, failed, truncated, err := clearExplorerThumbnailCache(root, 2)
	if err != nil || removed != 2 || scanned != 2 || failed != 0 || !truncated {
		t.Fatalf("bounded clear: removed=%d scanned=%d failed=%d truncated=%v err=%v", removed, scanned, failed, truncated, err)
	}
	if files := thumbCacheFiles(t, root); len(files) != 2 {
		t.Fatalf("bounded clear left %v", files)
	}
	removed, scanned, failed, truncated, err = clearExplorerThumbnailCache(root, 2)
	if err != nil || removed != 1 || scanned != 2 || failed != 0 || truncated {
		t.Fatalf("retry clear: removed=%d scanned=%d failed=%d truncated=%v err=%v", removed, scanned, failed, truncated, err)
	}
	if _, err := os.Stat(keep); err != nil {
		t.Fatalf("non-JPEG entry was removed: %v", err)
	}
}

func TestExplorerThumbnailCleanupSkipsWhileRecording(t *testing.T) {
	h := newThumbHarness(t)
	calls := stubThumbRenderer(t, thumbFakeJPEG, nil)
	if status, _, _ := h.status(h.sampleURL()); status != http.StatusOK {
		t.Fatalf("seed thumbnail status %d", status)
	}
	files := thumbCacheFiles(t, h.root)
	if len(files) != 1 {
		t.Fatalf("seed cache files: %v", files)
	}
	old := time.Now().Add(-30 * 24 * time.Hour)
	if err := os.Chtimes(filepath.Join(h.root, "cache", "explorer-thumbs", files[0]), old, old); err != nil {
		t.Fatal(err)
	}
	resetThumbCleanupGate(h.root)

	other := h.startOtherRecording(t)
	if status, _, _ := h.status(h.sampleURL()); status != http.StatusOK {
		t.Fatalf("cached thumbnail during recording status %d", status)
	}
	if got := calls(); len(got) != 1 {
		t.Fatalf("cache hit during recording rendered again: %d", len(got))
	}
	if files := thumbCacheFiles(t, h.root); len(files) != 1 {
		t.Fatalf("retention cleanup ran during recording: %v", files)
	}

	h.setSessionState(t, other, "completed")
	resetThumbCleanupGate(h.root)
	if status, _, _ := h.status(h.sampleURL()); status != http.StatusOK {
		t.Fatalf("post-recording status %d", status)
	}
	if got := calls(); len(got) != 2 {
		t.Fatalf("expired still was not regenerated after recording: calls=%d", len(got))
	}
}

func TestExplorerThumbnailCacheClearRefusedDuringRecording(t *testing.T) {
	h := newThumbHarness(t)
	stubThumbRenderer(t, thumbFakeJPEG, nil)
	if status, _, _ := h.status(h.sampleURL()); status != http.StatusOK {
		t.Fatalf("seed thumbnail status %d", status)
	}
	other := h.startOtherRecording(t)
	status, out := h.clearCache(t, `{"volumeId":"`+h.volumeID+`"}`)
	if status != http.StatusConflict || out.Removed != 0 {
		t.Fatalf("clear during recording: status=%d result=%+v", status, out)
	}
	if files := thumbCacheFiles(t, h.root); len(files) != 1 {
		t.Fatalf("clear during recording changed cache: %v", files)
	}
	h.setSessionState(t, other, "completed")
	status, out = h.clearCache(t, `{"volumeId":"`+h.volumeID+`"}`)
	if status != http.StatusOK || out.Removed != 1 {
		t.Fatalf("clear after recording: status=%d result=%+v", status, out)
	}
}

func resetThumbCleanupGate(root string) {
	explorerThumbnailCleanupGate.mu.Lock()
	explorerThumbnailCleanupGate.last[root] = time.Time{}
	explorerThumbnailCleanupGate.mu.Unlock()
}

func TestThumbnailCachesRequireActiveRetentionConsent(t *testing.T) {
	h := newThumbHarness(t)
	stubThumbRenderer(t, thumbFakeJPEG, nil)
	if status, body, _ := h.status(h.sampleURL()); status != http.StatusOK {
		t.Fatalf("initial thumbnail status=%d body=%s", status, body)
	}
	session, err := h.st.GetSession(context.Background(), h.sessionID)
	if err != nil {
		t.Fatal(err)
	}
	consents, err := h.st.ListConsents(context.Background(), session.ParticipantID)
	if err != nil || len(consents) != 1 {
		t.Fatalf("consents: %+v %v", consents, err)
	}
	if _, err := h.st.DB().Exec(`UPDATE consents SET revoked_at_ms=? WHERE id=?`, store.NowMs(), consents[0].ID); err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{h.sampleURL(), h.sessionURL()} {
		if status, body, _ := h.status(target); status != http.StatusForbidden || !strings.Contains(body, "retention") {
			t.Fatalf("%s without retention: status=%d body=%s", target, status, body)
		}
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/sessions/{sessionId}/thumbs", h.host.handleSessionThumbs)
	legacy := httptest.NewServer(mux)
	defer legacy.Close()
	resp, err := legacy.Client().Get(legacy.URL + "/api/v1/sessions/" + h.sessionID + "/thumbs?count=20")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || !strings.Contains(string(body), "retention") {
		t.Fatalf("timeline thumbnails without retention: status=%d body=%s", resp.StatusCode, body)
	}
	if _, err := h.st.CreateConsent(context.Background(), session.ParticipantID, store.ConsentInput{
		Version: "v2", ScopeTraining: true, ScopeRetention: true,
	}); err != nil {
		t.Fatal(err)
	}
	if status, body, _ := h.status(h.sampleURL()); status != http.StatusOK {
		t.Fatalf("restored retention thumbnail status=%d body=%s", status, body)
	}
}
