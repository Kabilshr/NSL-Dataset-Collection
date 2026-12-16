package store_test

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"nslcollector/internal/store"
)

func ptrI64(v int64) *int64 { return &v }

func findItem(items []store.ExplorerItem, id string) (store.ExplorerItem, bool) {
	for _, it := range items {
		if it.ID == id {
			return it, true
		}
	}
	return store.ExplorerItem{}, false
}

func findFolder(folders []store.ExplorerFolder, key string) (store.ExplorerFolder, bool) {
	for _, f := range folders {
		if f.Key == key {
			return f, true
		}
	}
	return store.ExplorerFolder{}, false
}

func TestExplorerInventorySynthetic(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()

	// Source recording.
	srcRel := "sessions/" + sess.ID + "/source/source.webm"
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: srcRel, Bytes: 4096,
		SHA256: "srcsum", DurationMs: ptrI64(6000), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}

	// One provisional positive sample and its current-version outputs.
	label, rep := 1, 1
	media := int64(1500)
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sess.ID, Seq: 1, ClientEventID: "e1", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	samples, _, err := st.ListSamples(ctx, sess.ID, "", "", 20, 0)
	if err != nil || len(samples) != 1 {
		t.Fatalf("samples=%d err=%v", len(samples), err)
	}
	smp := samples[0]
	clipRel := "sessions/" + sess.ID + "/clips/" + smp.ID + "-v1.mp4"
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp.ID, Kind: "clip", RelPath: clipRel,
		Bytes: 2048, SHA256: "clip", DurationMs: ptrI64(1000), Format: "mp4",
	}); err != nil {
		t.Fatal(err)
	}
	landRel := "sessions/" + sess.ID + "/landmarks/" + smp.ID + "-v1.jsonl"
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp.ID, Kind: "landmarks", RelPath: landRel,
		Bytes: 512, Format: "jsonl",
	}); err != nil {
		t.Fatal(err)
	}

	// Negative candidate.
	if _, err := st.CreateNegativeCandidate(ctx, sess.ID, 1000, 2000, "idle", 0.5, 100, "test-alg"); err != nil {
		t.Fatal(err)
	}

	var clipID, landID string
	if err := st.DB().QueryRowContext(ctx,
		`SELECT id FROM media_assets WHERE sample_id=? AND kind='clip'`, smp.ID).Scan(&clipID); err != nil {
		t.Fatal(err)
	}
	if err := st.DB().QueryRowContext(ctx,
		`SELECT id FROM media_assets WHERE sample_id=? AND kind='landmarks'`, smp.ID).Scan(&landID); err != nil {
		t.Fatal(err)
	}

	// Registered export bundle with membership for grouping.
	var volumeID string
	if err := st.DB().QueryRowContext(ctx, `SELECT id FROM volumes ORDER BY created_at_ms LIMIT 1`).Scan(&volumeID); err != nil {
		t.Fatal(err)
	}
	const exportID = "exp_synthetic1"
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO exports(id, name, volume_id, relpath, filters_json, state, sample_count, excluded_count, manifest_sha256, last_error, created_at_ms, completed_at_ms)
		 VALUES(?,?,?,?,'{}','succeeded',1,0,'msha','',?,?)`,
		exportID, "Synthetic set", volumeID, "exports/synthetic-set-1", 1000, 2000); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO export_items(export_id, sample_id, relpath, sha256) VALUES(?,?,?,?)`,
		exportID, smp.ID, clipRel, "clip"); err != nil {
		t.Fatal(err)
	}

	// Originals: sign folder membership + media URL.
	folders, items, total, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "originals", Group: "sign", Limit: 50,
	})
	if err != nil {
		t.Fatal(err)
	}
	if total != 1 || len(items) != 1 {
		t.Fatalf("originals total=%d items=%d", total, len(items))
	}
	if _, ok := findFolder(folders, "S1"); !ok {
		t.Fatalf("originals sign folder missing: %+v", folders)
	}
	if items[0].URL == "" || items[0].MediaAssetID == "" || items[0].SizeBytes != 4096 {
		t.Fatalf("originals item incomplete: %+v", items[0])
	}
	if _, _, _, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "originals", Group: "sign", Key: "S1", Limit: 50,
	}); err != nil {
		t.Fatalf("originals key filter: %v", err)
	}

	// Positive: effective sign, current-version clip and preview links.
	folders, items, total, err = st.Explorer(ctx, store.ExplorerQuery{
		Category: "positive", Group: "sign", Limit: 50,
	})
	if err != nil {
		t.Fatal(err)
	}
	if total != 1 {
		t.Fatalf("positive total=%d", total)
	}
	item, ok := findItem(items, smp.ID)
	if !ok {
		t.Fatalf("positive item missing: %+v", items)
	}
	if item.SignID != "S1" || item.MediaAssetID != clipID || item.URL == "" ||
		item.LandmarkAssetID != landID || item.PreviewURL == "" {
		t.Fatalf("positive item incomplete: %+v", item)
	}
	if item.Available == nil || !*item.Available {
		t.Fatalf("positive availability: %+v", item.Available)
	}
	if _, ok := findFolder(folders, "S1"); !ok {
		t.Fatalf("positive sign folder missing: %+v", folders)
	}

	// Negative: folder key is the negative class.
	_, items, total, err = st.Explorer(ctx, store.ExplorerQuery{
		Category: "negative", Group: "sign", Key: "idle", Limit: 50,
	})
	if err != nil {
		t.Fatal(err)
	}
	if total != 1 || len(items) != 1 || items[0].NegativeClass != "idle" {
		t.Fatalf("negative query: total=%d items=%+v", total, items)
	}

	// Exports: participant/session/sign memberships plus manifest link.
	for _, group := range []string{"participant", "session", "sign", "category"} {
		folders, items, total, err = st.Explorer(ctx, store.ExplorerQuery{
			Category: "exports", Group: group, Key: map[string]string{
				"participant": "NSL01", "session": sess.ID, "sign": "S1", "category": "succeeded",
			}[group], Limit: 50,
		})
		if err != nil {
			t.Fatalf("exports group %s: %v", group, err)
		}
		if total != 1 || len(items) != 1 || items[0].ManifestURL == "" {
			t.Fatalf("exports group %s: total=%d items=%+v", group, total, items)
		}
		if len(folders) == 0 {
			t.Fatalf("exports group %s: no folders", group)
		}
	}

	// Storage: registered assets only, free bytes from the volume, no exports.
	folders, items, total, err = st.Explorer(ctx, store.ExplorerQuery{
		Category: "storage", Group: "category", Limit: 50,
	})
	if err != nil {
		t.Fatal(err)
	}
	if total != 3 {
		t.Fatalf("storage total=%d", total)
	}
	for _, key := range []string{"source", "clip", "landmarks"} {
		if _, ok := findFolder(folders, key); !ok {
			t.Fatalf("storage folder %q missing: %+v", key, folders)
		}
	}
	for _, it := range items {
		if it.URL == "" || it.MediaAssetID == "" {
			t.Fatalf("storage item not downloadable: %+v", it)
		}
	}
	_, items, total, err = st.Explorer(ctx, store.ExplorerQuery{
		Category: "storage", Group: "sign", Key: "S1", Limit: 50,
	})
	if err != nil {
		t.Fatal(err)
	}
	if total != 3 {
		t.Fatalf("storage sign membership total=%d", total)
	}
}

