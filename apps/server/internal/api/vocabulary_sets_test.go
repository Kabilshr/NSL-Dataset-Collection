package api_test

import (
	"bytes"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"testing"

	"nslcollector/internal/store"
)

type apiErrorBody struct {
	Error struct {
		Code    string          `json:"code"`
		Message string          `json:"message"`
		Detail  json.RawMessage `json:"detail"`
	} `json:"error"`
}

func postJSON(t *testing.T, h *harness, method, path string, body any) *http.Response {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(raw)
	}
	return h.do(method, path, reader, map[string]string{"Content-Type": "application/json"})
}

func previewVocabulary(t *testing.T, h *harness, filename, csv, targetSetID string) store.VocabularyPreview {
	t.Helper()
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	fw, _ := w.CreateFormFile("file", filename)
	_, _ = fw.Write([]byte(csv))
	if targetSetID != "" {
		_ = w.WriteField("targetSetId", targetSetID)
	}
	_ = w.Close()
	resp := h.do("POST", "/api/v1/vocabulary/preview", &buf, map[string]string{"Content-Type": w.FormDataContentType()})
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("preview %d: %s", resp.StatusCode, b)
	}
	return decode[store.VocabularyPreview](t, resp)
}

func mustCreateSet(t *testing.T, h *harness, body map[string]any) store.VocabularySetDetail {
	t.Helper()
	resp := postJSON(t, h, "POST", "/api/v1/vocabulary/sets", body)
	if resp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("create set %d: %s", resp.StatusCode, b)
	}
	return decode[store.VocabularySetDetail](t, resp)
}

