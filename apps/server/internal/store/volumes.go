package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	"nslcollector/internal/ids"
	"nslcollector/internal/paths"
)

func (s *Store) GetSettings(ctx context.Context) (Settings, error) {
	out := DefaultSettings()
	var raw string
	err := s.db.QueryRowContext(ctx, `SELECT value_json FROM settings WHERE key='settings'`).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return out, nil
	}
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return DefaultSettings(), err
	}
	if out.RecordingProfile.Width <= 0 {
		out.RecordingProfile = DefaultSettings().RecordingProfile
	}
	return out, nil
}

func (s *Store) SaveSettings(ctx context.Context, in Settings) (Settings, error) {
	if in.TargetRepetitions <= 0 || in.TargetRepetitions > 20 {
		in.TargetRepetitions = 3
	}
	b, err := json.Marshal(in)
	if err != nil {
		return in, err
	}
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO settings(key, value_json, updated_at_ms) VALUES('settings', ?, ?)
		 ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at_ms=excluded.updated_at_ms`,
		string(b), NowMs())
	return in, err
}

// EnsureDefaultVolume registers the data directory as a local volume when empty.
func (s *Store) EnsureDefaultVolume(ctx context.Context, dataDir string) (Volume, error) {
	root := filepath.Join(dataDir, "volumes", "default")
	if err := os.MkdirAll(root, 0o755); err != nil {
		return Volume{}, err
	}
	var v Volume
	err := s.db.QueryRowContext(ctx, `SELECT id, label, root_path, mode, last_checked_ms, free_bytes FROM volumes ORDER BY created_at_ms LIMIT 1`).
		Scan(&v.ID, &v.Label, &v.RootPath, &v.Mode, &v.LastCheckedMs, &v.FreeBytes)
	if err == nil {
		applyCheck(&v)
		return v, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return Volume{}, err
	}
	free, low, writable := CheckVolume(root)
	now := NowMs()
	v = Volume{ID: ids.New("vol"), Label: "Local data", RootPath: root, Mode: "local", FreeBytes: free, LowSpace: low, Writable: writable, LastCheckedMs: now}
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO volumes(id, label, root_path, mode, created_at_ms, last_checked_ms, free_bytes) VALUES(?,?,?,?,?,?,?)`,
		v.ID, v.Label, v.RootPath, v.Mode, now, now, free)
	if err != nil {
		return Volume{}, err
	}
	return v, nil
}

func (s *Store) CreateVolume(ctx context.Context, label, rootPath, mode string) (Volume, error) {
	if mode != "local" && mode != "external" {
		return Volume{}, errors.New("mode must be local or external")
	}
	if abs, err := filepath.Abs(rootPath); err == nil {
		rootPath = abs
	}
	if err := os.MkdirAll(rootPath, 0o755); err != nil {
		return Volume{}, err
	}
	free, low, writable := CheckVolume(rootPath)
	if !writable {
		return Volume{}, errors.New("volume path is not writable")
	}
	now := NowMs()
	v := Volume{ID: ids.New("vol"), Label: label, RootPath: rootPath, Mode: mode, FreeBytes: free, LowSpace: low, Writable: writable, LastCheckedMs: now}
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO volumes(id, label, root_path, mode, created_at_ms, last_checked_ms, free_bytes) VALUES(?,?,?,?,?,?,?)`,
		v.ID, v.Label, v.RootPath, v.Mode, now, now, free)
	return v, err
}

func (s *Store) ListVolumes(ctx context.Context) ([]Volume, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, label, root_path, mode, last_checked_ms, free_bytes FROM volumes ORDER BY created_at_ms`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Volume
	for rows.Next() {
		var v Volume
		if err := rows.Scan(&v.ID, &v.Label, &v.RootPath, &v.Mode, &v.LastCheckedMs, &v.FreeBytes); err != nil {
			return nil, err
		}
		applyCheck(&v)
		out = append(out, v)
	}
	if out == nil {
		out = []Volume{}
	}
	return out, rows.Err()
}

func (s *Store) GetVolume(ctx context.Context, id string) (Volume, error) {
	var v Volume
	err := s.db.QueryRowContext(ctx, `SELECT id, label, root_path, mode, last_checked_ms, free_bytes FROM volumes WHERE id=?`, id).
		Scan(&v.ID, &v.Label, &v.RootPath, &v.Mode, &v.LastCheckedMs, &v.FreeBytes)
	if err != nil {
		return v, err
	}
	applyCheck(&v)
	return v, nil
}

func (s *Store) CheckVolumeByID(ctx context.Context, id string) (Volume, error) {
	v, err := s.GetVolume(ctx, id)
	if err != nil {
		return v, err
	}
	applyCheck(&v)
	v.LastCheckedMs = NowMs()
	_, _ = s.db.ExecContext(ctx, `UPDATE volumes SET last_checked_ms=?, free_bytes=? WHERE id=?`, v.LastCheckedMs, v.FreeBytes, v.ID)
	return v, nil
}

// VolumeRoot returns the validated absolute root for a volume id.
// DeleteVolumeRow removes a volume registration (used by failure-path tests to
// simulate a detached drive). Sessions referencing it surface the loss.
func (s *Store) DeleteVolumeRow(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM volumes WHERE id=?`, id)
	return err
}

func (s *Store) VolumeRoot(ctx context.Context, id string) (string, error) {
	v, err := s.GetVolume(ctx, id)
	if err != nil {
		return "", err
	}
	return v.RootPath, nil
}

func (_ Volume) Join(root, rel string) (string, error) { return paths.Join(root, rel) }

// JoinPaths exposes safe path joining to callers that already hold a volume root.
func (s *Store) JoinPaths(root, rel string) (string, error) { return paths.Join(root, rel) }

func applyCheck(v *Volume) {
	free, low, writable := CheckVolume(v.RootPath)
	v.FreeBytes, v.LowSpace, v.Writable = free, low, writable
}
