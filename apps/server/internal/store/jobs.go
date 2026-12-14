package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"nslcollector/internal/ids"
)

var ErrNoJob = errors.New("no queued job")

// EnqueueJob inserts a job unless one with the same unique key already exists.
func (s *Store) EnqueueJob(ctx context.Context, kind, uniqueKey string, payload any) (Job, error) {
	raw := "{}"
	if payload != nil {
		if b, err := json.Marshal(payload); err == nil {
			raw = string(b)
		}
	}
	now := NowMs()
	j := Job{ID: ids.New("job"), Kind: kind, PayloadJSON: raw, UniqueKey: uniqueKey, State: "queued", MaxAttempts: 3, RunAfterMs: now, CreatedAtMs: now, UpdatedAtMs: now}
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO jobs(id, kind, payload_json, unique_key, state, attempts, max_attempts, run_after_ms, created_at_ms, updated_at_ms)
		 VALUES(?,?,?,?,'queued',0,3,?,?,?)
		 ON CONFLICT(unique_key) DO UPDATE SET state='queued', attempts=0, run_after_ms=excluded.run_after_ms,
		   last_error='', lease_owner='', lease_expires_at_ms=0, updated_at_ms=excluded.updated_at_ms
		 WHERE jobs.state IN ('failed','cancelled')`,
		j.ID, j.Kind, j.PayloadJSON, j.UniqueKey, j.RunAfterMs, j.CreatedAtMs, j.UpdatedAtMs)
	if err != nil {
		return j, err
	}
	// Return the authoritative row (existing or new).
	return s.jobByKey(ctx, uniqueKey)
}

func (s *Store) jobByKey(ctx context.Context, key string) (Job, error) {
	return scanJob(s.db.QueryRowContext(ctx, jobSelect+` WHERE unique_key=?`, key))
}

// RequeueProcessingJob is EnqueueJob for the explicit clip/landmark processing
// path. A previous run that already succeeded is re-armed so an explicit
// reprocess can regenerate a lost or missing derived asset; queued and running
// jobs are never interrupted.
func (s *Store) RequeueProcessingJob(ctx context.Context, kind, uniqueKey string, payload any) (Job, error) {
	j, err := s.EnqueueJob(ctx, kind, uniqueKey, payload)
	if err != nil {
		return j, err
	}
	if j.State != "succeeded" {
		return j, nil
	}
	if _, err := s.db.ExecContext(ctx,
		`UPDATE jobs SET state='queued', attempts=0, run_after_ms=?, last_error='', lease_owner='', lease_expires_at_ms=0, updated_at_ms=?
		 WHERE id=? AND state='succeeded'`, NowMs(), NowMs(), j.ID); err != nil {
		return j, err
	}
	return s.GetJob(ctx, j.ID)
}

// SampleVersionKey identifies one annotation version of one sample. Processing
// jobs are version-keyed, so in-flight detection must be too: a stale job for
// an older version must not mask the current version.
type SampleVersionKey struct {
	SampleID string
	Version  int
}

// ActiveProcessingSampleIDs reports, per derived artifact, which sample
// versions currently have a queued or running job. It lets the processing
// handlers distinguish a genuinely in-flight artifact from a processing state
// left behind by an exhausted retry or an interrupted run, keeps clip and
// landmark readiness independent, and ignores work for superseded versions.
func (s *Store) ActiveProcessingSampleIDs(ctx context.Context) (clips, landmarks map[SampleVersionKey]bool, err error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT kind, payload_json FROM jobs WHERE state IN ('queued','running') AND kind IN ('export_sample_clip','extract_sample_landmarks')`)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	clips, landmarks = map[SampleVersionKey]bool{}, map[SampleVersionKey]bool{}
	for rows.Next() {
		var kind, raw string
		if err := rows.Scan(&kind, &raw); err != nil {
			return nil, nil, err
		}
		var p struct {
			SampleID string `json:"sampleId"`
			Version  int    `json:"version"`
		}
		if json.Unmarshal([]byte(raw), &p) != nil || p.SampleID == "" {
			continue
		}
		key := SampleVersionKey{SampleID: p.SampleID, Version: p.Version}
		if kind == "extract_sample_landmarks" {
			landmarks[key] = true
		} else {
			clips[key] = true
		}
	}
	return clips, landmarks, rows.Err()
}

const jobSelect = `SELECT id, kind, payload_json, unique_key, state, attempts, max_attempts, run_after_ms, last_error, created_at_ms, updated_at_ms FROM jobs`

