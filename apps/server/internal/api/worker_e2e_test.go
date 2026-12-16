package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"nslcollector/internal/store"
	"nslcollector/internal/vision"
)

// TestWorkerFeaturePipeline is opt-in because it needs the uv MediaPipe worker.
// NSL_WORKER_E2E=1 go test ./internal/api -run TestWorkerFeaturePipeline -v
func TestWorkerFeaturePipeline(t *testing.T) {
	if os.Getenv("NSL_WORKER_E2E") != "1" {
		t.Skip("set NSL_WORKER_E2E=1 to run the MediaPipe pipeline test")
	}
	root, _ := filepath.Abs("../../../../")
	vc := vision.Client{
		Python:    filepath.Join(root, "workers/vision/.venv/bin/python"),
		Script:    filepath.Join(root, "workers/vision/worker.py"),
		ModelsDir: filepath.Join(root, "workers/vision/models"),
	}
	if !vc.Available() {
		t.Skip("vision worker not installed")
	}
	h := newHarnessWith(t, vc)
	video := makeWebM(t)
	imp := h.uploadVocabulary("sign_id,label_ne\nS1,क\n")
	p := h.participant()
	body, _ := json.Marshal(map[string]any{"participantId": p.ID, "vocabularyImportId": imp.ID})
	resp := h.do("POST", "/api/v1/sessions", bytes.NewReader(body), map[string]string{"Content-Type": "application/json"})
	detail := decode[store.SessionDetail](t, resp)
	resp = h.do("POST", "/api/v1/sessions/"+detail.ID+"/start", nil, nil)
	started := decode[store.SessionDetail](t, resp)
	url := fmt.Sprintf("/api/v1/sessions/%s/chunks?seq=1&sha256=%s&mediaMs=1500&wallMs=1", detail.ID, sum(video))
	h.do("POST", url, bytes.NewReader(video), map[string]string{"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/octet-stream"}).Body.Close()
	ev := map[string]any{"seq": 1, "clientEventId": "e1", "type": "next", "labelOrdinal": 1, "repetitionIndex": 1, "mediaMs": 1500, "wallMs": 1}
	b, _ := json.Marshal(ev)
	h.do("POST", "/api/v1/sessions/"+detail.ID+"/events", bytes.NewReader(b), map[string]string{"X-NSL-Ingest": started.IngestToken, "Content-Type": "application/json"}).Body.Close()
	h.do("POST", "/api/v1/sessions/"+detail.ID+"/finish", nil, nil).Body.Close()

	deadline := time.Now().Add(90 * time.Second)
	var featureAsset store.MediaAsset
	for time.Now().Before(deadline) {
		if a, err := h.st.Asset(context.Background(), detail.ID, "features", ""); err == nil && a.Bytes > 0 {
			featureAsset = a
			break
		}
		time.Sleep(300 * time.Millisecond)
	}
	if featureAsset.RelPath == "" {
		t.Fatal("worker did not produce a features artifact")
	}
	if featureAsset.ModelVersion == "" {
		t.Fatalf("feature provenance missing: %+v", featureAsset)
	}
	var sample store.Sample
	for time.Now().Before(deadline) {
		var s struct {
			Samples []store.Sample `json:"samples"`
		}
		r := h.do("GET", "/api/v1/samples?sessionId="+detail.ID, nil, nil)
		s = decode[struct {
			Samples []store.Sample `json:"samples"`
		}](t, r)
		if len(s.Samples) > 0 && s.Samples[0].State == "proposed" {
			sample = s.Samples[0]
			break
		}
		time.Sleep(300 * time.Millisecond)
	}
	if sample.ID == "" {
		t.Fatal("no proposal after features")
	}
	if sample.Confidence == nil || sample.UncertaintyMs == nil {
		t.Fatalf("proposal missing confidence/uncertainty: %+v", sample)
	}
	t.Logf("features: %+v", featureAsset)
	t.Logf("sample: %+v", sample)

	// The artifact must be valid JSONL with monotonic timestamps.
	absSrc, _ := h.st.SessionVolumeRoot(context.Background(), detail.ID)
	f, err := os.Open(filepath.Join(absSrc, filepath.FromSlash(featureAsset.RelPath)))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	raw, _ := io.ReadAll(f)
	lines := bytes.Split(bytes.TrimSpace(raw), []byte("\n"))
	if len(lines) < 3 {
		t.Fatalf("too few feature frames: %d", len(lines))
	}
	var prev int64 = -1
	for _, line := range lines {
		var frame struct {
			TMs int64 `json:"tMs"`
		}
		if err := json.Unmarshal(line, &frame); err != nil {
			continue
		}
		if frame.TMs <= prev {
			t.Fatalf("non-monotonic feature timestamps: %d after %d", frame.TMs, prev)
		}
		prev = frame.TMs
	}
}