func TestVocabularySetRoutesContract(t *testing.T) {
	h := newHarness(t)
	imp := h.uploadVocabulary("sign_id,label_ne,label_en\nS1,क,A\nS2,ख,B\n")
	created := mustCreateSet(t, h, map[string]any{
		"name": "Library A", "sourceImportId": imp.ID, "defaultRepetitions": 2,
		"selections": []map[string]any{
			{"ordinal": 1},
			{"ordinal": 2, "repetitionOverride": 3},
		},
		"clientRequestId": "set-create-0001",
	})
	if created.Set.Name != "Library A" || created.Set.DefaultRepetitions != 2 ||
		created.Set.SignCount != 2 || created.Set.SelectedSignCount != 2 ||
		created.Set.TotalAttempts != 5 || created.Set.SourceImportID != imp.ID ||
		created.Set.SourceName != "vocab.csv" || created.Set.Format != "csv" ||
		created.Set.SHA256 != imp.SHA256 || created.Set.ArchivedAtMs != nil {
		t.Fatalf("create set response wrong: %+v", created.Set)
	}
	if len(created.Versions) != 1 || created.Versions[0].ID != created.Set.CurrentVersionID ||
		created.Versions[0].VersionNo != 1 || len(created.Versions[0].Selections) != 2 {
		t.Fatalf("create set versions wrong: %+v", created.Versions)
	}
	// Replay is idempotent.
	replay := mustCreateSet(t, h, map[string]any{
		"name": "Ignored", "sourceImportId": imp.ID, "defaultRepetitions": 2,
		"selections": []map[string]any{{"ordinal": 1}}, "clientRequestId": "set-create-0001",
	})
	if replay.Set.ID != created.Set.ID {
		t.Fatalf("replayed create set changed id: %s vs %s", replay.Set.ID, created.Set.ID)
	}

	var listed struct {
		Sets []store.VocabularySet `json:"sets"`
	}
	resp := h.do("GET", "/api/v1/vocabulary/sets", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("list sets %d", resp.StatusCode)
	}
	listed = decode[struct {
		Sets []store.VocabularySet `json:"sets"`
	}](t, resp)
	if len(listed.Sets) != 1 || listed.Sets[0].ID != created.Set.ID {
		t.Fatalf("list sets wrong: %+v", listed.Sets)
	}

	resp = h.do("GET", "/api/v1/vocabulary/sets/"+created.Set.ID, nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("get set %d", resp.StatusCode)
	}
	got := decode[store.VocabularySetDetail](t, resp)
	if got.Set.ID != created.Set.ID || len(got.Versions) != 1 {
		t.Fatalf("get set wrong: %+v", got)
	}

	resp = postJSON(t, h, "PATCH", "/api/v1/vocabulary/sets/"+created.Set.ID, map[string]any{"name": "Library B"})
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("rename set %d: %s", resp.StatusCode, b)
	}
	renamed := decode[store.VocabularySet](t, resp)
	if renamed.Name != "Library B" {
		t.Fatalf("rename response wrong: %+v", renamed)
	}

	resp = postJSON(t, h, "POST", "/api/v1/vocabulary/sets/"+created.Set.ID+"/versions", map[string]any{
		"expectedCurrentVersionId": created.Set.CurrentVersionID,
		"sourceImportId":           imp.ID,
		"defaultRepetitions":       1,
		"selections":               []map[string]any{{"ordinal": 2}},
		"clientRequestId":          "ver-create-0001",
	})
	if resp.StatusCode != 201 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("create version %d: %s", resp.StatusCode, b)
	}
	v2 := decode[store.VocabularySetDetail](t, resp)
	if v2.Set.VersionNo != 2 || len(v2.Versions) != 2 || v2.Set.TotalAttempts != 1 ||
		v2.Set.SelectedSignCount != 1 || v2.Set.DefaultRepetitions != 1 {
		t.Fatalf("version response wrong: %+v", v2)
	}
	if len(v2.Versions[0].Selections) != 2 || v2.Versions[0].DefaultRepetitions != 2 {
		t.Fatalf("prior version history changed: %+v", v2.Versions[0])
	}

	// Stale expected current version is an explicit 409.
	resp = postJSON(t, h, "POST", "/api/v1/vocabulary/sets/"+created.Set.ID+"/versions", map[string]any{
		"expectedCurrentVersionId": created.Set.CurrentVersionID,
		"sourceImportId":           imp.ID,
		"defaultRepetitions":       1,
		"selections":               []map[string]any{{"ordinal": 1}},
	})
	if resp.StatusCode != http.StatusConflict {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("stale version status %d: %s", resp.StatusCode, b)
	}
	staleErr := decode[apiErrorBody](t, resp)
	if staleErr.Error.Code != "vocabulary_set_version_not_current" {
		t.Fatalf("stale version error code = %q", staleErr.Error.Code)
	}

	resp = h.do("POST", "/api/v1/vocabulary/sets/"+created.Set.ID+"/archive", nil, nil)
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("archive set %d: %s", resp.StatusCode, b)
	}
	archived := decode[store.VocabularySet](t, resp)
	if archived.ArchivedAtMs == nil {
		t.Fatalf("archive response missing archivedAtMs: %+v", archived)
	}
	resp = h.do("GET", "/api/v1/vocabulary/sets", nil, nil)
	listed = decode[struct {
		Sets []store.VocabularySet `json:"sets"`
	}](t, resp)
	if len(listed.Sets) != 0 {
		t.Fatalf("archived set listed by default: %+v", listed.Sets)
	}
	resp = h.do("GET", "/api/v1/vocabulary/sets?includeArchived=true", nil, nil)
	listed = decode[struct {
		Sets []store.VocabularySet `json:"sets"`
	}](t, resp)
	if len(listed.Sets) != 1 {
		t.Fatalf("includeArchived list wrong: %+v", listed.Sets)
	}
	resp = postJSON(t, h, "POST", "/api/v1/vocabulary/sets/"+created.Set.ID+"/versions", map[string]any{
		"expectedCurrentVersionId": v2.Set.CurrentVersionID,
		"sourceImportId":           imp.ID,
		"defaultRepetitions":       1,
		"selections":               []map[string]any{{"ordinal": 1}},
	})
	if resp.StatusCode != http.StatusConflict {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("archived version status %d: %s", resp.StatusCode, b)
	}
	archivedErr := decode[apiErrorBody](t, resp)
	if archivedErr.Error.Code != "vocabulary_set_archived" {
		t.Fatalf("archived version error code = %q", archivedErr.Error.Code)
	}

	// Archive blocks new versions/starts only; duplicate remains available.
	resp = postJSON(t, h, "POST", "/api/v1/vocabulary/sets/"+created.Set.ID+"/duplicate", map[string]any{
		"name": "Library Copy", "sourceVersionId": created.Set.CurrentVersionID, "clientRequestId": "dup-set-0001",
	})
	if resp.StatusCode != 201 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("duplicate set %d: %s", resp.StatusCode, b)
	}
	dup := decode[store.VocabularySetDetail](t, resp)
	if dup.Set.ID == created.Set.ID || dup.Set.Name != "Library Copy" || dup.Set.VersionNo != 1 ||
		dup.Set.TotalAttempts != 5 || len(dup.Versions) != 1 || len(dup.Versions[0].Selections) != 2 {
		t.Fatalf("duplicate response wrong: %+v", dup)
	}
	// Replay duplicate request id returns same new set.
	resp = postJSON(t, h, "POST", "/api/v1/vocabulary/sets/"+created.Set.ID+"/duplicate", map[string]any{
		"name": "Library Copy", "sourceVersionId": created.Set.CurrentVersionID, "clientRequestId": "dup-set-0001",
	})
	if resp.StatusCode != 201 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("duplicate replay %d: %s", resp.StatusCode, b)
	}
	dupReplay := decode[store.VocabularySetDetail](t, resp)
	if dupReplay.Set.ID != dup.Set.ID {
		t.Fatalf("duplicate replay changed id: %s vs %s", dupReplay.Set.ID, dup.Set.ID)
	}
}

