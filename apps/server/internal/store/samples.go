package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"nslcollector/internal/ids"
)

var ErrVersionConflict = errors.New("sample version conflict")

func (s *Store) sampleColumns() string {
	return `sm.id, sm.session_id, sm.label_ordinal, COALESCE(sl.sign_id,''), COALESCE(sl.label_ne,''),
		sm.repetition_index, sm.state, sm.start_ms, sm.end_ms, sm.start_source, sm.end_source,
		sm.confidence, sm.uncertainty_ms, sm.negative_class, sm.version, sm.created_at_ms, sm.updated_at_ms`
}

func scanSample(sc interface{ Scan(...any) error }) (Sample, error) {
	var v Sample
	var start, end, unc sql.NullInt64
	var conf sql.NullFloat64
	err := sc.Scan(&v.ID, &v.SessionID, &v.LabelOrdinal, &v.SignID, &v.LabelNe, &v.RepetitionIndex, &v.State,
		&start, &end, &v.StartSource, &v.EndSource, &conf, &unc, &v.NegativeClass, &v.Version, &v.CreatedAtMs, &v.UpdatedAtMs)
	if err != nil {
		return v, err
	}
	v.StartMs, v.EndMs, v.UncertaintyMs = toNullInt64(start), toNullInt64(end), toNullInt64(unc)
	v.Confidence = toNullFloat(conf)
	return v, nil
}

func (s *Store) ListSamples(ctx context.Context, sessionID, state, negative string, limit, offset int) ([]Sample, int, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	where := []string{"1=1"}
	args := []any{}
	if sessionID != "" {
		where = append(where, "sm.session_id=?")
		args = append(args, sessionID)
	}
	if state != "" {
		where = append(where, "sm.state=?")
		args = append(args, state)
	}
	if negative != "" {
		where = append(where, "sm.negative_class=?")
		args = append(args, negative)
	}
	clause := strings.Join(where, " AND ")
	var total int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM samples sm WHERE `+clause, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	q := `SELECT ` + s.sampleColumns() + ` FROM samples sm
		LEFT JOIN session_labels sl ON sl.session_id=sm.session_id AND sl.ordinal=sm.label_ordinal
		WHERE ` + clause + ` ORDER BY sm.created_at_ms, sm.label_ordinal, sm.repetition_index LIMIT ? OFFSET ?`
	rows, err := s.db.QueryContext(ctx, q, append(args, limit, offset)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []Sample{}
	for rows.Next() {
		v, err := scanSample(rows)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, v)
	}
	return out, total, rows.Err()
}

func (s *Store) GetSample(ctx context.Context, id string) (SampleDetail, error) {
	q := `SELECT ` + s.sampleColumns() + ` FROM samples sm
		LEFT JOIN session_labels sl ON sl.session_id=sm.session_id AND sl.ordinal=sm.label_ordinal WHERE sm.id=?`
	d := SampleDetail{Versions: []SampleVersion{}}
	sm, err := scanSample(s.db.QueryRowContext(ctx, q, id))
	if err != nil {
		return d, err
	}
	d.Sample = sm
	var anchorEvent, algorithm string
	_ = s.db.QueryRowContext(ctx, `SELECT anchor_event_id, algorithm_version FROM samples WHERE id=?`, id).Scan(&anchorEvent, &algorithm)
	if anchorEvent != "" || algorithm != "" {
		d.Provenance = map[string]any{"anchorEventId": anchorEvent, "algorithmVersion": algorithm}
	}
	var rel, model, modelVersion string
	if err := s.db.QueryRowContext(ctx,
		`SELECT relpath, model, model_version FROM media_assets WHERE session_id=? AND kind='features' ORDER BY created_at_ms DESC LIMIT 1`,
		sm.SessionID).Scan(&rel, &model, &modelVersion); err == nil {
		d.FeaturesPath, d.Model, d.FeaturesVersion = rel, model, modelVersion
	}
	var clip string
	if err := s.db.QueryRowContext(ctx,
		`SELECT relpath FROM media_assets WHERE sample_id=? AND kind='clip' ORDER BY created_at_ms DESC LIMIT 1`, id).Scan(&clip); err == nil {
		d.ClipPath = clip
	}
	d.Versions, _ = s.SampleVersions(ctx, id)
	return d, nil
}

func (s *Store) SampleVersions(ctx context.Context, sampleID string) ([]SampleVersion, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT sample_id, version, start_ms, end_ms, state, negative_class, note, source, confidence, created_at_ms
		 FROM sample_versions WHERE sample_id=? ORDER BY version DESC`, sampleID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SampleVersion{}
	for rows.Next() {
		var v SampleVersion
		var start, end sql.NullInt64
		var conf sql.NullFloat64
		if err := rows.Scan(&v.SampleID, &v.Version, &start, &end, &v.State, &v.NegativeClass, &v.Note, &v.Source, &conf, &v.CreatedAtMs); err != nil {
			return nil, err
		}
		v.StartMs, v.EndMs = toNullInt64(start), toNullInt64(end)
		v.Confidence = toNullFloat(conf)
		out = append(out, v)
	}
	return out, rows.Err()
}

