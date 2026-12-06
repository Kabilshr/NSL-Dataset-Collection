package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"nslcollector/internal/ids"
)

func (s *Store) CreateParticipant(ctx context.Context, code string) (Participant, error) {
	if code == "" {
		code = "P-" + ids.New("x")[2:8]
	}
	p := Participant{ID: ids.New("par"), Code: code, CreatedAtMs: NowMs()}
	_, err := s.db.ExecContext(ctx, `INSERT INTO participants(id, code, created_at_ms) VALUES(?,?,?)`, p.ID, p.Code, p.CreatedAtMs)
	if err != nil {
		return p, fmt.Errorf("participant code %q already exists", code)
	}
	return p, nil
}

func (s *Store) ListParticipants(ctx context.Context) ([]Participant, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, code, created_at_ms FROM participants ORDER BY created_at_ms`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Participant{}
	for rows.Next() {
		var p Participant
		if err := rows.Scan(&p.ID, &p.Code, &p.CreatedAtMs); err != nil {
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
	err := s.db.QueryRowContext(ctx, `SELECT id, code, created_at_ms FROM participants WHERE id=?`, id).
		Scan(&p.ID, &p.Code, &p.CreatedAtMs)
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

// ActiveConsent returns the newest non-revoked consent for a participant.
func (s *Store) ActiveConsent(ctx context.Context, participantID string) (Consent, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT `+consentCols+` FROM consents WHERE participant_id=? AND revoked_at_ms IS NULL AND (retention_until_ms IS NULL OR retention_until_ms > ?)
		 ORDER BY granted_at_ms DESC LIMIT 1`, participantID, NowMs())
	return scanConsent(row)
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
