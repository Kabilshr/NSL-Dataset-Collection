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
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nslcollector/internal/app"
	"nslcollector/internal/store"
)

// These tests exercise the read-only export browser handlers with synthetic
// local files only: no participant data, no MediaPipe, no FFmpeg.

const (
	exportBrowserID        = "exp_browse1"
	exportBrowserRelDir    = "exports/synthetic-set-1"
	exportBrowserClipPath  = "clips/NSL01_S1_r1_abc123.mp4"
	exportBrowserLandPath  = "landmarks/NSL01_S1_r1_abc123.jsonl"
	exportBrowserClipBody  = "CLIPBYTES"
	exportBrowserLandsBody = "{\"tMs\":0}\n{\"tMs\":33}\nnot-json\n{\"tMs\":66}\n"
)

type exportBrowser struct {
	t      *testing.T
	st     *store.Store
	root   string
	dir    string
	srv    *httptest.Server
	client *http.Client
}

// newExportBrowser seeds one completed export directly on disk plus its
// registration row. unlisted writes a file that exists but is not in the
// manifest; the browser must never expose it.
func newExportBrowser(t *testing.T, state string, listed bool) *exportBrowser {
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
	dir := filepath.Join(vol.RootPath, filepath.FromSlash(exportBrowserRelDir))
	if err := os.MkdirAll(filepath.Join(dir, "clips"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "landmarks"), 0o755); err != nil {
		t.Fatal(err)
	}
	write := func(rel, body string) {
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(exportBrowserClipPath, exportBrowserClipBody)
	write(exportBrowserLandPath, exportBrowserLandsBody)
	write("manifest.csv", "sample_id\nsmp_browse1\n")
	write("manifest.xlsx", "XLSX")
	write("checksums.sha256", "clipsha  "+exportBrowserClipPath+"\n")
	write("README.txt", "synthetic export\n")
	write("secret.txt", "not part of the manifest\n")

	manifestSHA := ""
	if listed {
		manifest := map[string]any{
			"datasetId":     exportBrowserID,
			"formatVersion": "manifest-v2",
			"createdAtMs":   int64(1700000000000),
			"clips": []map[string]any{{
				"sampleId": "smp_browse1", "participantCode": "NSL01",
				"signId": "S1", "labelNe": "नमस्ते", "labelEn": "Hello",
				"repetitionIndex": 1, "startMs": 0, "endMs": 1200,
				"relpath": exportBrowserClipPath, "sha256": "clipsha",
				"landmarkPath": exportBrowserLandPath, "landmarkFrames": 4,
				"annotationVersion": 1, "processingState": "ready",
			}},
			"excluded": []map[string]string{{"sampleId": "smp_missing", "reason": "not approved"}},
		}
		raw, err := json.MarshalIndent(manifest, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		write("manifest.json", string(raw))
		sum := sha256.Sum256(raw)
		manifestSHA = hex.EncodeToString(sum[:])
	}

	relPath := exportBrowserRelDir
	var completed any = int64(1700000001000)
	if state != "succeeded" {
		relPath = ""
		completed = nil
	}
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO exports(id, name, volume_id, relpath, filters_json, state, sample_count, excluded_count, manifest_sha256, last_error, created_at_ms, completed_at_ms)
		 VALUES(?,?,?,?,'{}',?,1,1,?,'',1700000000000,?)`,
		exportBrowserID, "Synthetic set", vol.ID, relPath, state, manifestSHA, completed); err != nil {
		t.Fatal(err)
	}

	s := &Server{App: &app.App{Store: st}, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	mux := http.NewServeMux()
	s.registerExplorerExportRoutes(mux)
	ts := httptest.NewServer(mux)
	t.Cleanup(func() { ts.Close(); _ = st.Close() })
	return &exportBrowser{t: t, st: st, root: vol.RootPath, dir: dir, srv: ts, client: ts.Client()}
}

// setManifestSHA rewrites the registered checksum to simulate a stale, absent
// or matching registration.
func (h *exportBrowser) setManifestSHA(sha string) {
	h.t.Helper()
	if _, err := h.st.DB().Exec(`UPDATE exports SET manifest_sha256=? WHERE id=?`, sha, exportBrowserID); err != nil {
		h.t.Fatal(err)
	}
}

// refreshManifestSHA re-registers the checksum after a test rewrites the
// manifest bytes on disk.
func (h *exportBrowser) refreshManifestSHA() string {
	h.t.Helper()
	raw, err := os.ReadFile(filepath.Join(h.dir, "manifest.json"))
	if err != nil {
		h.t.Fatal(err)
	}
	sum := sha256.Sum256(raw)
	sha := hex.EncodeToString(sum[:])
	h.setManifestSHA(sha)
	return sha
}

func (h *exportBrowser) get(path string, headers map[string]string) *http.Response {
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

func (h *exportBrowser) body(path string) (int, string) {
	h.t.Helper()
	resp := h.get(path, nil)
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		h.t.Fatal(err)
	}
	return resp.StatusCode, string(raw)
}

func (h *exportBrowser) decodeList(path string) exportBrowserList {
	h.t.Helper()
	resp := h.get(path, nil)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		h.t.Fatalf("%s: status %d body %s", path, resp.StatusCode, raw)
	}
	var out exportBrowserList
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		h.t.Fatalf("%s: decode: %v", path, err)
	}
	return out
}

type exportBrowserList struct {
	ExportID      string `json:"exportId"`
	Name          string `json:"name"`
	State         string `json:"state"`
	ManifestSHA   string `json:"manifestSha256"`
	ComputedSHA   string `json:"computedManifestSha256"`
	Integrity     string `json:"manifestIntegrity"`
	ManifestNote  string `json:"manifestNote"`
	DatasetID     string `json:"datasetId"`
	FormatVersion string `json:"formatVersion"`
	ClipCount     int    `json:"clipCount"`
	ExcludedCount int    `json:"excludedCount"`
	Total         int    `json:"total"`
	Limit         int    `json:"limit"`
	Offset        int    `json:"offset"`
	HasMore       bool   `json:"hasMore"`
	Files         []struct {
		Path        string `json:"path"`
		Kind        string `json:"kind"`
		Present     bool   `json:"present"`
		Bytes       int64  `json:"bytes"`
		SampleID    string `json:"sampleId"`
		Participant string `json:"participantCode"`
		SignID      string `json:"signId"`
		LabelNe     string `json:"labelNe"`
		Repetition  int    `json:"repetitionIndex"`
		StartMs     int64  `json:"startMs"`
		EndMs       int64  `json:"endMs"`
		SHA256      string `json:"sha256"`
		Frames      int    `json:"frames"`
		URL         string `json:"url"`
		PreviewURL  string `json:"previewUrl"`
	} `json:"files"`
}

type exportBrowserPreview struct {
	ExportID       string            `json:"exportId"`
	Path           string            `json:"path"`
	Kind           string            `json:"kind"`
	Offset         int               `json:"offset"`
	Limit          int               `json:"limit"`
	Frames         []json.RawMessage `json:"frames"`
	InvalidLines   int               `json:"invalidLines"`
	Truncated      bool              `json:"truncated"`
	FileBytes      int64             `json:"fileBytes"`
	SampleID       string            `json:"sampleId"`
	ManifestFrames int               `json:"manifestFrames"`
	Integrity      string            `json:"manifestIntegrity"`
}

func (h *exportBrowser) decodePreview(query string) exportBrowserPreview {
	h.t.Helper()
	path := "/api/v1/explorer/exports/" + exportBrowserID + "/preview?" + query
	resp := h.get(path, nil)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		h.t.Fatalf("%s: status %d body %s", path, resp.StatusCode, raw)
	}
	var out exportBrowserPreview
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		h.t.Fatal(err)
	}
	return out
}

func exportBrowserPath(rel string) string {
	return url.QueryEscape(rel)
}

func TestExplorerExportFilesList(t *testing.T) {
	h := newExportBrowser(t, "succeeded", true)
	list := h.decodeList("/api/v1/explorer/exports/" + exportBrowserID + "/files")

	if list.ExportID != exportBrowserID || list.State != "succeeded" {
		t.Fatalf("export meta: %+v", list)
	}
	if list.Integrity != "verified" || list.ManifestNote != "" || list.ComputedSHA == "" || list.ComputedSHA != list.ManifestSHA {
		t.Fatalf("manifest integrity: %+v", list)
	}
	if list.DatasetID != exportBrowserID || list.FormatVersion != "manifest-v2" {
		t.Fatalf("manifest meta: %+v", list)
	}
	if list.ClipCount != 1 || list.ExcludedCount != 1 {
		t.Fatalf("counts: clips=%d excluded=%d", list.ClipCount, list.ExcludedCount)
	}
	// one clip + one landmark file + five fixed metadata files
	if list.Total != 7 || len(list.Files) != 7 {
		t.Fatalf("total=%d files=%d", list.Total, len(list.Files))
	}
	if list.Limit != 200 || list.Offset != 0 || list.HasMore {
		t.Fatalf("pagination defaults: %+v", list)
	}
	// The listing is bounded and stable: page 2 never exceeds the limit and
	// flags more results without stat-ing the rest.
	page := h.decodeList("/api/v1/explorer/exports/" + exportBrowserID + "/files?limit=2&offset=2")
	if len(page.Files) != 2 || page.Total != 7 || page.Limit != 2 || page.Offset != 2 || !page.HasMore {
		t.Fatalf("second page: %+v", page)
	}
	last := h.decodeList("/api/v1/explorer/exports/" + exportBrowserID + "/files?limit=2&offset=7")
	if len(last.Files) != 0 || last.HasMore || last.Offset != 7 {
		t.Fatalf("past-end page: %+v", last)
	}
	if status, _ := h.body("/api/v1/explorer/exports/" + exportBrowserID + "/files?offset=1000001"); status != http.StatusBadRequest {
		t.Fatalf("huge offset status %d", status)
	}

	byPath := map[string]int{}
	for i, f := range list.Files {
		byPath[f.Path] = i
	}
	clipIdx, ok := byPath[exportBrowserClipPath]
	if !ok {
		t.Fatalf("clip missing from listing: %+v", byPath)
	}
	clip := list.Files[clipIdx]
	if clip.Kind != "clip" || !clip.Present || clip.Bytes != int64(len(exportBrowserClipBody)) {
		t.Fatalf("clip entry: %+v", clip)
	}
	if clip.SampleID != "smp_browse1" || clip.Participant != "NSL01" || clip.SignID != "S1" || clip.Repetition != 1 {
		t.Fatalf("clip manifest metadata: %+v", clip)
	}
	if clip.LabelNe != "नमस्ते" || clip.StartMs != 0 || clip.EndMs != 1200 || clip.SHA256 != "clipsha" {
		t.Fatalf("clip labels/interval: %+v", clip)
	}
	if clip.Frames != 0 {
		t.Fatalf("clip must not carry the landmark frame count: %+v", clip)
	}
	if !strings.Contains(clip.URL, "/file?path="+exportBrowserPath(exportBrowserClipPath)) {
		t.Fatalf("clip url: %q", clip.URL)
	}
	if clip.PreviewURL != "" {
		t.Fatalf("clip preview url must be empty: %q", clip.PreviewURL)
	}

	landIdx, ok := byPath[exportBrowserLandPath]
	if !ok {
		t.Fatalf("landmarks missing from listing")
	}
	land := list.Files[landIdx]
	if land.Kind != "landmarks" || !land.Present || land.Frames != 4 {
		t.Fatalf("landmark entry: %+v", land)
	}
	if land.SHA256 != "" {
		t.Fatalf("landmark must not carry the clip checksum: %+v", land)
	}
	if land.Bytes != int64(len(exportBrowserLandsBody)) {
		t.Fatalf("landmark bytes=%d", land.Bytes)
	}
	if !strings.Contains(land.PreviewURL, "/preview?path=") {
		t.Fatalf("landmark preview url: %q", land.PreviewURL)
	}

	for _, name := range []string{"manifest.json", "manifest.csv", "manifest.xlsx", "checksums.sha256", "README.txt"} {
		idx, ok := byPath[name]
		if !ok || list.Files[idx].Kind != "metadata" || !list.Files[idx].Present {
			t.Fatalf("metadata %s: %+v", name, list.Files[idx])
		}
	}
	if _, ok := byPath["secret.txt"]; ok {
		t.Fatalf("unlisted on-disk file was exposed")
	}
}

func TestExplorerExportFileStreaming(t *testing.T) {
	h := newExportBrowser(t, "succeeded", true)
	base := "/api/v1/explorer/exports/" + exportBrowserID

	// Range streaming never buffers the whole export file.
	resp := h.get(base+"/file?path="+exportBrowserPath(exportBrowserClipPath), map[string]string{"Range": "bytes=0-3"})
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusPartialContent {
		t.Fatalf("range status %d", resp.StatusCode)
	}
	if string(body) != "CLIP" {
		t.Fatalf("range body %q", body)
	}
	if resp.Header.Get("Content-Range") == "" || resp.Header.Get("Accept-Ranges") == "" {
		t.Fatalf("range headers missing: %v", resp.Header)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "video/mp4" {
		t.Fatalf("clip content type %q", ct)
	}
	if resp.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("nosniff missing")
	}
	if got := resp.Header.Get("X-NSL-Manifest-Integrity"); got != "verified" {
		t.Fatalf("manifest integrity header %q", got)
	}

	status, full := h.body(base + "/file?path=" + exportBrowserPath(exportBrowserClipPath))
	if status != http.StatusOK || full != exportBrowserClipBody {
		t.Fatalf("full body status=%d body=%q", status, full)
	}

	resp = h.get(base+"/file?path="+exportBrowserPath(exportBrowserLandPath), nil)
	if ct := resp.Header.Get("Content-Type"); ct != "application/x-ndjson" {
		t.Fatalf("landmark content type %q", ct)
	}
	resp.Body.Close()

	resp = h.get(base+"/file?path="+exportBrowserPath(exportBrowserClipPath)+"&download=1", nil)
	cd := resp.Header.Get("Content-Disposition")
	resp.Body.Close()
	if !strings.Contains(cd, "attachment") || !strings.Contains(cd, ".mp4") {
		t.Fatalf("download disposition %q", cd)
	}

	if status, _ := h.body(base + "/file?path=README.txt"); status != http.StatusOK {
		t.Fatalf("metadata status %d", status)
	}

	// Only exact manifest entries and fixed metadata names resolve.
	rejected := []string{
		"",
		"secret.txt",
		"../../etc/passwd",
		"/etc/passwd",
		"..%2F..%2Fetc%2Fpasswd",
		"clips%2F..%2Fclips%2FNSL01_S1_r1_abc123.mp4",
		`clips\..\..\etc\passwd`,
		"clips/NSL01_S1_r1_abc123.mp4/",
		"./manifest.json",
		"manifest.json.extra",
	}
	for _, p := range rejected {
		status, body := h.body(base + "/file?path=" + p)
		if status < 400 || status >= 500 {
			t.Fatalf("path %q: status %d body %s", p, status, body)
		}
	}
	// Missing parameter is a client error, not a silent default file.
	if status, _ := h.body(base + "/file"); status != http.StatusBadRequest {
		t.Fatalf("missing path status %d", status)
	}
}

func TestExplorerExportPreview(t *testing.T) {
	h := newExportBrowser(t, "succeeded", true)
	base := "/api/v1/explorer/exports/" + exportBrowserID

	preview := h.decodePreview("path=" + exportBrowserPath(exportBrowserLandPath) + "&limit=3")
	if preview.ExportID != exportBrowserID || preview.Path != exportBrowserLandPath || preview.Kind != "landmarks" {
		t.Fatalf("preview meta: %+v", preview)
	}
	if len(preview.Frames) != 3 || preview.InvalidLines != 1 || preview.Truncated {
		t.Fatalf("preview window: frames=%d invalid=%d truncated=%v", len(preview.Frames), preview.InvalidLines, preview.Truncated)
	}
	if preview.SampleID != "smp_browse1" || preview.ManifestFrames != 4 {
		t.Fatalf("preview manifest metadata: %+v", preview)
	}
	if preview.Integrity != "verified" {
		t.Fatalf("preview integrity: %+v", preview)
	}
	if preview.FileBytes != int64(len(exportBrowserLandsBody)) {
		t.Fatalf("preview file bytes %d", preview.FileBytes)
	}

	preview = h.decodePreview("path=" + exportBrowserPath(exportBrowserLandPath) + "&limit=2")
	if len(preview.Frames) != 2 || !preview.Truncated {
		t.Fatalf("preview truncation: %+v", preview)
	}
	preview = h.decodePreview("path=" + exportBrowserPath(exportBrowserLandPath) + "&limit=5&offset=2")
	if len(preview.Frames) != 1 || preview.InvalidLines != 1 || preview.Offset != 2 || preview.Limit != 5 {
		t.Fatalf("preview offset: %+v", preview)
	}

	// Bounded window parameters only.
	for _, q := range []string{
		"path=" + exportBrowserPath(exportBrowserLandPath) + "&limit=0",
		"path=" + exportBrowserPath(exportBrowserLandPath) + "&limit=501",
		"path=" + exportBrowserPath(exportBrowserLandPath) + "&limit=abc",
		"path=" + exportBrowserPath(exportBrowserLandPath) + "&offset=-1",
		"path=" + exportBrowserPath(exportBrowserLandPath) + "&offset=1000001",
		"path=" + exportBrowserPath(exportBrowserClipPath),
		"path=secret.txt",
		"",
	} {
		if status, _ := h.body(base + "/preview?" + q); status != http.StatusBadRequest && status != http.StatusNotFound {
			t.Fatalf("preview %q: status %d", q, status)
		}
	}
}

func TestExplorerExportNotReady(t *testing.T) {
	h := newExportBrowser(t, "queued", false)
	base := "/api/v1/explorer/exports/" + exportBrowserID
	for _, suffix := range []string{"/files", "/file?path=README.txt", "/preview?path=" + exportBrowserPath(exportBrowserLandPath)} {
		status, body := h.body(base + suffix)
		if status != http.StatusConflict {
			t.Fatalf("%s: status %d body %s", suffix, status, body)
		}
	}

	// Unknown ids never map to a directory.
	missing := newExportBrowser(t, "succeeded", false)
	for _, suffix := range []string{"/files", "/file?path=README.txt"} {
		status, _ := missing.body("/api/v1/explorer/exports/exp_unknown" + suffix)
		if status != http.StatusNotFound {
			t.Fatalf("unknown export %s: status %d", suffix, status)
		}
	}
	// Completed export row whose manifest was never written.
	for _, suffix := range []string{"/files", "/file?path=README.txt"} {
		status, _ := missing.body("/api/v1/explorer/exports/" + exportBrowserID + suffix)
		if status != http.StatusConflict {
			t.Fatalf("missing manifest %s: status %d", suffix, status)
		}
	}
}

func TestExplorerExportRejectsSymlinkEscape(t *testing.T) {
	h := newExportBrowser(t, "succeeded", true)
	outside := filepath.Join(t.TempDir(), "secret.mp4")
	if err := os.WriteFile(outside, []byte("SECRET"), 0o600); err != nil {
		t.Fatal(err)
	}
	evilRel := "clips/evil.mp4"
	evilPath := filepath.Join(h.dir, filepath.FromSlash(evilRel))
	if err := os.Symlink(outside, evilPath); err != nil {
		t.Fatal(err)
	}
	// Register the symlink as a manifest entry by rewriting the manifest.
	manifest := map[string]any{
		"datasetId":     exportBrowserID,
		"formatVersion": "manifest-v2",
		"clips": []map[string]any{{
			"sampleId": "smp_evil", "participantCode": "NSL01", "signId": "S1",
			"labelNe": "x", "repetitionIndex": 1, "startMs": 0, "endMs": 1000,
			"relpath": evilRel, "sha256": "evil",
		}},
	}
	raw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.dir, "manifest.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	h.refreshManifestSHA()

	base := "/api/v1/explorer/exports/" + exportBrowserID
	status, body := h.body(base + "/file?path=" + exportBrowserPath(evilRel))
	if status != http.StatusNotFound {
		t.Fatalf("symlink escape served: status %d body %s", status, body)
	}
	if strings.Contains(body, "SECRET") {
		t.Fatalf("outside content leaked")
	}

	// The listing reports the manifest entry but marks it absent.
	list := h.decodeList(base + "/files")
	found := false
	for _, f := range list.Files {
		if f.Path == evilRel {
			found = true
			if f.Present {
				t.Fatalf("symlinked file reported present: %+v", f)
			}
		}
	}
	if !found {
		t.Fatalf("manifest entry missing from listing")
	}

	// A linked manifest is not trusted either: no bytes outside the export
	// directory are parsed as metadata.
	outsideManifest := filepath.Join(t.TempDir(), "manifest.json")
	if err := os.WriteFile(outsideManifest, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(h.dir, "manifest.json")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideManifest, filepath.Join(h.dir, "manifest.json")); err != nil {
		t.Fatal(err)
	}
	if status, body := h.body(base + "/files"); status != http.StatusConflict {
		t.Fatalf("linked manifest served: status %d body %s", status, body)
	}
}

func TestExplorerExportManifestIntegrity(t *testing.T) {
	h := newExportBrowser(t, "succeeded", true)
	base := "/api/v1/explorer/exports/" + exportBrowserID

	// A manifest that no longer matches the registered digest is refused for
	// every browse endpoint.
	h.setManifestSHA(strings.Repeat("0", 64))
	for _, suffix := range []string{
		"/files",
		"/file?path=README.txt",
		"/preview?path=" + exportBrowserPath(exportBrowserLandPath),
	} {
		status, body := h.body(base + suffix)
		if status != http.StatusConflict {
			t.Fatalf("%s: status %d body %s", suffix, status, body)
		}
		if !strings.Contains(body, "checksum") {
			t.Fatalf("%s: mismatch not reported: %s", suffix, body)
		}
	}

	// A legacy export with no registered checksum is still browsable, but the
	// response states that provenance is unverifiable.
	h.setManifestSHA("")
	list := h.decodeList(base + "/files")
	if list.Integrity != "unverified" || list.ManifestNote == "" {
		t.Fatalf("unverified listing: %+v", list)
	}
	resp := h.get(base+"/file?path=README.txt", nil)
	header := resp.Header.Get("X-NSL-Manifest-Integrity")
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || header != "unverified" {
		t.Fatalf("unverified file: status %d integrity %q", resp.StatusCode, header)
	}

	// Restoring the registered digest restores verified access.
	h.refreshManifestSHA()
	if list := h.decodeList(base + "/files"); list.Integrity != "verified" || list.ManifestNote != "" {
		t.Fatalf("restored listing: %+v", list)
	}
}

func TestExplorerExportRejectsSymlinkedDirectory(t *testing.T) {
	h := newExportBrowser(t, "succeeded", true)
	base := "/api/v1/explorer/exports/" + exportBrowserID

	// An export directory replaced by a symlink to an unrelated directory must
	// not become a browse root, even when the manifest inside it is internally
	// consistent and its checksum is registered.
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(outside, "clips"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "clips", "leak.mp4"), []byte("LEAKED-BYTES"), 0o600); err != nil {
		t.Fatal(err)
	}
	leakManifest := map[string]any{
		"datasetId":     exportBrowserID,
		"formatVersion": "manifest-v2",
		"clips": []map[string]any{{
			"sampleId": "smp_leak", "participantCode": "SYN01", "signId": "S1",
			"repetitionIndex": 1, "startMs": 0, "endMs": 1000,
			"relpath": "clips/leak.mp4", "sha256": "leaksha",
		}},
	}
	raw, err := json.MarshalIndent(leakManifest, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "manifest.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	linkRel := "exports/linked-out"
	if err := os.Symlink(outside, filepath.Join(h.root, filepath.FromSlash(linkRel))); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(raw)
	if _, err := h.st.DB().Exec(`UPDATE exports SET relpath=?, manifest_sha256=? WHERE id=?`,
		linkRel, hex.EncodeToString(sum[:]), exportBrowserID); err != nil {
		t.Fatal(err)
	}

	for _, suffix := range []string{
		"/files",
		"/file?path=clips%2Fleak.mp4",
		"/file?path=manifest.json",
		"/preview?path=clips%2Fleak.mp4",
	} {
		status, body := h.body(base + suffix)
		if status != http.StatusConflict {
			t.Fatalf("%s: status %d body %s", suffix, status, body)
		}
		if strings.Contains(body, "LEAKED") {
			t.Fatalf("%s: leaked bytes from outside the volume", suffix)
		}
	}
}

func TestExplorerExportNeverServesActiveContentInline(t *testing.T) {
	h := newExportBrowser(t, "succeeded", true)
	base := "/api/v1/explorer/exports/" + exportBrowserID

	active := map[string]string{
		"clips/notes.html": "<html><script>globalThis.__pwned=1</script></html>",
		"clips/icon.svg":   "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>globalThis.__pwned=1</script></svg>",
		"clips/page.xhtml": "<html xmlns=\"http://www.w3.org/1999/xhtml\"><script>1</script></html>",
		"clips/blob.bin":   "OPAQUE",
	}
	for rel, body := range active {
		full := filepath.Join(h.dir, filepath.FromSlash(rel))
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	clips := make([]map[string]any, 0, len(active))
	for rel := range active {
		clips = append(clips, map[string]any{
			"sampleId": "smp_" + filepath.Base(rel), "participantCode": "SYN01", "signId": "S1",
			"repetitionIndex": 1, "startMs": 0, "endMs": 1000, "relpath": rel, "sha256": "s",
		})
	}
	clips = append(clips,
		map[string]any{
			"sampleId": "smp_browse1", "participantCode": "NSL01", "signId": "S1",
			"repetitionIndex": 1, "startMs": 0, "endMs": 1200,
			"relpath": exportBrowserClipPath, "sha256": "clipsha",
			"landmarkPath": exportBrowserLandPath, "landmarkFrames": 4,
		},
	)
	manifest := map[string]any{
		"datasetId":     exportBrowserID,
		"formatVersion": "manifest-v2",
		"clips":         clips,
	}
	raw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.dir, "manifest.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	// An unverified (legacy) registration is the weakest case: it must still
	// never let a manifest name turn into same-origin active content.
	h.setManifestSHA("")

	list := h.decodeList(base + "/files")
	if list.Integrity != "unverified" || list.Total < len(active) {
		t.Fatalf("unverified listing: %+v", list)
	}
	for rel := range active {
		resp := h.get(base+"/file?path="+exportBrowserPath(rel), nil)
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s: status %d", rel, resp.StatusCode)
		}
		if ct := resp.Header.Get("Content-Type"); ct != "application/octet-stream" {
			t.Fatalf("%s: active content type %q", rel, ct)
		}
		cd := resp.Header.Get("Content-Disposition")
		if !strings.Contains(cd, "attachment") {
			t.Fatalf("%s: not forced to download: %q", rel, cd)
		}
		if csp := resp.Header.Get("Content-Security-Policy"); !strings.Contains(csp, "sandbox") {
			t.Fatalf("%s: sandbox CSP missing: %q", rel, csp)
		}
		if resp.Header.Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("%s: nosniff missing", rel)
		}
		if rel == "clips/page.xhtml" && !strings.Contains(string(body), "<html") {
			t.Fatalf("bytes should still be downloadable: %q", body)
		}
	}

	// The known-safe types stay inline; the sandbox header is still present.
	for rel, want := range map[string]string{
		"README.txt":          "text/plain; charset=utf-8",
		exportBrowserClipPath: "video/mp4",
		exportBrowserLandPath: "application/x-ndjson",
		"manifest.json":       "application/json",
		"checksums.sha256":    "text/plain; charset=utf-8",
	} {
		resp := h.get(base+"/file?path="+exportBrowserPath(rel), nil)
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s: status %d", rel, resp.StatusCode)
		}
		if ct := resp.Header.Get("Content-Type"); ct != want {
			t.Fatalf("%s: content type %q want %q", rel, ct, want)
		}
		if cd := resp.Header.Get("Content-Disposition"); cd != "" {
			t.Fatalf("%s: safe type should be inline, got %q", rel, cd)
		}
	}
}

func TestExplorerExportBrowseIsReadOnly(t *testing.T) {
	h := newExportBrowser(t, "succeeded", true)
	ctx := context.Background()
	before, err := h.st.ListJobs(ctx, "", 500)
	if err != nil {
		t.Fatal(err)
	}
	base := "/api/v1/explorer/exports/" + exportBrowserID
	h.decodeList(base + "/files")
	_, _ = h.body(base + "/file?path=" + exportBrowserPath(exportBrowserClipPath))
	_ = h.decodePreview("path=" + exportBrowserPath(exportBrowserLandPath))

	after, err := h.st.ListJobs(ctx, "", 500)
	if err != nil {
		t.Fatal(err)
	}
	if len(after) != len(before) {
		t.Fatalf("browsing enqueued jobs: before=%d after=%d", len(before), len(after))
	}
	exp, err := h.st.GetExport(ctx, exportBrowserID)
	if err != nil {
		t.Fatal(err)
	}
	if exp.State != "succeeded" || exp.SampleCount != 1 {
		t.Fatalf("browsing changed the export registration: %+v", exp)
	}
	// Manifest content is unchanged by browsing.
	raw, err := os.ReadFile(filepath.Join(h.dir, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), exportBrowserClipPath) {
		t.Fatalf("manifest was modified")
	}
}