func TestExplorerSearchSortAndPaging(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	label := 1
	rep := 1
	media := int64(1000)
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sess.ID, Seq: 1, ClientEventID: "e1", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	rep2 := 2
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sess.ID, Seq: 2, ClientEventID: "e2", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep2, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}

	_, items, total, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "positive", Group: "participant", Search: "NSL01", Sort: "created", Limit: 1, Offset: 0,
	})
	if err != nil {
		t.Fatal(err)
	}
	if total != 2 || len(items) != 1 {
		t.Fatalf("paging total=%d len=%d", total, len(items))
	}
	_, items2, _, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "positive", Group: "participant", Search: "NSL01", Sort: "created", Limit: 1, Offset: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(items2) != 1 || items2[0].ID == items[0].ID {
		t.Fatalf("paging did not advance: %+v %+v", items, items2)
	}
	// Search that cannot match returns no items but a valid empty page.
	_, items, total, err = st.Explorer(ctx, store.ExplorerQuery{
		Category: "positive", Group: "sign", Search: "no-such-sign", Limit: 50,
	})
	if err != nil || total != 0 || len(items) != 0 {
		t.Fatalf("empty search: total=%d err=%v", total, err)
	}
	// Unknown sort falls back to a deterministic default instead of failing.
	if _, _, _, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "positive", Group: "sign", Sort: "bogus", Limit: 50,
	}); err != nil {
		t.Fatal(err)
	}
	// Invalid parameters are 400-class errors, not 500s.
	if _, _, _, err := st.Explorer(ctx, store.ExplorerQuery{Category: "nope", Group: "sign"}); err == nil {
		t.Fatal("expected invalid category error")
	}
	if _, _, _, err := st.Explorer(ctx, store.ExplorerQuery{Category: "positive", Group: "nope"}); err == nil {
		t.Fatal("expected invalid group error")
	}
}

