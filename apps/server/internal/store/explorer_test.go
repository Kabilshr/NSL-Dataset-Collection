package store_test

import (
	"context"
	"path/filepath"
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
