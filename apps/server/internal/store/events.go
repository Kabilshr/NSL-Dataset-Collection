package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"nslcollector/internal/ids"
)

var ErrEventConflict = errors.New("event sequence or client id conflict")
var ErrBadEvent = errors.New("event does not match the session label snapshot")

// AppendEvent stores an event idempotently and creates provisional samples for
// labeled navigation events (next/repeat/skip).
func (s *Store) AppendEvent(ctx context.Context, e Event) (Event, bool, error) {
	duplicate := false
	var payload string
	if e.Payload != nil {
		if b, err := json.Marshal(e.Payload); err == nil {
			payload = string(b)
		}
	}
	if payload == "" {
		payload = "{}"
	}
	e.ID = ids.New("evt")
	e.ServerReceivedMs = NowMs()
	err := s.tx(ctx, func(tx *sql.Tx) error {
		var last int
		var state string
		if err := tx.QueryRowContext(ctx, `SELECT last_event_seq, state FROM sessions WHERE id=?`, e.SessionID).Scan(&last, &state); err != nil {
			return err
		}
		if state != "recording" && state != "paused" {
			return ErrStateInvalid
		}
		if e.Seq <= last {
			// Idempotent replay if the same client event id exists.
			var existingSeq int
			if err := tx.QueryRowContext(ctx, `SELECT seq FROM events WHERE session_id=? AND client_event_id=?`, e.SessionID, e.ClientEventID).Scan(&existingSeq); err == nil && existingSeq == e.Seq {
				duplicate = true
				return nil
			}
			return ErrEventConflict
		}
		if e.Seq != last+1 {
			return ErrEventConflict
		}
		if e.Type == "label_shown" || e.Type == "label_dismissed" {
			if e.LabelOrdinal == nil {
				return ErrBadEvent
			}
			err := tx.QueryRowContext(ctx,
				`SELECT 1 FROM session_labels WHERE session_id=? AND ordinal=?`,
				e.SessionID, *e.LabelOrdinal).Scan(&labelProbe)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if errors.Is(err, sql.ErrNoRows) {
				return ErrBadEvent
			}
		}
		if e.Type == "next" || e.Type == "repeat" || e.Type == "skip" {
			if e.LabelOrdinal == nil || e.RepetitionIndex == nil {
				return ErrBadEvent
			}
			var reps int
			if err := tx.QueryRowContext(ctx,
				`SELECT repetitions FROM session_labels WHERE session_id=? AND ordinal=?`,
				e.SessionID, *e.LabelOrdinal).Scan(&reps); err != nil {
				return ErrBadEvent
			}
			if *e.RepetitionIndex < 1 || *e.RepetitionIndex > reps {
				return ErrBadEvent
			}
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO events(id, session_id, seq, client_event_id, type, label_ordinal, repetition_index, client_media_ms, client_wall_ms, server_received_ms, payload_json)
			 VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
			e.ID, e.SessionID, e.Seq, e.ClientEventID, e.Type, nullInt(e.LabelOrdinal), nullInt(e.RepetitionIndex), nullInt64(e.ClientMediaMs), e.ClientWallMs, e.ServerReceivedMs, payload); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE sessions SET last_event_seq=? WHERE id=?`, e.Seq, e.SessionID); err != nil {
			return err
		}
		if e.LabelOrdinal != nil && e.RepetitionIndex != nil && (e.Type == "next" || e.Type == "repeat" || e.Type == "skip") {
			if err := s.createSampleForEvent(ctx, tx, e); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return e, false, err
	}
	if duplicate {
		ev, _, err := s.GetEvent(ctx, e.SessionID, e.Seq)
		return ev, true, err
	}
	s.Audit(ctx, "event."+e.Type, "session", e.SessionID, map[string]any{"seq": e.Seq})
	return e, false, nil
}

var labelProbe int64

func (s *Store) createSampleForEvent(ctx context.Context, tx *sql.Tx, e Event) error {
	if e.LabelOrdinal == nil {
		return nil
	}
	if e.RepetitionIndex == nil {
		return errors.New("repetitionIndex required for labeled event")
	}
	state := "pending"
	if e.Type == "skip" {
		state = "skipped"
	}
	now := NowMs()
	_, err := tx.ExecContext(ctx,
		`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, version, anchor_event_id, created_at_ms, updated_at_ms)
		 VALUES(?,?,?,?,?,1,?,?,?)
		 ON CONFLICT(session_id, label_ordinal, repetition_index) DO NOTHING`,
		ids.New("smp"), e.SessionID, *e.LabelOrdinal, *e.RepetitionIndex, state, e.ID, now, now)
	if err != nil {
		return err
	}
	var sampleID string
	var version int
	if err := tx.QueryRowContext(ctx,
		`SELECT id, version FROM samples WHERE session_id=? AND label_ordinal=? AND repetition_index=?`,
		e.SessionID, *e.LabelOrdinal, *e.RepetitionIndex).Scan(&sampleID, &version); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx,
		`INSERT OR IGNORE INTO sample_versions(id, sample_id, version, state, source, note, created_at_ms)
		 VALUES(?,?,?,?,'event_anchor','created from '+?,?)`,
		ids.New("svs"), sampleID, version, state, e.Type, now)
	return err
}

func (s *Store) GetEvent(ctx context.Context, sessionID string, seq int) (Event, bool, error) {
	out, err := scanEvent(s.db.QueryRowContext(ctx, eventSelect+` WHERE session_id=? AND seq=?`, sessionID, seq))
	return out, false, err
}

const eventSelect = `SELECT id, seq, client_event_id, type, label_ordinal, repetition_index, client_media_ms, client_wall_ms, server_received_ms, payload_json FROM events`

func scanEvent(sc interface{ Scan(...any) error }) (Event, error) {
	var e Event
	var label, rep sql.NullInt64
	var media sql.NullInt64
	var payload string
	if err := sc.Scan(&e.ID, &e.Seq, &e.ClientEventID, &e.Type, &label, &rep, &media, &e.ClientWallMs, &e.ServerReceivedMs, &payload); err != nil {
		return e, err
	}
	if label.Valid {
		v := int(label.Int64)
		e.LabelOrdinal = &v
	}
	if rep.Valid {
		v := int(rep.Int64)
		e.RepetitionIndex = &v
	}
	e.ClientMediaMs = toNullInt64(media)
	if payload != "" && payload != "{}" {
		var v any
		if json.Unmarshal([]byte(payload), &v) == nil {
			e.Payload = v
		}
	}
	return e, nil
}

func (s *Store) ListEvents(ctx context.Context, sessionID string) ([]Event, error) {
	rows, err := s.db.QueryContext(ctx, eventSelect+` WHERE session_id=? ORDER BY seq`, sessionID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Event{}
	for rows.Next() {
		e, err := scanEvent(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

func (s *Store) Timeline(ctx context.Context, sessionID string) (Timeline, error) {
	events, err := s.ListEvents(ctx, sessionID)
	if err != nil {
		return Timeline{}, err
	}
	chunks, err := s.ListChunks(ctx, sessionID)
	if err != nil {
		return Timeline{}, err
	}
	return Timeline{SessionID: sessionID, Events: events, Chunks: chunks}, nil
}