func TestDeleteSampleAssetsIsSampleScoped(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	label, rep := 1, 1
	media := int64(1)
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sess.ID, Seq: 1, ClientEventID: "e1", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	rep2 := 2
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sess.ID, Seq: 2, ClientEventID: "e2", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep2, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	samples, _, err := st.ListSamples(ctx, sess.ID, "", "", 20, 0)
	if err != nil || len(samples) != 2 {
		t.Fatalf("samples=%d err=%v", len(samples), err)
	}
	for _, smp := range samples {
		if err := st.InsertAsset(ctx, store.MediaAsset{
			SessionID: sess.ID, SampleID: smp.ID, Kind: "clip",
			RelPath: filepath.ToSlash(filepath.Join("sessions", sess.ID, "clips", smp.ID+"-v1.mp4")),
			Format:  "mp4",
		}); err != nil {
			t.Fatal(err)
		}
	}
	if err := st.DeleteSampleAssets(ctx, samples[0].ID, "clip"); err != nil {
		t.Fatal(err)
	}
	var remaining int
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM media_assets WHERE kind='clip'`).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 1 {
		t.Fatalf("sample-scoped delete removed registrations for other samples: %d remain", remaining)
	}
	if _, err := st.Asset(ctx, sess.ID, "clip", samples[1].ID); err != nil {
		t.Fatalf("unrelated sample lost its registration: %v", err)
	}
}

func sampleIDByRep(t *testing.T, st *store.Store, sessionID string, ordinal, rep int) string {
	t.Helper()
	var id string
	if err := st.DB().QueryRow(
		`SELECT id FROM samples WHERE session_id=? AND label_ordinal=? AND repetition_index=?`,
		sessionID, ordinal, rep).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// setSampleRow writes review/processing/version metadata directly so filter
// tests isolate inventory behaviour from editor side effects.
func setSampleRow(t *testing.T, st *store.Store, id, state, processing string, version int, start, end int64) {
	t.Helper()
	if _, err := st.DB().Exec(
		`UPDATE samples SET state=?, processing_state=?, version=?, start_ms=?, end_ms=? WHERE id=?`,
		state, processing, version, start, end, id); err != nil {
		t.Fatal(err)
	}
}

func sessionVolumeID(t *testing.T, st *store.Store, sessionID string) string {
	t.Helper()
	var id string
	if err := st.DB().QueryRow(`SELECT volume_id FROM sessions WHERE id=?`, sessionID).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestExplorerFiltersApplyBeforePagination(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
		DurationMs: ptrI64(6000), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	label := 1
	for i, rep := range []int{1, 2} {
		media := int64(100 + i)
		if _, _, err := st.AppendEvent(ctx, store.Event{
			SessionID: sess.ID, Seq: i + 1, ClientEventID: fmt.Sprintf("e%d", i+1), Type: "next",
			LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
		}); err != nil {
			t.Fatal(err)
		}
	}
	negID, err := st.CreateNegativeCandidate(ctx, sess.ID, 0, 500, "idle", 0.4, 50, "test")
	if err != nil {
		t.Fatal(err)
	}
	s1 := sampleIDByRep(t, st, sess.ID, 1, 1)
	s2 := sampleIDByRep(t, st, sess.ID, 1, 2)
	setSampleRow(t, st, s1, "reviewed", "ready", 2, 0, 1000)
	setSampleRow(t, st, s2, "proposed", "", 1, 1000, 3000)

	clip2 := "sessions/" + sess.ID + "/clips/" + s1 + "-v2.mp4"
	land2 := "sessions/" + sess.ID + "/landmarks/" + s1 + "-v2.jsonl"
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: s1, Kind: "clip", RelPath: clip2,
		Bytes: 900, Format: "mp4", DurationMs: ptrI64(1000),
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: s1, Kind: "landmarks", RelPath: land2, Bytes: 90, Format: "jsonl",
	}); err != nil {
		t.Fatal(err)
	}

	volumeID := sessionVolumeID(t, st, sess.ID)
	base := store.ExplorerQuery{Category: "positive", Group: "sign", Limit: 50}
	with := func(mut func(*store.ExplorerQuery)) store.ExplorerQuery {
		q := base
		mut(&q)
		return q
	}

	cases := []struct {
		name string
		q    store.ExplorerQuery
		want int
	}{
		{"participant", with(func(q *store.ExplorerQuery) { q.Participant = "NSL01" }), 2},
		{"session", with(func(q *store.ExplorerQuery) { q.Session = sess.ID }), 2},
		{"sign", with(func(q *store.ExplorerQuery) { q.Sign = "S1" }), 2},
		{"review", with(func(q *store.ExplorerQuery) { q.ReviewState = "reviewed" }), 1},
		{"processing", with(func(q *store.ExplorerQuery) { q.ProcessingState = "ready" }), 1},
		{"not processed", with(func(q *store.ExplorerQuery) { q.ProcessingState = "not_processed" }), 1},
		{"version", with(func(q *store.ExplorerQuery) { q.AssetVersion = 2 }), 1},
		{"video current", with(func(q *store.ExplorerQuery) { q.Video = "current" }), 1},
		{"video flag", with(func(q *store.ExplorerQuery) { q.Video = "1" }), 1},
		{"video missing", with(func(q *store.ExplorerQuery) { q.Video = "missing" }), 1},
		{"video stale", with(func(q *store.ExplorerQuery) { q.Video = "stale" }), 0},
		{"landmarks current", with(func(q *store.ExplorerQuery) { q.Landmarks = "current" }), 1},
		{"landmarks flag", with(func(q *store.ExplorerQuery) { q.Landmarks = "1" }), 1},
		{"landmarks missing", with(func(q *store.ExplorerQuery) { q.Landmarks = "missing" }), 1},
		{"volume", with(func(q *store.ExplorerQuery) { q.Volume = volumeID }), 2},
		{"key and review", with(func(q *store.ExplorerQuery) { q.Key = "S1"; q.ReviewState = "reviewed" }), 1},
	}
	for _, tc := range cases {
		_, items, total, err := st.Explorer(ctx, tc.q)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if total != tc.want {
			t.Fatalf("%s: total=%d want=%d", tc.name, total, tc.want)
		}
		if tc.want > 0 && len(items) != tc.want {
			t.Fatalf("%s: items=%d want=%d", tc.name, len(items), tc.want)
		}
	}

	// The limit applies after filtering, so the total for a page of one is two.
	_, items, total, err := st.Explorer(ctx, with(func(q *store.ExplorerQuery) {
		q.Participant = "NSL01"
		q.Limit = 1
	}))
	if err != nil {
		t.Fatal(err)
	}
	if total != 2 || len(items) != 1 {
		t.Fatalf("filtered page: total=%d items=%d", total, len(items))
	}

	// Negative class filter.
	_, items, total, err = st.Explorer(ctx, store.ExplorerQuery{
		Category: "negative", Group: "sign", NegativeClass: "idle", Limit: 50,
	})
	if err != nil || total != 1 || len(items) != 1 || items[0].ID != negID {
		t.Fatalf("negative filter: total=%d items=%+v err=%v", total, items, err)
	}
	if _, _, total, err = st.Explorer(ctx, store.ExplorerQuery{
		Category: "negative", Group: "sign", NegativeClass: "unlabeled", Limit: 50,
	}); err != nil || total != 0 {
		t.Fatalf("unlabeled negative filter: total=%d err=%v", total, err)
	}

	// Coverage follows the unfiltered key: two members, one current video and
	// one current landmark (same item).
	folders, _, _, err := st.Explorer(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	folder, ok := findFolder(folders, "S1")
	if !ok || folder.Coverage == nil {
		t.Fatalf("coverage missing: %+v", folders)
	}
	if c := folder.Coverage; c.Items != 2 || c.Video != 1 || c.Landmarks != 1 || c.Complete != 1 {
		t.Fatalf("coverage=%+v", *c)
	}

	// Invalid filter values are 400-class errors, not empty pages.
	for _, q := range []store.ExplorerQuery{
		with(func(q *store.ExplorerQuery) { q.Video = "sometimes" }),
		with(func(q *store.ExplorerQuery) { q.Landmarks = "sometimes" }),
		with(func(q *store.ExplorerQuery) { q.AssetVersion = -1 }),
		with(func(q *store.ExplorerQuery) { q.Participant = string(make([]byte, 201)) }),
	} {
		if _, _, _, err := st.Explorer(ctx, q); err == nil {
			t.Fatalf("expected invalid filter error for %+v", q)
		}
	}
}

func TestExplorerSortsDurationParticipantRepetition(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	label := 1
	for i, rep := range []int{1, 2} {
		media := int64(100 + i)
		if _, _, err := st.AppendEvent(ctx, store.Event{
			SessionID: sess.ID, Seq: i + 1, ClientEventID: fmt.Sprintf("e%d", i+1), Type: "next",
			LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
		}); err != nil {
			t.Fatal(err)
		}
	}
	s1 := sampleIDByRep(t, st, sess.ID, 1, 1)
	s2 := sampleIDByRep(t, st, sess.ID, 1, 2)
	setSampleRow(t, st, s1, "reviewed", "", 1, 0, 1000)
	setSampleRow(t, st, s2, "reviewed", "", 1, 0, 3000)

	// A second participant supplies the participant sort with a distinct code.
	p2, err := st.CreateParticipant(ctx, "", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateConsent(ctx, p2.ID, store.ConsentInput{Version: "v1", ScopeTraining: true}); err != nil {
		t.Fatal(err)
	}
	var vocabID string
	if err := st.DB().QueryRow(`SELECT vocabulary_import_id FROM sessions WHERE id=?`, sess.ID).Scan(&vocabID); err != nil {
		t.Fatal(err)
	}
	d2, _, err := st.CreateSession(ctx, store.SessionCreateInput{
		ParticipantID: p2.ID, VocabularyImportID: vocabID, TargetRepetitions: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.StartSession(ctx, d2.ID); err != nil {
		t.Fatal(err)
	}
	rep := 1
	media := int64(1)
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: d2.ID, Seq: 1, ClientEventID: "p2e1", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	setSampleRow(t, st, sampleIDByRep(t, st, d2.ID, 1, 1), "reviewed", "", 1, 0, 2000)

	ids := func(q store.ExplorerQuery) []string {
		t.Helper()
		_, items, _, err := st.Explorer(ctx, q)
		if err != nil {
			t.Fatal(err)
		}
		out := []string{}
		for _, it := range items {
			out = append(out, it.ID)
		}
		return out
	}
	base := store.ExplorerQuery{Category: "positive", Group: "participant", Limit: 10}

	if got := ids(withSort(base, "duration")); len(got) != 3 || got[0] != s1 || got[1] != sampleIDByRep(t, st, d2.ID, 1, 1) {
		t.Fatalf("duration asc: %v", got)
	}
	if got := ids(withSort(base, "duration_desc")); len(got) != 3 || got[0] != s2 {
		t.Fatalf("duration desc: %v", got)
	}
	indexOf := func(list []string, id string) int {
		for i, v := range list {
			if v == id {
				return i
			}
		}
		return -1
	}
	if got := ids(withSort(base, "repetition")); indexOf(got, s1) < 0 || indexOf(got, s2) < 0 ||
		indexOf(got, s1) > indexOf(got, s2) {
		t.Fatalf("repetition asc: %v", got)
	}
	if got := ids(withSort(base, "repetition_desc")); len(got) < 2 || got[0] != s2 {
		t.Fatalf("repetition desc: %v", got)
	}
	_, items, _, err := st.Explorer(ctx, withSort(base, "participant"))
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 3 || items[0].ParticipantCode != "NSL01" || items[2].ParticipantCode != p2.Code {
		t.Fatalf("participant asc: %+v", items)
	}
	_, items, _, err = st.Explorer(ctx, withSort(base, "participant_desc"))
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 3 || items[0].ParticipantCode != p2.Code {
		t.Fatalf("participant desc: %+v", items)
	}
	// Size still means annotated duration for samples.
	if got := ids(withSort(base, "size")); len(got) != 3 || got[0] != s1 {
		t.Fatalf("size asc: %v", got)
	}
}

func withSort(q store.ExplorerQuery, sort string) store.ExplorerQuery {
	q.Sort = sort
	return q
}

func TestExplorerAssetVersionMembershipAndCoverage(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	label, rep := 1, 1
	media := int64(500)
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sess.ID, Seq: 1, ClientEventID: "e1", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	smp := sampleIDByRep(t, st, sess.ID, 1, 1)
	setSampleRow(t, st, smp, "reviewed", "ready", 1, 0, 1000)
	v1Clip := "sessions/" + sess.ID + "/clips/" + smp + "-v1.mp4"
	v1Land := "sessions/" + sess.ID + "/landmarks/" + smp + "-v1.jsonl"
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp, Kind: "clip", RelPath: v1Clip,
		Bytes: 100, Format: "mp4", DurationMs: ptrI64(1000),
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp, Kind: "landmarks", RelPath: v1Land, Bytes: 10, Format: "jsonl",
	}); err != nil {
		t.Fatal(err)
	}

	check := func(wantVideo, wantLand string, wantDone int) {
		t.Helper()
		folders, items, total, err := st.Explorer(ctx, store.ExplorerQuery{
			Category: "positive", Group: "sign", Limit: 50,
		})
		if err != nil {
			t.Fatal(err)
		}
		if total != 1 || len(items) != 1 {
			t.Fatalf("version items: total=%d %+v", total, items)
		}
		it := items[0]
		if it.VideoStatus != wantVideo || it.LandmarkStatus != wantLand {
			t.Fatalf("statuses: video=%q landmark=%q", it.VideoStatus, it.LandmarkStatus)
		}
		folder, ok := findFolder(folders, "S1")
		if !ok || folder.Coverage == nil || folder.Coverage.Complete != wantDone {
			t.Fatalf("coverage: %+v", folders)
		}
	}

	check("current", "current", 1)

	// Editing bumps the sample version; the v1 files are now stale and must not
	// be offered as the current playable/preview asset.
	setSampleRow(t, st, smp, "reviewed", "outdated", 2, 0, 1000)
	_, items, _, err := st.Explorer(ctx, store.ExplorerQuery{Category: "positive", Group: "sign", Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	if items[0].MediaAssetID != "" || items[0].LandmarkAssetID != "" || items[0].URL != "" ||
		items[0].PreviewURL != "" || items[0].Available == nil || *items[0].Available {
		t.Fatalf("stale assets were offered: %+v", items[0])
	}
	if items[0].VideoStatus != "stale" || items[0].LandmarkStatus != "stale" || items[0].Note == "" {
		t.Fatalf("stale status: %+v", items[0])
	}
	if items[0].AssetVersion != 1 {
		t.Fatalf("stale metadata: %+v", items[0])
	}
	check("stale", "stale", 0)
	for _, tc := range []struct {
		video string
		want  int
	}{{"current", 0}, {"stale", 1}, {"present", 1}, {"missing", 0}, {"1", 0}} {
		_, _, total, err := st.Explorer(ctx, store.ExplorerQuery{
			Category: "positive", Group: "sign", Video: tc.video, Limit: 50,
		})
		if err != nil || total != tc.want {
			t.Fatalf("video=%s total=%d err=%v", tc.video, total, err)
		}
	}

	// Registering the current-version artifacts makes them members again while
	// the old version stays registered (storage still inventories both).
	v2Clip := "sessions/" + sess.ID + "/clips/" + smp + "-v2.mp4"
	v2Land := "sessions/" + sess.ID + "/landmarks/" + smp + "-v2.jsonl"
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp, Kind: "clip", RelPath: v2Clip,
		Bytes: 200, Format: "mp4", DurationMs: ptrI64(1000),
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp, Kind: "landmarks", RelPath: v2Land, Bytes: 20, Format: "jsonl",
	}); err != nil {
		t.Fatal(err)
	}
	var v2ClipID string
	if err := st.DB().QueryRow(`SELECT id FROM media_assets WHERE relpath=?`, v2Clip).Scan(&v2ClipID); err != nil {
		t.Fatal(err)
	}
	_, items, _, err = st.Explorer(ctx, store.ExplorerQuery{Category: "positive", Group: "sign", Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	if items[0].MediaAssetID != v2ClipID || items[0].SizeBytes != 200 || items[0].VideoStatus != "current" {
		t.Fatalf("current-version membership: %+v", items[0])
	}
	if items[0].AssetVersion != 2 {
		t.Fatalf("current-version metadata: %+v", items[0])
	}
	check("current", "current", 1)
	if _, _, total, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "positive", Group: "sign", AssetVersion: 2, Limit: 50,
	}); err != nil || total != 1 {
		t.Fatalf("assetVersion=2: total=%d err=%v", total, err)
	}
	// The sample annotation version is now 2; a filter for version 1 no longer
	// matches even though the older artifacts stay registered and inventoried.
	if _, _, total, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "positive", Group: "sign", AssetVersion: 1, Limit: 50,
	}); err != nil || total != 0 {
		t.Fatalf("assetVersion=1: total=%d err=%v", total, err)
	}

	// Storage inventories every registered version; it does not infer or delete
	// stale files and does not count unregistered paths.
	_, items, total, err := st.Explorer(ctx, store.ExplorerQuery{Category: "storage", Group: "category", Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	if total != 4 {
		t.Fatalf("storage total=%d want 4 (two clip + two landmark versions)", total)
	}
	var clipCount, landCount int
	for _, it := range items {
		switch it.Kind {
		case "clip":
			clipCount++
		case "landmarks":
			landCount++
		}
	}
	if clipCount != 2 || landCount != 2 {
		t.Fatalf("storage kinds: clip=%d landmarks=%d", clipCount, landCount)
	}
	// Storage filters follow the sample version; all registered assets of a
	// matching sample are inventoried, including older artifact versions.
	for _, tc := range []struct {
		name string
		q    store.ExplorerQuery
		want int
	}{
		{"v2", store.ExplorerQuery{Category: "storage", Group: "category", AssetVersion: 2, Limit: 50}, 4},
		{"v1", store.ExplorerQuery{Category: "storage", Group: "category", AssetVersion: 1, Limit: 50}, 0},
		{"video current", store.ExplorerQuery{Category: "storage", Group: "category", Video: "1", Limit: 50}, 1},
		{"landmarks current", store.ExplorerQuery{Category: "storage", Group: "category", Landmarks: "1", Limit: 50}, 1},
	} {
		_, got, total, err := st.Explorer(ctx, tc.q)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if total != tc.want || len(got) != tc.want {
			t.Fatalf("%s: total=%d items=%d want=%d", tc.name, total, len(got), tc.want)
		}
	}
}

func TestExplorerStorageAccountingAndFilters(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	label, rep := 1, 1
	media := int64(500)
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sess.ID, Seq: 1, ClientEventID: "e1", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	smp := sampleIDByRep(t, st, sess.ID, 1, 1)
	setSampleRow(t, st, smp, "reviewed", "ready", 1, 0, 1000)

	srcRel := "sessions/" + sess.ID + "/source/source.webm"
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: srcRel, Bytes: 4096,
		Format: "webm", DurationMs: ptrI64(6000),
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp, Kind: "clip",
		RelPath: "sessions/" + sess.ID + "/clips/" + smp + "-v1.mp4",
		Bytes:   2048, Format: "mp4", DurationMs: ptrI64(1000),
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp, Kind: "landmarks",
		RelPath: "sessions/" + sess.ID + "/landmarks/" + smp + "-v1.jsonl",
		Bytes:   512, Format: "jsonl", DurationMs: ptrI64(500),
	}); err != nil {
		t.Fatal(err)
	}

	volumeID := sessionVolumeID(t, st, sess.ID)
	folders, _, total, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "storage", Group: "participant", Limit: 50,
	})
	if err != nil {
		t.Fatal(err)
	}
	if total != 3 {
		t.Fatalf("storage total=%d", total)
	}
	folder, ok := findFolder(folders, "NSL01")
	if !ok || folder.Coverage != nil {
		t.Fatalf("storage folder: %+v", folders)
	}
	if folder.SizeBytes != 6656 {
		t.Fatalf("storage folder bytes=%d", folder.SizeBytes)
	}
	// Sign folders repeat session-wide assets per label, so they deliberately
	// omit a summed size instead of implying a disk total.
	folders, _, _, err = st.Explorer(ctx, store.ExplorerQuery{
		Category: "storage", Group: "sign", Key: "S1", Limit: 50,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(folders) != 1 || folders[0].SizeBytes != 0 {
		t.Fatalf("storage sign folder: %+v", folders)
	}

	cases := []struct {
		name string
		q    store.ExplorerQuery
		want int
	}{
		{"participant", store.ExplorerQuery{Category: "storage", Group: "category", Participant: "NSL01", Limit: 50}, 3},
		{"session", store.ExplorerQuery{Category: "storage", Group: "category", Session: sess.ID, Limit: 50}, 3},
		{"volume", store.ExplorerQuery{Category: "storage", Group: "category", Volume: volumeID, Limit: 50}, 3},
		{"sign", store.ExplorerQuery{Category: "storage", Group: "category", Sign: "S1", Limit: 50}, 3},
		{"review", store.ExplorerQuery{Category: "storage", Group: "category", ReviewState: "reviewed", Limit: 50}, 3},
		{"processing", store.ExplorerQuery{Category: "storage", Group: "category", ProcessingState: "ready", Limit: 50}, 3},
		{"version", store.ExplorerQuery{Category: "storage", Group: "category", AssetVersion: 1, Limit: 50}, 3},
		{"video current", store.ExplorerQuery{Category: "storage", Group: "category", Video: "current", Limit: 50}, 2},
		{"video flag", store.ExplorerQuery{Category: "storage", Group: "category", Video: "1", Limit: 50}, 2},
		{"landmarks current", store.ExplorerQuery{Category: "storage", Group: "category", Landmarks: "current", Limit: 50}, 1},
		{"landmarks flag", store.ExplorerQuery{Category: "storage", Group: "category", Landmarks: "1", Limit: 50}, 1},
		{"negative idle", store.ExplorerQuery{Category: "storage", Group: "category", NegativeClass: "idle", Limit: 50}, 0},
		{"wrong version", store.ExplorerQuery{Category: "storage", Group: "category", AssetVersion: 2, Limit: 50}, 0},
	}
	for _, tc := range cases {
		_, _, got, err := st.Explorer(ctx, tc.q)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if got != tc.want {
			t.Fatalf("%s: total=%d want=%d", tc.name, got, tc.want)
		}
	}

	// A storage row is a registered asset, so "missing" is not a property the
	// server can report; it must be rejected instead of returning the other
	// modality.
	for _, q := range []store.ExplorerQuery{
		{Category: "storage", Group: "category", Video: "missing", Limit: 50},
		{Category: "storage", Group: "category", Landmarks: "missing", Limit: 50},
	} {
		if _, _, _, err := st.Explorer(ctx, q); err == nil {
			t.Fatalf("expected storage missing filter rejection for %+v", q)
		}
	}

	// Duration sort uses registered media duration; the session-wide source is
	// the longest artifact.
	_, items, _, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "storage", Group: "category", Sort: "duration_desc", Limit: 50,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 3 || items[0].Kind != "source" || items[1].Kind != "clip" || items[2].Kind != "landmarks" {
		t.Fatalf("duration desc: %+v", items)
	}
	_, items, _, err = st.Explorer(ctx, store.ExplorerQuery{
		Category: "storage", Group: "category", Sort: "repetition", Limit: 50,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 3 || items[0].Kind != "source" {
		t.Fatalf("repetition asc: %+v", items)
	}
}

func TestExplorerExportFilters(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	label, rep := 1, 1
	media := int64(500)
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sess.ID, Seq: 1, ClientEventID: "e1", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	smp := sampleIDByRep(t, st, sess.ID, 1, 1)
	setSampleRow(t, st, smp, "reviewed", "ready", 1, 0, 1000)
	clipRel := "sessions/" + sess.ID + "/clips/" + smp + "-v1.mp4"
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp, Kind: "clip", RelPath: clipRel,
		Bytes: 100, Format: "mp4", DurationMs: ptrI64(1000),
	}); err != nil {
		t.Fatal(err)
	}
	volumeID := sessionVolumeID(t, st, sess.ID)
	if _, err := st.DB().Exec(
		`INSERT INTO exports(id, name, volume_id, relpath, filters_json, state, sample_count, excluded_count, manifest_sha256, last_error, created_at_ms, completed_at_ms)
		 VALUES('exp_filter1','Filtered set',?,?,'{}','succeeded',1,0,'msha','',1000,2000)`,
		volumeID, "exports/filtered-set-1"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().Exec(
		`INSERT INTO export_items(export_id, sample_id, relpath, sha256) VALUES('exp_filter1',?,?,'clip')`,
		smp, clipRel); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name string
		q    store.ExplorerQuery
		want int
	}{
		{"participant", store.ExplorerQuery{Category: "exports", Group: "category", Participant: "NSL01", Limit: 50}, 1},
		{"session", store.ExplorerQuery{Category: "exports", Group: "category", Session: sess.ID, Limit: 50}, 1},
		{"sign", store.ExplorerQuery{Category: "exports", Group: "category", Sign: "S1", Limit: 50}, 1},
		{"review", store.ExplorerQuery{Category: "exports", Group: "category", ReviewState: "reviewed", Limit: 50}, 1},
		{"processing", store.ExplorerQuery{Category: "exports", Group: "category", ProcessingState: "ready", Limit: 50}, 1},
		{"version", store.ExplorerQuery{Category: "exports", Group: "category", AssetVersion: 1, Limit: 50}, 1},
		{"video", store.ExplorerQuery{Category: "exports", Group: "category", Video: "current", Limit: 50}, 1},
		{"volume", store.ExplorerQuery{Category: "exports", Group: "category", Volume: volumeID, Limit: 50}, 1},
		{"no participant", store.ExplorerQuery{Category: "exports", Group: "category", Participant: "NSL99", Limit: 50}, 0},
		{"negative idle", store.ExplorerQuery{Category: "exports", Group: "category", NegativeClass: "idle", Limit: 50}, 0},
	}
	for _, tc := range cases {
		_, items, total, err := st.Explorer(ctx, tc.q)
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if total != tc.want || len(items) != tc.want {
			t.Fatalf("%s: total=%d items=%d want=%d", tc.name, total, len(items), tc.want)
		}
	}
}

// explainExplorerPlan returns SQLite's plan text for one statement.
func explainExplorerPlan(t *testing.T, st *store.Store, query string, args ...any) string {
	t.Helper()
	rows, err := st.DB().Query("EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	parts := []string{}
	for rows.Next() {
		var id, parent, notUsed int
		var detail string
		if err := rows.Scan(&id, &parent, &notUsed, &detail); err != nil {
			t.Fatal(err)
		}
		parts = append(parts, detail)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return strings.Join(parts, " | ")
}

func TestExplorerAssetLookupsUseVersionIndex(t *testing.T) {
	st, _ := fixture(t)

	// Ordered newest-version lookups: the three-column index provides both the
	// sample/kind equality and the created_at ordering.
	ordered := []string{
		`SELECT id FROM media_assets WHERE sample_id=? AND kind='clip'
			AND relpath LIKE '%-v1.mp4' ORDER BY created_at_ms DESC, id DESC LIMIT 1`,
		`SELECT bytes FROM media_assets WHERE sample_id=? AND kind='clip'
			AND relpath LIKE '%-v1.mp4' ORDER BY created_at_ms DESC, id DESC LIMIT 1`,
		`SELECT id FROM media_assets WHERE sample_id=? AND kind='landmarks'
			AND relpath LIKE '%-v1.jsonl' ORDER BY created_at_ms DESC, id DESC LIMIT 1`,
	}
	for _, q := range ordered {
		plan := explainExplorerPlan(t, st, q, "smp_none")
		t.Logf("plan: %s", plan)
		if !strings.Contains(plan, "idx_media_assets_sample_kind_created") {
			t.Fatalf("ordered asset lookup did not use the version index: %s", plan)
		}
		if strings.Contains(plan, "SCAN media_assets") {
			t.Fatalf("ordered asset lookup scanned media_assets: %s", plan)
		}
	}

	// Correlated EXISTS probes used by folder coverage/status expressions must
	// use an index, never a full media_assets scan.
	correlated := `SELECT sm.id FROM samples sm WHERE EXISTS (
		SELECT 1 FROM media_assets ma WHERE ma.sample_id=sm.id AND ma.kind='clip'
		AND ma.relpath LIKE '%-v'||sm.version||'.mp4')`
	plan := explainExplorerPlan(t, st, correlated)
	t.Logf("correlated plan: %s", plan)
	if !strings.Contains(plan, "USING INDEX idx_media_assets_sample") || strings.Contains(plan, "SCAN media_assets") {
		t.Fatalf("correlated asset probe plan: %s", plan)
	}

	// The optimized sample inventory joins the current artifact row by its
	// indexed id instead of probing the same index several times per row.
	joined := `SELECT sm.id FROM samples sm
		LEFT JOIN media_assets cc ON cc.id = (SELECT id FROM media_assets
			WHERE sample_id=sm.id AND kind='clip'
			AND relpath LIKE '%-v'||sm.version||'.mp4'
			ORDER BY created_at_ms DESC, id DESC LIMIT 1)
		LEFT JOIN media_assets lc ON lc.id = (SELECT id FROM media_assets
			WHERE sample_id=sm.id AND kind='landmarks'
			AND relpath LIKE '%-v'||sm.version||'.jsonl'
			ORDER BY created_at_ms DESC, id DESC LIMIT 1)`
	plan = explainExplorerPlan(t, st, joined)
	t.Logf("joined plan: %s", plan)
	if strings.Contains(plan, "SCAN media_assets") {
		t.Fatalf("joined asset lookup scanned media_assets: %s", plan)
	}
}

// benchExplorerStore builds a synthetic inventory: one participant/session, five
// sign labels and n samples with current clip and landmark assets.
func benchExplorerStore(b *testing.B, n int) (*store.Store, store.Session) {
	b.Helper()
	dir := b.TempDir()
	st, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { st.Close() })
	ctx := context.Background()
	if _, err := st.EnsureDefaultVolume(ctx, dir); err != nil {
		b.Fatal(err)
	}
	p, err := st.CreateParticipant(ctx, "", "")
	if err != nil {
		b.Fatal(err)
	}
	if _, err := st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true}); err != nil {
		b.Fatal(err)
	}
	imp, err := st.SaveVocabularyImport(ctx, "v.csv", "s", "csv", []store.VocabularyRow{{Ordinal: 1, SignID: "S1", LabelNe: "क"}})
	if err != nil {
		b.Fatal(err)
	}
	d, _, err := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p.ID, VocabularyImportID: imp.ID, TargetRepetitions: 2})
	if err != nil {
		b.Fatal(err)
	}
	if _, err := st.StartSession(ctx, d.ID); err != nil {
		b.Fatal(err)
	}

	tx, err := st.DB().Begin()
	if err != nil {
		b.Fatal(err)
	}
	for i := 2; i <= 5; i++ {
		if _, err := tx.Exec(
			`INSERT INTO session_labels(id, session_id, ordinal, sign_id, label_ne, repetitions)
			 VALUES(?,?,?,?,?,?)`,
			fmt.Sprintf("sbl_bench_%d", i), d.ID, i, fmt.Sprintf("S%d", i), fmt.Sprintf("label-%d", i), n); err != nil {
			tx.Rollback()
			b.Fatal(err)
		}
	}
	for i := 0; i < n; i++ {
		smp := fmt.Sprintf("smp_bench_%d", i)
		ordinal := 1 + i%5
		rep := i/5 + 1
		created := int64(1000 + i)
		if _, err := tx.Exec(
			`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms, version, created_at_ms, updated_at_ms)
			 VALUES(?,?,?,?,'reviewed',0,1000,1,?,?)`,
			smp, d.ID, ordinal, rep, created, created); err != nil {
			tx.Rollback()
			b.Fatal(err)
		}
		for _, kind := range []struct{ kind, ext string }{{"clip", "mp4"}, {"landmarks", "jsonl"}} {
			if _, err := tx.Exec(
				`INSERT INTO media_assets(id, session_id, sample_id, kind, relpath, bytes, sha256, duration_ms, format, created_at_ms)
				 VALUES(?,?,?,?,?,?,?,?,?,?)`,
				fmt.Sprintf("ast_bench_%s_%d", kind.kind, i), d.ID, smp, kind.kind,
				fmt.Sprintf("sessions/%s/%s/%s-v1.%s", d.ID, kind.kind, smp, kind.ext),
				1024, "sum", 1000, kind.ext, created); err != nil {
				tx.Rollback()
				b.Fatal(err)
			}
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
	return st, d.Session
}

// BenchmarkExplorerSamplesInventory measures the filtered folder aggregation,
// total count and one item page over 300 synthetic samples (600 assets).
func BenchmarkExplorerSamplesInventory(b *testing.B) {
	st, _ := benchExplorerStore(b, 300)
	q := store.ExplorerQuery{
		Category: "positive", Group: "sign", Participant: "", ReviewState: "reviewed",
		Video: "current", Landmarks: "current", Limit: 50,
	}
	ctx := context.Background()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, _, _, err := st.Explorer(ctx, q); err != nil {
			b.Fatal(err)
		}
	}
}

// BenchmarkExplorerStorageSignFolders measures the correlated storage/sign
// grouping path over the same synthetic inventory.
func BenchmarkExplorerStorageSignFolders(b *testing.B) {
	st, _ := benchExplorerStore(b, 300)
	q := store.ExplorerQuery{Category: "storage", Group: "sign", Limit: 50}
	ctx := context.Background()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, _, _, err := st.Explorer(ctx, q); err != nil {
			b.Fatal(err)
		}
	}
}

// Explorer uses sample_version metadata for new human-readable clip names and
// keeps accepting legacy -vN rows as a fallback. Older registered versions stay
// inventoried but cannot satisfy the current annotation version.
func TestExplorerHumanClipMetadataAndLegacyFallback(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	label, rep := 1, 1
	media := int64(500)
	if _, _, err := st.AppendEvent(ctx, store.Event{
		SessionID: sess.ID, Seq: 1, ClientEventID: "e1", Type: "next",
		LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
	}); err != nil {
		t.Fatal(err)
	}
	smp := sampleIDByRep(t, st, sess.ID, 1, 1)
	setSampleRow(t, st, smp, "reviewed", "ready", 1, 0, 1000)

	alloc, err := st.AllocateClipName(ctx, smp)
	if err != nil {
		t.Fatal(err)
	}
	if alloc.Token != "NSL01_क" || alloc.FilenameSequence != 0 {
		t.Fatalf("allocation = %+v, want NSL01_क sequence 0", alloc)
	}
	legacyRel := "sessions/" + sess.ID + "/clips/" + smp + "-v1.mp4"
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp, Kind: "clip", RelPath: legacyRel,
		Bytes: 100, Format: "mp4", DurationMs: ptrI64(1000),
	}); err != nil {
		t.Fatal(err)
	}
	checkCurrent := func(wantStatus string, wantVersion int) {
		t.Helper()
		folders, items, total, err := st.Explorer(ctx, store.ExplorerQuery{
			Category: "positive", Group: "sign", Limit: 50,
		})
		if err != nil {
			t.Fatal(err)
		}
		if total != 1 || len(items) != 1 {
			t.Fatalf("items: total=%d items=%+v", total, items)
		}
		it := items[0]
		if it.VideoStatus != wantStatus || it.AssetVersion != wantVersion {
			t.Fatalf("current item = %+v", it)
		}
		if wantStatus == "current" && (it.CurrentClipPath == "" || it.MediaAssetID == "" || !strings.Contains(it.URL, it.MediaAssetID)) {
			t.Fatalf("current clip links missing: %+v", it)
		}
		if wantStatus == "stale" && it.CurrentClipPath != "" {
			t.Fatalf("stale clip exposed as current: %+v", it)
		}
		if folder, ok := findFolder(folders, "S1"); !ok || folder.Coverage == nil ||
			(folder.Coverage.Video == 1) != (wantStatus == "current") {
			t.Fatalf("coverage mismatch for %s: %+v", wantStatus, folders)
		}
	}
	checkCurrent("current", 1)

	// New human-readable metadata version selected even without a -vN suffix.
	v2 := 2
	setSampleRow(t, st, smp, "reviewed", "outdated", 2, 0, 1000)
	checkCurrent("stale", 1)
	humanRel := store.ClipAssetRelPath(sess.ID, smp, 2, alloc)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: smp, Kind: "clip", RelPath: humanRel,
		Bytes: 200, Format: "mp4", DurationMs: ptrI64(1000),
		SampleVersion: &v2, AllocationID: alloc.ID,
	}); err != nil {
		t.Fatal(err)
	}
	var humanID string
	if err := st.DB().QueryRowContext(ctx, `SELECT id FROM media_assets WHERE relpath=?`, humanRel).Scan(&humanID); err != nil {
		t.Fatal(err)
	}
	folders, items, total, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "positive", Group: "sign", Limit: 50,
	})
	if err != nil {
		t.Fatal(err)
	}
	if total != 1 || items[0].MediaAssetID != humanID || items[0].AssetVersion != 2 ||
		items[0].VideoStatus != "current" || items[0].SizeBytes != 200 {
		t.Fatalf("metadata current clip not selected: %+v", items)
	}
	if folder, ok := findFolder(folders, "S1"); !ok || folder.Coverage == nil || folder.Coverage.Video != 1 {
		t.Fatalf("coverage missing metadata clip: %+v", folders)
	}
	if _, _, total, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "positive", Group: "sign", Video: "current", Limit: 50,
	}); err != nil || total != 1 {
		t.Fatalf("video=current total=%d err=%v", total, err)
	}
	if _, _, total, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "positive", Group: "sign", Video: "stale", Limit: 50,
	}); err != nil || total != 0 {
		t.Fatalf("video=stale total=%d err=%v", total, err)
	}
	// Storage inventories both versions; only the metadata/current row counts as current.
	var storageClipCount, currentClipCount int
	if err := st.DB().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM media_assets WHERE kind='clip' AND sample_id=?`, smp).Scan(&storageClipCount); err != nil {
		t.Fatal(err)
	}
	if storageClipCount != 2 {
		t.Fatalf("retained clip registrations = %d, want 2", storageClipCount)
	}
	_, storageItems, total, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "storage", Group: "category", Video: "current", Limit: 50,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range storageItems {
		if it.Kind == "clip" && it.VideoStatus == "current" {
			currentClipCount++
		}
	}
	if total != 1 || currentClipCount != 1 {
		t.Fatalf("storage current clip total=%d current=%d items=%+v", total, currentClipCount, storageItems)
	}
}

