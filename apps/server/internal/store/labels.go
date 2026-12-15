package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

// ErrInvalidLabel reports a corrected sign label that is not part of the
// session's canonical vocabulary snapshot (or legacy import fallback).
var ErrInvalidLabel = errors.New("invalid label")

type rowQueryer interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// resolveSessionSignLabels resolves a sign ID against the immutable
// session_labels snapshot. The vocabulary import is consulted only when the
// session has no snapshot rows at all (legacy rows), so later configuration
// changes or unselected imports can never supply a canonical label.
func resolveSessionSignLabels(ctx context.Context, q rowQueryer, sessionID, signID string) (labelNe, labelEn string, found bool, err error) {
	if signID == "" {
		return "", "", false, nil
	}
	err = q.QueryRowContext(ctx, `
		SELECT COALESCE(label_ne,''), COALESCE(label_en,'')
		FROM session_labels WHERE session_id=? AND sign_id=? ORDER BY ordinal LIMIT 1`,
		sessionID, signID).Scan(&labelNe, &labelEn)
	if err == nil {
		return labelNe, labelEn, true, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", "", false, err
	}
	var snapshotRows int
	if err := q.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM session_labels WHERE session_id=?`, sessionID).Scan(&snapshotRows); err != nil {
		return "", "", false, err
	}
	if snapshotRows > 0 {
		return "", "", false, nil
	}
	err = q.QueryRowContext(ctx, `
		SELECT COALESCE(vi.label_ne,''), COALESCE(vi.label_en,'')
		FROM vocabulary_items vi
		JOIN sessions sv ON sv.vocabulary_import_id=vi.import_id
		WHERE sv.id=? AND vi.sign_id=? ORDER BY vi.ordinal LIMIT 1`,
		sessionID, signID).Scan(&labelNe, &labelEn)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", false, nil
	}
	if err != nil {
		return "", "", false, err
	}
	return labelNe, labelEn, true, nil
}

func validateCorrectedLabel(ctx context.Context, q rowQueryer, sessionID string, labelOrdinal int, raw string) (*string, error) {
	canonical := canonicalVocabularyText(raw)
	if raw != "" && canonical == "" {
		return nil, fmt.Errorf("%w: corrected label is blank", ErrInvalidLabel)
	}
	if canonical != "" {
		if labelOrdinal == 0 {
			return nil, fmt.Errorf("%w: negative samples cannot have a corrected sign label", ErrInvalidLabel)
		}
		_, _, found, err := resolveSessionSignLabels(ctx, q, sessionID, canonical)
		if err != nil {
			return nil, err
		}
		if !found {
			return nil, fmt.Errorf("%w: sign %q does not exist in the session vocabulary", ErrInvalidLabel, canonical)
		}
	}
	return &canonical, nil
}