func TestVocabularyPreviewTargetSetAndIdentityConflict(t *testing.T) {
	h := newHarness(t)
	impA := h.uploadVocabulary("sign_id,label_ne,label_en\nS1,क,A\n")
	base := mustCreateSet(t, h, map[string]any{
		"name": "Base", "sourceImportId": impA.ID, "defaultRepetitions": 2,
		"selections": []map[string]any{{"ordinal": 1}},
	})
	conflictCSV := "sign_id,label_ne,label_en\nS1,ख,A2\n"
	preview := previewVocabulary(t, h, "conflict.csv", conflictCSV, "")
	if preview.Valid {
		t.Fatalf("conflicting preview reported valid: %+v", preview)
	}
	found := false
	for _, issue := range preview.Issues {
		if issue.Severity == "error" && issue.Field == "signId" && strings.Contains(issue.Message, "S1") {
			found = true
		}
	}
	if !found {
		t.Fatalf("conflicting preview missing actionable issue: %+v", preview.Issues)
	}
	targetPreview := previewVocabulary(t, h, "conflict.csv", conflictCSV, base.Set.ID)
	if !targetPreview.Valid {
		t.Fatalf("target set exclusion did not clear own-version conflict: %+v", targetPreview.Issues)
	}

	impConflict := h.uploadVocabulary("sign_id,label_ne,label_en\nS1,ख,A2\n")
	resp := postJSON(t, h, "POST", "/api/v1/vocabulary/sets", map[string]any{
		"name": "Conflict Set", "sourceImportId": impConflict.ID, "defaultRepetitions": 2,
		"selections": []map[string]any{{"ordinal": 1}},
	})
	if resp.StatusCode != http.StatusConflict {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("conflicting set create status %d: %s", resp.StatusCode, b)
	}
	conflictErr := decode[apiErrorBody](t, resp)
	if conflictErr.Error.Code != "vocabulary_identity_conflict" {
		t.Fatalf("conflict error code = %q", conflictErr.Error.Code)
	}
	// Same labels in another set with the same display name are allowed.
	impSame := h.uploadVocabulary("sign_id,label_ne,label_en\nS1,क,A\n")
	if _, err := h.st.GetVocabularyImport(t.Context(), impSame.ID); err != nil {
		t.Fatal(err)
	}
	same := mustCreateSet(t, h, map[string]any{
		"name": "Base", "sourceImportId": impSame.ID, "defaultRepetitions": 2,
		"selections": []map[string]any{{"ordinal": 1}},
	})
	if same.Set.ID == base.Set.ID || same.Set.Name != "Base" {
		t.Fatalf("same-label duplicate set wrong: %+v", same.Set)
	}
}

