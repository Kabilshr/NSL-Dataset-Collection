package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"

	"nslcollector/internal/ids"
)

// MaxClipNameComponentBytes bounds each sanitized filename component so the
// final basename stays comfortably below common 255-byte filesystem limits even
// after a sequence suffix is appended.
const MaxClipNameComponentBytes = 48

const maxClipTokenBytes = 120

// ClipNameAllocation is a persistent, unique, human-readable filename allocation
// for one distinct sample under a participant + canonical vocabulary identity.
// The integer filename sequence is allocated per distinct sample and never
// reclaimed: sequence 0 has no suffix, sequence 1 is "(1)", sequence 2 is
// "(2)", and so on. Repetition index and annotation version are deliberately
// absent from the filename; they remain database/version-directory metadata.
type ClipNameAllocation struct {
	ID               string
	ParticipantID    string
	VocabularyKey    string
	VocabularyID     string
	SampleID         string
	FilenameSequence int
	LabelNe          string
	LabelEn          string
	DisplayLabel     string
	// Token is the exact filename basename stem, including any "(N)" sequence
	// suffix, without the file extension.
	Token       string
	CreatedAtMs int64
}

// SanitizeClipNameComponent produces a deterministic, cross-platform filename
// component. It normalizes to NFC, keeps Unicode letters/digits/combining marks
// readable, collapses every unsafe/reserved/control/separator run to '_', strips
// leading/trailing separators/dots/spaces and prefixes Windows reserved device
// names. It is independent of the host OS and locale.
func SanitizeClipNameComponent(raw string) string {
	s := norm.NFC.String(strings.TrimSpace(raw))
	var b strings.Builder
	lastUnderscore := false
	for _, r := range s {
		if unicode.IsLetter(r) || unicode.IsDigit(r) || unicode.IsMark(r) {
			b.WriteRune(r)
			lastUnderscore = false
			continue
		}
		if b.Len() > 0 && !lastUnderscore {
			b.WriteByte('_')
			lastUnderscore = true
		}
	}
	out := strings.Trim(b.String(), "_")
	if out == "" {
		out = "clip"
	}
	base := out
	if i := strings.IndexByte(base, '.'); i >= 0 {
		base = base[:i]
	}
	if isWindowsReservedName(base) {
		out = "clip_" + out
	}
	out = truncateUTF8(out, MaxClipNameComponentBytes)
	out = strings.TrimRight(out, "_. ")
	if out == "" {
		out = "clip"
	}
	return out
}

func isWindowsReservedName(s string) bool {
	up := strings.ToUpper(strings.TrimSpace(s))
	switch up {
	case "CON", "PRN", "AUX", "NUL":
		return true
	}
	if len(up) == 4 && (strings.HasPrefix(up, "COM") || strings.HasPrefix(up, "LPT")) {
		return up[3] >= '1' && up[3] <= '9'
	}
	return false
}

func truncateUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	b := s[:maxBytes]
	for len(b) > 0 && !utf8.ValidString(b) {
		b = b[:len(b)-1]
	}
	return b
}

func canonicalVocabularyText(s string) string {
	return norm.NFC.String(strings.TrimSpace(s))
}

type clipNameIdentity struct {
	ParticipantID string
	Participant   string
	VocabularyKey string
	VocabularyID  string
	SampleID      string
	LabelNe       string
	LabelEn       string
	DisplayLabel  string
}

