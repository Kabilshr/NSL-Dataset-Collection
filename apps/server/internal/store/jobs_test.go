package store_test

import (
	"context"
	"fmt"
	"testing"

	"nslcollector/internal/ids"
	"nslcollector/internal/store"
)

func insertJobRow(t *testing.T, st *store.Store, kind, key, sampleID string, version int, state string) {
	t.Helper()
	now := store.NowMs()
	_, err := st.DB().ExecContext(context.Background(),
		`INSERT INTO jobs(id, kind, payload_json, unique_key, state, attempts, max_attempts,
		   run_after_ms, lease_owner, lease_expires_at_ms, last_error, created_at_ms, updated_at_ms)
		 VALUES(?,?,?,?,?,1,3,?,'',0,'',?,?)`,
		ids.New("job"), kind,
		fmt.Sprintf(`{"sampleId":%q,"version":%d}`, sampleID, version),
		key, state, now, now, now)
	if err != nil {
		t.Fatal(err)
	}
}

// Active processing must be keyed by sample and annotation version, and a
// job's processing-state write must only apply to the version it rendered.
func TestProcessingJobsAreVersionKeyed(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	id := "smp_versioned"
	now := store.NowMs()
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms,
		   start_source, end_source, version, created_at_ms, updated_at_ms)
		 VALUES(?,?,1,1,'reviewed',0,1000,'manual','manual',3,?,?)`,
		id, sess.ID, now, now); err != nil {
		t.Fatal(err)
	}
	insertJobRow(t, st, "export_sample_clip", "clip:"+id+":v1", id, 1, "queued")
	insertJobRow(t, st, "export_sample_clip", "clip:"+id+":v3", id, 3, "running")
	insertJobRow(t, st, "extract_sample_landmarks", "landmarks:"+id+":v1", id, 1, "queued")

	clips, landmarks, err := st.ActiveProcessingSampleIDs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !clips[store.SampleVersionKey{SampleID: id, Version: 3}] {
		t.Fatal("current clip version not reported active")
	}
	if !clips[store.SampleVersionKey{SampleID: id, Version: 1}] {
		t.Fatal("clip v1 active row missing from the version-keyed map")
	}
	if !landmarks[store.SampleVersionKey{SampleID: id, Version: 1}] {
		t.Fatal("landmark version not reported active")
	}
	if landmarks[store.SampleVersionKey{SampleID: id, Version: 3}] {
		t.Fatal("unrequested landmark version reported active")
	}

	// A stale job finishing must not overwrite the current version's state.
	if err := st.SetProcessingStateForVersion(ctx, id, 1, "failed"); err != nil {
		t.Fatal(err)
	}
	var state string
	if err := st.DB().QueryRowContext(ctx, `SELECT COALESCE(processing_state,'') FROM samples WHERE id=?`, id).Scan(&state); err != nil {
		t.Fatal(err)
	}
	if state != "" {
		t.Fatalf("stale job changed processing state to %q", state)
	}
	if err := st.SetProcessingStateForVersion(ctx, id, 3, "ready"); err != nil {
		t.Fatal(err)
	}
	if err := st.DB().QueryRowContext(ctx, `SELECT COALESCE(processing_state,'') FROM samples WHERE id=?`, id).Scan(&state); err != nil {
		t.Fatal(err)
	}
	if state != "ready" {
		t.Fatalf("current job state = %q, want ready", state)
	}
}
