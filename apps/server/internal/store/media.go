package store

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"

	"nslcollector/internal/ids"
)

type MediaAsset struct {
	ID           string
	SessionID    string
	SampleID     string
	Kind         string
	RelPath      string
	Bytes        int64
	SHA256       string
	DurationMs   *int64
	Format       string
	Model        string
	ModelVersion string
	// SampleVersion is the authoritative annotation version a derived sample
	// asset was rendered for. Legacy rows leave it NULL and are matched by their
	// historical -vN filename suffix.
	SampleVersion *int
	// AllocationID links a generated clip to its persistent name allocation.
	AllocationID string
}

const mediaAssetCols = `id, session_id, COALESCE(sample_id,''), kind, relpath, bytes, sha256, duration_ms,
	format, model, model_version, sample_version, COALESCE(clip_allocation_id,'')`

func scanMediaAsset(sc interface{ Scan(...any) error }) (MediaAsset, error) {
	var a MediaAsset
	var dur, version sql.NullInt64
	err := sc.Scan(&a.ID, &a.SessionID, &a.SampleID, &a.Kind, &a.RelPath, &a.Bytes, &a.SHA256,
		&dur, &a.Format, &a.Model, &a.ModelVersion, &version, &a.AllocationID)
	a.DurationMs = toNullInt64(dur)
	if version.Valid {
		v := int(version.Int64)
		a.SampleVersion = &v
	}
	return a, err
}

func (s *Store) InsertAsset(ctx context.Context, a MediaAsset) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO media_assets(id, session_id, sample_id, kind, relpath, bytes, sha256, duration_ms, format, model, model_version, sample_version, clip_allocation_id, created_at_ms)
		 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		ids.New("ast"), a.SessionID, nullOr(a.SampleID), a.Kind, a.RelPath, a.Bytes, a.SHA256,
		nullInt64(a.DurationMs), a.Format, a.Model, a.ModelVersion, nullInt(a.SampleVersion),
		nullOr(a.AllocationID), NowMs())
	return err
}

func nullOr(v string) any {
	if v == "" {
		return nil
	}
	return v
}

// Asset returns the newest asset of a kind for a session.
func (s *Store) Asset(ctx context.Context, sessionID, kind, sampleID string) (MediaAsset, error) {
	q := `SELECT ` + mediaAssetCols + ` FROM media_assets WHERE session_id=? AND kind=?`
	args := []any{sessionID, kind}
	if sampleID != "" {
		q += ` AND sample_id=?`
		args = append(args, sampleID)
	}
	q += ` ORDER BY created_at_ms DESC, rowid DESC LIMIT 1`
	return scanMediaAsset(s.db.QueryRowContext(ctx, q, args...))
}

func legacyAssetVersionSuffix(kind string, version int) string {
	switch kind {
	case "clip":
		return fmt.Sprintf("-v%d.mp4", version)
	case "landmarks":
		return fmt.Sprintf("-v%d.jsonl", version)
	default:
		return fmt.Sprintf("-v%d.", version)
	}
}

// CurrentSampleAsset returns the newest registered artifact of a sample kind
// that belongs to the requested annotation version. New rows use the explicit
// sample_version metadata; legacy rows (NULL version) are matched by their
// historical -vN suffix. Older-version rows stay registered and readable by id
// but can never satisfy a newer annotation version.
func (s *Store) CurrentSampleAsset(ctx context.Context, sessionID, sampleID, kind string, version int) (MediaAsset, error) {
	if version < 1 {
		return MediaAsset{}, sql.ErrNoRows
	}
	suffix := legacyAssetVersionSuffix(kind, version)
	pattern := "%" + suffix
	if strings.HasSuffix(suffix, ".") {
		pattern += "%"
	}
	q := `SELECT ` + mediaAssetCols + ` FROM media_assets
		WHERE session_id=? AND sample_id=? AND kind=?
		  AND (sample_version=? OR (sample_version IS NULL AND relpath LIKE ?))
		ORDER BY created_at_ms DESC, rowid DESC LIMIT 1`
	return scanMediaAsset(s.db.QueryRowContext(ctx, q, sessionID, sampleID, kind, version, pattern))
}

// SetAssetDuration stores probed duration for the newest asset of a kind.
func (s *Store) SetAssetDuration(ctx context.Context, sessionID, kind string, durationMs int64) error {
	_, err := s.db.ExecContext(ctx,
		`UPDATE media_assets SET duration_ms=? WHERE id=(SELECT id FROM media_assets WHERE session_id=? AND kind=? ORDER BY created_at_ms DESC, rowid DESC LIMIT 1)`,
		durationMs, sessionID, kind)
	return err
}

// DeleteAssets removes session-wide asset registrations of one kind. It is only
// for session-level artifacts (source, features). Sample-derived artifacts must
// use DeleteSampleAssets so other samples keep their registrations.
func (s *Store) DeleteAssets(ctx context.Context, sessionID, kind string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM media_assets WHERE session_id=? AND kind=?`, sessionID, kind)
	return err
}

// DeleteSampleAssets removes stale registrations for one sample only. Rows are
// metadata; files on disk are never deleted by this operation.
func (s *Store) DeleteSampleAssets(ctx context.Context, sampleID, kind string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM media_assets WHERE sample_id=? AND kind=?`, sampleID, kind)
	return err
}

// SessionsNeedingRecovery lists sessions left mid-flight.
func (s *Store) SessionsNeedingRecovery(ctx context.Context) ([]Session, error) {
	rows, err := s.db.QueryContext(ctx, sessionSelect+` WHERE s.state IN ('recording','paused','finalizing') ORDER BY s.created_at_ms`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Session{}
	for rows.Next() {
		v, err := scanSession(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func (s *Store) InsertExportItem(ctx context.Context, exportID, sampleID, relpath, sha string) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO export_items(export_id, sample_id, relpath, sha256) VALUES(?,?,?,?)
		 ON CONFLICT(export_id, sample_id) DO UPDATE SET relpath=excluded.relpath, sha256=excluded.sha256`,
		exportID, sampleID, relpath, sha)
	return err
}

// StorageUsedBytes sums recorded source sizes for the stats screen.
func (s *Store) StorageUsedBytes(ctx context.Context) (int64, error) {
	var n sql.NullInt64
	err := s.db.QueryRowContext(ctx, `SELECT SUM(bytes) FROM media_assets WHERE kind='source'`).Scan(&n)
	if err != nil {
		return 0, err
	}
	return n.Int64, nil
}

func nowPtr() *int64 {
	t := time.Now().UnixMilli()
	return &t
}
