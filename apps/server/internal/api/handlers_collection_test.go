package api_test

import (
	"context"
	"io"
	"net/http"
	"testing"

	"nslcollector/internal/store"
)

func collectionStartStateCounts(t *testing.T, h *harness) (participants, sessions, consents int) {
	t.Helper()
	ctx := context.Background()
	for _, q := range []struct {
		query string
		dst   *int
	}{
		{`SELECT COUNT(*) FROM participants`, &participants},
		{`SELECT COUNT(*) FROM sessions`, &sessions},
		{`SELECT COUNT(*) FROM consents`, &consents},
	} {
		if err := h.st.DB().QueryRowContext(ctx, q.query).Scan(q.dst); err != nil {
			t.Fatal(err)
		}
	}
	return participants, sessions, consents
}

func TestCollectionStartRejectsMalformedFieldsWithoutPersisting(t *testing.T) {
	h := newHarness(t)
	imp := h.uploadVocabulary("sign_id,label_ne,label_en\nS1,क,A\n")
	resp := postJSON(t, h, "PUT", "/api/v1/collection/config", map[string]any{"importId": imp.ID})
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		t.Fatalf("put collection config %d: %s", resp.StatusCode, b)
	}
	resp.Body.Close()
	set := mustCreateSet(t, h, map[string]any{
		"name": "Validation Set", "sourceImportId": imp.ID, "defaultRepetitions": 2,
		"selections": []map[string]any{{"ordinal": 1}},
	})
	validPermissions := map[string]any{"version": "external-v1", "scopeTraining": true, "scopeRetention": true}
	cases := []struct {
		name string
		body map[string]any
	}{
		{
			name: "empty request id",
			body: map[string]any{
				"clientRequestId": "", "participantName": "Invalid Start",
				"permissions": validPermissions,
			},
		},
		{
			name: "short request id",
			body: map[string]any{
				"clientRequestId": "1234567", "participantName": "Invalid Start",
				"permissions": validPermissions,
			},
		},
		{
			name: "multibyte request id shorter than eight characters",
			body: map[string]any{
				"clientRequestId": "éééé", "participantName": "Invalid Start",
				"permissions": validPermissions,
			},
		},
		{
			name: "short request id with versioned set",
			body: map[string]any{
				"clientRequestId": "1234567", "participantName": "Invalid Start",
				"vocabularySetVersionId": set.Set.CurrentVersionID,
				"permissions":            validPermissions,
			},
		},
		{
			name: "missing permissions",
			body: map[string]any{
				"clientRequestId": "valid-start-0001", "participantName": "Invalid Start",
			},
		},
		{
			name: "missing consent version",
			body: map[string]any{
				"clientRequestId": "valid-start-0002", "participantName": "Invalid Start",
				"permissions": map[string]any{"scopeTraining": true, "scopeRetention": true},
			},
		},
		{
			name: "empty consent version",
			body: map[string]any{
				"clientRequestId": "valid-start-0003", "participantName": "Invalid Start",
				"permissions": map[string]any{"version": "", "scopeTraining": true, "scopeRetention": true},
			},
		},
		{
			name: "whitespace consent version",
			body: map[string]any{
				"clientRequestId": "valid-start-0004", "participantName": "Invalid Start",
				"permissions": map[string]any{"version": "   ", "scopeTraining": true, "scopeRetention": true},
			},
		},
		{
			name: "empty consent version with versioned set",
			body: map[string]any{
				"clientRequestId": "valid-start-0005", "participantName": "Invalid Start",
				"vocabularySetVersionId": set.Set.CurrentVersionID,
				"permissions":            map[string]any{"version": "", "scopeTraining": true, "scopeRetention": true},
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp := postJSON(t, h, "POST", "/api/v1/collection/start", tc.body)
			if resp.StatusCode != http.StatusBadRequest {
				b, _ := io.ReadAll(resp.Body)
				resp.Body.Close()
				t.Fatalf("malformed start status %d: %s", resp.StatusCode, b)
			}
			apiErr := decode[apiErrorBody](t, resp)
			if apiErr.Error.Code != "bad_request" {
				t.Fatalf("malformed start error code = %q, want bad_request", apiErr.Error.Code)
			}
			participants, sessions, consents := collectionStartStateCounts(t, h)
			if participants != 0 || sessions != 0 || consents != 0 {
				t.Fatalf("malformed start persisted state: participants=%d sessions=%d consents=%d",
					participants, sessions, consents)
			}
		})
	}
}

func TestCollectionStartAcceptsMinimumRequestIDAndReplaysIdempotently(t *testing.T) {
	h := newHarness(t)
	imp := h.uploadVocabulary("sign_id,label_ne,label_en\nS1,क,A\n")
	resp := postJSON(t, h, "PUT", "/api/v1/collection/config", map[string]any{"importId": imp.ID})
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		t.Fatalf("put collection config %d: %s", resp.StatusCode, b)
	}
	resp.Body.Close()
	body := map[string]any{
		"clientRequestId": "12345678",
		"participantName": "Boundary Volunteer",
		"permissions":     map[string]any{"version": "external-v1", "scopeTraining": true, "scopeRetention": true},
	}
	resp = postJSON(t, h, "POST", "/api/v1/collection/start", body)
	if resp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		t.Fatalf("minimum request id start %d: %s", resp.StatusCode, b)
	}
	first := decode[struct {
		Session     store.SessionDetail `json:"session"`
		Participant store.Participant   `json:"participant"`
	}](t, resp)
	resp = postJSON(t, h, "POST", "/api/v1/collection/start", body)
	if resp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		t.Fatalf("start replay %d: %s", resp.StatusCode, b)
	}
	replayed := decode[struct {
		Session     store.SessionDetail `json:"session"`
		Participant store.Participant   `json:"participant"`
	}](t, resp)
	if replayed.Session.ID != first.Session.ID || replayed.Participant.ID != first.Participant.ID {
		t.Fatalf("replay changed identity: session %s->%s participant %s->%s",
			first.Session.ID, replayed.Session.ID, first.Participant.ID, replayed.Participant.ID)
	}
	participants, sessions, consents := collectionStartStateCounts(t, h)
	if participants != 1 || sessions != 1 || consents != 1 {
		t.Fatalf("replay persisted extra state: participants=%d sessions=%d consents=%d",
			participants, sessions, consents)
	}
	consent, err := h.st.ActiveConsent(context.Background(), first.Participant.ID)
	if err != nil || consent.Version != "external-v1" || !consent.ScopeTraining || !consent.ScopeRetention {
		t.Fatalf("attested consent wrong: %+v err=%v", consent, err)
	}
}
