package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"nslcollector/internal/store"
)

// PATCH correctedLabel must be validated at the store boundary through the
// canonical session vocabulary, rejecting unknown IDs before any revision or
// filename allocation can use them.
func TestPatchCorrectedLabelValidatesVocabularyAndAllocation(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne,label_en\nS1,क,Ka\nS2,ख,Kha\n", 1)
	id := insertSample(t, h, sess.ID, 1, 1, "reviewed", 0, 1000, "")

	badBody, _ := json.Marshal(map[string]any{"expectedVersion": 1, "correctedLabel": "NOT_A_SIGN"})
	resp := h.do("PATCH", "/api/v1/samples/"+id, bytes.NewReader(badBody), map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid correctedLabel PATCH = %d: %s, want 400", resp.StatusCode, readBody(resp))
	}
	resp.Body.Close()
	after := readSample(t, h, id)
	if after.CorrectedLabel != "" || after.Version != 1 || after.State != "reviewed" {
		t.Fatalf("rejected PATCH mutated sample: %+v", after)
	}
	alloc, err := h.st.AllocateClipName(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	if alloc.Token != "NSL01_Ka" || strings.Contains(alloc.Token, "NOT_A_SIGN") {
		t.Fatalf("unvalidated label affected filename allocation: %+v", alloc)
	}

	goodBody, _ := json.Marshal(map[string]any{"expectedVersion": 1, "correctedLabel": "S2"})
	resp = h.do("PATCH", "/api/v1/samples/"+id, bytes.NewReader(goodBody), map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("valid correctedLabel PATCH = %d: %s", resp.StatusCode, readBody(resp))
	}
	corrected := decode[store.SampleDetail](t, resp)
	if corrected.CorrectedLabel != "S2" || corrected.EffectiveSignID != "S2" ||
		corrected.EffectiveLabelEn != "Kha" || corrected.EffectiveLabelNe != "ख" ||
		corrected.State != "proposed" {
		t.Fatalf("valid correctedLabel PATCH = %+v", corrected)
	}
	alloc, err = h.st.AllocateClipName(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	if alloc.Token != "NSL01_Kha" || alloc.VocabularyID != "S2" || strings.Contains(alloc.Token, "S2") {
		t.Fatalf("validated label allocation = %+v", alloc)
	}
}