// clipNameIdentityTx resolves the sample's current effective participant and
// vocabulary identity. Session-label snapshots preserve the original sign id
// and both original labels; corrections resolve through the session snapshot
// (with vocabulary-import fallback for legacy rows). The display label is the
// canonical English label when available, otherwise Nepali, and never includes
// the internal vocabulary id.
func (s *Store) clipNameIdentityTx(ctx context.Context, tx *sql.Tx, sampleID string) (clipNameIdentity, error) {
	var (
		id           clipNameIdentity
		sessionID    string
		labelOrdinal int
		corrected    string
		negative     string
	)
	err := tx.QueryRowContext(ctx, `
		SELECT sm.session_id, sm.label_ordinal, COALESCE(sm.corrected_label,''),
		       COALESCE(sm.negative_class,''), sm.id, s.participant_id, p.code
		FROM samples sm
		JOIN sessions s ON s.id=sm.session_id
		JOIN participants p ON p.id=s.participant_id
		WHERE sm.id=?`, sampleID).Scan(
		&sessionID, &labelOrdinal, &corrected, &negative, &id.SampleID, &id.ParticipantID, &id.Participant)
	if err != nil {
		return id, err
	}
	if labelOrdinal == 0 {
		class := canonicalVocabularyText(negative)
		if class == "" {
			class = "unknown"
		}
		id.VocabularyKey = "negative:" + class
		id.VocabularyID = class
		id.LabelNe = ""
		id.LabelEn = ""
		id.DisplayLabel = class
		return id, nil
	}

	signID := canonicalVocabularyText(corrected)
	var labelNe, labelEn string
	missingOrdinal := false
	if signID != "" {
		// A corrected sign must resolve through the canonical session snapshot
		// (or legacy import fallback). Never fall back to emitting the raw
		// internal vocabulary ID as a display label/filename token.
		ne, en, found, rerr := resolveSessionSignLabels(ctx, tx, sessionID, signID)
		if rerr != nil {
			return id, rerr
		}
		if !found {
			return id, fmt.Errorf("%w: sign %q does not exist in the session vocabulary", ErrInvalidLabel, signID)
		}
		labelNe, labelEn = ne, en
	} else {
		var expectedSign string
		err = tx.QueryRowContext(ctx, `
			SELECT sign_id, COALESCE(label_ne,''), COALESCE(label_en,'')
			FROM session_labels WHERE session_id=? AND ordinal=?`,
			sessionID, labelOrdinal).Scan(&expectedSign, &labelNe, &labelEn)
		if errors.Is(err, sql.ErrNoRows) {
			err = tx.QueryRowContext(ctx, `
				SELECT vi.sign_id, COALESCE(vi.label_ne,''), COALESCE(vi.label_en,'')
				FROM vocabulary_items vi
				JOIN sessions sv ON sv.vocabulary_import_id=vi.import_id
				WHERE sv.id=? AND vi.ordinal=?`, sessionID, labelOrdinal).Scan(&expectedSign, &labelNe, &labelEn)
			if errors.Is(err, sql.ErrNoRows) {
				expectedSign = "unknown"
				labelNe, labelEn = "", ""
				missingOrdinal = true
			} else if err != nil {
				return id, err
			}
		} else if err != nil {
			return id, err
		}
		signID = canonicalVocabularyText(expectedSign)
		if signID == "" {
			signID = "unknown"
			missingOrdinal = true
		}
	}
	labelNe = canonicalVocabularyText(labelNe)
	labelEn = canonicalVocabularyText(labelEn)
	id.VocabularyID = signID
	id.VocabularyKey = "sign:" + signID
	if missingOrdinal {
		id.VocabularyKey += fmt.Sprintf("\x1fmissing-ordinal:%d", labelOrdinal)
	}
	id.LabelNe = labelNe
	id.LabelEn = labelEn
	switch {
	case labelEn != "":
		id.DisplayLabel = labelEn
	case labelNe != "":
		id.DisplayLabel = labelNe
	default:
		id.DisplayLabel = signID
	}
	return id, nil
}

// clipBaseToken builds "PARTICIPANT_LABEL" from the participant code and the
// canonical display label only. Internal vocabulary IDs, repetition index and
// annotation version are never appended.
func clipBaseToken(participant, displayLabel string) string {
	token := SanitizeClipNameComponent(participant) + "_" + SanitizeClipNameComponent(displayLabel)
	token = strings.TrimRight(truncateUTF8(token, maxClipTokenBytes), "_. ")
	if token == "" || token == "_" {
		token = "clip"
	}
	if isWindowsReservedName(token) {
		token = "clip_" + token
	}
	return token
}

// clipTokenForSequence appends the exact human filename repeat suffix: sequence
// 0 has no suffix, sequence 1 is "(1)", sequence 2 is "(2)", and so on.
func clipTokenForSequence(base string, seq int) string {
	if seq <= 0 {
		return base
	}
	return fmt.Sprintf("%s(%d)", base, seq)
}

func foldClipToken(token string) string {
	// Full Unicode case folding (for example Greek final sigma ς -> σ, not just
	// per-rune lowercasing), normalized to NFC so canonically equivalent forms
	// share one collision key.
	normalized := norm.NFC.String(token)
	return norm.NFC.String(cases.Fold().String(normalized))
}

const clipAllocationCols = `id, participant_id, vocabulary_key, vocabulary_id, sample_id,
	filename_sequence, label_ne, label_en, display_label, token, created_at_ms`

func scanClipNameAllocation(sc interface{ Scan(...any) error }) (ClipNameAllocation, error) {
	var a ClipNameAllocation
	err := sc.Scan(&a.ID, &a.ParticipantID, &a.VocabularyKey, &a.VocabularyID, &a.SampleID,
		&a.FilenameSequence, &a.LabelNe, &a.LabelEn, &a.DisplayLabel, &a.Token, &a.CreatedAtMs)
	return a, err
}

