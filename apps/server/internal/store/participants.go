package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"nslcollector/internal/ids"
)

// GenerateParticipantCode returns the next sequential NSL code (NSL01, NSL02,
// ..., NSL100). Previously assigned codes are never recycled, so gaps are
// possible after abandoned reservations; that is accepted by policy.
func GenerateParticipantCode(maxExisting int) string {
	return fmt.Sprintf("NSL%02d", maxExisting+1)
}

func (s *Store) nextParticipantCode(ctx context.Context, tx *sql.Tx) (string, error) {
	var maxExisting sql.NullInt64
	err := tx.QueryRowContext(ctx,
		`SELECT MAX(CAST(SUBSTR(code, 4) AS INTEGER)) FROM participants WHERE code GLOB 'NSL[0-9]*'`).Scan(&maxExisting)
	if err != nil {
		return "", err
	}
	return GenerateParticipantCode(int(maxExisting.Int64)), nil
}

// CreateParticipant generates a sequential NSL code (or uses an explicit code in
// tests/tools), stores the optional local name, and reserves the ID durably.
func (s *Store) CreateParticipant(ctx context.Context, code, name string) (Participant, error) {
	p := Participant{ID: ids.New("par"), Code: code, Name: name, CreatedAtMs: NowMs()}
	err := s.tx(ctx, func(tx *sql.Tx) error {
		if code == "" {
			generated, err := s.nextParticipantCode(ctx, tx)
			if err != nil {
				return err
			}
			p.Code = generated
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO participants(id, code, name, created_at_ms) VALUES(?,?,?,?)`,
			p.ID, p.Code, p.Name, p.CreatedAtMs)
		return err
	})
	if err != nil {
		return p, fmt.Errorf("could not allocate participant: %w", err)
	}
	return p, nil
}

// ReserveParticipant creates (or replays) a participant reservation so the ID
// shown to the administrator is stable across retries and restarts.
func (s *Store) ReserveParticipant(ctx context.Context, clientRequestID string) (Participant, bool, error) {
	var existing Participant
	err := s.db.QueryRowContext(ctx,
		`SELECT id, code, COALESCE(name,''), created_at_ms FROM participants WHERE client_request_id=?`,
		clientRequestID).Scan(&existing.ID, &existing.Code, &existing.Name, &existing.CreatedAtMs)
	if err == nil {
		return existing, true, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return existing, false, err
	}
	p := Participant{ID: ids.New("par"), CreatedAtMs: NowMs()}
	err = s.tx(ctx, func(tx *sql.Tx) error {
		generated, err := s.nextParticipantCode(ctx, tx)
		if err != nil {
			return err
		}
		p.Code = generated
		_, err = tx.ExecContext(ctx,
			`INSERT INTO participants(id, code, name, created_at_ms, client_request_id) VALUES(?,?,?,?,?)`,
			p.ID, p.Code, "", p.CreatedAtMs, clientRequestID)
		return err
	})
	if err != nil {
		return p, false, err
	}
	return p, false, nil
}

// SetParticipantName names a reserved participant without touching the code.
func (s *Store) SetParticipantName(ctx context.Context, id, name string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE participants SET name=? WHERE id=?`, name, id)
	return err
}

func (s *Store) ListParticipants(ctx context.Context) ([]Participant, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, code, COALESCE(name,''), created_at_ms FROM participants ORDER BY created_at_ms`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Participant{}
	for rows.Next() {
		var p Participant
		if err := rows.Scan(&p.ID, &p.Code, &p.Name, &p.CreatedAtMs); err != nil {
			return nil, err
		}
		c, err := s.ActiveConsent(ctx, p.ID)
		if err == nil {
			p.ActiveConsent = &c
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Store) GetParticipant(ctx context.Context, id string) (Participant, error) {
	var p Participant
	err := s.db.QueryRowContext(ctx, `SELECT id, code, COALESCE(name,''), created_at_ms FROM participants WHERE id=?`, id).
		Scan(&p.ID, &p.Code, &p.Name, &p.CreatedAtMs)
	if err != nil {
		return p, err
	}
	if c, err := s.ActiveConsent(ctx, id); err == nil {
		p.ActiveConsent = &c
	}
	return p, nil
}

func scanConsent(sc interface{ Scan(...any) error }) (Consent, error) {
	var c Consent
	var revoked, retention sql.NullInt64
	var training, ret, sharing int
	err := sc.Scan(&c.ID, &c.ParticipantID, &c.Version, &c.GrantedAtMs, &revoked, &c.RevokeReason,
		&training, &ret, &sharing, &retention, &c.DocumentSHA256)
	if err != nil {
		return c, err
	}
	c.RevokedAtMs = toNullInt64(revoked)
	c.RetentionUntilMs = toNullInt64(retention)
	c.ScopeTraining, c.ScopeRetention, c.ScopeSharing = intBool(int64(training)), intBool(int64(ret)), intBool(int64(sharing))
	return c, nil
}

const consentCols = `id, participant_id, version, granted_at_ms, revoked_at_ms, revoke_reason,
	scope_training, scope_retention, scope_sharing, retention_until_ms, document_sha256`

// activeConsent reads the newest non-revoked consent through the given queryer
// so callers inside a transaction never acquire a second pooled connection.
func activeConsent(ctx context.Context, q rowQueryer, participantID string) (Consent, error) {
	row := q.QueryRowContext(ctx,
		`SELECT `+consentCols+` FROM consents WHERE participant_id=? AND revoked_at_ms IS NULL AND (retention_until_ms IS NULL OR retention_until_ms > ?)
		 ORDER BY granted_at_ms DESC LIMIT 1`, participantID, NowMs())
	return scanConsent(row)
}

// ActiveConsent returns the newest non-revoked consent for a participant.
func (s *Store) ActiveConsent(ctx context.Context, participantID string) (Consent, error) {
	return activeConsent(ctx, s.db, participantID)
}

type consentStore interface {
	rowQueryer
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

// ensureStartConsent records the operator attestation only when the participant
// truly has no active consent. Read failures abort the start transaction instead
// of being mistaken for absent consent.
func ensureStartConsent(ctx context.Context, q consentStore, participant Participant, in ConsentInput) error {
	if _, err := activeConsent(ctx, q, participant.ID); err == nil {
		return nil
	} else if !errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("read active consent: %w", err)
	}
	consent := ids.New("con")
	_, err := q.ExecContext(ctx,
		`INSERT INTO consents(id, participant_id, version, granted_at_ms, revoked_at_ms, revoke_reason, scope_training, scope_retention, scope_sharing, retention_until_ms, document_sha256)
		 VALUES(?,?,?,?,NULL,'operator attestation at session start',?,?,?,NULL,?)`,
		consent, participant.ID, in.Version, NowMs(),
		boolInt(in.ScopeTraining), boolInt(in.ScopeRetention), boolInt(in.ScopeSharing),
		participant.Code)
	return err
}

func (s *Store) CreateConsent(ctx context.Context, participantID string, in ConsentInput) (Consent, error) {
	if _, err := s.GetParticipant(ctx, participantID); err != nil {
		return Consent{}, err
	}
	c := Consent{
		ID: ids.New("con"), ParticipantID: participantID, Version: in.Version, GrantedAtMs: NowMs(),
		ScopeTraining: in.ScopeTraining, ScopeRetention: in.ScopeRetention, ScopeSharing: in.ScopeSharing,
		RetentionUntilMs: in.RetentionUntilMs, DocumentSHA256: in.DocumentSHA256,
	}
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO consents(id, participant_id, version, granted_at_ms, revoked_at_ms, revoke_reason, scope_training, scope_retention, scope_sharing, retention_until_ms, document_sha256)
		 VALUES(?,?,?,?,NULL,'',?,?,?,?,?)`,
		c.ID, c.ParticipantID, c.Version, c.GrantedAtMs, boolInt(c.ScopeTraining), boolInt(c.ScopeRetention), boolInt(c.ScopeSharing), nullInt64(c.RetentionUntilMs), c.DocumentSHA256)
	if err != nil {
		return c, err
	}
	s.Audit(ctx, "consent.create", "participant", participantID, map[string]any{"consentId": c.ID, "training": c.ScopeTraining, "retention": c.ScopeRetention, "sharing": c.ScopeSharing})
	return c, nil
}

func (s *Store) ListConsents(ctx context.Context, participantID string) ([]Consent, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+consentCols+` FROM consents WHERE participant_id=? ORDER BY granted_at_ms DESC`, participantID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Consent{}
	for rows.Next() {
		c, err := scanConsent(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) RevokeConsent(ctx context.Context, consentID, reason string) (Consent, error) {
	res, err := s.db.ExecContext(ctx,
		`UPDATE consents SET revoked_at_ms=?, revoke_reason=? WHERE id=? AND revoked_at_ms IS NULL`,
		NowMs(), reason, consentID)
	if err != nil {
		return Consent{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Consent{}, errors.New("consent not found or already revoked")
	}
	var c Consent
	row := s.db.QueryRowContext(ctx, `SELECT `+consentCols+` FROM consents WHERE id=?`, consentID)
	c, err = scanConsent(row)
	s.Audit(ctx, "consent.revoke", "consent", consentID, map[string]any{"reason": reason})
	return c, err
}
