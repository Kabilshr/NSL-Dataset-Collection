package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"nslcollector/internal/ids"
)

func (s *Store) CreateExport(ctx context.Context, name, volumeID string, f ExportFilters) (Export, error) {
	if name == "" {
		return Export{}, errors.New("export name required")
	}
	if volumeID == "" {
		var id string
		if err := s.db.QueryRowContext(ctx, `SELECT id FROM volumes ORDER BY created_at_ms LIMIT 1`).Scan(&id); err != nil {
			return Export{}, err
		}
		volumeID = id
	}
	if _, err := s.GetVolume(ctx, volumeID); err != nil {
		return Export{}, err
	}
	raw, _ := json.Marshal(f)
	e := Export{ID: ids.New("exp"), Name: name, State: "queued", VolumeID: volumeID, Filters: f, CreatedAtMs: NowMs()}
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO exports(id, name, volume_id, relpath, filters_json, state, created_at_ms) VALUES(?,?,?,'',?,'queued',?)`,
		e.ID, e.Name, e.VolumeID, string(raw), e.CreatedAtMs)
	if err != nil {
		return e, err
	}
	s.Audit(ctx, "export.create", "export", e.ID, map[string]any{"name": name})
	_, err = s.EnqueueJob(ctx, "build_export", "export:"+e.ID, map[string]any{"exportId": e.ID})
	return e, err
}

func scanExport(sc interface{ Scan(...any) error }) (Export, error) {
	var e Export
	var filters string
	var completed sql.NullInt64
	err := sc.Scan(&e.ID, &e.Name, &e.State, &e.VolumeID, &e.RelPath, &filters, &e.SampleCount, &e.ExcludedCount, &e.ManifestSHA256, &e.LastError, &e.CreatedAtMs, &completed)
	if err != nil {
		return e, err
	}
	e.CompletedAtMs = toNullInt64(completed)
	_ = json.Unmarshal([]byte(filters), &e.Filters)
	return e, nil
}

const exportSelect = `SELECT id, name, state, volume_id, relpath, filters_json, sample_count, excluded_count, manifest_sha256, last_error, created_at_ms, completed_at_ms FROM exports`

func (s *Store) GetExport(ctx context.Context, id string) (Export, error) {
	return scanExport(s.db.QueryRowContext(ctx, exportSelect+` WHERE id=?`, id))
}

func (s *Store) ResetExportItems(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM export_items WHERE export_id=? AND EXISTS (
		SELECT 1 FROM exports WHERE id=? AND state<>'succeeded')`, id, id)
	return err
}

func (s *Store) ListExports(ctx context.Context) ([]Export, error) {
	rows, err := s.db.QueryContext(ctx, exportSelect+` ORDER BY created_at_ms DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Export{}
	for rows.Next() {
		e, err := scanExport(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Store) UpdateExport(ctx context.Context, id, state, relpath string, samples, excluded int, manifestSHA, lastErr string) error {
	var completed any
	if state == "succeeded" {
		completed = NowMs()
	}
	_, err := s.db.ExecContext(ctx,
		`UPDATE exports SET state=?, relpath=?, sample_count=?, excluded_count=?, manifest_sha256=?, last_error=?, completed_at_ms=? WHERE id=?`,
		state, relpath, samples, excluded, manifestSHA, lastErr, completed, id)
	return err
}

// PublishExport checks the annotation snapshot again under a write transaction.
// publishFiles must be a single rename on the destination volume.
func (s *Store) PublishExport(ctx context.Context, id, relpath, manifestSHA string, manifest Manifest, publishFiles func() error) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		for _, clip := range manifest.Clips {
			var version int
			var state string
			err := tx.QueryRowContext(ctx, `SELECT version,state FROM samples WHERE id=?`, clip.SampleID).Scan(&version, &state)
			if err != nil || version != clip.AnnotationVersion || state != "reviewed" {
				return fmt.Errorf("sample %s changed while exporting; create a fresh export", clip.SampleID)
			}
		}
		if err := publishFiles(); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `UPDATE exports SET state='succeeded', relpath=?, manifest_sha256=?,
			sample_count=?, excluded_count=?, last_error='', completed_at_ms=? WHERE id=?`,
			relpath, manifestSHA, len(manifest.Clips), len(manifest.Excluded), NowMs(), id)
		return err
	})
}

func (s *Store) Stats(ctx context.Context) (Stats, error) {
	var st Stats
	st.Sessions = map[string]int{}
	st.Samples = map[string]int{}
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM participants`).Scan(&st.Participants); err != nil {
		return st, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT state, COUNT(*) FROM sessions GROUP BY state`)
	if err != nil {
		return st, err
	}
	for rows.Next() {
		var k string
		var n int
		if err := rows.Scan(&k, &n); err != nil {
			rows.Close()
			return st, err
		}
		st.Sessions[k] = n
	}
	rows.Close()
	rows, err = s.db.QueryContext(ctx, `SELECT state, COUNT(*) FROM samples GROUP BY state`)
	if err != nil {
		return st, err
	}
	for rows.Next() {
		var k string
		var n int
		if err := rows.Scan(&k, &n); err != nil {
			rows.Close()
			return st, err
		}
		st.Samples[k] = n
	}
	rows.Close()
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM session_labels WHERE ordinal>0`).Scan(&st.Labels.Total); err != nil {
		return st, err
	}
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(DISTINCT session_id || ':' || label_ordinal) FROM samples WHERE state IN ('reviewed','exported') AND label_ordinal>0`).Scan(&st.Labels.WithReviewedRepetitions)
	st.Storage.UsedBytes, _ = s.StorageUsedBytes(ctx)
	var free sql.NullInt64
	_ = s.db.QueryRowContext(ctx, `SELECT free_bytes FROM volumes ORDER BY created_at_ms LIMIT 1`).Scan(&free)
	st.Storage.FreeBytes = free.Int64
	return st, nil
}
