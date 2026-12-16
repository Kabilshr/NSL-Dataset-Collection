package api

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"nslcollector/internal/app"
)

func newStaticCSPHandler(t *testing.T) http.Handler {
	t.Helper()
	webDir := t.TempDir()
	files := map[string][]byte{
		"index.html":                                      []byte("<!doctype html><div id=\"root\">synthetic-ui</div>"),
		"assets/quality.worker-abc123.js":                 []byte("self.addEventListener('message', () => {});"),
		"assets/live-landmarks.worker-def456.js":          []byte("self.addEventListener('message', () => {});"),
		"quality-worker-assets/vision_bundle.js":          []byte("/* synthetic vision bundle */"),
		"quality-worker-assets/vision_wasm_internal.js":   []byte("/* synthetic wasm loader */"),
		"quality-worker-assets/vision_wasm_internal.wasm": []byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00},
		"models/face_landmarker.task":                     []byte("synthetic model bytes"),
	}
	for rel, body := range files {
		full := filepath.Join(webDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, body, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	srv := &Server{App: &app.App{WebDist: webDir, Version: "test"}, Version: "test"}
	return srv.Handler()
}

func staticCSPRequest(t *testing.T, handler http.Handler, method, path string) (*httptest.ResponseRecorder, []byte) {
	t.Helper()
	req := httptest.NewRequest(method, "http://127.0.0.1:8787"+path, nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec, rec.Body.Bytes()
}

func TestStaticResponsesCarryMinimumConnectSelfCSP(t *testing.T) {
	handler := newStaticCSPHandler(t)

	indexBody := []byte("<!doctype html><div id=\"root\">synthetic-ui</div>")
	cases := []struct {
		name   string
		method string
		path   string
		status int
		body   []byte
	}{
		{name: "root document", method: http.MethodGet, path: "/", body: indexBody},
		{name: "index document redirect", method: http.MethodGet, path: "/index.html", status: http.StatusMovedPermanently, body: nil},
		{name: "hashed worker asset", method: http.MethodGet, path: "/assets/quality.worker-abc123.js", body: []byte("self.addEventListener('message', () => {});")},
		{name: "live landmark worker asset", method: http.MethodGet, path: "/assets/live-landmarks.worker-def456.js", body: []byte("self.addEventListener('message', () => {});")},
		{name: "mediapipe vision bundle", method: http.MethodGet, path: "/quality-worker-assets/vision_bundle.js", body: []byte("/* synthetic vision bundle */")},
		{name: "wasm loader script", method: http.MethodGet, path: "/quality-worker-assets/vision_wasm_internal.js", body: []byte("/* synthetic wasm loader */")},
		{name: "wasm binary", method: http.MethodGet, path: "/quality-worker-assets/vision_wasm_internal.wasm", body: []byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00}},
		{name: "model asset", method: http.MethodGet, path: "/models/face_landmarker.task", body: []byte("synthetic model bytes")},
		{name: "spa fallback document", method: http.MethodGet, path: "/review/synthetic-missing-route", body: indexBody},
		{name: "HEAD worker asset", method: http.MethodHead, path: "/assets/quality.worker-abc123.js", body: nil},
		{name: "HEAD fallback document", method: http.MethodHead, path: "/review/synthetic-head-fallback", body: nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec, body := staticCSPRequest(t, handler, tc.method, tc.path)
			wantStatus := tc.status
			if wantStatus == 0 {
				wantStatus = http.StatusOK
			}
			if rec.Code != wantStatus {
				t.Fatalf("status = %d, want %d", rec.Code, wantStatus)
			}
			if got := rec.Header().Get("Content-Security-Policy"); got != "connect-src 'self'" {
				t.Fatalf("CSP = %q, want %q", got, "connect-src 'self'")
			}
			if tc.method == http.MethodHead {
				if len(body) != 0 {
					t.Fatalf("HEAD body length = %d, want 0", len(body))
				}
				return
			}
			if !bytes.Equal(body, tc.body) {
				t.Fatalf("body = %q, want %q", body, tc.body)
			}
		})
	}
}

func TestStaticCSPDoesNotWeakenExplorerExportCSP(t *testing.T) {
	h := newExportBrowser(t, "succeeded", true)
	base := "/api/v1/explorer/exports/" + exportBrowserID
	resp := h.get(base+"/file?path="+exportBrowserPath(exportBrowserClipPath), nil)
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("export file status = %d, want 200", resp.StatusCode)
	}
	if len(body) == 0 {
		t.Fatal("export file body is empty")
	}
	if got := resp.Header.Get("Content-Security-Policy"); got != "sandbox; default-src 'none'" {
		t.Fatalf("explorer export CSP = %q, want stricter sandbox policy", got)
	}
}
