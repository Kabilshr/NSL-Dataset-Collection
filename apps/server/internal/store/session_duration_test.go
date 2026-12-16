package store_test

import (
	"context"
	"testing"

	"nslcollector/internal/store"
)

func setWallClockSpan(t *testing.T, st *store.Store, sessionID string, started, ended int64) {
	t.Helper()
	if _, err := st.DB().Exec(
		`UPDATE sessions SET started_at_ms=?, ended_at_ms=?, state='completed' WHERE id=?`,
		started, ended, sessionID); err != nil {
		t.Fatal(err)
	}
}

func findSession(t *testing.T, sessions []store.Session, id string) store.Session {
	t.Helper()
	for _, s := range sessions {
		if s.ID == id {
			return s
		}
	}
	t.Fatalf("session %s missing from list", id)
	return store.Session{}
}

func assertSessionDurations(t *testing.T, st *store.Store, sessionID string, want *int64) {
	t.Helper()
	ctx := context.Background()
	sess, err := st.GetSession(ctx, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	if !sameOptionalMs(sess.DurationMs, want) {
		t.Fatalf("GetSession duration = %v, want %v", msValue(sess.DurationMs), msValue(want))
	}
	list, err := st.ListSessions(ctx, "", 200)
	if err != nil {
		t.Fatal(err)
	}
	listed := findSession(t, list, sessionID)
	if !sameOptionalMs(listed.DurationMs, want) {
		t.Fatalf("ListSessions duration = %v, want %v", msValue(listed.DurationMs), msValue(want))
	}
	detail, err := st.SessionDetail(ctx, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	if !sameOptionalMs(detail.DurationMs, want) {
		t.Fatalf("SessionDetail duration = %v, want %v", msValue(detail.DurationMs), msValue(want))
	}
}

func sameOptionalMs(got, want *int64) bool {
	if got == nil || want == nil {
		return got == nil && want == nil
	}
	return *got == *want
}

func msValue(v *int64) any {
	if v == nil {
		return nil
	}
	return *v
}

func TestSessionDurationDoesNotFallBackToWallClockWhenSourceAssetExists(t *testing.T) {
	for _, tc := range []struct {
		mode string
		want *int64
	}{
		{"no_asset", ptrInt64(60000)},
		{"null_duration", nil},
		{"zero_duration", nil},
		{"negative_duration", nil},
		{"valid_duration", ptrInt64(2500)},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			st, sess := fixture(t)
			ctx := context.Background()
			setWallClockSpan(t, st, sess.ID, 1000, 61000)
			switch tc.mode {
			case "no_asset":
			case "null_duration":
				if err := st.InsertAsset(ctx, store.MediaAsset{
					SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
					Bytes: 10, SHA256: "source-null", Format: "webm",
				}); err != nil {
					t.Fatal(err)
				}
			case "zero_duration":
				if err := st.InsertAsset(ctx, store.MediaAsset{
					SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
					Bytes: 10, SHA256: "source-zero", DurationMs: ptrInt64(0), Format: "webm",
				}); err != nil {
					t.Fatal(err)
				}
			case "negative_duration":
				if err := st.InsertAsset(ctx, store.MediaAsset{
					SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
					Bytes: 10, SHA256: "source-negative", DurationMs: ptrInt64(-1), Format: "webm",
				}); err != nil {
					t.Fatal(err)
				}
			case "valid_duration":
				if err := st.InsertAsset(ctx, store.MediaAsset{
					SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
					Bytes: 10, SHA256: "source-valid", DurationMs: ptrInt64(2500), Format: "webm",
				}); err != nil {
					t.Fatal(err)
				}
			}
			assertSessionDurations(t, st, sess.ID, tc.want)
		})
	}
}

func TestSessionDurationLatestDuplicateSourceSelectionIsDeterministic(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	setWallClockSpan(t, st, sess.ID, 1000, 61000)
	insert := func(sha string, duration *int64) {
		if err := st.InsertAsset(ctx, store.MediaAsset{
			SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
			Bytes: 10, SHA256: sha, DurationMs: duration, Format: "webm",
		}); err != nil {
			t.Fatal(err)
		}
	}
	// Force equal timestamps so selection must use the deterministic rowid tie-break.
	forceSameCreatedAt := func() {
		t.Helper()
		if _, err := st.DB().Exec(
			`UPDATE media_assets SET created_at_ms=5000 WHERE session_id=? AND kind='source'`, sess.ID); err != nil {
			t.Fatal(err)
		}
	}
	insert("older-valid", ptrInt64(3200))
	insert("newer-null", nil)
	forceSameCreatedAt()
	// Latest registration is NULL: neither older valid duration nor wall span is used.
	assertSessionDurations(t, st, sess.ID, nil)

	insert("newest-valid", ptrInt64(4200))
	forceSameCreatedAt()
	assertSessionDurations(t, st, sess.ID, ptrInt64(4200))
}