func scanJob(sc interface{ Scan(...any) error }) (Job, error) {
	var j Job
	err := sc.Scan(&j.ID, &j.Kind, &j.PayloadJSON, &j.UniqueKey, &j.State, &j.Attempts, &j.MaxAttempts, &j.RunAfterMs, &j.LastError, &j.CreatedAtMs, &j.UpdatedAtMs)
	return j, err
}

func (s *Store) GetJob(ctx context.Context, id string) (Job, error) {
	return scanJob(s.db.QueryRowContext(ctx, jobSelect+` WHERE id=?`, id))
}

func (s *Store) ListJobs(ctx context.Context, status string, limit int) ([]Job, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	q := jobSelect
	args := []any{}
	if status != "" {
		q += ` WHERE state=?`
		args = append(args, status)
	}
	q += ` ORDER BY created_at_ms DESC LIMIT ?`
	args = append(args, limit)
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Job{}
	for rows.Next() {
		j, err := scanJob(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	return out, rows.Err()
}

// ClaimJob leases the oldest due job for this worker.
func (s *Store) ClaimJob(ctx context.Context, worker string) (Job, error) {
	var claimed Job
	err := s.tx(ctx, func(tx *sql.Tx) error {
		now := NowMs()
		row := tx.QueryRowContext(ctx,
			`SELECT id, kind, payload_json, unique_key, state, attempts, max_attempts, run_after_ms, last_error, created_at_ms, updated_at_ms
			 FROM jobs WHERE state='queued' AND run_after_ms<=? ORDER BY created_at_ms LIMIT 1`, now)
		j, err := scanJob(row)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return ErrNoJob
			}
			return err
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE jobs SET state='running', attempts=attempts+1, lease_owner=?, lease_expires_at_ms=?, updated_at_ms=? WHERE id=?`,
			worker, now+120000, now, j.ID); err != nil {
			return err
		}
		j.State = "running"
		j.Attempts++
		j.UpdatedAtMs = now
		claimed = j
		return nil
	})
	return claimed, err
}

func (s *Store) CompleteJob(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE jobs SET state='succeeded', last_error='', lease_owner='', updated_at_ms=? WHERE id=?`, NowMs(), id)
	return err
}

func (s *Store) DeferJob(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE jobs SET state='queued', attempts=MAX(0, attempts-1),
		run_after_ms=?, lease_owner='', lease_expires_at_ms=0, updated_at_ms=? WHERE id=? AND state='running'`,
		NowMs()+1000, NowMs(), id)
	return err
}

func (s *Store) FailJob(ctx context.Context, id string, cause error, retryable bool) error {
	j, err := s.GetJob(ctx, id)
	if err != nil {
		return err
	}
	msg := ""
	if cause != nil {
		msg = cause.Error()
	}
	now := NowMs()
	if !retryable || j.Attempts >= j.MaxAttempts {
		_, err = s.db.ExecContext(ctx, `UPDATE jobs SET state='failed', last_error=?, lease_owner='', updated_at_ms=? WHERE id=?`, msg, now, id)
		return err
	}
	backoff := int64(2000) << j.Attempts
	_, err = s.db.ExecContext(ctx,
		`UPDATE jobs SET state='queued', last_error=?, run_after_ms=?, lease_owner='', updated_at_ms=? WHERE id=?`,
		msg, now+backoff, now, id)
	return err
}

func (s *Store) RetryJob(ctx context.Context, id string) (Job, error) {
	res, err := s.db.ExecContext(ctx,
		`UPDATE jobs SET state='queued', attempts=0, run_after_ms=?, last_error='', lease_owner='', updated_at_ms=? WHERE id=? AND state IN ('failed','cancelled')`,
		NowMs(), NowMs(), id)
	if err != nil {
		return Job{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Job{}, ErrStateInvalid
	}
	return s.GetJob(ctx, id)
}

// ResetStaleJobs requeues jobs whose worker died mid-run.
func (s *Store) ResetStaleJobs(ctx context.Context) (int64, error) {
	res, err := s.db.ExecContext(ctx,
		`UPDATE jobs SET state='queued', run_after_ms=? WHERE state='running' AND lease_expires_at_ms < ?`,
		NowMs(), NowMs())
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// RecoverAbandonedJobs requires the caller to exclusively own the runner for
// this database. A hard stop releases ownership, regardless of lease expiry.
func (s *Store) RecoverAbandonedJobs(ctx context.Context) (int64, error) {
	res, err := s.db.ExecContext(ctx, `UPDATE jobs SET state='queued', lease_owner='',
		lease_expires_at_ms=0, run_after_ms=?, updated_at_ms=? WHERE state='running'`, NowMs(), NowMs())
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}
