package api_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"nslcollector/internal/store"
)

func TestSessionEndpointDoesNotExposeWallClockWhenSourceDurationUnavailable(t *testing.T) {
	for _, modearg := range []struct {
		name string
		sql  string
	}{
		{"null", `UPDATE media_assets SET duration_ms=NULL WHERE session_id=? AND kind='source'`},
		{"zero", `UPDATE media_assets SET duration_ms=0 WHERE session_id=? AND kind='source'`},
	} {
		t.Run(modearg.name, func(t *testing.T) {
			h := newHarness(t)
			sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
			ctx := context.Background()
			if _, err := h.st.DB().ExecContext(ctx,
				`UPDATE sessions SET started_at_ms=1000, ended_at_ms=61000, state='completed' WHERE id=?`, sess.ID); err != nil {
				t.Fatal(err)
			}
			if _, err := h.st.DB().ExecContext(ctx, modearg.sql, sess.ID); err != nil {
				t.Fatal(err)
			}
			resp := h.do("GET", "/api/v1/sessions/"+sess.ID, nil, nil)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("GET session %d: %s", resp.StatusCode, readBody(resp))
			}
			detail := decode[store.SessionDetail](t, resp)
			if detail.DurationMs != nil {
				t.Fatalf("session detail exposed duration %d without authoritative source duration", *detail.DurationMs)
			}
			resp = h.do("GET", "/api/v1/sessions", nil, nil)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("GET sessions %d: %s", resp.StatusCode, readBody(resp))
			}
			var list struct {
				Sessions []store.Session `json:"sessions"`
			}
			if err := json.NewDecoder(resp.Body).Decode(&list); err != nil {
				t.Fatalf("decode sessions: %v", err)
			}
			resp.Body.Close()
			found := false
			for _, s := range list.Sessions {
				if s.ID == sess.ID {
					found = true
					if s.DurationMs != nil {
						t.Fatalf("session list exposed duration %d without authoritative source duration", *s.DurationMs)
					}
				}
			}
			if !found {
				t.Fatal("synthetic session missing from list")
			}
			// Registering a later authoritative duration exposes that value.
			dur := int64(4200)
			if err := h.st.InsertAsset(ctx, store.MediaAsset{
				SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
				Bytes: 10, SHA256: "valid-source", DurationMs: &dur, Format: "webm",
			}); err != nil {
				t.Fatal(err)
			}
			resp = h.do("GET", "/api/v1/sessions/"+sess.ID, nil, nil)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("GET session after valid asset %d", resp.StatusCode)
			}
			detail = decode[store.SessionDetail](t, resp)
			if detail.DurationMs == nil || *detail.DurationMs != 4200 {
				t.Fatalf("session detail duration = %v, want 4200", msValueForTest(detail.DurationMs))
			}
		})
	}
}

func msValueForTest(v *int64) any {
	if v == nil {
		return nil
	}
	return *v
}
