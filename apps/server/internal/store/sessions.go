package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"nslcollector/internal/ids"
)

type SessionCreateInput struct {
	ParticipantID      string           `json:"participantId"`
	VocabularyImportID string           `json:"vocabularyImportId"`
	VolumeID           string           `json:"volumeId"`
	TargetRepetitions  int              `json:"targetRepetitions"`
	SelectedOrdinals   []int            `json:"selectedOrdinals"`
	Notes              string           `json:"notes"`
	Profile            SessionProfileIn `json:"profile"`
}

type SessionProfileIn struct {
	Width              int    `json:"width"`
	Height             int    `json:"height"`
	FPS                int    `json:"fps"`
	VideoBitsPerSecond int    `json:"videoBitsPerSecond"`
	Container          string `json:"container"`
	MimeType           string `json:"mimeType"`
}

func hashToken(t string) string {
	sum := sha256.Sum256([]byte(t))
	return hex.EncodeToString(sum[:])
}

func (s *Store) CreateSession(ctx context.Context, in SessionCreateInput) (SessionDetail, string, error) {
	settings, err := s.GetSettings(ctx)
	if err != nil {
		return SessionDetail{}, "", err
	}
	consent, err := s.ActiveConsent(ctx, in.ParticipantID)
	if err != nil || !consent.ScopeTraining {
		return SessionDetail{}, "", ErrConsentRequired
	}
	if in.VolumeID == "" {
		if settings.DefaultVolumeID != "" {
			in.VolumeID = settings.DefaultVolumeID
		} else {
			v, err := s.EnsureDefaultVolume(ctx, "")
			if err != nil {
				return SessionDetail{}, "", err
			}
			in.VolumeID = v.ID
		}
	}
	if _, err := s.GetVolume(ctx, in.VolumeID); err != nil {
		return SessionDetail{}, "", fmt.Errorf("volume: %w", err)
	}
	rows, err := s.VocabularyRows(ctx, in.VocabularyImportID)
	if err != nil {
		return SessionDetail{}, "", fmt.Errorf("vocabulary: %w", err)
	}
	if len(rows) == 0 {
		return SessionDetail{}, "", errors.New("vocabulary import has no rows")
	}
	if len(in.SelectedOrdinals) > 0 {
		want := make(map[int]bool, len(in.SelectedOrdinals))
		for _, o := range in.SelectedOrdinals {
			if o < 1 {
				return SessionDetail{}, "", errors.New("selectedOrdinals must be >= 1")
			}
			want[o] = true
		}
		filtered := rows[:0]
		for _, r := range rows {
			if want[r.Ordinal] {
				filtered = append(filtered, r)
			}
		}
		rows = filtered
		if len(rows) == 0 {
			return SessionDetail{}, "", errors.New("no selected ordinals match the vocabulary import")
		}
	}
	target := in.TargetRepetitions
	if target <= 0 {
		target = settings.TargetRepetitions
	}
	if target > 20 {
		return SessionDetail{}, "", errors.New("targetRepetitions must be <= 20")
	}
	profile := settings.RecordingProfile
	if in.Profile.Width > 0 {
		profile = RecordingProfile{Width: in.Profile.Width, Height: in.Profile.Height, FPS: in.Profile.FPS, VideoBitsPerSecond: in.Profile.VideoBitsPerSecond, Container: in.Profile.Container, MimeType: in.Profile.MimeType}
	}
	token, err := ids.Token()
	if err != nil {
		return SessionDetail{}, "", err
	}
	now := NowMs()
	sid := ids.New("ses")
	profileJSON, _ := json.Marshal(profile)
	err = s.tx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO sessions(id, participant_id, volume_id, vocabulary_import_id, state, target_repetitions, profile_json, notes, created_at_ms, ingest_token_hash)
			 VALUES(?,?,?,?,'draft',?,?,?,?,?)`,
			sid, in.ParticipantID, in.VolumeID, in.VocabularyImportID, target, string(profileJSON), in.Notes, now, hashToken(token)); err != nil {
			return err
		}
		for _, r := range rows {
			reps := target
			if r.Repetitions > 0 {
				reps = r.Repetitions
			}
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO session_labels(id, session_id, ordinal, sign_id, label_ne, label_en, kind, repetitions) VALUES(?,?,?,?,?,?,?,?)`,
				ids.New("slb"), sid, r.Ordinal, r.SignID, r.LabelNe, r.LabelEn, r.Kind, reps); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return SessionDetail{}, "", err
	}
	s.Audit(ctx, "session.create", "session", sid, map[string]any{"participantId": in.ParticipantID, "importId": in.VocabularyImportID})
	detail, err := s.SessionDetail(ctx, sid)
	return detail, token, err
}

