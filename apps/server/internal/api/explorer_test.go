package api_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nslcollector/internal/store"
)

type explorerPage struct {
	Folders []store.ExplorerFolder `json:"folders"`
	Items   []store.ExplorerItem   `json:"items"`
	Total   int                    `json:"total"`
	Limit   int                    `json:"limit"`
	Offset  int                    `json:"offset"`
}

type landmarkPreview struct {
	AssetID      string            `json:"assetId"`
	Kind         string            `json:"kind"`
	Offset       int               `json:"offset"`
	Limit        int               `json:"limit"`
	Frames       []json.RawMessage `json:"frames"`
	InvalidLines int               `json:"invalidLines"`
	Truncated    bool              `json:"truncated"`
	FileBytes    int64             `json:"fileBytes"`
}

func seedExplorer(t *testing.T, h *harness) (sessionID, clipID, landID string) {
	t.Helper()
	ctx := context.Background()
	p, err := h.st.CreateParticipant(ctx, "NSL01", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true, ScopeRetention: true}); err != nil {
		t.Fatal(err)
	}
	imp, err := h.st.SaveVocabularyImport(ctx, "v.csv", "sha", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "नमस्ते", LabelEn: "Hello"},
	})
	if err != nil {
		t.Fatal(err)
	}
	detail, _, err := h.st.CreateSession(ctx, store.SessionCreateInput{
		ParticipantID: p.ID, VocabularyImportID: imp.ID, TargetRepetitions: 2,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.StartSession(ctx, detail.ID); err != nil {
		t.Fatal(err)
	}
	root, err := h.st.SessionVolumeRoot(ctx, detail.ID)
	if err != nil {
		t.Fatal(err)
	}
	write := func(rel, body string) {
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	srcRel := "sessions/" + detail.ID + "/source/source.webm"
	srcBody := "0123456789abcdef"
	write(srcRel, srcBody)
	sourceDur := int64(5000)
	if err := h.st.InsertAsset(ctx, store.MediaAsset{
		SessionID: detail.ID, Kind: "source", RelPath: srcRel,
		Bytes: int64(len(srcBody)), SHA256: "srchash", DurationMs: &sourceDur, Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}

	label, rep := 1, 1
	media := int64(1200)
	if _, _, err := h.st.AppendEvent(ctx, store.Event{
		SessionID: detail.ID, Seq: 1, ClientEventID: "e1", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	samples, _, err := h.st.ListSamples(ctx, detail.ID, "", "", 10, 0)
	if err != nil || len(samples) != 1 {
		t.Fatalf("samples=%d err=%v", len(samples), err)
	}
	smp := samples[0]
	clipRel := "sessions/" + detail.ID + "/clips/" + smp.ID + "-v1.mp4"
	write(clipRel, "CLIPBYTES")
	if err := h.st.InsertAsset(ctx, store.MediaAsset{
		SessionID: detail.ID, SampleID: smp.ID, Kind: "clip", RelPath: clipRel,
		Bytes: 9, Format: "mp4", SHA256: "clip",
	}); err != nil {
		t.Fatal(err)
	}
	landRel := "sessions/" + detail.ID + "/landmarks/" + smp.ID + "-v1.jsonl"
	write(landRel, strings.Join([]string{
		`{"tMs":0,"leftHand":[[0.1,0.2]]}`,
		`{"tMs":33,"leftHand":[[0.2,0.3]]}`,
		`not-json`,
		`{"tMs":66,"leftHand":[]}`,
	}, "\n")+"\n")
	if err := h.st.InsertAsset(ctx, store.MediaAsset{
		SessionID: detail.ID, SampleID: smp.ID, Kind: "landmarks", RelPath: landRel,
		Bytes: 80, Format: "jsonl",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.CreateNegativeCandidate(ctx, detail.ID, 0, 500, "idle", 0.4, 50, "test"); err != nil {
		t.Fatal(err)
	}
	if err := h.st.DB().QueryRowContext(ctx,
		`SELECT id FROM media_assets WHERE sample_id=? AND kind='clip'`, smp.ID).Scan(&clipID); err != nil {
		t.Fatal(err)
	}
	if err := h.st.DB().QueryRowContext(ctx,
		`SELECT id FROM media_assets WHERE sample_id=? AND kind='landmarks'`, smp.ID).Scan(&landID); err != nil {
		t.Fatal(err)
	}
	var volumeID string
	if err := h.st.DB().QueryRowContext(ctx, `SELECT id FROM volumes ORDER BY created_at_ms LIMIT 1`).Scan(&volumeID); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.DB().ExecContext(ctx,
		`INSERT INTO exports(id, name, volume_id, relpath, filters_json, state, sample_count, excluded_count, manifest_sha256, last_error, created_at_ms, completed_at_ms)
		 VALUES('exp_api1','API set',?,?,'{}','succeeded',1,0,'msha','',1000,2000)`,
		volumeID, "exports/api-set-1"); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.DB().ExecContext(ctx,
		`INSERT INTO export_items(export_id, sample_id, relpath, sha256) VALUES('exp_api1',?,?,'clip')`,
		smp.ID, clipRel); err != nil {
		t.Fatal(err)
	}
	// A succeeded export advertises a manifest link only while manifest.json is
	// actually visible; create the synthetic snapshot directory.
	write("exports/api-set-1/manifest.json", `{"formatVersion":1}`)
	return detail.ID, clipID, landID
}

func TestExplorerAPIReadOnly(t *testing.T) {
	h := newHarness(t)
	sessionID, clipID, landID := seedExplorer(t, h)
	ctx := context.Background()
	before, err := h.st.ListJobs(ctx, "", 500)
	if err != nil {
		t.Fatal(err)
	}

	page := decode[explorerPage](t, h.do("GET", "/api/v1/explorer?category=originals&group=sign&limit=10", nil, nil))
	if page.Total != 1 || len(page.Items) != 1 || page.Limit != 10 {
		t.Fatalf("originals page: %+v", page)
	}
	if len(page.Folders) != 1 || page.Folders[0].Key != "S1" || page.Folders[0].Count != 1 {
		t.Fatalf("originals folders: %+v", page.Folders)
	}
	src := page.Items[0]
	if src.MediaAssetID == "" || src.URL == "" || src.ParticipantCode != "NSL01" || src.SessionID != sessionID {
		t.Fatalf("originals item: %+v", src)
	}

	pos := decode[explorerPage](t, h.do("GET", "/api/v1/explorer?category=positive&group=participant&key=NSL01&q="+url.QueryEscape("नमस्ते"), nil, nil))
	if pos.Total != 1 || len(pos.Items) != 1 {
		t.Fatalf("positive page: %+v", pos)
	}
	if pos.Items[0].MediaAssetID != clipID || pos.Items[0].LandmarkAssetID != landID {
		t.Fatalf("positive item asset links: %+v", pos.Items[0])
	}

	// Range media access for a registered asset.
	req, err := http.NewRequest("GET", h.srv.URL+"/api/v1/explorer/assets/"+clipID+"/media", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Range", "bytes=0-3")
	resp, err := h.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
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

	// Download disposition names only the stored asset file.
	resp = h.do("GET", "/api/v1/explorer/assets/"+clipID+"/media?download=1", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("download status %d", resp.StatusCode)
	}
	if cd := resp.Header.Get("Content-Disposition"); !strings.Contains(cd, "attachment") || !strings.Contains(cd, ".mp4") {
		t.Fatalf("download disposition %q", cd)
	}
	resp.Body.Close()

	// Unknown asset ids never map to a path.
	resp = h.do("GET", "/api/v1/explorer/assets/ast_missing/media", nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing asset status %d", resp.StatusCode)
	}
	resp.Body.Close()
	resp = h.do("GET", "/api/v1/explorer/assets/..%2F..%2Fetc%2Fpasswd/media", nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("traversal status %d", resp.StatusCode)
	}
	resp.Body.Close()

	// Bounded landmark preview skips invalid lines and reports truncation.
	preview := decode[landmarkPreview](t, h.do("GET", "/api/v1/explorer/assets/"+landID+"/preview?limit=3", nil, nil))
	if preview.AssetID != landID || preview.Kind != "landmarks" {
		t.Fatalf("preview meta: %+v", preview)
	}
	if len(preview.Frames) != 3 || preview.InvalidLines != 1 || preview.Truncated {
		t.Fatalf("preview window: frames=%d invalid=%d truncated=%v", len(preview.Frames), preview.InvalidLines, preview.Truncated)
	}
	preview = decode[landmarkPreview](t, h.do("GET", "/api/v1/explorer/assets/"+landID+"/preview?limit=2", nil, nil))
	if len(preview.Frames) != 2 || !preview.Truncated {
		t.Fatalf("preview truncation: %+v", preview)
	}
	preview = decode[landmarkPreview](t, h.do("GET", "/api/v1/explorer/assets/"+landID+"/preview?limit=5&offset=2", nil, nil))
	if len(preview.Frames) != 1 || preview.InvalidLines != 1 {
		t.Fatalf("preview offset: %+v", preview)
	}
	resp = h.do("GET", "/api/v1/explorer/assets/"+clipID+"/preview", nil, nil)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("non-landmark preview status %d", resp.StatusCode)
	}
	resp.Body.Close()

	// Exports and storage are listed from registrations only.
	exports := decode[explorerPage](t, h.do("GET", "/api/v1/explorer?category=exports&group=sign&key=S1", nil, nil))
	if exports.Total != 1 || exports.Items[0].ManifestURL == "" {
		t.Fatalf("exports page: %+v", exports)
	}
	storage := decode[explorerPage](t, h.do("GET", "/api/v1/explorer?category=storage&group=category", nil, nil))
	if storage.Total != 3 {
		t.Fatalf("storage total: %d", storage.Total)
	}

	// Registered rows that resolve through a symlink outside the volume are rejected.
	outside := filepath.Join(t.TempDir(), "secret.bin")
	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	root, err := h.st.SessionVolumeRoot(ctx, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	linkRel := "sessions/" + sessionID + "/clips/evil.mp4"
	linkPath := filepath.Join(root, filepath.FromSlash(linkRel))
	if err := os.MkdirAll(filepath.Dir(linkPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, linkPath); err != nil {
		t.Fatal(err)
	}
	if err := h.st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sessionID, Kind: "clip", RelPath: linkRel, Format: "mp4",
	}); err != nil {
		t.Fatal(err)
	}
	var evilID string
	if err := h.st.DB().QueryRowContext(ctx,
		`SELECT id FROM media_assets WHERE relpath=?`, linkRel).Scan(&evilID); err != nil {
		t.Fatal(err)
	}
	resp = h.do("GET", "/api/v1/explorer/assets/"+evilID+"/media", nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("symlink escape status %d", resp.StatusCode)
	}
	resp.Body.Close()

	after, err := h.st.ListJobs(ctx, "", 500)
	if err != nil {
		t.Fatal(err)
	}
	if len(after) != len(before) {
		t.Fatalf("explorer mutated jobs: before=%d after=%d", len(before), len(after))
	}
}

func TestExplorerAPIValidation(t *testing.T) {
	h := newHarness(t)
	for _, path := range []string{
		"/api/v1/explorer",
		"/api/v1/explorer?category=bogus&group=sign",
		"/api/v1/explorer?category=positive&group=bogus",
		"/api/v1/explorer?category=positive&group=sign&offset=-1",
		"/api/v1/explorer/assets/ast_missing/preview",
	} {
		resp := h.do("GET", path, nil, nil)
		if resp.StatusCode < 400 || resp.StatusCode >= 500 {
			t.Fatalf("%s: status %d", path, resp.StatusCode)
		}
		resp.Body.Close()
	}
}

// TestExplorerAvailabilityReflectsVisibleFiles verifies that the page reports
// presence on disk rather than registration alone, without changing registered
// ids or enqueueing work.
func TestExplorerAvailabilityReflectsVisibleFiles(t *testing.T) {
	h := newHarness(t)
	sessionID, _, _ := seedExplorer(t, h)
	ctx := context.Background()
	root, err := h.st.SessionVolumeRoot(ctx, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	itemBySample := func(page explorerPage) store.ExplorerItem {
		t.Helper()
		if len(page.Items) != 1 {
			t.Fatalf("items=%d", len(page.Items))
		}
		return page.Items[0]
	}
	assetRel := func(id string) string {
		t.Helper()
		var rel string
		if err := h.st.DB().QueryRowContext(ctx, `SELECT relpath FROM media_assets WHERE id=?`, id).Scan(&rel); err != nil {
			t.Fatal(err)
		}
		return rel
	}

	pos := itemBySample(decode[explorerPage](t, h.do("GET", "/api/v1/explorer?category=positive&group=sign", nil, nil)))
	if pos.Available == nil || !*pos.Available || pos.URL == "" || pos.PreviewURL == "" {
		t.Fatalf("fresh positive row is not available: %+v", pos)
	}

	// A removed clip makes the playable row unavailable but leaves the still
	// available landmark preview linked.
	clipPath := filepath.Join(root, filepath.FromSlash(assetRel(pos.MediaAssetID)))
	if err := os.Remove(clipPath); err != nil {
		t.Fatal(err)
	}
	pos = itemBySample(decode[explorerPage](t, h.do("GET", "/api/v1/explorer?category=positive&group=sign", nil, nil)))
	if pos.Available == nil || *pos.Available {
		t.Fatalf("missing clip still available: %+v", pos)
	}
	if !strings.Contains(pos.Note, "clip") || pos.MediaAssetID == "" {
		t.Fatalf("missing clip note/registration: %+v", pos)
	}
	if pos.PreviewURL == "" {
		t.Fatalf("missing clip incorrectly removed landmark preview: %+v", pos)
	}

	landPath := filepath.Join(root, filepath.FromSlash(assetRel(pos.LandmarkAssetID)))
	if err := os.Remove(landPath); err != nil {
		t.Fatal(err)
	}
	pos = itemBySample(decode[explorerPage](t, h.do("GET", "/api/v1/explorer?category=positive&group=sign", nil, nil)))
	if pos.PreviewURL != "" || !strings.Contains(pos.Note, "landmark") {
		t.Fatalf("missing landmark still previewed: %+v", pos)
	}
	if pos.LandmarkAssetID == "" {
		t.Fatalf("registration metadata was discarded: %+v", pos)
	}

	// Storage rows for the same removed files also report unavailability.
	storage := decode[explorerPage](t, h.do("GET", "/api/v1/explorer?category=storage&group=category", nil, nil))
	if len(storage.Items) != 3 {
		t.Fatalf("storage items=%d", len(storage.Items))
	}
	for _, it := range storage.Items {
		if it.Kind == "source" {
			if it.Available == nil || !*it.Available {
				t.Fatalf("source storage row should still be available: %+v", it)
			}
			continue
		}
		if it.Available == nil || *it.Available || !strings.Contains(it.Note, "not visible") {
			t.Fatalf("storage row for a missing file still available: %+v", it)
		}
	}

	// Originals follow the same rule.
	orig := decode[explorerPage](t, h.do("GET", "/api/v1/explorer?category=originals&group=sign", nil, nil))
	if len(orig.Items) != 1 || orig.Items[0].Available == nil || !*orig.Items[0].Available {
		t.Fatalf("fresh original unavailable: %+v", orig.Items)
	}
	if err := os.Remove(filepath.Join(root, filepath.FromSlash(orig.Items[0].Path))); err != nil {
		t.Fatal(err)
	}
	orig = decode[explorerPage](t, h.do("GET", "/api/v1/explorer?category=originals&group=sign", nil, nil))
	if orig.Items[0].Available == nil || *orig.Items[0].Available || !strings.Contains(orig.Items[0].Note, "not visible") {
		t.Fatalf("missing original still available: %+v", orig.Items[0])
	}

	// Exports advertise a manifest only while it is visible.
	exports := decode[explorerPage](t, h.do("GET", "/api/v1/explorer?category=exports&group=sign", nil, nil))
	if len(exports.Items) != 1 || exports.Items[0].ManifestURL == "" {
		t.Fatalf("fresh export has no manifest link: %+v", exports.Items)
	}
	if err := os.Remove(filepath.Join(root, "exports", "api-set-1", "manifest.json")); err != nil {
		t.Fatal(err)
	}
	exports = decode[explorerPage](t, h.do("GET", "/api/v1/explorer?category=exports&group=sign", nil, nil))
	if exports.Items[0].Available == nil || *exports.Items[0].Available ||
		exports.Items[0].ManifestURL != "" || !strings.Contains(exports.Items[0].Note, "manifest") {
		t.Fatalf("missing manifest still linked: %+v", exports.Items[0])
	}

	// Browsing, including the presence checks, still creates no jobs.
	jobs, err := h.st.ListJobs(ctx, "", 500)
	if err != nil {
		t.Fatal(err)
	}
	if len(jobs) != 0 {
		t.Fatalf("availability checks enqueued %d jobs", len(jobs))
	}
}