var manualStates = map[string]bool{"proposed": true, "reviewed": true, "invalid": true, "skipped": true}

func (s *Store) UpdateSample(ctx context.Context, id string, in SampleUpdate) (SampleDetail, error) {
	if in.State != nil && !manualStates[*in.State] {
		return SampleDetail{}, fmt.Errorf("state %q cannot be set manually", *in.State)
	}
	err := s.tx(ctx, func(tx *sql.Tx) error {
		var cur Sample
		var start, end, unc sql.NullInt64
		var conf sql.NullFloat64
		err := tx.QueryRowContext(ctx,
			`SELECT id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms, start_source, end_source, confidence, uncertainty_ms, negative_class, version FROM samples WHERE id=?`, id).
			Scan(&cur.ID, &cur.SessionID, &cur.LabelOrdinal, &cur.RepetitionIndex, &cur.State, &start, &end, &cur.StartSource, &cur.EndSource, &conf, &unc, &cur.NegativeClass, &cur.Version)
		if err != nil {
			return err
		}
		if in.ExpectedVersion != cur.Version {
			return ErrVersionConflict
		}
		newStart, newEnd := toNullInt64(start), toNullInt64(end)
		if in.StartMs != nil {
			newStart = in.StartMs
		}
		if in.EndMs != nil {
			newEnd = in.EndMs
		}
		if in.State != nil {
			cur.State = *in.State
		}
		if in.NegativeClass != nil {
			cur.NegativeClass = *in.NegativeClass
		}
		note := ""
		if in.Note != nil {
			note = *in.Note
		}
		if (newStart == nil) != (newEnd == nil) {
			return errors.New("startMs and endMs must be set together")
		}
		if newStart != nil && *newEnd <= *newStart {
			return errors.New("endMs must be greater than startMs")
		}
		startSource, endSource := cur.StartSource, cur.EndSource
		if in.StartMs != nil {
			startSource = "manual"
		}
		if in.EndMs != nil {
			endSource = "manual"
		}
		now := NowMs()
		ver := cur.Version + 1
		if in.StartMs != nil || in.EndMs != nil {
			// Boundary changed: the cached review clip is stale.
			_, _ = tx.ExecContext(ctx, `DELETE FROM media_assets WHERE sample_id=? AND kind='clip'`, id)
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE samples SET state=?, start_ms=?, end_ms=?, start_source=?, end_source=?, negative_class=?, version=?, updated_at_ms=? WHERE id=?`,
			cur.State, nullInt64(newStart), nullInt64(newEnd), startSource, endSource, cur.NegativeClass, ver, now, id); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx,
			`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, confidence, created_at_ms)
			 VALUES(?,?,?,?,?,?,?,?,'manual',?,?)`,
			ids.New("svs"), id, ver, nullInt64(newStart), nullInt64(newEnd), cur.State, cur.NegativeClass, note, nullFloat64(toNullFloat(conf)), now)
		return err
	})
	if err != nil {
		return SampleDetail{}, err
	}
	s.Audit(ctx, "sample.update", "sample", id, map[string]any{"version": in.ExpectedVersion + 1})
	return s.GetSample(ctx, id)
}

// PendingSamples returns samples awaiting boundary proposals for one session.
func (s *Store) PendingSamples(ctx context.Context, sessionID string) ([]Sample, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT `+s.sampleColumns()+` FROM samples sm
		 LEFT JOIN session_labels sl ON sl.session_id=sm.session_id AND sl.ordinal=sm.label_ordinal
		 WHERE sm.session_id=? AND sm.state='pending' ORDER BY sm.label_ordinal, sm.repetition_index`, sessionID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Sample{}
	for rows.Next() {
		v, err := scanSample(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// ApplyProposal writes an automatic boundary proposal (never auto-approves).
func (s *Store) ApplyProposal(ctx context.Context, id string, start, end int64, conf float64, uncertaintyMs int64, negativeClass, algorithm string) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		var curState string
		var version int
		if err := tx.QueryRowContext(ctx, `SELECT state, version FROM samples WHERE id=?`, id).Scan(&curState, &version); err != nil {
			return err
		}
		if curState != "pending" && curState != "provisional" {
			return nil
		}
		ver := version + 1
		now := NowMs()
		if _, err := tx.ExecContext(ctx,
			`UPDATE samples SET state='proposed', start_ms=?, end_ms=?, start_source='proposal', end_source='proposal',
			 confidence=?, uncertainty_ms=?, negative_class=?, algorithm_version=?, version=?, updated_at_ms=? WHERE id=?`,
			start, end, conf, uncertaintyMs, negativeClass, algorithm, ver, now, id); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx,
			`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, confidence, created_at_ms)
			 VALUES(?,?,?,?,?,'proposed',?,'automatic proposal; review required','proposal',?,?)`,
			ids.New("svs"), id, ver, start, end, negativeClass, conf, now)
		return err
	})
}

// CreateNegativeCandidate adds a reviewable negative sample (labelOrdinal 0).
func (s *Store) CreateNegativeCandidate(ctx context.Context, sessionID string, start, end int64, class string, conf float64, uncertainty int64, algorithm string) (string, error) {
	var id string
	err := s.tx(ctx, func(tx *sql.Tx) error {
		var idx int
		if err := tx.QueryRowContext(ctx,
			`SELECT COALESCE(MAX(repetition_index),0)+1 FROM samples WHERE session_id=? AND label_ordinal=0`, sessionID).Scan(&idx); err != nil {
			return err
		}
		id = ids.New("smp")
		now := NowMs()
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms, start_source, end_source,
			 confidence, uncertainty_ms, negative_class, algorithm_version, version, created_at_ms, updated_at_ms)
			 VALUES(?,?,0,?,'proposed',?,?,'proposal','proposal',?,?,?,?,1,?,?)`,
			id, sessionID, idx, start, end, conf, uncertainty, class, algorithm, now, now); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx,
			`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, confidence, created_at_ms)
			 VALUES(?,?,1,?,?,'proposed',?,'negative candidate; review required','proposal',?,?)`,
			ids.New("svs"), id, start, end, class, conf, now)
		return err
	})
	return id, err
}

// CountNegativeCandidates reports how many automatic negatives exist for a session.
func (s *Store) CountNegativeCandidates(ctx context.Context, sessionID, algorithm string, out *int) error {
	return s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM samples WHERE session_id=? AND label_ordinal=0 AND algorithm_version=?`,
		sessionID, algorithm).Scan(out)
}

