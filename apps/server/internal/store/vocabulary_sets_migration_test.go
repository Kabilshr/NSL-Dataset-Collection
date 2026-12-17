package store

import (
	"database/sql"
	"path/filepath"
	"testing"
)

// buildLegacyV9Database creates a schema-v9 database with synthetic imports,
// items, settings, a session and its immutable session_labels snapshot. It is
// used only to exercise the additive multi-vocabulary migration.
func buildLegacyV9Database(t *testing.T, settingsJSON string) string {
	t.Helper()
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
		if m.version > 9 {
			break
		}
		if _, err := raw.Exec(m.sql); err != nil {
			t.Fatalf("fixture migration %d: %v", m.version, err)
		}
		if _, err := raw.Exec(`INSERT INTO schema_migrations(version, applied_at_ms) VALUES(?, ?)`, m.version, 1000+m.version); err != nil {
			t.Fatal(err)
		}
	}
	mustExec := func(q string, args ...any) {
		t.Helper()
		if _, err := raw.Exec(q, args...); err != nil {
			t.Fatalf("fixture exec %q: %v", q, err)
		}
	}
	mustExec(`INSERT INTO settings(key, value_json, updated_at_ms) VALUES('settings', ?, 1000)`, settingsJSON)
	mustExec(`INSERT INTO volumes(id, label, root_path, mode, created_at_ms, last_checked_ms, free_bytes) VALUES('vol_fixture','Local','/tmp/fixture','local',1000,1000,0)`)
	mustExec(`INSERT INTO vocabulary_imports(id, source_name, sha256, format, row_count, snapshot_json, created_at_ms) VALUES(?,?,?,?,?,?,?)`,
		"imp_aaaaaaaaaaaaaaaaaaaaaaaa", "first.csv", "sha-a", "csv", 3, "[]", 1001)
	mustExec(`INSERT INTO vocabulary_items(id, import_id, ordinal, sign_id, label_ne, label_en, kind, repetitions) VALUES(?,?,?,?,?,?,?,?)`,
		"vit_a1", "imp_aaaaaaaaaaaaaaaaaaaaaaaa", 1, "S1", "क", "A", "static", nil)
	mustExec(`INSERT INTO vocabulary_items(id, import_id, ordinal, sign_id, label_ne, label_en, kind, repetitions) VALUES(?,?,?,?,?,?,?,?)`,
		"vit_a2", "imp_aaaaaaaaaaaaaaaaaaaaaaaa", 2, "S2", "ख", "B", "static", 4)
	mustExec(`INSERT INTO vocabulary_items(id, import_id, ordinal, sign_id, label_ne, label_en, kind, repetitions) VALUES(?,?,?,?,?,?,?,?)`,
		"vit_a3", "imp_aaaaaaaaaaaaaaaaaaaaaaaa", 3, "S3", "ग", "C", "dynamic", 2)
	mustExec(`INSERT INTO vocabulary_imports(id, source_name, sha256, format, row_count, snapshot_json, created_at_ms) VALUES(?,?,?,?,?,?,?)`,
		"imp_bbbbbbbbbbbbbbbbbbbbbbbb", "second.csv", "sha-b", "csv", 2, "[]", 1002)
	mustExec(`INSERT INTO vocabulary_items(id, import_id, ordinal, sign_id, label_ne, label_en, kind, repetitions) VALUES(?,?,?,?,?,?,?,?)`,
		"vit_b1", "imp_bbbbbbbbbbbbbbbbbbbbbbbb", 1, "S4", "घ", "D", "", 4)
	mustExec(`INSERT INTO vocabulary_items(id, import_id, ordinal, sign_id, label_ne, label_en, kind, repetitions) VALUES(?,?,?,?,?,?,?,?)`,
		"vit_b2", "imp_bbbbbbbbbbbbbbbbbbbbbbbb", 2, "S5", "ङ", "E", "", nil)
	mustExec(`INSERT INTO participants(id, code, name, created_at_ms) VALUES('par_fixture','NSL01','Fixture',1000)`)
	mustExec(`INSERT INTO sessions(id, participant_id, volume_id, vocabulary_import_id, state, target_repetitions, profile_json, notes, created_at_ms) VALUES(?,?,?,?,?,?,?,?,?)`,
		"ses_legacy_fixture", "par_fixture", "vol_fixture", "imp_aaaaaaaaaaaaaaaaaaaaaaaa", "completed", 3, "{}", "", 1003)
	mustExec(`INSERT INTO session_labels(id, session_id, ordinal, sign_id, label_ne, label_en, kind, repetitions) VALUES('slb_1','ses_legacy_fixture',1,'S1','क','A','static',3)`)
	mustExec(`INSERT INTO session_labels(id, session_id, ordinal, sign_id, label_ne, label_en, kind, repetitions) VALUES('slb_3','ses_legacy_fixture',3,'S3','ग','C','dynamic',5)`)
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	return dbPath
}

