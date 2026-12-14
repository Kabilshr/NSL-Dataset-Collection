package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"nslcollector/internal/store"
)

func TestHandleUpdateSampleMapsBoundaryWindowErrors(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
	id := insertSample(t, h, sess.ID, 1, 1, "proposed", 0, 1000, "")
	// Remove the synthetic attempt window: approval must be refused, not 500.
	if _, err := h.st.DB().ExecContext(context.Background(),
		`UPDATE samples SET attempt_start_ms=NULL, attempt_end_ms=NULL, auto_start_ms=NULL, auto_end_ms=NULL, anchor_event_id='' WHERE id=?`, id); err != nil {
		t.Fatal(err)
	}
	resp := h.do("PATCH", "/api/v1/samples/"+id, bytes.NewReader([]byte(`{"expectedVersion":1,"state":"reviewed"}`)),
		map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("status = %d: %s", resp.StatusCode, readBody(resp))
	}
	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&body)
	resp.Body.Close()
	if body.Error.Code != "boundary_window" {
		t.Fatalf("code = %q", body.Error.Code)
	}
}

func TestHandleBulkTrimPreviewAndStaleApply(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
	first := insertSample(t, h, sess.ID, 1, 1, "proposed", 0, 1000, "")
	second := insertSample(t, h, sess.ID, 1, 2, "proposed", 1000, 2000, "")
	if _, err := h.st.DB().ExecContext(context.Background(),
		`UPDATE samples SET auto_start_ms=start_ms, auto_end_ms=end_ms WHERE session_id=?`, sess.ID); err != nil {
		t.Fatal(err)
	}
	previewBody, _ := json.Marshal(map[string]any{"startOffsetMs": 100, "endOffsetMs": 100, "preview": true})
	resp := h.do("POST", "/api/v1/sessions/"+sess.ID+"/bulk-trim", bytes.NewReader(previewBody),
		map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("preview %d: %s", resp.StatusCode, readBody(resp))
	}
	preview := decode[store.BulkTrimPreview](t, resp)
	if !preview.Preview || len(preview.Affected) != 2 {
		t.Fatalf("preview = %+v", preview)
	}
	entries := make([]store.BulkTrimEntry, 0, len(preview.Affected))
	for _, a := range preview.Affected {
		entries = append(entries, store.BulkTrimEntry{ID: a.ID, Version: a.Version, StartMs: a.StartMs, EndMs: a.EndMs})
	}
	apply, _ := json.Marshal(map[string]any{
		"startOffsetMs": 100, "endOffsetMs": 100,
		"token": preview.Token, "policy": preview.Policy, "scope": preview.Scope, "entries": entries,
	})
	resp = h.do("POST", "/api/v1/sessions/"+sess.ID+"/bulk-trim", bytes.NewReader(apply),
		map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("apply %d: %s", resp.StatusCode, readBody(resp))
	}
	resp.Body.Close()
	// Replaying the old preview must conflict and write nothing.
	resp = h.do("POST", "/api/v1/sessions/"+sess.ID+"/bulk-trim", bytes.NewReader(apply),
		map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("stale apply %d: %s", resp.StatusCode, readBody(resp))
	}
	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&body)
	resp.Body.Close()
	if body.Error.Code != "bulk_conflict" {
		t.Fatalf("code = %q", body.Error.Code)
	}
	// Both samples were applied exactly once.
	for _, id := range []string{first, second} {
		var v int
		if err := h.st.DB().QueryRow(`SELECT version FROM samples WHERE id=?`, id).Scan(&v); err != nil {
			t.Fatal(err)
		}
		if v != 2 {
			t.Fatalf("%s version = %d, want 2", id, v)
		}
	}
}

func TestHandleBulkTrimPreviewUsesEmptyArrays(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
	id := insertSample(t, h, sess.ID, 1, 1, "reviewed", 0, 1000, "")
	if _, err := h.st.DB().ExecContext(context.Background(),
		`UPDATE samples SET auto_start_ms=start_ms, auto_end_ms=end_ms WHERE id=?`, id); err != nil {
		t.Fatal(err)
	}
	resp := h.do("POST", "/api/v1/sessions/"+sess.ID+"/bulk-trim",
		bytes.NewReader([]byte(`{"startOffsetMs":100,"endOffsetMs":100,"includeApproved":false,"preview":true}`)),
		map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("preview %d: %s", resp.StatusCode, readBody(resp))
	}
	var raw map[string]json.RawMessage
	if err := json.NewDecoder(resp.Body).Decode(&raw); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	for _, key := range []string{"affected", "skipped", "unchanged"} {
		if string(raw[key]) != "[]" {
			t.Fatalf("%s = %s, want []", key, raw[key])
		}
	}
	if string(raw["scope"]) == "[]" || string(raw["protected"]) == "[]" {
		t.Fatalf("scope/protected = %s / %s", raw["scope"], raw["protected"])
	}
}

