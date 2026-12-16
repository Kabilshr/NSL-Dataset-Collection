package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"nslcollector/internal/ids"
	"nslcollector/internal/store"
)

// insertSample writes a synthetic sample row directly. Tests use it to build
// mixed eligibility fixtures (approved/unapproved/outdated/negative) without
// driving a full recording for every case.
func insertSample(t *testing.T, h *harness, sessionID string, ordinal, rep int, state string, startMs, endMs int64, negClass string) string {
	t.Helper()
	id := ids.New("smp")
	now := store.NowMs()
	_, err := h.st.DB().ExecContext(context.Background(),
		`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms,
		   start_source, end_source, negative_class, attempt_start_ms, attempt_end_ms, version, created_at_ms, updated_at_ms)
		 VALUES(?,?,?,?,?,?,?,'manual','manual',?,?,?,1,?,?)`,
		id, sessionID, ordinal, rep, state, startMs, endMs, negClass, startMs, endMs, now, now)
	if err != nil {
		t.Fatalf("insert synthetic sample: %v", err)
	}
	return id
}

func newSyntheticSession(t *testing.T, h *harness, vocab string, targetReps int) store.SessionDetail {
	t.Helper()
	imp := h.uploadVocabulary(vocab)
	p := h.participant()
	body, _ := json.Marshal(map[string]any{
		"participantId": p.ID, "vocabularyImportId": imp.ID, "targetRepetitions": targetReps,
	})
	resp := h.do("POST", "/api/v1/sessions", bytes.NewReader(body), map[string]string{"Content-Type": "application/json"})
	if resp.StatusCode != 201 {
		b := readBody(resp)
		t.Fatalf("create session %d: %s", resp.StatusCode, b)
	}
	detail := decode[store.SessionDetail](t, resp)
	sourceDur := int64(10000)
	if err := h.st.InsertAsset(context.Background(), store.MediaAsset{
		SessionID: detail.ID, Kind: "source", RelPath: "sessions/" + detail.ID + "/source/source.webm",
		DurationMs: &sourceDur, Format: "webm",
	}); err != nil {
		t.Fatalf("insert synthetic source asset: %v", err)
	}
	return detail
}

func readBody(resp *http.Response) string {
	defer resp.Body.Close()
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(resp.Body)
	return buf.String()
}

func processResponse(t *testing.T, h *harness, sessionID string, input map[string]any) (int, map[string]any) {
	t.Helper()
	body, _ := json.Marshal(input)
	resp := h.do("POST", "/api/v1/sessions/"+sessionID+"/process", bytes.NewReader(body), map[string]string{"Content-Type": "application/json"})
	out := map[string]any{}
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("process %d: %s", resp.StatusCode, readBody(resp))
	}
	defer resp.Body.Close()
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode process response: %v", err)
	}
	return resp.StatusCode, out
}

func summary(t *testing.T, h *harness, sessionID string) map[string]int {
	t.Helper()
	resp := h.do("GET", "/api/v1/sessions/"+sessionID+"/processing-summary", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("summary %d: %s", resp.StatusCode, readBody(resp))
	}
	return decode[map[string]int](t, resp)
}