type ExportRow struct {
	Sample
	ParticipantID   string
	ParticipantCode string
	LabelEn         string
	SourceRelPath   string
}

// ExportCandidates applies state and consent filters, returning eligible samples
// plus exclusion reasons for the manifest.
func (s *Store) ExportCandidates(ctx context.Context, f ExportFilters) ([]ExportRow, []struct{ SampleID, Reason string }, error) {
	states := f.IncludeStates
	if len(states) == 0 {
		states = []string{"reviewed"}
	}
	args := []any{}
	ph := make([]string, len(states))
	for i, st := range states {
		ph[i] = "?"
		args = append(args, st)
	}
	q := `SELECT ` + s.sampleColumns() + `, s.participant_id, p.code, COALESCE(sl.label_en,''), COALESCE(ma.relpath,'')
		FROM samples sm
		JOIN sessions s ON s.id = sm.session_id
		JOIN participants p ON p.id = s.participant_id
		LEFT JOIN session_labels sl ON sl.session_id=sm.session_id AND sl.ordinal=sm.label_ordinal
		LEFT JOIN media_assets ma ON ma.session_id=s.id AND ma.kind='source'
		WHERE sm.state IN (` + strings.Join(ph, ",") + `)`
	if len(f.SessionIDs) > 0 {
		q += ` AND sm.session_id IN (` + placeholders(len(f.SessionIDs)) + `)`
		for _, v := range f.SessionIDs {
			args = append(args, v)
		}
	}
	if len(f.ParticipantIDs) > 0 {
		q += ` AND s.participant_id IN (` + placeholders(len(f.ParticipantIDs)) + `)`
		for _, v := range f.ParticipantIDs {
			args = append(args, v)
		}
	}
	q += ` ORDER BY p.code, sm.label_ordinal, sm.repetition_index`
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	out := []ExportRow{}
	for rows.Next() {
		var v ExportRow
		var start, end, unc sql.NullInt64
		var conf sql.NullFloat64
		if err := rows.Scan(&v.ID, &v.SessionID, &v.LabelOrdinal, &v.SignID, &v.LabelNe, &v.RepetitionIndex, &v.State,
			&start, &end, &v.StartSource, &v.EndSource, &conf, &unc, &v.NegativeClass, &v.Version, &v.CreatedAtMs, &v.UpdatedAtMs,
			&v.ParticipantID, &v.ParticipantCode, &v.LabelEn, &v.SourceRelPath); err != nil {
			return nil, nil, err
		}
		v.StartMs, v.EndMs, v.UncertaintyMs = toNullInt64(start), toNullInt64(end), toNullInt64(unc)
		v.Confidence = toNullFloat(conf)
		out = append(out, v)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	// Consent filter, evaluated explicitly so exclusions carry reasons.
	trainReq, retReq := true, true
	if f.RequireTrainingConsent != nil {
		trainReq = *f.RequireTrainingConsent
	}
	if f.RequireRetentionConsent != nil {
		retReq = *f.RequireRetentionConsent
	}
	kept := out[:0]
	excluded := []struct{ SampleID, Reason string }{}
	for _, row := range out {
		c, err := s.ActiveConsent(ctx, row.ParticipantID)
		if trainReq && (err != nil || !c.ScopeTraining) {
			excluded = append(excluded, struct{ SampleID, Reason string }{row.ID, "no active training consent"})
			continue
		}
		if retReq && (err != nil || !c.ScopeRetention) {
			excluded = append(excluded, struct{ SampleID, Reason string }{row.ID, "no active retention consent"})
			continue
		}
		if row.StartMs == nil || row.EndMs == nil {
			excluded = append(excluded, struct{ SampleID, Reason string }{row.ID, "missing boundary"})
			continue
		}
		if f.FromMs != nil && *row.EndMs < *f.FromMs {
			continue
		}
		if f.ToMs != nil && *row.StartMs > *f.ToMs {
			continue
		}
		kept = append(kept, row)
	}
	return kept, excluded, nil
}

func placeholders(n int) string {
	parts := make([]string, n)
	for i := range parts {
		parts[i] = "?"
	}
	return strings.Join(parts, ",")
}

// RepairBoundaries recomputes intervals from the timeline: each accepted
// repetition ends at its Next anchor and starts at the previous event boundary.
// It is idempotent and never touches the source recording.
func (s *Store) RepairBoundaries(ctx context.Context, sessionID string) (int, error) {
	// Legacy negative candidates without a positive label are review-only and
	// must not silently become training data.
	_, _ = s.db.ExecContext(ctx,
		`UPDATE samples SET state='invalid', note='legacy negative candidate without timeline anchor'
		 WHERE session_id=? AND label_ordinal=0 AND anchor_event_id='' AND state NOT IN ('invalid','skipped')`, sessionID)
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, anchor_event_id FROM samples WHERE session_id=? AND label_ordinal>0 AND anchor_event_id<>''`, sessionID)
	if err != nil {
		return 0, err
	}
	type pair struct{ id, anchor string }
	var pairs []pair
	for rows.Next() {
		var p pair
		if err := rows.Scan(&p.id, &p.anchor); err != nil {
			rows.Close()
			return 0, err
		}
		pairs = append(pairs, p)
	}
	rows.Close()
	var sourceMs int64
	_ = s.db.QueryRowContext(ctx,
		`SELECT duration_ms FROM media_assets WHERE session_id=? AND kind='source' ORDER BY created_at_ms DESC LIMIT 1`,
		sessionID).Scan(&sourceMs)
	repaired := 0
	exclude := func(sampleID, reason string) {
		_, _ = s.db.ExecContext(ctx,
			`UPDATE samples SET state='invalid', note=?, version=version+1, updated_at_ms=? WHERE id=?`,
			reason, NowMs(), sampleID)
		_, _ = s.db.ExecContext(ctx, `DELETE FROM media_assets WHERE sample_id=? AND kind='clip'`, sampleID)
		repaired++
	}
	for _, p := range pairs {
		var anchorMs, prevMs int64
		if err := s.db.QueryRowContext(ctx,
			`SELECT COALESCE(client_media_ms,0) FROM events WHERE id=?`, p.anchor).Scan(&anchorMs); err != nil || anchorMs <= 0 {
			exclude(p.id, "legacy record without a trustworthy timeline anchor")
			continue
		}
		_ = s.db.QueryRowContext(ctx,
			`SELECT COALESCE(MAX(client_media_ms),0) FROM events
			 WHERE session_id=? AND client_media_ms IS NOT NULL AND client_media_ms < ?
			   AND type IN ('next','repetition_done','error','label_dismissed')`,
			sessionID, anchorMs).Scan(&prevMs)
		if sourceMs > 0 && prevMs > sourceMs {
			exclude(p.id, "timeline continues past the captured media; footage does not exist for this repetition")
			continue
		}
		if sourceMs > 0 && anchorMs > sourceMs {
			anchorMs = sourceMs
		}
		if prevMs >= anchorMs || anchorMs-prevMs < 200 {
			exclude(p.id, "timeline interval is empty or inverted")
			continue
		}
		res, err := s.db.ExecContext(ctx,
			`UPDATE samples SET start_ms=?, end_ms=?, start_source='event_anchor', end_source='event_anchor',
			 state=CASE WHEN state='pending' THEN 'proposed' ELSE 'proposed' END, version=version+1, updated_at_ms=?
			 WHERE id=?`,
			prevMs, anchorMs, NowMs(), p.id)
		if err != nil {
			return repaired, err
		}
		if n, _ := res.RowsAffected(); n > 0 {
			repaired++
			_, _ = s.db.ExecContext(ctx, `DELETE FROM media_assets WHERE sample_id=? AND kind='clip'`, p.id)
		}
	}
	s.Audit(ctx, "samples.repair_boundaries", "session", sessionID, map[string]any{"repaired": repaired})
	return repaired, nil
}
