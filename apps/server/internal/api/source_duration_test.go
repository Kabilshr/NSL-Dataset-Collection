package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"nslcollector/internal/store"
)

func replaceSourceAssetForDurationTest(t *testing.T, h *harness, sessionID, mode string) {
	t.Helper()
	ctx := context.Background()
	if _, err := h.st.DB().ExecContext(ctx, `DELETE FROM media_assets WHERE session_id=? AND kind='source'`, sessionID); err != nil {
		t.Fatal(err)
	}
	root, err := h.st.SessionVolumeRoot(ctx, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	rel := "sessions/" + sessionID + "/source/source.webm"
	full := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	body := []byte("SYNTHETIC SOURCE BYTES")
	if err := os.WriteFile(full, body, 0o644); err != nil {
		t.Fatal(err)
	}
	if mode == "missing" {
		return
	}
	var duration *int64
	switch mode {
	case "null":
	case "zero":
		v := int64(0)
		duration = &v
	case "valid":
		v := int64(5000)
		duration = &v
	case "valid-long":
		v := int64(20000)
		duration = &v
	default:
		t.Fatalf("unknown mode %q", mode)
	}
	if err := h.st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sessionID, Kind: "source", RelPath: rel,
		Bytes: int64(len(body)), SHA256: "synthetic-source-sha", DurationMs: duration, Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
}

func apiJobCount(t *testing.T, h *harness) int {
	t.Helper()
	var n int
	if err := h.st.DB().QueryRow(`SELECT COUNT(*) FROM jobs`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func apiSampleVersionRows(t *testing.T, h *harness, sampleID string) int {
	t.Helper()
	var n int
	if err := h.st.DB().QueryRow(`SELECT COUNT(*) FROM sample_versions WHERE sample_id=?`, sampleID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func apiDecodeErrorCode(t *testing.T, resp *http.Response) string {
	t.Helper()
	defer resp.Body.Close()
	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode error: %v", err)
	}
	return body.Error.Code
}

func TestSourceDurationUnavailableBlocksReviewEndpointButKeepsLegacyReadable(t *testing.T) {
	for _, mode := range []string{"missing", "null", "zero"} {
		t.Run(mode, func(t *testing.T) {
			h := newHarness(t)
			sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
			id := insertSample(t, h, sess.ID, 1, 1, "proposed", 1000, 2000, "")
			replaceSourceAssetForDurationTest(t, h, sess.ID, mode)
			jobsBefore := apiJobCount(t, h)
			versionsBefore := apiSampleVersionRows(t, h, id)

			// Legacy stored bounds remain readable and the immutable source
			// endpoint remains playable.
			resp := h.do("GET", "/api/v1/samples/"+id, nil, nil)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("GET sample %d: %s", resp.StatusCode, readBody(resp))
			}
			sample := decode[store.SampleDetail](t, resp)
			if sample.StartMs == nil || sample.EndMs == nil || *sample.StartMs != 1000 || *sample.EndMs != 2000 ||
				sample.State != "proposed" || sample.Version != 1 {
				t.Fatalf("legacy sample shape changed: %+v", sample.Sample)
			}
			if sample.EditWindowStartMs != nil || sample.EditWindowEndMs != nil || sample.EditWindowSource != "" {
				t.Fatalf("edit window exposed without duration: %+v", sample.Sample)
			}
			srcResp := h.do("GET", "/api/v1/sessions/"+sess.ID+"/source", nil, nil)
			if mode == "missing" {
				// No registered source asset is the established 409 state; the
				// annotation stays readable above.
				if srcResp.StatusCode != http.StatusConflict {
					t.Fatalf("missing source playback status %d, want 409", srcResp.StatusCode)
				}
				srcResp.Body.Close()
			} else {
				if srcResp.StatusCode != http.StatusOK {
					t.Fatalf("source playback status %d", srcResp.StatusCode)
				}
				srcBody, _ := readAllAndClose(srcResp)
				if string(srcBody) != "SYNTHETIC SOURCE BYTES" {
					t.Fatalf("source bytes changed/unplayable: %q", srcBody)
				}
			}

			patchState, _ := json.Marshal(map[string]any{"expectedVersion": 1, "state": "reviewed"})
			resp = h.do("PATCH", "/api/v1/samples/"+id, bytes.NewReader(patchState), map[string]string{"Content-Type": "application/json"})
			if resp.StatusCode != http.StatusConflict || apiDecodeErrorCode(t, resp) != "boundary_window" {
				t.Fatalf("approval failure response = %d", resp.StatusCode)
			}
			patchBounds, _ := json.Marshal(map[string]any{"expectedVersion": 1, "startMs": 1100, "endMs": 1900})
			resp = h.do("PATCH", "/api/v1/samples/"+id, bytes.NewReader(patchBounds), map[string]string{"Content-Type": "application/json"})
			if resp.StatusCode != http.StatusConflict || apiDecodeErrorCode(t, resp) != "boundary_window" {
				t.Fatalf("boundary failure response = %d", resp.StatusCode)
			}

			negBody, _ := json.Marshal(map[string]any{"startMs": 100, "endMs": 800, "negativeClass": "idle"})
			resp = h.do("POST", "/api/v1/sessions/"+sess.ID+"/negatives", bytes.NewReader(negBody), map[string]string{"Content-Type": "application/json"})
			if resp.StatusCode != http.StatusConflict || apiDecodeErrorCode(t, resp) != "state_invalid" {
				t.Fatalf("manual negative failure response = %d", resp.StatusCode)
			}
			resp = h.do("POST", "/api/v1/sessions/"+sess.ID+"/bulk-trim",
				bytes.NewReader([]byte(`{"startOffsetMs":100,"endOffsetMs":100,"preview":true}`)),
				map[string]string{"Content-Type": "application/json"})
			if resp.StatusCode != http.StatusConflict || apiDecodeErrorCode(t, resp) != "state_invalid" {
				t.Fatalf("bulk preview failure response = %d", resp.StatusCode)
			}

			after := readSample(t, h, id)
			if after.Version != 1 || after.State != "proposed" || after.StartMs == nil || *after.StartMs != 1000 ||
				after.EndMs == nil || *after.EndMs != 2000 {
				t.Fatalf("failed requests mutated sample: %+v", after.Sample)
			}
			if got := apiSampleVersionRows(t, h, id); got != versionsBefore {
				t.Fatalf("failed requests changed revisions: %d -> %d", versionsBefore, got)
			}
			if got := apiJobCount(t, h); got != jobsBefore {
				t.Fatalf("failed requests enqueued jobs: %d -> %d", jobsBefore, got)
			}

			// A later valid authoritative duration unblocks normal review.
			replaceSourceAssetForDurationTest(t, h, sess.ID, "valid")
			resp = h.do("PATCH", "/api/v1/samples/"+id, bytes.NewReader(patchState), map[string]string{"Content-Type": "application/json"})
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("valid approval %d: %s", resp.StatusCode, readBody(resp))
			}
			approved := decode[store.SampleDetail](t, resp)
			if approved.State != "reviewed" || approved.Version != 2 {
				t.Fatalf("valid approval not applied: %+v", approved.Sample)
			}
			resp.Body.Close()
		})
	}
}

func TestUndoRedoApprovalRestorationFailsClosedWithoutSourceDuration(t *testing.T) {
	for _, mode := range []string{"missing", "null", "zero"} {
		t.Run(mode, func(t *testing.T) {
			h := newHarness(t)
			sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
			id := insertSample(t, h, sess.ID, 1, 1, "proposed", 1000, 2000, "")
			approveBody, _ := json.Marshal(map[string]any{"expectedVersion": 1, "state": "reviewed"})
			resp := h.do("PATCH", "/api/v1/samples/"+id, bytes.NewReader(approveBody),
				map[string]string{"Content-Type": "application/json"})
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("approval %d: %s", resp.StatusCode, readBody(resp))
			}
			approved := decode[store.SampleDetail](t, resp)
			if approved.State != "reviewed" || approved.Version <= 1 {
				t.Fatalf("approval result = %+v", approved.Sample)
			}
			replaceSourceAssetForDurationTest(t, h, sess.ID, mode)

			// Undo of approval is a safe downgrade without boundary changes.
			resp = h.do("POST", "/api/v1/sessions/"+sess.ID+"/undo", nil, nil)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("undo downgrade %d: %s", resp.StatusCode, readBody(resp))
			}
			undoResult := decode[map[string]any](t, resp)
			if undoResult["undone"] != true {
				t.Fatalf("undo result = %+v", undoResult)
			}
			downgraded := readSample(t, h, id)
			if downgraded.State != "proposed" || downgraded.Version <= approved.Version ||
				downgraded.StartMs == nil || *downgraded.StartMs != 1000 ||
				downgraded.EndMs == nil || *downgraded.EndMs != 2000 {
				t.Fatalf("downgraded sample = %+v", downgraded.Sample)
			}
			versionsBefore := apiSampleVersionRows(t, h, id)
			jobsBefore := apiJobCount(t, h)

			// Redo would restore reviewed state: fail closed without duration.
			resp = h.do("POST", "/api/v1/sessions/"+sess.ID+"/redo", nil, nil)
			if resp.StatusCode != http.StatusConflict || apiDecodeErrorCode(t, resp) != "state_invalid" {
				t.Fatalf("redo without duration = %d, want 409 state_invalid", resp.StatusCode)
			}
			after := readSample(t, h, id)
			if after.State != "proposed" || after.Version != downgraded.Version ||
				after.StartMs == nil || *after.StartMs != 1000 || after.EndMs == nil || *after.EndMs != 2000 {
				t.Fatalf("failed redo mutated sample = %+v", after.Sample)
			}
			if got := apiSampleVersionRows(t, h, id); got != versionsBefore {
				t.Fatalf("failed redo changed revisions: %d -> %d", versionsBefore, got)
			}
			if got := apiJobCount(t, h); got != jobsBefore {
				t.Fatalf("failed redo enqueued jobs: %d -> %d", jobsBefore, got)
			}

			replaceSourceAssetForDurationTest(t, h, sess.ID, "valid-long")
			resp = h.do("POST", "/api/v1/sessions/"+sess.ID+"/redo", nil, nil)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("redo with valid duration %d: %s", resp.StatusCode, readBody(resp))
			}
			redoResult := decode[map[string]any](t, resp)
			if redoResult["redone"] != true {
				t.Fatalf("redo result = %+v", redoResult)
			}
			restored := readSample(t, h, id)
			if restored.State != "reviewed" || restored.Version <= downgraded.Version {
				t.Fatalf("restored sample = %+v", restored.Sample)
			}
		})
	}
}

func readAllAndClose(resp *http.Response) ([]byte, error) {
	defer resp.Body.Close()
	var buf bytes.Buffer
	_, err := buf.ReadFrom(resp.Body)
	return buf.Bytes(), err
}