// Stale clip/landmark rows written in the per-sample/per-version layout must
// report their registered sample_version metadata, not 0 from the absent legacy
// -vN filename suffix. NULL sample_version legacy rows keep the suffix fallback.
func TestExplorerStaleHumanAssetsReportMetadataVersion(t *testing.T) {
	st, sess := fixture(t)
	ctx := context.Background()
	label := 1
	for i, rep := range []int{1, 2} {
		media := int64(100 + i)
		if _, _, err := st.AppendEvent(ctx, store.Event{
			SessionID: sess.ID, Seq: i + 1, ClientEventID: fmt.Sprintf("e%d", i+1), Type: "next",
			LabelOrdinal: &label, RepetitionIndex: &rep, ClientMediaMs: &media, ClientWallMs: 1,
		}); err != nil {
			t.Fatal(err)
		}
	}
	humanSample := sampleIDByRep(t, st, sess.ID, 1, 1)
	legacySample := sampleIDByRep(t, st, sess.ID, 1, 2)

	checkSample := func(name, sampleID, wantVideo, wantLand string, wantVersion int, wantIDs bool) {
		t.Helper()
		_, items, total, err := st.Explorer(ctx, store.ExplorerQuery{
			Category: "positive", Group: "sign", Limit: 50,
		})
		if err != nil {
			t.Fatal(err)
		}
		if total != 2 || len(items) != 2 {
			t.Fatalf("%s: total=%d items=%+v", name, total, items)
		}
		it, ok := findItem(items, sampleID)
		if !ok {
			t.Fatalf("%s: sample not listed: %+v", name, items)
		}
		if it.VideoStatus != wantVideo || it.LandmarkStatus != wantLand || it.AssetVersion != wantVersion {
			t.Fatalf("%s: status/version = %+v, want video=%s landmark=%s version=%d",
				name, it, wantVideo, wantLand, wantVersion)
		}
		if wantIDs {
			if it.MediaAssetID == "" || it.LandmarkAssetID == "" || it.CurrentClipPath == "" {
				t.Fatalf("%s: current asset links missing: %+v", name, it)
			}
		} else if it.MediaAssetID != "" || it.LandmarkAssetID != "" || it.CurrentClipPath != "" {
			t.Fatalf("%s: stale assets exposed as current: %+v", name, it)
		}
	}

	// New layout: registered sample_version supplies the version for both clip
	// and landmarks, for current and stale rows, despite human-readable names.
	setSampleRow(t, st, humanSample, "reviewed", "ready", 1, 0, 1000)
	alloc, err := st.AllocateClipName(ctx, humanSample)
	if err != nil {
		t.Fatal(err)
	}
	v1 := 1
	humanClip := store.ClipAssetRelPath(sess.ID, humanSample, 1, alloc)
	humanLand := store.LandmarkAssetRelPath(sess.ID, humanSample, 1, alloc)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: humanSample, Kind: "clip", RelPath: humanClip,
		Bytes: 100, Format: "mp4", DurationMs: ptrI64(1000),
		SampleVersion: &v1, AllocationID: alloc.ID,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: humanSample, Kind: "landmarks", RelPath: humanLand,
		Bytes: 10, Format: "jsonl", SampleVersion: &v1, AllocationID: alloc.ID,
	}); err != nil {
		t.Fatal(err)
	}

	// Legacy layout: NULL sample_version keeps the historical -vN suffix fallback.
	setSampleRow(t, st, legacySample, "reviewed", "ready", 1, 0, 1000)
	legacyClip := "sessions/" + sess.ID + "/clips/" + legacySample + "-v1.mp4"
	legacyLand := "sessions/" + sess.ID + "/landmarks/" + legacySample + "-v1.jsonl"
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: legacySample, Kind: "clip", RelPath: legacyClip,
		Bytes: 100, Format: "mp4", DurationMs: ptrI64(1000),
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: legacySample, Kind: "landmarks", RelPath: legacyLand,
		Bytes: 10, Format: "jsonl",
	}); err != nil {
		t.Fatal(err)
	}

	checkSample("human current", humanSample, "current", "current", 1, true)
	checkSample("legacy current", legacySample, "current", "current", 1, true)

	// Bump both samples: every asset becomes stale, but metadata/suffix-derived
	// versions must remain the registered artifact version rather than 0.
	setSampleRow(t, st, humanSample, "reviewed", "outdated", 2, 0, 1000)
	setSampleRow(t, st, legacySample, "reviewed", "outdated", 2, 0, 1000)
	checkSample("human stale", humanSample, "stale", "stale", 1, false)
	checkSample("legacy stale", legacySample, "stale", "stale", 1, false)

	// Storage rows also resolve stale physical assets from sample_version metadata.
	var humanClipID, humanLandID string
	if err := st.DB().QueryRowContext(ctx,
		`SELECT id FROM media_assets WHERE relpath=?`, humanClip).Scan(&humanClipID); err != nil {
		t.Fatal(err)
	}
	if err := st.DB().QueryRowContext(ctx,
		`SELECT id FROM media_assets WHERE relpath=?`, humanLand).Scan(&humanLandID); err != nil {
		t.Fatal(err)
	}
	_, storageItems, total, err := st.Explorer(ctx, store.ExplorerQuery{
		Category: "storage", Group: "category", Limit: 50,
	})
	if err != nil {
		t.Fatal(err)
	}
	if total != 4 || len(storageItems) != 4 {
		t.Fatalf("storage: total=%d items=%+v", total, storageItems)
	}
	for _, id := range []string{humanClipID, humanLandID} {
		it, ok := findItem(storageItems, id)
		if !ok || it.AssetVersion != 1 {
			t.Fatalf("storage metadata version for %s: %+v", id, it)
		}
	}
}
