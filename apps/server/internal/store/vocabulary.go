package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"nslcollector/internal/ids"
)

func (s *Store) SaveVocabularyImport(ctx context.Context, sourceName, sha, format string, rows []VocabularyRow) (VocabularyImport, error) {
	now := NowMs()
	imp := VocabularyImport{ID: ids.New("imp"), SourceName: sourceName, SHA256: sha, Format: format, RowCount: len(rows), CreatedAtMs: now}
	raw, _ := json.Marshal(rows)
	err := s.tx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO vocabulary_imports(id, source_name, sha256, format, row_count, snapshot_json, created_at_ms) VALUES(?,?,?,?,?,?,?)`,
			imp.ID, imp.SourceName, imp.SHA256, imp.Format, imp.RowCount, string(raw), now); err != nil {
			return err
		}
		for _, r := range rows {
			kind, reps := r.Kind, any(nil)
			if r.Repetitions > 0 {
				reps = r.Repetitions
			}
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO vocabulary_items(id, import_id, ordinal, sign_id, label_ne, label_en, kind, repetitions) VALUES(?,?,?,?,?,?,?,?)`,
				ids.New("vit"), imp.ID, r.Ordinal, r.SignID, r.LabelNe, r.LabelEn, kind, reps); err != nil {
				return err
			}
		}
		return nil
	})
	return imp, err
}

func (s *Store) ListVocabularyImports(ctx context.Context) ([]VocabularyImport, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, source_name, sha256, format, row_count, created_at_ms FROM vocabulary_imports ORDER BY created_at_ms DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []VocabularyImport{}
	for rows.Next() {
		var v VocabularyImport
		if err := rows.Scan(&v.ID, &v.SourceName, &v.SHA256, &v.Format, &v.RowCount, &v.CreatedAtMs); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func (s *Store) GetVocabularyImport(ctx context.Context, id string) (VocabularyImport, error) {
	var v VocabularyImport
	var raw string
	err := s.db.QueryRowContext(ctx,
		`SELECT id, source_name, sha256, format, row_count, created_at_ms, snapshot_json FROM vocabulary_imports WHERE id=?`, id).
		Scan(&v.ID, &v.SourceName, &v.SHA256, &v.Format, &v.RowCount, &v.CreatedAtMs, &raw)
	if err != nil {
		return v, err
	}
	if err := json.Unmarshal([]byte(raw), &v.Rows); err != nil {
		return v, err
	}
	return v, nil
}

// vocabularyRowsWith reads the immutable import snapshot through the given
// queryer so callers inside a transaction stay on the transaction connection.
func vocabularyRowsWith(ctx context.Context, q rowQueryer, importID string) ([]VocabularyRow, error) {
	var raw string
	if err := q.QueryRowContext(ctx, `SELECT snapshot_json FROM vocabulary_imports WHERE id=?`, importID).Scan(&raw); err != nil {
		return nil, err
	}
	var rows []VocabularyRow
	if err := json.Unmarshal([]byte(raw), &rows); err != nil {
		return nil, err
	}
	return rows, nil
}

func (s *Store) VocabularyRows(ctx context.Context, importID string) ([]VocabularyRow, error) {
	return vocabularyRowsWith(ctx, s.db, importID)
}

var ErrNotFound = errors.New("not found")
