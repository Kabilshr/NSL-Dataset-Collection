package store

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestMigrationFromV8PreservesLegacyClipsAndAllocatesVersionedNames builds a
// real synthetic schema-v8 database and file layout, applies migrations 9 and
// later through Store.Open, and verifies legacy current-version fallback, retained rows,
// per-version physical directories with a shared allocated basename, and
// non-destructive file handling.
func TestMigrationFromV8PreservesLegacyClipsAndAllocatesVersionedNames(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "nsl.db")
	dsn := "file:" + dbPath + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_txlock=immediate"
	raw, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at_ms INTEGER NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	for _, m := range migrations {
		if m.version > 8 {
			break
		}
		if _, err := raw.Exec(m.sql); err != nil {
			t.Fatalf("fixture migration %d: %v", m.version, err)
		}
		if _, err := raw.Exec(`INSERT INTO schema_migrations(version, applied_at_ms) VALUES(?, ?)`, m.version, 1000+m.version); err != nil {
			t.Fatal(err)
		}
	}
	// Confirm the fixture really is schema v8 (no human-name allocation table or
	// version metadata columns yet).
	var allocationTables int
	if err := raw.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='clip_filename_allocations'`).Scan(&allocationTables); err != nil {
		t.Fatal(err)
	}
	if allocationTables != 0 {
		t.Fatalf("v8 fixture unexpectedly has allocation table")
	}
	var mediaCols int
	if err := raw.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('media_assets') WHERE name IN ('sample_version','clip_allocation_id')`).Scan(&mediaCols); err != nil {
		t.Fatal(err)
	}
	if mediaCols != 0 {
		t.Fatalf("v8 fixture unexpectedly has new media columns")
	}

	const (
		volID  = "vol_fixture"
		parID  = "par_fixture"
		impID  = "imp_fixture"
		sessID = "ses_fixture"
		smpID  = "smp_fixture"
		legacy = "sessions/ses_fixture/clips/smp_fixture-v1.mp4"
	)
	if _, err := raw.Exec(`INSERT INTO volumes(id, label, root_path, mode, created_at_ms, last_checked_ms, free_bytes)
		VALUES(?, 'Fixture', ?, 'local', 1, 1, 1000000)`, volID, dir); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(`INSERT INTO participants(id, code, created_at_ms) VALUES(?, 'NSL09', 1)`, parID); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(`INSERT INTO consents(id, participant_id, version, granted_at_ms, scope_training, scope_retention, scope_sharing)
		VALUES('con_fixture', ?, 'v1', 1, 1, 1, 0)`, parID); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(`INSERT INTO vocabulary_imports(id, source_name, sha256, format, row_count, snapshot_json, created_at_ms)
		VALUES(?, 'fixture.csv', 'fixture-sha', 'csv', 1, '[]', 1)`, impID); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(`INSERT INTO vocabulary_items(id, import_id, ordinal, sign_id, label_ne, label_en, kind, repetitions)
		VALUES('vit_fixture', ?, 1, 'S1', 'क', 'Ka', 'static', 2)`, impID); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(`INSERT INTO sessions(id, participant_id, volume_id, vocabulary_import_id, state, target_repetitions, profile_json, created_at_ms)
		VALUES(?, ?, ?, ?, 'completed', 2, '{}', 1)`, sessID, parID, volID, impID); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(`INSERT INTO session_labels(id, session_id, ordinal, sign_id, label_ne, label_en, kind, repetitions)
		VALUES('slb_fixture', ?, 1, 'S1', 'क', 'Ka', 'static', 2)`, sessID); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms,
		start_source, end_source, version, created_at_ms, updated_at_ms)
		VALUES(?, ?, 1, 1, 'reviewed', 0, 1000, 'manual', 'manual', 1, 1, 1)`, smpID, sessID); err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(`INSERT INTO media_assets(id, session_id, sample_id, kind, relpath, bytes, sha256, duration_ms, format, created_at_ms)
		VALUES('ast_legacy_v1', ?, ?, 'clip', ?, 9, 'legacy-sha', 1000, 'mp4', 10)`, sessID, smpID, legacy); err != nil {
		t.Fatal(err)
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	// Physical legacy file and layout must stay byte-identical.
	legacyAbs := filepath.Join(dir, filepath.FromSlash(legacy))
	if err := os.MkdirAll(filepath.Dir(legacyAbs), 0o755); err != nil {
		t.Fatal(err)
	}
	legacyBody := []byte("legacy v1 clip bytes")
	if err := os.WriteFile(legacyAbs, legacyBody, 0o644); err != nil {
		t.Fatal(err)
	}

	st, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open with migration 9 failed: %v", err)
	}
	defer st.Close()
	ctx := context.Background()

	var maxVersion int
	if err := st.DB().QueryRowContext(ctx, `SELECT MAX(version) FROM schema_migrations`).Scan(&maxVersion); err != nil {
		t.Fatal(err)
	}
	if maxVersion != 10 {
		t.Fatalf("schema version = %d, want 10", maxVersion)
	}
	var migrationCols int
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM pragma_table_info('media_assets') WHERE name IN ('sample_version','clip_allocation_id')`).Scan(&migrationCols); err != nil {
		t.Fatal(err)
	}
	if migrationCols != 2 {
		t.Fatalf("media_assets migration columns = %d, want 2", migrationCols)
	}
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='clip_filename_allocations'`).Scan(&allocationTables); err != nil {
		t.Fatal(err)
	}
	if allocationTables != 1 {
		t.Fatal("migration did not create clip_filename_allocations")
	}

	// Legacy row keeps NULL metadata and is selected only for its matching -v1
	// version suffix.
	legacyAsset, err := st.CurrentSampleAsset(ctx, sessID, smpID, "clip", 1)
	if err != nil || legacyAsset.RelPath != legacy || legacyAsset.SampleVersion != nil {
		t.Fatalf("legacy current v1 asset = %+v err=%v", legacyAsset, err)
	}
	if _, err := st.CurrentSampleAsset(ctx, sessID, smpID, "clip", 2); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("legacy v1 asset must not satisfy v2: %v", err)
	}
	detail, err := st.GetSample(ctx, smpID)
	if err != nil || detail.ClipPath != legacy {
		t.Fatalf("legacy GetSample clipPath = %q err=%v", detail.ClipPath, err)
	}

	alloc, err := st.AllocateClipName(ctx, smpID)
	if err != nil {
		t.Fatal(err)
	}
	if alloc.Token != "NSL09_Ka" || alloc.FilenameSequence != 0 ||
		ClipAssetFileName(alloc) != "NSL09_Ka.mp4" || alloc.LabelNe != "क" || alloc.VocabularyID != "S1" {
		t.Fatalf("allocation after migration = %+v", alloc)
	}

	// New annotation versions write the same allocated basename into per-version
	// directories, leaving the legacy file and previous versions registered.
	v2Rel := ClipAssetRelPath(sessID, smpID, 2, alloc)
	v3Rel := ClipAssetRelPath(sessID, smpID, 3, alloc)
	if filepath.Base(filepath.FromSlash(v2Rel)) != "NSL09_Ka.mp4" ||
		filepath.Base(filepath.FromSlash(v3Rel)) != "NSL09_Ka.mp4" || v2Rel == v3Rel {
		t.Fatalf("versioned paths do not share basename: %q %q", v2Rel, v3Rel)
	}
	v2Body := []byte("new v2 clip bytes")
	v2Abs := filepath.Join(dir, filepath.FromSlash(v2Rel))
	if err := os.MkdirAll(filepath.Dir(v2Abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(v2Abs, v2Body, 0o644); err != nil {
		t.Fatal(err)
	}
	v3Body := []byte("new v3 clip bytes")
	v3Abs := filepath.Join(dir, filepath.FromSlash(v3Rel))
	if err := os.MkdirAll(filepath.Dir(v3Abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(v3Abs, v3Body, 0o644); err != nil {
		t.Fatal(err)
	}
	v2 := 2
	if err := st.InsertAsset(ctx, MediaAsset{
		SessionID: sessID, SampleID: smpID, Kind: "clip", RelPath: v2Rel,
		Bytes: int64(len(v2Body)), SHA256: "v2-sha", DurationMs: ptrInt64Test(1000), Format: "mp4",
		SampleVersion: &v2, AllocationID: alloc.ID,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET version=2, updated_at_ms=? WHERE id=?`, time.Now().UnixMilli(), smpID); err != nil {
		t.Fatal(err)
	}
	if got, err := st.CurrentSampleAsset(ctx, sessID, smpID, "clip", 2); err != nil || got.RelPath != v2Rel {
		t.Fatalf("current v2 asset = %+v err=%v", got, err)
	}
	if got, err := st.CurrentSampleAsset(ctx, sessID, smpID, "clip", 1); err != nil || got.RelPath != legacy {
		t.Fatalf("legacy v1 asset must remain selectable after v2: %+v err=%v", got, err)
	}
	v3 := 3
	if err := st.InsertAsset(ctx, MediaAsset{
		SessionID: sessID, SampleID: smpID, Kind: "clip", RelPath: v3Rel,
		Bytes: int64(len(v3Body)), SHA256: "v3-sha", DurationMs: ptrInt64Test(1000), Format: "mp4",
		SampleVersion: &v3, AllocationID: alloc.ID,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx, `UPDATE samples SET version=3, updated_at_ms=? WHERE id=?`, time.Now().UnixMilli()+1, smpID); err != nil {
		t.Fatal(err)
	}
	if got, err := st.CurrentSampleAsset(ctx, sessID, smpID, "clip", 3); err != nil || got.RelPath != v3Rel {
		t.Fatalf("current v3 asset = %+v err=%v", got, err)
	}
	if got, err := st.CurrentSampleAsset(ctx, sessID, smpID, "clip", 2); err != nil || got.RelPath != v2Rel {
		t.Fatalf("v2 asset must remain selectable by metadata: %+v err=%v", got, err)
	}
	detail, err = st.GetSample(ctx, smpID)
	if err != nil || detail.ClipPath != v3Rel {
		t.Fatalf("GetSample after migration versions = %q err=%v", detail.ClipPath, err)
	}

	var retainedRows int
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM media_assets WHERE sample_id=? AND kind='clip'`, smpID).Scan(&retainedRows); err != nil {
		t.Fatal(err)
	}
	if retainedRows != 3 {
		t.Fatalf("retained clip rows = %d, want legacy+v2+v3", retainedRows)
	}
	if got, err := os.ReadFile(legacyAbs); err != nil || string(got) != string(legacyBody) {
		t.Fatalf("legacy physical clip changed: %q err=%v", got, err)
	}
	if got, err := os.ReadFile(v2Abs); err != nil || string(got) != string(v2Body) {
		t.Fatalf("v2 physical clip changed: %q err=%v", got, err)
	}
	if got, err := os.ReadFile(v3Abs); err != nil || string(got) != string(v3Body) {
		t.Fatalf("v3 physical clip changed: %q err=%v", got, err)
	}

	// Opening again is idempotent and preserves the persisted allocation.
	countBefore := 0
	if err := st.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM clip_filename_allocations`).Scan(&countBefore); err != nil {
		t.Fatal(err)
	}
	_ = st.Close()
	reopened, err := Open(dbPath)
	if err != nil {
		t.Fatalf("reopen after migration: %v", err)
	}
	defer reopened.Close()
	if err := reopened.DB().QueryRowContext(ctx, `SELECT COUNT(*) FROM schema_migrations`).Scan(&maxVersion); err != nil {
		t.Fatal(err)
	}
	if maxVersion != 10 {
		t.Fatalf("reopen migration count = %d, want 10", maxVersion)
	}
	again, err := reopened.AllocateClipName(ctx, smpID)
	if err != nil || again.ID != alloc.ID || again.Token != alloc.Token {
		t.Fatalf("persisted allocation changed after reopen: %+v vs %+v err=%v", again, alloc, err)
	}
}

func ptrInt64Test(v int64) *int64 { return &v }
