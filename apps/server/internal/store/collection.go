package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"nslcollector/internal/ids"
)

type CollectionStartInput struct {
	ClientRequestID  string       `json:"clientRequestId"`
	ParticipantID    string       `json:"participantId"`
	ParticipantName  string       `json:"participantName"`
	Permissions      ConsentInput `json:"permissions"`
}

// StartCollection atomically resolves or creates the participant, records the
// operator-attested external consent when none exists, snapshots the active
// collection configuration into a new session, and marks it draft. The session
// insert is idempotent on ClientRequestID, so retries never duplicate work.
func firstErr(errs ...error) error {
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) StartCollection(ctx context.Context, in CollectionStartInput) (SessionDetail, Participant, error) {
	if in.ClientRequestID == "" {
		return SessionDetail{}, Participant{}, errors.New("clientRequestId is required")
	}
	if !in.Permissions.ScopeTraining {
		return SessionDetail{}, Participant{}, errors.New("operator must confirm external training consent")
	}
	settings, err := s.GetSettings(ctx)
	if err != nil {
		return SessionDetail{}, Participant{}, err
	}
	if settings.DefaultVolumeID == "" {
		var volID string
		if err := s.db.QueryRowContext(ctx, `SELECT id FROM volumes ORDER BY created_at_ms LIMIT 1`).Scan(&volID); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return SessionDetail{}, Participant{}, errors.New("no storage volume registered")
			}
			return SessionDetail{}, Participant{}, err
		}
		settings.DefaultVolumeID = volID
	}
	if settings.ActiveConfig == nil || settings.ActiveConfig.ImportID == "" {
		return SessionDetail{}, Participant{}, errors.New("no active collection configuration")
	}
	cfg := *settings.ActiveConfig

	// Idempotent replay.
	var existingID string
	switch scanErr := s.db.QueryRowContext(ctx, `SELECT id FROM sessions WHERE client_request_id=?`, in.ClientRequestID).Scan(&existingID); {
	case scanErr == nil:
		detail, derr := s.SessionDetail(ctx, existingID)
		participant, perr := s.GetParticipant(ctx, detail.ParticipantID)
		return detail, participant, firstErr(derr, perr)
	case errors.Is(scanErr, sql.ErrNoRows):
	default:
		return SessionDetail{}, Participant{}, scanErr
	}

	var (
		detail      SessionDetail
		participant Participant
	)
	created := false
	err = s.tx(ctx, func(tx *sql.Tx) error {
		// A reservation made from the Collect form already carries this request
		// id; reuse that participant instead of creating a second one.
		if in.ParticipantID == "" {
			var reservedID, reservedCode, reservedName string
			if err := tx.QueryRowContext(ctx,
				`SELECT id, code, COALESCE(name,'') FROM participants WHERE client_request_id=?`,
				in.ClientRequestID).Scan(&reservedID, &reservedCode, &reservedName); err == nil {
				in.ParticipantID = reservedID
				if in.ParticipantName != "" && reservedName == "" {
					if _, err := tx.ExecContext(ctx, `UPDATE participants SET name=? WHERE id=?`, in.ParticipantName, reservedID); err != nil {
						return err
					}
					reservedName = in.ParticipantName
				}
				participant = Participant{ID: reservedID, Code: reservedCode, Name: reservedName}
			} else if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
		}
		if in.ParticipantID != "" {
			var code, name string
			if err := tx.QueryRowContext(ctx, `SELECT code, COALESCE(name,'') FROM participants WHERE id=?`, in.ParticipantID).
				Scan(&code, &name); err != nil {
				return fmt.Errorf("unknown participant: %w", err)
			}
			if name == "" && in.ParticipantName != "" {
				if _, err := tx.ExecContext(ctx, `UPDATE participants SET name=? WHERE id=?`, in.ParticipantName, in.ParticipantID); err != nil {
					return err
				}
				name = in.ParticipantName
			}
			participant = Participant{ID: in.ParticipantID, Code: code, Name: name}
		} else {
			if in.ParticipantName == "" {
				return errors.New("participant name is required for a new volunteer")
			}
			generated, err := s.nextParticipantCode(ctx, tx)
			if err != nil {
				return err
			}
			participant = Participant{ID: ids.New("par"), Code: generated, Name: in.ParticipantName, CreatedAtMs: NowMs()}
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO participants(id, code, name, created_at_ms, client_request_id) VALUES(?,?,?,?,?)`,
				participant.ID, participant.Code, participant.Name, participant.CreatedAtMs, in.ClientRequestID); err != nil {
				return err
			}
			created = true
		}

		// Existing consent records are never modified or upgraded silently.
		if _, err := s.ActiveConsent(ctx, participant.ID); err != nil {
			consent := ids.New("con")
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO consents(id, participant_id, version, granted_at_ms, revoked_at_ms, revoke_reason, scope_training, scope_retention, scope_sharing, retention_until_ms, document_sha256)
				 VALUES(?,?,?,?,NULL,'operator attestation at session start',?,?,?,NULL,?)`,
				consent, participant.ID, in.Permissions.Version, NowMs(),
				boolInt(in.Permissions.ScopeTraining), boolInt(in.Permissions.ScopeRetention), boolInt(in.Permissions.ScopeSharing),
				participant.Code); err != nil {
				return err
			}
		}

		rows, err := s.VocabularyRows(ctx, cfg.ImportID)
		if err != nil {
			return fmt.Errorf("active vocabulary: %w", err)
		}
		if len(cfg.Ordinals) > 0 {
			want := make(map[int]bool, len(cfg.Ordinals))
			for _, o := range cfg.Ordinals {
				want[o] = true
			}
			filtered := rows[:0]
			for _, r := range rows {
				if want[r.Ordinal] {
					filtered = append(filtered, r)
				}
			}
			rows = filtered
		}
		if len(rows) == 0 {
			return errors.New("active configuration selects no vocabulary rows")
		}

		sid := ids.New("ses")
		token, err := ids.Token()
		if err != nil {
			return err
		}
		profile := settings.RecordingProfile
		profileJSON, _ := json.Marshal(profile)
		now := NowMs()
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO sessions(id, participant_id, volume_id, vocabulary_import_id, state, target_repetitions, profile_json, notes, created_at_ms, ingest_token_hash, client_request_id)
			 VALUES(?,?,?,?,'draft',?,?,?,?,?,?)`,
			sid, participant.ID, settings.DefaultVolumeID, cfg.ImportID, settings.TargetRepetitions, string(profileJSON), "", now, hashToken(token), in.ClientRequestID); err != nil {
			return err
		}
		for _, r := range rows {
			reps := settings.TargetRepetitions
			if r.Repetitions > 0 {
				reps = r.Repetitions
			}
			if override, ok := cfg.PerLabelReps[fmt.Sprint(r.Ordinal)]; ok && override > 0 {
				reps = override
			}
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO session_labels(id, session_id, ordinal, sign_id, label_ne, label_en, kind, repetitions) VALUES(?,?,?,?,?,?,?,?)`,
				ids.New("slb"), sid, r.Ordinal, r.SignID, r.LabelNe, r.LabelEn, r.Kind, reps); err != nil {
				return err
			}
		}
		_ = token
		return nil
	})
	if err != nil {
		return SessionDetail{}, Participant{}, err
	}
	// Resolve the created session id for the detail query.
	var sid string
	if err := s.db.QueryRowContext(ctx, `SELECT id FROM sessions WHERE client_request_id=?`, in.ClientRequestID).Scan(&sid); err != nil {
		return SessionDetail{}, Participant{}, err
	}
	detail, err = s.SessionDetail(ctx, sid)
	if err != nil {
		return detail, participant, err
	}
	if created {
		s.Audit(ctx, "collection.participant_created", "participant", participant.ID, map[string]any{"code": participant.Code})
	}
	s.Audit(ctx, "collection.start", "session", sid, map[string]any{
		"participant": participant.Code,
		"consent":     "operator attestation; external documentation references the participant code",
	})
	return detail, participant, nil
}