var (
	ErrConsentRequired = errors.New("active training consent required")
	ErrStateInvalid    = errors.New("state transition not allowed")
)

func scanSession(sc interface{ Scan(...any) error }) (Session, error) {
	var v Session
	var profileJSON string
	var started, ended, mediaDur sql.NullInt64
	var sourcePresent int
	var setID, setName, versionID, importID, importSource string
	var versionNo int
	var importCreated sql.NullInt64
	var labelCount int
	err := sc.Scan(&v.ID, &v.ParticipantID, &v.ParticipantCode, &v.VocabularyImportID, &v.VolumeID,
		&v.State, &v.TargetRepetitions, &v.CreatedAtMs, &started, &ended, &v.LastSeq, &v.LastEventSeq, &profileJSON, &v.Notes, &v.FailureReason, &v.IngestTokenHash, &mediaDur, &sourcePresent,
		&setID, &setName, &versionID, &versionNo, &importID, &importSource, &importCreated, &labelCount)
	if err != nil {
		return v, err
	}
	v.StartedAtMs = toNullInt64(started)
	v.EndedAtMs = toNullInt64(ended)
	if mediaDur.Valid && mediaDur.Int64 > 0 {
		// Latest authoritative source duration. A present source row with a
		// NULL or nonpositive duration is unavailable, not a wall-clock span.
		v.DurationMs = toNullInt64(mediaDur)
	} else if sourcePresent == 0 && started.Valid && ended.Valid && ended.Int64 >= started.Int64 {
		// Compatibility fallback only when no source asset exists at all.
		ms := ended.Int64 - started.Int64
		v.DurationMs = &ms
	}
	origin := &VocabularySessionOrigin{Kind: "missing", SnapshotLabelCount: labelCount}
	switch {
	case setID != "" && versionID != "":
		origin.Kind = "set"
		origin.VocabularySetID = setID
		origin.VocabularySetName = setName
		origin.VocabularySetVersionID = versionID
		origin.VocabularySetVersion = versionNo
	case importID != "":
		origin.Kind = "legacy"
	}
	if importID != "" {
		origin.VocabularyImportID = importID
		origin.VocabularySourceName = importSource
		if importCreated.Valid {
			created := importCreated.Int64
			origin.ImportCreatedAtMs = &created
		}
	}
	v.VocabularyOrigin = origin
	_ = json.Unmarshal([]byte(profileJSON), &v.Profile)
	return v, nil
}

const sessionSelect = `SELECT s.id, s.participant_id, p.code, s.vocabulary_import_id, s.volume_id,
	s.state, s.target_repetitions, s.created_at_ms, s.started_at_ms, s.ended_at_ms,
	s.last_seq, s.last_event_seq, s.profile_json, s.notes, s.failure_reason, s.ingest_token_hash,
	(SELECT ma.duration_ms FROM media_assets ma WHERE ma.session_id=s.id AND ma.kind='source' ORDER BY ma.created_at_ms DESC, ma.rowid DESC LIMIT 1),
	EXISTS(SELECT 1 FROM media_assets ma WHERE ma.session_id=s.id AND ma.kind='source'),
	COALESCE(svo.vocabulary_set_id,''), COALESCE(vs.name,''), COALESCE(svo.vocabulary_set_version_id,''),
	COALESCE(vsv.version_no,0), COALESCE(vi.id,''), COALESCE(vi.source_name,''), vi.created_at_ms,
	(SELECT COUNT(*) FROM session_labels slc WHERE slc.session_id=s.id)
	FROM sessions s JOIN participants p ON p.id = s.participant_id
	LEFT JOIN session_vocabulary_origins svo ON svo.session_id=s.id
	LEFT JOIN vocabulary_sets vs ON vs.id=svo.vocabulary_set_id
	LEFT JOIN vocabulary_set_versions vsv ON vsv.id=svo.vocabulary_set_version_id
	LEFT JOIN vocabulary_imports vi ON vi.id=COALESCE(vsv.source_import_id, s.vocabulary_import_id)`

