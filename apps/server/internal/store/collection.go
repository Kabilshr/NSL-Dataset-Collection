package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"nslcollector/internal/ids"
)

type CollectionStartInput struct {
	ClientRequestID        string       `json:"clientRequestId"`
	ParticipantID          string       `json:"participantId"`
	ParticipantName        string       `json:"participantName"`
	VocabularySetVersionID string       `json:"vocabularySetVersionId"`
	Permissions            ConsentInput `json:"permissions"`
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
	if utf8.RuneCountInString(in.ClientRequestID) < 8 {
		return SessionDetail{}, Participant{}, errors.New("clientRequestId must be at least 8 characters")
	}
	if strings.TrimSpace(in.Permissions.Version) == "" {
		return SessionDetail{}, Participant{}, errors.New("consent version is required")
	}
	if !in.Permissions.ScopeTraining {
		return SessionDetail{}, Participant{}, errors.New("operator must confirm external training consent")
	}
	// Idempotent replay takes precedence over mutable selection state: a retry
	// of an already-created session must return it even if the pinned version
	// later became stale or the set was archived.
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
	var cfg CollectionConfig
	if in.VocabularySetVersionID == "" {
		if settings.ActiveConfig == nil || settings.ActiveConfig.ImportID == "" {
			return SessionDetail{}, Participant{}, errors.New("no active collection configuration")
		}
		cfg = *settings.ActiveConfig
	}

	type snapshotRow struct {
		row  VocabularyRow
		reps int
	}
	var (
		detail      SessionDetail
		participant Participant
		sid         string
		replayID    string
		created     bool
	)
	err = s.tx(ctx, func(tx *sql.Tx) error {
		// Race-safe replay check inside the write transaction.
		var raceExisting string
		switch scanErr := tx.QueryRowContext(ctx, `SELECT id FROM sessions WHERE client_request_id=?`, in.ClientRequestID).Scan(&raceExisting); {
		case scanErr == nil:
			replayID = raceExisting
			return nil
		case errors.Is(scanErr, sql.ErrNoRows):
		default:
			return scanErr
		}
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
		if err := ensureStartConsent(ctx, tx, participant, in.Permissions); err != nil {
			return err
		}

		importID := cfg.ImportID
		targetReps := settings.TargetRepetitions
		var originSetID, originVersionID string
		snapshots := make([]snapshotRow, 0)
		if in.VocabularySetVersionID != "" {
			// Pin and validate the selected version inside this same atomic
			// transaction as participant, consent, session and snapshot writes.
			var setID, current string
			var archived sql.NullInt64
			var sourceImportID string
			var defaultReps int
			err := tx.QueryRowContext(ctx, `
				SELECT vs.id, vs.archived_at_ms, vs.current_version_id, vsv.source_import_id, vsv.default_repetitions
				FROM vocabulary_set_versions vsv
				JOIN vocabulary_sets vs ON vs.id=vsv.set_id
				WHERE vsv.id=?`, in.VocabularySetVersionID).
				Scan(&setID, &archived, &current, &sourceImportID, &defaultReps)
			if errors.Is(err, sql.ErrNoRows) {
				return ErrVocabularySetVersionNotFound
			}
			if err != nil {
				return err
			}
			if archived.Valid {
				return ErrVocabularySetArchived
			}
			if current != in.VocabularySetVersionID {
				return ErrVocabularySetVersionNotCurrent
			}
			rows, err := tx.QueryContext(ctx, `
				SELECT vi.ordinal, vi.sign_id, vi.label_ne, vi.label_en, vi.kind, COALESCE(vi.repetitions,0), sel.repetition_override
				FROM vocabulary_set_selections sel
				JOIN vocabulary_items vi ON vi.import_id=? AND vi.ordinal=sel.ordinal
				WHERE sel.version_id=? ORDER BY vi.ordinal`, sourceImportID, in.VocabularySetVersionID)
			if err != nil {
				return err
			}
			for rows.Next() {
				var r VocabularyRow
				var override sql.NullInt64
				if err := rows.Scan(&r.Ordinal, &r.SignID, &r.LabelNe, &r.LabelEn, &r.Kind, &r.Repetitions, &override); err != nil {
					rows.Close()
					return err
				}
				reps := defaultReps
				if r.Repetitions > 0 && r.Repetitions < 21 {
					reps = r.Repetitions
				}
				if override.Valid && override.Int64 > 0 && override.Int64 <= 20 {
					reps = int(override.Int64)
				}
				snapshots = append(snapshots, snapshotRow{row: r, reps: reps})
			}
			if err := rows.Err(); err != nil {
				rows.Close()
				return err
			}
			rows.Close()
			if len(snapshots) == 0 {
				return errors.New("selected vocabulary set version selects no vocabulary rows")
			}
			importID = sourceImportID
			targetReps = defaultReps
			originSetID = setID
			originVersionID = in.VocabularySetVersionID
		} else {
			rows, err := vocabularyRowsWith(ctx, tx, cfg.ImportID)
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
			for _, r := range rows {
				reps := settings.TargetRepetitions
				if r.Repetitions > 0 {
					reps = r.Repetitions
				}
				if override, ok := cfg.PerLabelReps[fmt.Sprint(r.Ordinal)]; ok && override > 0 {
					reps = override
				}
				snapshots = append(snapshots, snapshotRow{row: r, reps: reps})
			}
		}

		sid = ids.New("ses")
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
			sid, participant.ID, settings.DefaultVolumeID, importID, targetReps, string(profileJSON), "", now, hashToken(token), in.ClientRequestID); err != nil {
			return err
		}
		_ = token
		for _, snap := range snapshots {
			r := snap.row
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO session_labels(id, session_id, ordinal, sign_id, label_ne, label_en, kind, repetitions) VALUES(?,?,?,?,?,?,?,?)`,
				ids.New("slb"), sid, r.Ordinal, r.SignID, r.LabelNe, r.LabelEn, r.Kind, snap.reps); err != nil {
				return err
			}
		}
		if originSetID != "" {
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO session_vocabulary_origins(session_id, vocabulary_set_id, vocabulary_set_version_id, created_at_ms) VALUES(?,?,?,?)`,
				sid, originSetID, originVersionID, now); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return SessionDetail{}, Participant{}, err
	}
	if replayID != "" {
		detail, err = s.SessionDetail(ctx, replayID)
		if err != nil {
			return detail, Participant{}, err
		}
		participant, err = s.GetParticipant(ctx, detail.ParticipantID)
		return detail, participant, err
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