// AllocateClipName returns the persistent human-readable allocation for the
// sample under its current effective participant + canonical vocabulary
// identity. Allocations are keyed per distinct sample so each sample receives
// its own never-reclaimed integer sequence under that participant+vocabulary
// identity. Annotation revisions reuse the same allocation; label corrections
// allocate under the corrected identity while retaining the previous row;
// restoring the previous label reuses the sample's earlier row.
func (s *Store) AllocateClipName(ctx context.Context, sampleID string) (ClipNameAllocation, error) {
	var out ClipNameAllocation
	err := s.tx(ctx, func(tx *sql.Tx) error {
		identity, err := s.clipNameIdentityTx(ctx, tx, sampleID)
		if err != nil {
			return err
		}
		out, err = scanClipNameAllocation(tx.QueryRowContext(ctx, `
			SELECT `+clipAllocationCols+`
			FROM clip_filename_allocations
			WHERE participant_id=? AND vocabulary_key=? AND sample_id=?`,
			identity.ParticipantID, identity.VocabularyKey, identity.SampleID))
		if err == nil {
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		var maxSeq sql.NullInt64
		if err := tx.QueryRowContext(ctx, `
			SELECT MAX(filename_sequence) FROM clip_filename_allocations
			WHERE participant_id=? AND vocabulary_key=?`,
			identity.ParticipantID, identity.VocabularyKey).Scan(&maxSeq); err != nil {
			return err
		}
		seq := 0
		if maxSeq.Valid {
			seq = int(maxSeq.Int64) + 1
		}
		base := clipBaseToken(identity.Participant, identity.DisplayLabel)
		for {
			token := clipTokenForSequence(base, seq)
			folded := foldClipToken(token)
			var exists int
			err := tx.QueryRowContext(ctx,
				`SELECT 1 FROM clip_filename_allocations WHERE token_folded=? LIMIT 1`, folded).Scan(&exists)
			if errors.Is(err, sql.ErrNoRows) {
				out = ClipNameAllocation{
					ID:               ids.New("cna"),
					ParticipantID:    identity.ParticipantID,
					VocabularyKey:    identity.VocabularyKey,
					VocabularyID:     identity.VocabularyID,
					SampleID:         identity.SampleID,
					FilenameSequence: seq,
					LabelNe:          identity.LabelNe,
					LabelEn:          identity.LabelEn,
					DisplayLabel:     identity.DisplayLabel,
					Token:            token,
					CreatedAtMs:      NowMs(),
				}
				_, err = tx.ExecContext(ctx, `
					INSERT INTO clip_filename_allocations(
						id, participant_id, vocabulary_key, vocabulary_id, sample_id,
						filename_sequence, label_ne, label_en, display_label, token,
						token_folded, created_at_ms)
					VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
					out.ID, out.ParticipantID, out.VocabularyKey, out.VocabularyID, out.SampleID,
					out.FilenameSequence, out.LabelNe, out.LabelEn, out.DisplayLabel, out.Token,
					folded, out.CreatedAtMs)
				return err
			}
			if err != nil {
				return err
			}
			// Another participant/label sanitized to the same basename, or a
			// case-fold collision: advance this identity's sequence; the skipped
			// integer is never reclaimed.
			seq++
		}
	})
	return out, err
}

// ClipAssetFileName is the exact ordinary filename for an allocated sample:
// PARTICIPANT_LABEL.mp4, PARTICIPANT_LABEL(1).mp4, and so on.
func ClipAssetFileName(a ClipNameAllocation) string {
	return a.Token + ".mp4"
}

// ClipAssetRelPath is the internal per-sample/per-annotation-version path for a
// generated clip. Historic annotation versions keep the same allocated basename
// in separate version directories, so files coexist without version suffixes in
// the ordinary filename.
func ClipAssetRelPath(sessionID, sampleID string, version int, a ClipNameAllocation) string {
	return filepath.ToSlash(filepath.Join(
		"sessions", sessionID, "clips", sampleID, fmt.Sprintf("v%d", version), ClipAssetFileName(a)))
}

// LandmarkAssetRelPath is the internal per-sample/per-annotation-version path
// for a sliced landmark artifact. Like clips, every annotation version uses the
// sample's allocated basename inside its own version directory so history is
// retained without version/repetition fragments in the human-readable filename.
func LandmarkAssetRelPath(sessionID, sampleID string, version int, a ClipNameAllocation) string {
	return filepath.ToSlash(filepath.Join(
		"sessions", sessionID, "landmarks", sampleID, fmt.Sprintf("v%d", version), a.Token+".jsonl"))
}