func TestMigration10BackfillsDeterministicSetsFromLegacyData(t *testing.T) {
	settingsJSON := `{"targetRepetitions":3,"autoProvisional":true,"recordingProfile":{"width":1280,"height":720,"fps":30,"videoBitsPerSecond":2500000},"activeConfig":{"importId":"imp_aaaaaaaaaaaaaaaaaaaaaaaa","ordinals":[1,3],"perLabelReps":{"3":5}}}`
	dbPath := buildLegacyV9Database(t, settingsJSON)
	st, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()

	// One deterministic set/version per import, derived from the import ID.
	sets, err := st.ListVocabularySets(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(sets) != 2 {
		t.Fatalf("backfilled sets = %d, want 2", len(sets))
	}
	first, err := st.GetVocabularySet(ctx, "vset_aaaaaaaaaaaaaaaaaaaaaaaa")
	if err != nil {
		t.Fatalf("deterministic set missing: %v", err)
	}
	if first.Set.CurrentVersionID != "vsv_aaaaaaaaaaaaaaaaaaaaaaaa_v1" || first.Set.VersionNo != 1 {
		t.Fatalf("deterministic version wrong: %+v", first.Set)
	}
	if first.Set.SourceImportID != "imp_aaaaaaaaaaaaaaaaaaaaaaaa" || first.Set.SourceName != "first.csv" || first.Set.DefaultRepetitions != 3 {
		t.Fatalf("seeded set summary wrong: %+v", first.Set)
	}
	if first.Set.SignCount != 3 || first.Set.SelectedSignCount != 2 || first.Set.TotalAttempts != 8 {
		t.Fatalf("seeded set counts wrong: %+v", first.Set)
	}
	if len(first.Versions) != 1 || len(first.Versions[0].Selections) != 2 {
		t.Fatalf("seeded version selections wrong: %+v", first.Versions)
	}
	if first.Versions[0].Selections[0].Ordinal != 1 || first.Versions[0].Selections[0].RepetitionOverride != nil {
		t.Fatalf("ordinal 1 selection not seeded from config: %+v", first.Versions[0].Selections[0])
	}
	sel3 := first.Versions[0].Selections[1]
	if sel3.Ordinal != 3 || sel3.RepetitionOverride == nil || *sel3.RepetitionOverride != 5 {
		t.Fatalf("ordinal 3 override not seeded from config: %+v", sel3)
	}

	second, err := st.GetVocabularySet(ctx, "vset_bbbbbbbbbbbbbbbbbbbbbbbb")
	if err != nil {
		t.Fatal(err)
	}
	if second.Set.SelectedSignCount != 2 || second.Set.DefaultRepetitions != 3 || second.Set.TotalAttempts != 7 {
		t.Fatalf("second import seed ignored activeConfig or row override: %+v", second.Set)
	}
	if len(second.Versions) != 1 || len(second.Versions[0].Selections) != 2 {
		t.Fatalf("second import selections wrong: %+v", second.Versions)
	}
	for _, sel := range second.Versions[0].Selections {
		if sel.RepetitionOverride != nil {
			t.Fatalf("unrelated import inherited activeConfig override: %+v", sel)
		}
	}

	// Historical session has no fabricated set origin, and its provenance is
	// rendered from the immutable import rather than the mutable set name.
	var originRows int
	if err := st.DB().QueryRow(`SELECT COUNT(*) FROM session_vocabulary_origins`).Scan(&originRows); err != nil {
		t.Fatal(err)
	}
	if originRows != 0 {
		t.Fatalf("migration fabricated %d origin rows", originRows)
	}
	sess, err := st.GetSession(ctx, "ses_legacy_fixture")
	if err != nil {
		t.Fatal(err)
	}
	orig := sess.VocabularyOrigin
	if orig == nil || orig.Kind != "legacy" || orig.VocabularyImportID != "imp_aaaaaaaaaaaaaaaaaaaaaaaa" ||
		orig.VocabularySourceName != "first.csv" || orig.SnapshotLabelCount != 2 {
		t.Fatalf("legacy session origin wrong: %+v", orig)
	}
	if orig.VocabularySetID != "" || orig.VocabularySetName != "" || orig.VocabularySetVersionID != "" {
		t.Fatalf("legacy origin guessed set membership: %+v", orig)
	}

	// Existing rows and settings are not rewritten by the migration.
	var rawSettings string
	if err := st.DB().QueryRow(`SELECT value_json FROM settings WHERE key='settings'`).Scan(&rawSettings); err != nil {
		t.Fatal(err)
	}
	if rawSettings != settingsJSON {
		t.Fatalf("settings were rewritten:\n got %s\nwant %s", rawSettings, settingsJSON)
	}
	var itemReps sql.NullInt64
	if err := st.DB().QueryRow(`SELECT repetitions FROM vocabulary_items WHERE id='vit_a2'`).Scan(&itemReps); err != nil {
		t.Fatal(err)
	}
	if !itemReps.Valid || itemReps.Int64 != 4 {
		t.Fatalf("immutable import row overwritten: %+v", itemReps)
	}
	labels, err := st.SessionLabels(ctx, "ses_legacy_fixture")
	if err != nil || len(labels) != 2 || labels[0].Repetitions != 3 || labels[1].Repetitions != 5 {
		t.Fatalf("historical session_labels changed: %+v err=%v", labels, err)
	}
	st.Close()

	// Reopening is stable and does not duplicate backfilled sets.
	reopened, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	sets2, err := reopened.ListVocabularySets(ctx, true)
	if err != nil || len(sets2) != 2 {
		t.Fatalf("reopen changed backfilled sets: %d err=%v", len(sets2), err)
	}
}

func TestMigration10IgnoresInvalidMatchingLegacyConfig(t *testing.T) {
	settingsJSON := `{"targetRepetitions":2,"autoProvisional":true,"recordingProfile":{"width":1280,"height":720,"fps":30,"videoBitsPerSecond":2500000},"activeConfig":{"importId":"imp_aaaaaaaaaaaaaaaaaaaaaaaa","ordinals":[99],"perLabelReps":{"2":0}}}`
	dbPath := buildLegacyV9Database(t, settingsJSON)
	st, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	ctx := t.Context()
	first, err := st.GetVocabularySet(ctx, "vset_aaaaaaaaaaaaaaaaaaaaaaaa")
	if err != nil {
		t.Fatal(err)
	}
	// Invalid config must fall back to all rows/defaults, without overrides.
	if first.Set.SelectedSignCount != 3 || first.Set.TotalAttempts != 8 {
		// ordinal1 default2, ordinal2 row override4, ordinal3 row override2 = 8.
		t.Fatalf("invalid config affected seeded version: %+v", first.Set)
	}
	if len(first.Versions) != 1 || len(first.Versions[0].Selections) != 3 {
		t.Fatalf("invalid config did not fall back to all rows: %+v", first.Versions)
	}
	for _, sel := range first.Versions[0].Selections {
		if sel.RepetitionOverride != nil {
			t.Fatalf("invalid config leaked an override: %+v", sel)
		}
	}
	if first.Set.DefaultRepetitions != 2 {
		t.Fatalf("global default repetitions not seeded: %+v", first.Set)
	}
}