// CollectionConfig returns the persisted active configuration.
func (s *Store) CollectionConfig(ctx context.Context) (CollectionConfig, error) {
	settings, err := s.GetSettings(ctx)
	if err != nil {
		return CollectionConfig{}, err
	}
	if settings.ActiveConfig == nil {
		return CollectionConfig{}, ErrNotFound
	}
	return *settings.ActiveConfig, nil
}

// SaveCollectionConfig replaces the active configuration atomically in settings.
func (s *Store) SaveCollectionConfig(ctx context.Context, cfg CollectionConfig) (CollectionConfig, error) {
	if cfg.ImportID == "" {
		return cfg, errors.New("importId is required")
	}
	if _, err := s.GetVocabularyImport(ctx, cfg.ImportID); err != nil {
		return cfg, fmt.Errorf("unknown vocabulary import: %w", err)
	}
	settings, err := s.GetSettings(ctx)
	if err != nil {
		return cfg, err
	}
	settings.ActiveConfig = &cfg
	if _, err := s.SaveSettings(ctx, settings); err != nil {
		return cfg, err
	}
	return cfg, nil
}

// EnsureActiveConfig seeds the active configuration from the newest import when
// none exists, so the Collect page works after a plain vocabulary import.
func (s *Store) EnsureActiveConfig(ctx context.Context) (CollectionConfig, bool, error) {
	cfg, err := s.CollectionConfig(ctx)
	if err == nil {
		return cfg, false, nil
	}
	if !errors.Is(err, ErrNotFound) {
		return cfg, false, err
	}
	var importID string
	if err := s.db.QueryRowContext(ctx, `SELECT id FROM vocabulary_imports ORDER BY created_at_ms DESC LIMIT 1`).Scan(&importID); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return CollectionConfig{}, false, ErrNotFound
		}
		return cfg, false, err
	}
	saved, err := s.SaveCollectionConfig(ctx, CollectionConfig{ImportID: importID})
	return saved, true, err
}
