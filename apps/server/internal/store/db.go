package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	_ "embed"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

//go:embed schema.sql
var schemaSQL string

type Store struct {
	db          *sql.DB
	mediaMu     sync.Mutex
	cancelMedia context.CancelFunc

	// previewKey authenticates stateless bulk-trim preview snapshots for this
	// process. A restart invalidates outstanding previews by design.
	previewKey []byte
}

func NowMs() int64 { return time.Now().UnixMilli() }

func Open(path string) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	dsn := "file:" + path + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_pragma=synchronous(FULL)&_txlock=immediate"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	db.SetMaxIdleConns(4)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, err
	}
	previewKey := make([]byte, 32)
	if _, err := rand.Read(previewKey); err != nil {
		db.Close()
		return nil, fmt.Errorf("generate preview key: %w", err)
	}
	s := &Store{db: db, previewKey: previewKey}
	if err := s.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error { return s.db.Close() }

// migrations are additive and ordered; never rewrite or drop existing columns.
var migrations = []struct {
	version int
	sql     string
}{
	{1, schemaSQL},
	{2, `
		ALTER TABLE participants ADD COLUMN name TEXT NOT NULL DEFAULT '';
		ALTER TABLE participants ADD COLUMN client_request_id TEXT NOT NULL DEFAULT '';
		ALTER TABLE sessions ADD COLUMN client_request_id TEXT NOT NULL DEFAULT '';
		CREATE UNIQUE INDEX IF NOT EXISTS idx_participants_client_request ON participants(client_request_id) WHERE client_request_id <> '';
		CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_client_request ON sessions(client_request_id) WHERE client_request_id <> '';
	`},
	{3, `
		ALTER TABLE samples ADD COLUMN auto_start_ms INTEGER;
		ALTER TABLE samples ADD COLUMN auto_end_ms INTEGER;
		ALTER TABLE samples ADD COLUMN attempt_start_ms INTEGER;
		ALTER TABLE samples ADD COLUMN attempt_end_ms INTEGER;
		ALTER TABLE samples ADD COLUMN processing_state TEXT NOT NULL DEFAULT '';
		ALTER TABLE samples ADD COLUMN corrected_label TEXT NOT NULL DEFAULT '';
		CREATE TABLE IF NOT EXISTS session_operations (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
			seq INTEGER NOT NULL,
			kind TEXT NOT NULL,
			payload_json TEXT NOT NULL DEFAULT '{}',
			undo_json TEXT NOT NULL DEFAULT '{}',
			redo_json TEXT NOT NULL DEFAULT '{}',
			undone INTEGER NOT NULL DEFAULT 0,
			created_at_ms INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_session_ops ON session_operations(session_id, seq);
		CREATE TABLE IF NOT EXISTS session_ops_cursor (
			session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
			position INTEGER NOT NULL DEFAULT 0
		);
	`}, {4, `
		INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, created_at_ms)
		SELECT 'svs_'||lower(hex(randomblob(8))), s.id, s.version, s.start_ms, s.end_ms, s.state, s.negative_class,
		       'reconciliation checkpoint (version counter repair)', 'reconciliation', 0
		FROM samples s
		WHERE s.start_ms IS NOT NULL
		  AND (SELECT COALESCE(MAX(version),0) FROM sample_versions sv WHERE sv.sample_id=s.id) < s.version;
	`}, {5, `
		ALTER TABLE samples ADD COLUMN edit_source TEXT NOT NULL DEFAULT 'automatic';
	`},
	{6, `
		UPDATE samples SET auto_start_ms = start_ms, auto_end_ms = end_ms
		WHERE label_ordinal > 0 AND start_ms IS NOT NULL AND end_ms IS NOT NULL
		  AND auto_start_ms IS NULL AND auto_end_ms IS NULL
		  AND edit_source = 'automatic';
	`},
	// Explorer asset lookups are sample-scoped and kind-filtered; this index
	// keeps the read-only inventory independent of session size.
	{7, `
		CREATE INDEX IF NOT EXISTS idx_media_assets_sample ON media_assets(sample_id, kind);
		CREATE INDEX IF NOT EXISTS idx_media_assets_kind ON media_assets(kind);
	`},
	// Version-aware inventory lookups also order by registration time to pick the
	// newest current-version artifact. Extending the sample/kind index with
	// created_at_ms removes the per-sample sort (and keeps correlated EXISTS
	// probes index-only for their predicates).
	{8, `
		CREATE INDEX IF NOT EXISTS idx_media_assets_sample_kind_created
			ON media_assets(sample_id, kind, created_at_ms);
	`},
	// Human-readable clip names are allocated per distinct sample under one
	// participant + canonical vocabulary identity, with a persistent integer
	// filename sequence that is never reclaimed. The allocation row also keeps
	// the original vocabulary id and both original labels as provenance.
	// Asset registration records the annotation version and allocation that
	// produced it; legacy rows keep NULL and are matched by their -vN suffix.
	{9, `
		CREATE TABLE IF NOT EXISTS clip_filename_allocations (
			id TEXT PRIMARY KEY,
			participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
			vocabulary_key TEXT NOT NULL,
			vocabulary_id TEXT NOT NULL DEFAULT '',
			sample_id TEXT NOT NULL REFERENCES samples(id) ON DELETE CASCADE,
			filename_sequence INTEGER NOT NULL,
			label_ne TEXT NOT NULL DEFAULT '',
			label_en TEXT NOT NULL DEFAULT '',
			display_label TEXT NOT NULL,
			token TEXT NOT NULL,
			token_folded TEXT NOT NULL UNIQUE,
			created_at_ms INTEGER NOT NULL,
			UNIQUE (participant_id, vocabulary_key, sample_id),
			UNIQUE (participant_id, vocabulary_key, filename_sequence)
		);
		CREATE INDEX IF NOT EXISTS idx_clip_filename_allocations_participant_vocab
			ON clip_filename_allocations(participant_id, vocabulary_key, filename_sequence);
		CREATE INDEX IF NOT EXISTS idx_clip_filename_allocations_sample
			ON clip_filename_allocations(sample_id);
		ALTER TABLE media_assets ADD COLUMN sample_version INTEGER;
		ALTER TABLE media_assets ADD COLUMN clip_allocation_id TEXT REFERENCES clip_filename_allocations(id);
		CREATE INDEX IF NOT EXISTS idx_media_assets_sample_version
			ON media_assets(sample_id, kind, sample_version, created_at_ms);
	`},
	// Multi-vocabulary library: immutable import provenance stays in
	// vocabulary_imports/items; sets and append-only versions/selections point
	// at exactly one source import. Explicit session origins are a separate
	// sidecar table; hidden sessions always live in session_labels. The Go seed
	// step backfills one deterministic set/version per pre-existing import
	// inside this same transaction without touching existing rows or settings.
	{10, `
		CREATE TABLE IF NOT EXISTS vocabulary_sets (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			created_at_ms INTEGER NOT NULL,
			updated_at_ms INTEGER NOT NULL,
			archived_at_ms INTEGER,
			current_version_id TEXT NOT NULL DEFAULT '',
			client_request_id TEXT NOT NULL DEFAULT ''
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_vocabulary_sets_client_request
			ON vocabulary_sets(client_request_id) WHERE client_request_id <> '';
		CREATE TABLE IF NOT EXISTS vocabulary_set_versions (
			id TEXT PRIMARY KEY,
			set_id TEXT NOT NULL REFERENCES vocabulary_sets(id),
			version_no INTEGER NOT NULL,
			source_import_id TEXT NOT NULL REFERENCES vocabulary_imports(id),
			default_repetitions INTEGER NOT NULL CHECK (default_repetitions BETWEEN 1 AND 20),
			created_at_ms INTEGER NOT NULL,
			client_request_id TEXT NOT NULL DEFAULT '',
			UNIQUE (set_id, version_no)
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_vocabulary_set_versions_client_request
			ON vocabulary_set_versions(set_id, client_request_id) WHERE client_request_id <> '';
		CREATE INDEX IF NOT EXISTS idx_vocabulary_set_versions_set
			ON vocabulary_set_versions(set_id, version_no);
		CREATE TABLE IF NOT EXISTS vocabulary_set_selections (
			id TEXT PRIMARY KEY,
			version_id TEXT NOT NULL REFERENCES vocabulary_set_versions(id),
			ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
			repetition_override INTEGER CHECK (repetition_override IS NULL OR repetition_override BETWEEN 1 AND 20),
			UNIQUE (version_id, ordinal)
		);
		CREATE INDEX IF NOT EXISTS idx_vocabulary_set_selections_version
			ON vocabulary_set_selections(version_id, ordinal);
		CREATE TABLE IF NOT EXISTS session_vocabulary_origins (
			session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
			vocabulary_set_id TEXT NOT NULL REFERENCES vocabulary_sets(id),
			vocabulary_set_version_id TEXT NOT NULL REFERENCES vocabulary_set_versions(id),
			created_at_ms INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_session_vocabulary_origins_set
			ON session_vocabulary_origins(vocabulary_set_id);
		CREATE INDEX IF NOT EXISTS idx_session_vocabulary_origins_version
			ON session_vocabulary_origins(vocabulary_set_version_id);
	`},
}