func (s *Store) GetSession(ctx context.Context, id string) (Session, error) {
	return scanSession(s.db.QueryRowContext(ctx, sessionSelect+` WHERE s.id=?`, id))
}

type SessionListFilter struct {
	State           string
	ParticipantID   string
	VocabularySetID string
	Limit           int
	Offset          int
}

func (s *Store) ListSessionsPage(ctx context.Context, f SessionListFilter) ([]Session, int, error) {
	limit := f.Limit
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	offset := f.Offset
	if offset < 0 {
		offset = 0
	}
	where := []string{}
	args := []any{}
	if f.State != "" {
		where = append(where, "s.state=?")
		args = append(args, f.State)
	}
	if f.ParticipantID != "" {
		where = append(where, "s.participant_id=?")
		args = append(args, f.ParticipantID)
	}
	if f.VocabularySetID != "" {
		where = append(where, `EXISTS (SELECT 1 FROM session_vocabulary_origins svo_f WHERE svo_f.session_id=s.id AND svo_f.vocabulary_set_id=?)`)
		args = append(args, f.VocabularySetID)
	}
	clause := ""
	if len(where) > 0 {
		clause = ` WHERE ` + strings.Join(where, " AND ")
	}
	var total int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions s`+clause, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	q := sessionSelect + clause + ` ORDER BY s.created_at_ms DESC LIMIT ? OFFSET ?`
	pageArgs := append(append([]any{}, args...), limit, offset)
	rows, err := s.db.QueryContext(ctx, q, pageArgs...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []Session{}
	for rows.Next() {
		v, err := scanSession(rows)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, v)
	}
	return out, total, rows.Err()
}

func (s *Store) ListSessions(ctx context.Context, state string, limit int) ([]Session, error) {
	list, _, err := s.ListSessionsPage(ctx, SessionListFilter{State: state, Limit: limit})
	return list, err
}

func (s *Store) SessionLabels(ctx context.Context, sessionID string) ([]SessionLabel, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT l.ordinal, l.sign_id, l.label_ne, l.label_en, l.kind, l.repetitions,
		        COALESCE((SELECT COUNT(*) FROM samples sm WHERE sm.session_id=l.session_id AND sm.label_ordinal=l.ordinal AND sm.state NOT IN ('skipped','invalid')),0)
		 FROM session_labels l WHERE l.session_id=? ORDER BY l.ordinal`, sessionID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SessionLabel{}
	for rows.Next() {
		var l SessionLabel
		if err := rows.Scan(&l.Ordinal, &l.SignID, &l.LabelNe, &l.LabelEn, &l.Kind, &l.Repetitions, &l.CompletedRepetitions); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

func (s *Store) SessionDetail(ctx context.Context, id string) (SessionDetail, error) {
	sess, err := s.GetSession(ctx, id)
	if err != nil {
		return SessionDetail{}, err
	}
	d := SessionDetail{Session: sess}
	d.Labels, err = s.SessionLabels(ctx, id)
	if err != nil {
		return d, err
	}
	if c, err := s.ActiveConsent(ctx, sess.ParticipantID); err == nil {
		d.Consent = &c
	}
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM samples WHERE session_id=?`, id).Scan(&d.Counts.Samples)
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM samples WHERE session_id=? AND state='reviewed'`, id).Scan(&d.Counts.Reviewed)
	_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM chunks WHERE session_id=?`, id).Scan(&d.Counts.Chunks)
	// Duration already comes from GetSession's single authoritative source-row
	// selection and never re-derives a wall-clock span here.
	return d, nil
}

// transition moves a session between states atomically.
func (s *Store) transition(ctx context.Context, id, to string, from ...string) (Session, error) {
	args := []any{to}
	placeholders := ""
	for i, f := range from {
		if i > 0 {
			placeholders += ","
		}
		placeholders += "?"
		args = append(args, f)
	}
	args = append(args, id)
	res, err := s.db.ExecContext(ctx,
		`UPDATE sessions SET state=? WHERE state IN (`+placeholders+`) AND id=?`, args...)
	if err != nil {
		return Session{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Session{}, ErrStateInvalid
	}
	s.Audit(ctx, "session.transition", "session", id, map[string]any{"to": to})
	return s.GetSession(ctx, id)
}

func (s *Store) StartSession(ctx context.Context, id string) (Session, error) {
	s.mediaMu.Lock()
	defer s.mediaMu.Unlock()
	now := NowMs()
	res, err := s.db.ExecContext(ctx,
		`UPDATE sessions SET state='recording', started_at_ms=COALESCE(started_at_ms, ?) WHERE id=? AND state IN ('draft','interrupted')`, now, id)
	if err != nil {
		return Session{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		sess, err := s.GetSession(ctx, id)
		if err == nil && sess.State == "recording" {
			return sess, nil
		}
		return Session{}, ErrStateInvalid
	}
	if s.cancelMedia != nil {
		s.cancelMedia()
	}
	s.Audit(ctx, "session.start", "session", id, nil)
	return s.GetSession(ctx, id)
}

func (s *Store) PauseSession(ctx context.Context, id string) (Session, error) {
	return s.transition(ctx, id, "paused", "recording")
}

func (s *Store) ResumeSession(ctx context.Context, id string) (Session, error) {
	return s.transition(ctx, id, "recording", "paused")
}

func (s *Store) FinishSession(ctx context.Context, id string) (Session, error) {
	now := NowMs()
	res, err := s.db.ExecContext(ctx,
		`UPDATE sessions SET state='finalizing', ended_at_ms=? WHERE id=? AND
		 (state IN ('recording','paused') OR (state='interrupted' AND EXISTS (
		  SELECT 1 FROM chunks WHERE session_id=sessions.id AND durable=1)))`, now, id)
	if err != nil {
		return Session{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Session{}, ErrStateInvalid
	}
	s.Audit(ctx, "session.finish", "session", id, nil)
	return s.GetSession(ctx, id)
}

func (s *Store) SetSessionCompleted(ctx context.Context, id string, durationMs *int64) error {
	res, err := s.db.ExecContext(ctx,
		`UPDATE sessions SET state='completed' WHERE id=? AND state IN ('finalizing','completed')`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrStateInvalid
	}
	if durationMs != nil {
		_, _ = s.db.ExecContext(ctx, `UPDATE sessions SET ended_at_ms = started_at_ms + ? WHERE id=?`, *durationMs, id)
	}
	s.Audit(ctx, "session.completed", "session", id, nil)
	return nil
}

// ReprocessSession re-queues probe/finalize for a failed session whose source
// asset exists. Original media and annotations are untouched.
func (s *Store) ReprocessSession(ctx context.Context, id string) (Session, error) {
	var state string
	if err := s.db.QueryRowContext(ctx, `SELECT state FROM sessions WHERE id=?`, id).Scan(&state); err != nil {
		return Session{}, err
	}
	if state != "failed" {
		return Session{}, ErrStateInvalid
	}
	var asset int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM media_assets WHERE session_id=? AND kind='source'`, id).Scan(&asset); err != nil {
		return Session{}, err
	}
	if asset == 0 {
		return Session{}, errors.New("no saved source footage to reprocess")
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE sessions SET state='finalizing', failure_reason='' WHERE id=?`, id); err != nil {
		return Session{}, err
	}
	return s.GetSession(ctx, id)
}

func (s *Store) FailSession(ctx context.Context, id, reason string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE sessions SET state='failed', failure_reason=? WHERE id=?`, reason, id)
	s.Audit(ctx, "session.failed", "session", id, map[string]any{"reason": reason})
	return err
}

func (s *Store) MarkInterrupted(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE sessions SET state='interrupted' WHERE id=? AND state IN ('recording','paused')`, id)
	return err
}

func (s *Store) VerifyIngestToken(ctx context.Context, id, token string) bool {
	var hash string
	if err := s.db.QueryRowContext(ctx, `SELECT ingest_token_hash FROM sessions WHERE id=?`, id).Scan(&hash); err != nil {
		return false
	}
	return hash != "" && hashToken(token) == hash
}

func (s *Store) SessionVolumeRoot(ctx context.Context, id string) (string, error) {
	var volID string
	if err := s.db.QueryRowContext(ctx, `SELECT volume_id FROM sessions WHERE id=?`, id).Scan(&volID); err != nil {
		return "", err
	}
	return s.VolumeRoot(ctx, volID)
}
