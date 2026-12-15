package store

import (
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
)

// A failing migration must roll back its already-executed DDL together with
// its schema_migrations insert, leaving the database at the prior version with
// no partially applied objects.
func TestFailedMigrationRollsBackPartialSchemaAndVersion(t *testing.T) {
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
	// Sabotage migration 9 after its first statements would succeed: the
	// duplicate column makes the ALTER TABLE inside migration 9 fail.
	if _, err := raw.Exec(`ALTER TABLE media_assets ADD COLUMN sample_version INTEGER`); err != nil {
		t.Fatal(err)
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	if _, err := Open(dbPath); err == nil {
		t.Fatal("migration 9 unexpectedly succeeded")
	} else if !strings.Contains(err.Error(), "migration 9") {
		t.Fatalf("migration error = %v, want migration 9", err)
	}

	verify, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer verify.Close()
	var maxVersion int
	if err := verify.QueryRow(`SELECT COALESCE(MAX(version),0) FROM schema_migrations`).Scan(&maxVersion); err != nil {
		t.Fatal(err)
	}
	if maxVersion != 8 {
		t.Fatalf("schema version after failed migration = %d, want 8", maxVersion)
	}
	var allocationTables int
	if err := verify.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='clip_filename_allocations'`).Scan(&allocationTables); err != nil {
		t.Fatal(err)
	}
	if allocationTables != 0 {
		t.Fatalf("partial migration left clip_filename_allocations behind")
	}
	var allocationCols int
	if err := verify.QueryRow(`SELECT COUNT(*) FROM pragma_table_info('media_assets') WHERE name='clip_allocation_id'`).Scan(&allocationCols); err != nil {
		t.Fatal(err)
	}
	if allocationCols != 0 {
		t.Fatal("partial migration left clip_allocation_id column behind")
	}
	var versionIndex int
	if err := verify.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_media_assets_sample_version'`).Scan(&versionIndex); err != nil {
		t.Fatal(err)
	}
	if versionIndex != 0 {
		t.Fatal("partial migration left media_assets sample_version index behind")
	}
}