// migrationFuncs holds transactional post-DDL seed steps keyed by migration
// version. Each runs inside the same transaction as its migration SQL.
var migrationFuncs = map[int]func(*sql.Tx) error{
	10: seedLegacyVocabularySets,
}

func (s *Store) migrate() error {
	if _, err := s.db.Exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at_ms INTEGER NOT NULL)`); err != nil {
		return err
	}
	var current int
	if err := s.db.QueryRow(`SELECT COALESCE(MAX(version),0) FROM schema_migrations`).Scan(&current); err != nil {
		return err
	}
	for _, m := range migrations {
		if m.version <= current {
			continue
		}
		if err := s.applyMigration(m.version, m.sql); err != nil {
			return fmt.Errorf("migration %d: %w", m.version, err)
		}
	}
	return nil
}

// applyMigration executes one additive migration and its schema_migrations
// marker in a single SQLite transaction, so a failure can never leave a
// partially applied schema or an unrecorded version behind.
func (s *Store) applyMigration(version int, statement string) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	if _, err := tx.Exec(statement); err != nil {
		tx.Rollback()
		return err
	}
	if fn := migrationFuncs[version]; fn != nil {
		if err := fn(tx); err != nil {
			tx.Rollback()
			return err
		}
	}
	if _, err := tx.Exec(`INSERT INTO schema_migrations(version, applied_at_ms) VALUES(?, ?)`, version, NowMs()); err != nil {
		tx.Rollback()
		return err
	}
	return tx.Commit()
}

func (s *Store) tx(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		tx.Rollback()
		return err
	}
	return tx.Commit()
}

// DB exposes the underlying handle for tests and maintenance tooling.
func (s *Store) DB() *sql.DB { return s.db }

// Ping is used by health checks.
func (s *Store) Ping(ctx context.Context) error { return s.db.PingContext(ctx) }

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func intBool(i int64) bool { return i != 0 }

func nullInt64(v *int64) any {
	if v == nil {
		return nil
	}
	return *v
}

func nullFloat64(v *float64) any {
	if v == nil {
		return nil
	}
	return *v
}

func nullInt(v *int) any {
	if v == nil {
		return nil
	}
	return *v
}

func toNullInt64(v sql.NullInt64) *int64 {
	if !v.Valid {
		return nil
	}
	x := v.Int64
	return &x
}

func toNullFloat(v sql.NullFloat64) *float64 {
	if !v.Valid {
		return nil
	}
	x := v.Float64
	return &x
}

func (s *Store) Audit(ctx context.Context, action, entity, entityID string, detail any) {
	raw := "{}"
	if detail != nil {
		if b, err := json.Marshal(detail); err == nil {
			raw = string(b)
		}
	}
	_, _ = s.db.ExecContext(ctx,
		`INSERT INTO audit_log(id, at_ms, actor, action, entity, entity_id, detail_json) VALUES(?,?,?,?,?,?,?)`,
		"aud_"+fmt.Sprint(NowMs())+fmt.Sprint(len(raw)), NowMs(), "local", action, entity, entityID, raw)
}