func TestHandleBulkTrimRequiresPolicySnapshot(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
	id := insertSample(t, h, sess.ID, 1, 1, "proposed", 0, 1000, "")
	if _, err := h.st.DB().ExecContext(context.Background(),
		`UPDATE samples SET auto_start_ms=start_ms, auto_end_ms=end_ms WHERE id=?`, id); err != nil {
		t.Fatal(err)
	}
	previewBody, _ := json.Marshal(map[string]any{"startOffsetMs": 100, "endOffsetMs": 100, "preview": true})
	resp := h.do("POST", "/api/v1/sessions/"+sess.ID+"/bulk-trim", bytes.NewReader(previewBody),
		map[string]string{"Content-Type": "application/json"})
	preview := decode[store.BulkTrimPreview](t, resp)
	entries := make([]store.BulkTrimEntry, 0, len(preview.Affected))
	for _, a := range preview.Affected {
		entries = append(entries, store.BulkTrimEntry{ID: a.ID, Version: a.Version, StartMs: a.StartMs, EndMs: a.EndMs})
	}
	apply, _ := json.Marshal(map[string]any{
		"startOffsetMs": 100, "endOffsetMs": 100,
		"scope": preview.Scope, "entries": entries,
	})
	resp = h.do("POST", "/api/v1/sessions/"+sess.ID+"/bulk-trim", bytes.NewReader(apply),
		map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("status = %d: %s", resp.StatusCode, readBody(resp))
	}
	resp.Body.Close()
}

func TestHandleBulkTrimRejectsPolicyToggle(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
	id := insertSample(t, h, sess.ID, 1, 1, "reviewed", 0, 1000, "")
	if _, err := h.st.DB().ExecContext(context.Background(),
		`UPDATE samples SET auto_start_ms=start_ms, auto_end_ms=end_ms WHERE id=?`, id); err != nil {
		t.Fatal(err)
	}
	previewBody, _ := json.Marshal(map[string]any{
		"startOffsetMs": 100, "endOffsetMs": 100, "includeApproved": false, "preview": true,
	})
	resp := h.do("POST", "/api/v1/sessions/"+sess.ID+"/bulk-trim", bytes.NewReader(previewBody),
		map[string]string{"Content-Type": "application/json"})
	preview := decode[store.BulkTrimPreview](t, resp)
	if len(preview.Affected) != 0 || len(preview.Protected) == 0 {
		t.Fatalf("preview should protect the approved row: %+v", preview)
	}
	apply, _ := json.Marshal(map[string]any{
		"startOffsetMs": 100, "endOffsetMs": 100, "includeApproved": true,
		"policy": preview.Policy, "scope": preview.Scope,
		"entries": []store.BulkTrimEntry{{ID: id, Version: 1, StartMs: 100, EndMs: 900}},
	})
	resp = h.do("POST", "/api/v1/sessions/"+sess.ID+"/bulk-trim", bytes.NewReader(apply),
		map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("status = %d: %s", resp.StatusCode, readBody(resp))
	}
	resp.Body.Close()
	var v int
	if err := h.st.DB().QueryRow(`SELECT version FROM samples WHERE id=?`, id).Scan(&v); err != nil {
		t.Fatal(err)
	}
	if v != 1 {
		t.Fatalf("policy toggle wrote version %d", v)
	}
}

func TestHandleBulkTrimRejectsForgedPolicyAndToken(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
	id := insertSample(t, h, sess.ID, 1, 1, "reviewed", 0, 1000, "")
	if _, err := h.st.DB().ExecContext(context.Background(),
		`UPDATE samples SET auto_start_ms=start_ms, auto_end_ms=end_ms WHERE id=?`, id); err != nil {
		t.Fatal(err)
	}
	previewBody, _ := json.Marshal(map[string]any{
		"startOffsetMs": 100, "endOffsetMs": 100, "includeApproved": false, "preview": true,
	})
	resp := h.do("POST", "/api/v1/sessions/"+sess.ID+"/bulk-trim", bytes.NewReader(previewBody),
		map[string]string{"Content-Type": "application/json"})
	preview := decode[store.BulkTrimPreview](t, resp)
	if preview.Token == "" {
		t.Fatal("preview token missing")
	}
	apply, _ := json.Marshal(map[string]any{
		"startOffsetMs": 100, "endOffsetMs": 100, "includeApproved": true,
		"token":   preview.Token,
		"policy":  map[string]any{"includeApproved": true, "includeEdited": false},
		"scope":   preview.Scope,
		"entries": []store.BulkTrimEntry{{ID: id, Version: 1, StartMs: 100, EndMs: 900}},
	})
	resp = h.do("POST", "/api/v1/sessions/"+sess.ID+"/bulk-trim", bytes.NewReader(apply),
		map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("status = %d: %s", resp.StatusCode, readBody(resp))
	}
	resp.Body.Close()
	var v int
	if err := h.st.DB().QueryRow(`SELECT version FROM samples WHERE id=?`, id).Scan(&v); err != nil {
		t.Fatal(err)
	}
	if v != 1 {
		t.Fatalf("forged apply wrote version %d", v)
	}
}

func TestHandleBulkTrimRequiresScope(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
	resp := h.do("POST", "/api/v1/sessions/"+sess.ID+"/bulk-trim",
		bytes.NewReader([]byte(`{"startOffsetMs":100,"endOffsetMs":100,"preview":false}`)),
		map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("status = %d: %s", resp.StatusCode, readBody(resp))
	}
	resp.Body.Close()
}