func countJobs(t *testing.T, h *harness, kind string) int {
	t.Helper()
	var n int
	if err := h.st.DB().QueryRowContext(context.Background(),
		`SELECT COUNT(*) FROM jobs WHERE kind=?`, kind).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// Processing and its summary must cover the whole session. ListSamples pages at
// 500 rows; using it directly silently ignored every approved sample after the
// page, so a large vocabulary session could never be fully processed.
func TestProcessCoversAllSamplesBeyondPageLimit(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
	if _, err := h.st.DB().ExecContext(context.Background(),
		`UPDATE media_assets SET duration_ms=501000 WHERE session_id=? AND kind='source'`, sess.ID); err != nil {
		t.Fatal(err)
	}
	const total = 501
	for i := 0; i < total; i++ {
		insertSample(t, h, sess.ID, i+1, 1, "reviewed", int64(i*1000), int64(i*1000+500), "")
	}

	_, res := processResponse(t, h, sess.ID, map[string]any{"scope": "approved"})
	if got := res["eligible"]; got != float64(total) {
		t.Fatalf("eligible = %v, want %d", got, total)
	}
	if got := res["queued"]; got != float64(total) {
		t.Fatalf("queued = %v, want %d", got, total)
	}
	if got := countJobs(t, h, "export_sample_clip"); got != total {
		t.Fatalf("clip jobs = %d, want %d", got, total)
	}

	counts := summary(t, h, sess.ID)
	if counts["approved"] != total {
		t.Fatalf("summary approved = %d, want %d", counts["approved"], total)
	}
	if counts["clipsReady"] != 0 {
		t.Fatalf("clipsReady = %d before any clip exists", counts["clipsReady"])
	}
	states := counts["ready"] + counts["outdated"] + counts["failed"] + counts["queued"] + counts["processing"] + counts["pending"]
	if states != total {
		t.Fatalf("processing states cover %d samples, want %d: %+v", states, total, counts)
	}
}

// A queued/processing state left behind by an exhausted retry or interrupted
// run must not make a sample permanently unqueueable: the panel would show zero
// work and the Process button would stay disabled.
func TestProcessRequeuesStaleProcessingState(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
	id := insertSample(t, h, sess.ID, 1, 1, "reviewed", 0, 1000, "")
	if _, err := h.st.DB().ExecContext(context.Background(),
		`UPDATE samples SET processing_state='queued' WHERE id=?`, id); err != nil {
		t.Fatal(err)
	}

	_, res := processResponse(t, h, sess.ID, map[string]any{"scope": "approved"})
	if got := res["queued"]; got != float64(1) {
		t.Fatalf("stale queued sample was not re-armed: queued = %v", got)
	}
	if got := countJobs(t, h, "export_sample_clip"); got != 1 {
		t.Fatalf("clip jobs = %d, want 1", got)
	}
}

func TestProcessExcludesMalformedSourceIntervals(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
	inverted := insertSample(t, h, sess.ID, 1, 1, "reviewed", 4000, 3000, "")
	if _, err := h.st.DB().ExecContext(context.Background(),
		`UPDATE samples SET attempt_start_ms=2500, attempt_end_ms=5000 WHERE id=?`, inverted); err != nil {
		t.Fatal(err)
	}
	outOfSource := insertSample(t, h, sess.ID, 0, 1, "reviewed", 9000, 11000, "idle")

	_, response := processResponse(t, h, sess.ID, map[string]any{
		"scope": "approved", "includeNegative": true,
	})
	if response["eligible"] != float64(0) || response["queued"] != float64(0) {
		t.Fatalf("malformed intervals were processed: %+v", response)
	}
	if got := countJobs(t, h, "export_sample_clip"); got != 0 {
		t.Fatalf("malformed intervals enqueued %d clip jobs", got)
	}
	excluded, ok := response["excluded"].([]any)
	if !ok || len(excluded) != 2 {
		t.Fatalf("expected both malformed samples to be excluded: %+v", response)
	}
	gotIDs := map[string]bool{}
	for _, item := range excluded {
		entry, ok := item.(map[string]any)
		if !ok || entry["reason"] == "" {
			t.Fatalf("missing integrity exclusion reason: %+v", item)
		}
		gotIDs[entry["id"].(string)] = true
	}
	if !gotIDs[inverted] || !gotIDs[outOfSource] {
		t.Fatalf("unexpected excluded samples: %+v", excluded)
	}
}

// Videos-only readiness is a current-version clip. It must not wait for, or be
// demoted by, the optional landmark slice: no features artifact means there is
// no landmark work at all, and a failed landmark job leaves the clip usable.
func TestProcessingSummaryKeepsClipReadinessIndependentOfLandmarks(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
	id := insertSample(t, h, sess.ID, 1, 1, "reviewed", 0, 1000, "")
	clipRel := fmt.Sprintf("sessions/%s/clips/%s-v1.mp4", sess.ID, id)
	dur := int64(1000)
	if err := h.st.InsertAsset(context.Background(), store.MediaAsset{
		SessionID: sess.ID, SampleID: id, Kind: "clip", RelPath: clipRel,
		Bytes: 10, SHA256: "00", DurationMs: &dur, Format: "mp4",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.DB().ExecContext(context.Background(),
		`UPDATE samples SET processing_state='failed' WHERE id=?`, id); err != nil {
		t.Fatal(err)
	}

	counts := summary(t, h, sess.ID)
	if counts["clipsReady"] != 1 || counts["ready"] != 0 || counts["failed"] != 1 {
		t.Fatalf("clip readiness must be independent of landmark state: %+v", counts)
	}
	if counts["requiringProcessing"] != 1 {
		t.Fatalf("failed landmark work should still be reprocessable: %+v", counts)
	}

	// No features artifact: the current clip is all there is to process, so the
	// handler repairs the stale state instead of re-rendering or requiring a
	// worker.
	if _, res := processResponse(t, h, sess.ID, map[string]any{"scope": "approved"}); res["alreadyReady"] != float64(1) {
		t.Fatalf("alreadyReady = %v, want 1: %+v", res["alreadyReady"], res)
	}
	if got := countJobs(t, h, "export_sample_clip"); got != 0 {
		t.Fatalf("clip re-rendered although a current clip exists: %d job(s)", got)
	}
	if counts := summary(t, h, sess.ID); counts["ready"] != 1 || counts["clipsReady"] != 1 {
		t.Fatalf("stale landmark state not repaired: %+v", counts)
	}

	// Features now exist but no landmark slice was produced: only the landmark
	// job is re-armed; the valid clip is never re-cut.
	if err := h.st.InsertAsset(context.Background(), store.MediaAsset{
		SessionID: sess.ID, Kind: "features", RelPath: "sessions/" + sess.ID + "/features/features-v1.jsonl",
		Format: "jsonl", Model: "test", ModelVersion: "test",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.DB().ExecContext(context.Background(),
		`UPDATE samples SET processing_state='failed' WHERE id=?`, id); err != nil {
		t.Fatal(err)
	}
	if _, res := processResponse(t, h, sess.ID, map[string]any{"scope": "approved"}); res["queued"] != float64(1) {
		t.Fatalf("landmark-only reprocess queued = %v, want 1: %+v", res["queued"], res)
	}
	if got := countJobs(t, h, "extract_sample_landmarks"); got != 1 {
		t.Fatalf("landmark jobs = %d, want 1", got)
	}
	if got := countJobs(t, h, "export_sample_clip"); got != 0 {
		t.Fatalf("clip re-rendered for a landmark-only gap: %d job(s)", got)
	}
	if counts := summary(t, h, sess.ID); counts["clipsInFlight"] != 0 {
		t.Fatalf("landmark work counted as a live video clip job: %+v", counts)
	}
	second := insertSample(t, h, sess.ID, 1, 2, "reviewed", 1000, 2000, "")
	activeJob(t, h, "export_sample_clip", fmt.Sprintf("clip:%s:v1", second), second, 1, "running")
	if counts := summary(t, h, sess.ID); counts["clipsInFlight"] != 1 || counts["clipsReady"] != 1 {
		t.Fatalf("video clip readiness and active clip count must remain independent: %+v", counts)
	}
}

// activeJob inserts a queued/running processing job row directly. It simulates
// a job left over from an earlier annotation version (a running lease in the
// future is never reclaimed by the test runner).
func activeJob(t *testing.T, h *harness, kind, uniqueKey, sampleID string, version int, state string) {
	t.Helper()
	_, err := h.st.DB().ExecContext(context.Background(),
		`INSERT INTO jobs(id, kind, payload_json, unique_key, state, attempts, max_attempts,
		   run_after_ms, lease_owner, lease_expires_at_ms, last_error, created_at_ms, updated_at_ms)
		 VALUES(?,?,?,?,?,1,3,?,?,?,'',?,?)`,
		ids.New("job"), kind,
		fmt.Sprintf(`{"sampleId":%q,"version":%d,"startMs":0,"endMs":1000}`, sampleID, version),
		uniqueKey, state, store.NowMs(), "other-worker", store.NowMs()+3600000, store.NowMs(), store.NowMs())
	if err != nil {
		t.Fatalf("insert active %s job: %v", kind, err)
	}
}

func jobExists(t *testing.T, h *harness, uniqueKey string) bool {
	t.Helper()
	var n int
	if err := h.st.DB().QueryRowContext(context.Background(),
		`SELECT COUNT(*) FROM jobs WHERE unique_key=?`, uniqueKey).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n > 0
}

// A queued/running job from an older annotation version must never block the
// current one. Correcting and re-approving a sample invalidates the old clip;
// the next Process click has to enqueue the current version immediately, even
// while the stale job is still registered as active.
func TestProcessQueuesCurrentVersionWhileOlderJobActive(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
	id := insertSample(t, h, sess.ID, 1, 1, "reviewed", 0, 1000, "")
	if _, err := h.st.DB().ExecContext(context.Background(),
		`UPDATE samples SET processing_state='ready' WHERE id=?`, id); err != nil {
		t.Fatal(err)
	}
	oldKey := fmt.Sprintf("clip:%s:v1", id)
	activeJob(t, h, "export_sample_clip", oldKey, id, 1, "running")

	cur := approveSample(t, h, id, 100, 900)
	if cur.Version <= 1 {
		t.Fatalf("expected the correction to bump the version, got %d", cur.Version)
	}
	_, res := processResponse(t, h, sess.ID, map[string]any{"scope": "approved"})
	if got := res["queued"]; got != float64(1) {
		t.Fatalf("current version not queued while an older job is active: queued = %v", got)
	}
	currentKey := fmt.Sprintf("clip:%s:v%d", id, cur.Version)
	if !jobExists(t, h, currentKey) {
		t.Fatalf("missing clip job for the current version %s", currentKey)
	}
	if !jobExists(t, h, oldKey) {
		t.Fatal("stale active job row was removed; active detection should not mutate it")
	}
}

// The same version keying applies to the optional landmark job: an active
// landmark job for an earlier version must not suppress re-slicing the current
// version, and the already-current clip is never re-cut.
func TestProcessQueuesCurrentLandmarkVersionWhileOlderJobActive(t *testing.T) {
	h := newHarness(t)
	sess := newSyntheticSession(t, h, "sign_id,label_ne\nS1,क\n", 1)
	id := insertSample(t, h, sess.ID, 1, 1, "reviewed", 0, 1000, "")
	cur := approveSample(t, h, id, 100, 900)

	dur := int64(800)
	if err := h.st.InsertAsset(context.Background(), store.MediaAsset{
		SessionID: sess.ID, SampleID: id, Kind: "clip",
		RelPath: fmt.Sprintf("sessions/%s/clips/%s-v%d.mp4", sess.ID, id, cur.Version),
		Bytes:   10, SHA256: "00", DurationMs: &dur, Format: "mp4",
	}); err != nil {
		t.Fatal(err)
	}
	if err := h.st.InsertAsset(context.Background(), store.MediaAsset{
		SessionID: sess.ID, Kind: "features",
		RelPath: "sessions/" + sess.ID + "/features/features-v1.jsonl", Format: "jsonl",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.DB().ExecContext(context.Background(),
		`UPDATE samples SET processing_state='failed' WHERE id=?`, id); err != nil {
		t.Fatal(err)
	}
	oldKey := fmt.Sprintf("landmarks:%s:v1", id)
	activeJob(t, h, "extract_sample_landmarks", oldKey, id, 1, "running")

	_, res := processResponse(t, h, sess.ID, map[string]any{"scope": "approved"})
	if got := res["queued"]; got != float64(1) {
		t.Fatalf("current landmark version not queued: queued = %v", got)
	}
	currentKey := fmt.Sprintf("landmarks:%s:v%d", id, cur.Version)
	if !jobExists(t, h, currentKey) {
		t.Fatalf("missing landmark job for the current version %s", currentKey)
	}
	if jobExists(t, h, fmt.Sprintf("clip:%s:v%d", id, cur.Version)) {
		t.Fatal("clip was re-cut although its current-version asset is valid")
	}
	if !jobExists(t, h, oldKey) {
		t.Fatal("stale active landmark job row was removed")
	}
}