func TestCollectionStartVersionedAndSessionQueriesAPI(t *testing.T) {
	h := newHarness(t)
	imp := h.uploadVocabulary("sign_id,label_ne,label_en\nS1,क,A\nS2,ख,B\n")
	set := mustCreateSet(t, h, map[string]any{
		"name": "Start Set", "sourceImportId": imp.ID, "defaultRepetitions": 2,
		"selections": []map[string]any{{"ordinal": 1}, {"ordinal": 2}},
	})
	startBody := map[string]any{
		"clientRequestId":        "collection-start-0001",
		"participantName":        "Start Volunteer",
		"vocabularySetVersionId": set.Set.CurrentVersionID,
		"permissions":            map[string]any{"version": "external-v1", "scopeTraining": true, "scopeRetention": true},
	}
	resp := postJSON(t, h, "POST", "/api/v1/collection/start", startBody)
	if resp.StatusCode != 201 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("versioned start %d: %s", resp.StatusCode, b)
	}
	started := decode[struct {
		Session     store.SessionDetail `json:"session"`
		Participant store.Participant   `json:"participant"`
	}](t, resp)
	if started.Session.VocabularyImportID != imp.ID || len(started.Session.Labels) != 2 ||
		started.Session.VocabularyOrigin == nil || started.Session.VocabularyOrigin.Kind != "set" ||
		started.Session.VocabularyOrigin.VocabularySetID != set.Set.ID ||
		started.Session.VocabularyOrigin.VocabularySetVersionID != set.Set.CurrentVersionID {
		t.Fatalf("versioned start response wrong: %+v", started.Session)
	}
	// Idempotent replay.
	resp = postJSON(t, h, "POST", "/api/v1/collection/start", startBody)
	replayed := decode[struct {
		Session     store.SessionDetail `json:"session"`
		Participant store.Participant   `json:"participant"`
	}](t, resp)
	if replayed.Session.ID != started.Session.ID {
		t.Fatalf("start replay changed session: %s vs %s", replayed.Session.ID, started.Session.ID)
	}

	// Create v2; v1 becomes stale for new starts.
	resp = postJSON(t, h, "POST", "/api/v1/vocabulary/sets/"+set.Set.ID+"/versions", map[string]any{
		"expectedCurrentVersionId": set.Set.CurrentVersionID,
		"sourceImportId":           imp.ID,
		"defaultRepetitions":       4,
		"selections":               []map[string]any{{"ordinal": 2}},
	})
	if resp.StatusCode != 201 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("create version %d: %s", resp.StatusCode, b)
	}
	v2 := decode[store.VocabularySetDetail](t, resp)
	resp = postJSON(t, h, "POST", "/api/v1/collection/start", map[string]any{
		"clientRequestId": "collection-start-0002", "participantId": started.Participant.ID,
		"vocabularySetVersionId": set.Set.CurrentVersionID,
		"permissions":            map[string]any{"version": "external-v1", "scopeTraining": true},
	})
	if resp.StatusCode != http.StatusConflict {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("stale start status %d: %s", resp.StatusCode, b)
	}
	stale := decode[apiErrorBody](t, resp)
	if stale.Error.Code != "vocabulary_set_version_not_current" {
		t.Fatalf("stale start code = %q", stale.Error.Code)
	}
	resp = h.do("POST", "/api/v1/vocabulary/sets/"+set.Set.ID+"/archive", nil, nil)
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("archive set %d: %s", resp.StatusCode, b)
	}
	resp.Body.Close()
	resp = postJSON(t, h, "POST", "/api/v1/collection/start", map[string]any{
		"clientRequestId": "collection-start-0003", "participantId": started.Participant.ID,
		"vocabularySetVersionId": v2.Set.CurrentVersionID,
		"permissions":            map[string]any{"version": "external-v1", "scopeTraining": true},
	})
	if resp.StatusCode != http.StatusConflict {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("archived start status %d: %s", resp.StatusCode, b)
	}
	archived := decode[apiErrorBody](t, resp)
	if archived.Error.Code != "vocabulary_set_archived" {
		t.Fatalf("archived start code = %q", archived.Error.Code)
	}
	// Original request still replays even after stale+archive.
	resp = postJSON(t, h, "POST", "/api/v1/collection/start", startBody)
	if resp.StatusCode != 201 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("idempotent replay status %d: %s", resp.StatusCode, b)
	}
	replayed = decode[struct {
		Session     store.SessionDetail `json:"session"`
		Participant store.Participant   `json:"participant"`
	}](t, resp)
	if replayed.Session.ID != started.Session.ID {
		t.Fatalf("replay after archive/version change changed session")
	}

	// Legacy start with activeConfig still works and gets a legacy origin.
	resp = postJSON(t, h, "PUT", "/api/v1/collection/config", map[string]any{"importId": imp.ID, "ordinals": []int{1}})
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("put collection config %d: %s", resp.StatusCode, b)
	}
	resp.Body.Close()
	resp = postJSON(t, h, "POST", "/api/v1/collection/start", map[string]any{
		"clientRequestId": "legacy-start-0002", "participantId": started.Participant.ID,
		"permissions": map[string]any{"version": "external-v1", "scopeTraining": true},
	})
	if resp.StatusCode != 201 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("legacy start %d: %s", resp.StatusCode, b)
	}
	legacy := decode[struct {
		Session store.SessionDetail `json:"session"`
	}](t, resp)
	if len(legacy.Session.Labels) != 1 || legacy.Session.VocabularyOrigin == nil ||
		legacy.Session.VocabularyOrigin.Kind != "legacy" ||
		legacy.Session.VocabularyOrigin.VocabularyImportID != imp.ID ||
		legacy.Session.VocabularyOrigin.VocabularySetName != "" {
		t.Fatalf("legacy start origin wrong: %+v", legacy.Session)
	}

	// Participant history groups the explicit set session and legacy import separately.
	resp = h.do("GET", "/api/v1/participants/"+started.Participant.ID+"/collection-history", nil, nil)
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("collection history %d: %s", resp.StatusCode, b)
	}
	hist := decode[store.ParticipantCollectionHistory](t, resp)
	if len(hist.Sets) != 1 || hist.Sets[0].SetID != set.Set.ID || hist.Sets[0].SessionCount != 1 || !hist.Sets[0].Archived {
		t.Fatalf("history sets wrong: %+v", hist.Sets)
	}
	if len(hist.LegacyImports) != 1 || hist.LegacyImports[0].ImportID != imp.ID || hist.LegacyImports[0].SessionCount != 1 {
		t.Fatalf("history legacy imports wrong: %+v", hist.LegacyImports)
	}
	resp = h.do("GET", "/api/v1/participants/par_missing/collection-history", nil, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("missing participant history status %d", resp.StatusCode)
	}
	resp.Body.Close()

	// Session list filters and pagination response shape.
	resp = h.do("GET", "/api/v1/sessions?limit=1&offset=1", nil, nil)
	if resp.StatusCode != 200 {
		t.Fatalf("list sessions %d", resp.StatusCode)
	}
	page := decode[struct {
		Sessions []store.Session `json:"sessions"`
		Total    int             `json:"total"`
		Limit    int             `json:"limit"`
		Offset   int             `json:"offset"`
	}](t, resp)
	if page.Total != 2 || len(page.Sessions) != 1 || page.Limit != 1 || page.Offset != 1 {
		t.Fatalf("session page shape wrong: %+v", page)
	}
	resp = h.do("GET", "/api/v1/sessions?vocabularySetId="+set.Set.ID+"&participantId="+started.Participant.ID, nil, nil)
	page = decode[struct {
		Sessions []store.Session `json:"sessions"`
		Total    int             `json:"total"`
		Limit    int             `json:"limit"`
		Offset   int             `json:"offset"`
	}](t, resp)
	if page.Total != 1 || len(page.Sessions) != 1 || page.Sessions[0].ID != started.Session.ID {
		t.Fatalf("session set filter included legacy or missed set session: %+v", page)
	}

	// Explorer accepts the opt-in set filter and does not error for an empty set.
	resp = h.do("GET", "/api/v1/explorer?category=positive&group=sign&vocabularySetId="+set.Set.ID, nil, nil)
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("explorer vocabulary filter %d: %s", resp.StatusCode, b)
	}
	explorer := decode[struct {
		Total int `json:"total"`
	}](t, resp)
	if explorer.Total != 0 {
		t.Fatalf("explorer set filter total = %d, want 0", explorer.Total)
	}
}
