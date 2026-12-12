package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"nslcollector/internal/ids"
)

// Annotation foundation for the non-destructive review editor.
// Timestamps are integer milliseconds; intervals are half-open [start, end).

var ErrInvalidBoundary = errors.New("invalid boundary")

// SourceDuration returns the verified/estimated media duration for a session.
func (s *Store) SourceDuration(ctx context.Context, sessionID string) (int64, error) {
	var v sql.NullInt64
	err := s.db.QueryRowContext(ctx,
		`SELECT duration_ms FROM media_assets WHERE session_id=? AND kind='source' ORDER BY created_at_ms DESC LIMIT 1`,
		sessionID).Scan(&v)
	if err != nil || !v.Valid {
		return 0, ErrNotFound
	}
	return v.Int64, nil
}

func validateInterval(start, end, source int64, attemptStart, attemptEnd int64, withinAttempt bool) error {
	if start < 0 || end <= start {
		return fmt.Errorf("%w: start=%d end=%d", ErrInvalidBoundary, start, end)
	}
	if source > 0 && end > source {
		return fmt.Errorf("%w: end %d exceeds source duration %d", ErrInvalidBoundary, end, source)
	}
	if withinAttempt {
		if attemptStart >= 0 && start < attemptStart {
			return fmt.Errorf("%w: start %d precedes the attempt window %d", ErrInvalidBoundary, start, attemptStart)
		}
		if attemptEnd >= 0 && end > attemptEnd {
			return fmt.Errorf("%w: end %d exceeds the attempt window %d", ErrInvalidBoundary, end, attemptEnd)
		}
	}
	return nil
}

// overlaps checks active samples of the same session (any classification).
// Automatic coverage proposals are excluded so positives and manual annotations
// may expand into them; reconciliation then shrinks/invalidates coverage in the
// same transaction.
func (s *Store) overlaps(ctx context.Context, tx *sql.Tx, sessionID, sampleID string, start, end int64) (bool, error) {
	var n int
	err := tx.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM samples
		 WHERE session_id=? AND id<>? AND state IN ('pending','provisional','proposed','reviewed')
		   AND start_ms IS NOT NULL AND end_ms IS NOT NULL AND ? < end_ms AND ? > start_ms
		   AND NOT (label_ordinal=0 AND state='proposed' AND edit_source='automatic' AND algorithm_version=?)`,
		sessionID, sampleID, start, end, NegativeCoverageAlgorithm).Scan(&n)
	return n > 0, err
}

func overlapsRejectedAttempt(ctx context.Context, tx *sql.Tx, sessionID string, start, end int64) (bool, error) {
	var overlap bool
	err := tx.QueryRowContext(ctx, `SELECT EXISTS (
		SELECT 1 FROM (`+rejectedAttemptWindows+`)
		WHERE end_ms > start_ms AND ? < end_ms AND ? > start_ms
	)`, sessionID, start, end).Scan(&overlap)
	return overlap, err
}

// EditAnnotation applies an annotation edit atomically with optimistic
// concurrency, server-side validation, attempt-window and overlap protection.
// It never initiates media processing.
func (s *Store) EditAnnotation(ctx context.Context, sampleID string, in SampleUpdate, source string) (SampleDetail, error) {
	if in.ExpectedVersion < 1 {
		return SampleDetail{}, ErrVersionConflict
	}

	// The actual mutation runs inside one transaction with validation.
	var out SampleDetail
	err := s.tx(ctx, func(tx *sql.Tx) error {
		var (
			curStart, curEnd, attemptStart, attemptEnd sql.NullInt64
			state                                      string
			version                                    int
			prevStart, prevEnd                         sql.NullInt64
			curNeg, curNote, curLabel                  string
			editSourceOf                               string
		)
		if err := tx.QueryRowContext(ctx,
			`SELECT start_ms, end_ms, version, state, auto_start_ms, auto_end_ms, attempt_start_ms, attempt_end_ms, negative_class, note, corrected_label, edit_source FROM samples WHERE id=?`,
			sampleID).Scan(&curStart, &curEnd, &version, &state, &prevStart, &prevEnd, &attemptStart, &attemptEnd, &curNeg, &curNote, &curLabel, &editSourceOf); err != nil {
			return err
		}
		if in.ExpectedVersion != version {
			return ErrVersionConflict
		}
		if state == "invalid" || state == "skipped" {
			return fmt.Errorf("%w: legacy record", ErrInvalidBoundary)
		}
		var sessionID string
		_ = tx.QueryRowContext(ctx, `SELECT session_id FROM samples WHERE id=?`, sampleID).Scan(&sessionID)
		var sourceMsV sql.NullInt64
		_ = tx.QueryRowContext(ctx,
			`SELECT duration_ms FROM media_assets WHERE session_id=? AND kind='source' ORDER BY created_at_ms DESC LIMIT 1`,
			sessionID).Scan(&sourceMsV)
		sourceMs := sourceMsV.Int64

		// Partial edits preserve the unspecified boundary.
		newStart, newEnd := toNullInt64(curStart), toNullInt64(curEnd)
		if in.StartMs != nil || in.EndMs != nil {
			if in.StartMs != nil {
				newStart = in.StartMs
			}
			if in.EndMs != nil {
				newEnd = in.EndMs
			}
			if newStart == nil || newEnd == nil {
				return ErrInvalidBoundary
			}
			if err := validateInterval(*newStart, *newEnd, sourceMs, attemptStart.Int64, attemptEnd.Int64, attemptStart.Valid); err != nil {
				return err
			}
			overlapping, err := s.overlaps(ctx, tx, sessionID, sampleID, *newStart, *newEnd)
			if err != nil {
				return err
			}
			if overlapping {
				return fmt.Errorf("%w: active samples must not overlap", ErrInvalidBoundary)
			}
			rejected, err := overlapsRejectedAttempt(ctx, tx, sessionID, *newStart, *newEnd)
			if err != nil {
				return err
			}
			if rejected {
				return fmt.Errorf("%w: interval overlaps a protected rejected attempt", ErrInvalidBoundary)
			}
		}
		note := ""
		_ = tx.QueryRowContext(ctx, `SELECT COALESCE(note,'') FROM samples WHERE id=?`, sampleID).Scan(&note)
		if in.Note != nil {
			note = *in.Note
		}
		boundariesChanged := (in.StartMs != nil && (!curStart.Valid || curStart.Int64 != *in.StartMs)) ||
			(in.EndMs != nil && (!curEnd.Valid || curEnd.Int64 != *in.EndMs))
		newState := state
		if in.State != nil {
			newState = *in.State
		}
		newNeg, newLabel := curNeg, curLabel
		if in.CorrectedLabel != nil {
			newLabel = deref(in.CorrectedLabel)
		}
		if in.NegativeClass != nil {
			var ordinal int
			if err := tx.QueryRowContext(ctx, `SELECT label_ordinal FROM samples WHERE id=?`, sampleID).Scan(&ordinal); err != nil {
				return err
			}
			newNeg = *in.NegativeClass
			if ordinal != 0 || !negativeClasses[newNeg] {
				return fmt.Errorf("%w: invalid negative classification", ErrInvalidBoundary)
			}
		}
		provenance := editSourceOf
		if boundariesChanged {
			provenance = "manual"
		}
		if in.internalProvenance != "" {
			provenance = in.internalProvenance
		}
		substantive := boundariesChanged || newLabel != curLabel || newNeg != curNeg
		if substantive && (newState == "reviewed" || newState == "exported") {
			newState = "proposed"
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE samples SET start_ms=?, end_ms=?, state=?, negative_class=COALESCE(?, negative_class), note=?,
			 corrected_label=COALESCE(?, corrected_label), edit_source=?,
			 processing_state=CASE WHEN processing_state IN ('ready','queued','processing') THEN 'outdated' ELSE processing_state END,
			 version=version+1, updated_at_ms=? WHERE id=?`,
			nullInt64(newStart), nullInt64(newEnd), newState, in.NegativeClass, note, in.CorrectedLabel, provenance, NowMs(), sampleID); err != nil {
			return err
		}
		newVersion := version + 1
		_, err := tx.ExecContext(ctx,
			`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, created_at_ms)
			 SELECT ?, ?, (SELECT COALESCE(MAX(v2.version),0)+1 FROM sample_versions v2 WHERE v2.sample_id=samples.id),
			        ?, ?, ?, ?, ?, ?, ?
			 FROM samples WHERE id=?`,
			ids.New("svs"), sampleID, nullInt64(newStart), nullInt64(newEnd), newState,
			newNeg, note, source, NowMs(), sampleID)
		if err != nil {
			return err
		}
		var undoEntries, redoEntries []any
		if in.StartMs != nil || in.EndMs != nil || in.Note != nil || in.State != nil || in.NegativeClass != nil {
			var us, ue any
			if curStart.Valid {
				v := curStart.Int64
				us = v
			}
			if curEnd.Valid {
				v := curEnd.Int64
				ue = v
			}
			undoEntries = append(undoEntries, map[string]any{"id": sampleID, "start": us, "end": ue, "state": state,
				"negativeClass": curNeg, "note": curNote, "correctedLabel": curLabel, "editSource": editSourceOf})
			var rs, re_ any
			if newStart != nil {
				rs = *newStart
			}
			if newEnd != nil {
				re_ = *newEnd
			}
			redoEntries = append(redoEntries, map[string]any{"id": sampleID, "start": rs, "end": re_, "state": newState,
				"negativeClass": newNeg, "note": note, "correctedLabel": newLabel, "editSource": provenance})
		}
		// Coverage is reconciled inside the same transaction; its changes are
		// folded into this edit's undo/redo arrays, never a separate operation.
		if in.StartMs != nil || in.EndMs != nil || in.State != nil || in.NegativeClass != nil {
			_, covUndo, covRedo, cerr := s.reconcileCoverageTx(ctx, tx, sessionID, NegativeCoverageOptions{})
			if cerr != nil && !errors.Is(cerr, ErrNotFound) {
				return cerr
			}
			undoEntries = append(undoEntries, covUndo...)
			redoEntries = append(redoEntries, covRedo...)
		}
		if len(undoEntries) > 0 {
			if err := s.recordOperationTx(ctx, tx, sessionID, "edit", map[string]any{"id": sampleID}, undoEntries, redoEntries); err != nil {
				return err
			}
		}
		out.Sample = Sample{ID: sampleID, SessionID: sessionID, State: newState, StartMs: newStart, EndMs: newEnd, Version: newVersion}
		return nil
	})
	if err != nil {
		return SampleDetail{}, err
	}
	return s.GetSample(ctx, sampleID)
}

// nextAnnotationVersion allocates one shared revision counter:
// MAX(sample_versions.version, samples.version)+1 for a sample.
func nextAnnotationVersion(tx *sql.Tx, sampleID string) (int64, error) {
	var v sql.NullInt64
	err := tx.QueryRowContext(context.Background(),
		`SELECT MAX(version) FROM (
			SELECT (SELECT MAX(version) FROM sample_versions WHERE sample_id=?) AS version
			UNION ALL SELECT version FROM samples WHERE id=?
		)`, sampleID, sampleID).Scan(&v)
	if err != nil || !v.Valid {
		return 0, err
	}
	return v.Int64 + 1, nil
}

func esrcOf(e map[string]any) string {
	v, _ := e["editSource"].(string)
	return v
}

// recordOperationTx writes one persistent operation; new operations truncate
// the redo branch. Used by mutation paths that run their own transaction.
func (s *Store) recordOperationTx(ctx context.Context, tx *sql.Tx, sessionID, kind string, payload, undo, redo any) error {
	var opsPayload any = payload
	if _, ok := payload.([]any); !ok {
		opsPayload = []any{payload}
	}
	ops, err := json.Marshal(opsPayload)
	if err != nil {
		return err
	}
	var u, r any = undo, redo
	if _, ok := undo.([]any); !ok {
		u = []any{undo}
	}
	if _, ok := redo.([]any); !ok {
		r = []any{redo}
	}
	uj, err := json.Marshal(u)
	if err != nil {
		return err
	}
	rj, err := json.Marshal(r)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM session_operations WHERE session_id=? AND undone=1`, sessionID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO session_ops_cursor(session_id, position) VALUES(?,0) ON CONFLICT(session_id) DO UPDATE SET position=position+1`, sessionID); err != nil {
		return err
	}
	var position int
	if err := tx.QueryRowContext(ctx, `SELECT position FROM session_ops_cursor WHERE session_id=?`, sessionID).Scan(&position); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx,
		`INSERT INTO session_operations(id, session_id, seq, kind, payload_json, undo_json, redo_json, created_at_ms) VALUES(?,?,?,?,?,?,?,?)`,
		ids.New("op"), sessionID, position, kind, string(ops), string(uj), string(rj), NowMs())
	return err
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// ShiftAnnotation moves start and end by deltaMs, preserving duration.
func (s *Store) ShiftAnnotation(ctx context.Context, sampleID string, deltaMs int64, expectedVersion int) (SampleDetail, error) {
	var curStart, curEnd sql.NullInt64
	if err := s.db.QueryRowContext(ctx, `SELECT start_ms, end_ms FROM samples WHERE id=?`, sampleID).Scan(&curStart, &curEnd); err != nil {
		return SampleDetail{}, err
	}
	if !curStart.Valid || !curEnd.Valid {
		return SampleDetail{}, ErrInvalidBoundary
	}
	ns, ne := curStart.Int64+deltaMs, curEnd.Int64+deltaMs
	in := SampleUpdate{ExpectedVersion: expectedVersion, StartMs: &ns, EndMs: &ne}
	return s.EditAnnotation(ctx, sampleID, in, "shift")
}

// ResetAnnotation restores the selected sample's stored automatic proposal
// boundaries only. It never runs session-wide reconciliation.
func (s *Store) ResetAnnotation(ctx context.Context, sampleID string, expectedVersion int) (SampleDetail, error) {
	var autoStart, autoEnd sql.NullInt64
	var version int
	var state, editSource string
	var sessionID string
	if err := s.db.QueryRowContext(ctx,
		`SELECT auto_start_ms, auto_end_ms, version, state, edit_source, session_id FROM samples WHERE id=?`,
		sampleID).Scan(&autoStart, &autoEnd, &version, &state, &editSource, &sessionID); err != nil {
		return SampleDetail{}, err
	}
	if !autoStart.Valid || !autoEnd.Valid {
		return SampleDetail{}, fmt.Errorf("%w: no automatic proposal stored for this sample", ErrInvalidBoundary)
	}
	if expectedVersion != version {
		return SampleDetail{}, ErrVersionConflict
	}
	if state == "invalid" || state == "skipped" {
		return SampleDetail{}, fmt.Errorf("%w: legacy record", ErrInvalidBoundary)
	}
	cur, err := s.GetSample(ctx, sampleID)
	if err != nil {
		return SampleDetail{}, err
	}
	alreadyReset := cur.StartMs != nil && *cur.StartMs == autoStart.Int64 &&
		cur.EndMs != nil && *cur.EndMs == autoEnd.Int64
	if alreadyReset {
		// No-op: boundaries already equal the automatic proposal.
		return cur, nil
	}
	in := SampleUpdate{
		ExpectedVersion:    expectedVersion,
		StartMs:            &autoStart.Int64,
		EndMs:              &autoEnd.Int64,
		internalProvenance: "automatic",
	}
	if state == "reviewed" {
		st := "proposed"
		in.State = &st
	}
	out, err := s.EditAnnotation(ctx, sampleID, in, "reset")
	if err != nil {
		return out, err
	}
	return s.GetSample(ctx, sampleID)
}

// CorrectLabel applies a validated label correction with full history.
// Restoring the expected label is expressed as signID == expectedSignID and
// stores corrected_label=” (documented semantics, no ambiguity).
func (s *Store) CorrectLabel(ctx context.Context, sampleID, signID string, expectedVersion int) (SampleDetail, error) {
	signID = strings.TrimSpace(signID)
	if signID == "" {
		return SampleDetail{}, errors.New("signId is required")
	}
	var sessionID, corrected string
	var version int
	var state string
	if err := s.db.QueryRowContext(ctx,
		`SELECT session_id, corrected_label, version, state FROM samples WHERE id=?`, sampleID).
		Scan(&sessionID, &corrected, &version, &state); err != nil {
		return SampleDetail{}, err
	}
	if expectedVersion != version {
		return SampleDetail{}, ErrVersionConflict
	}
	if state == "invalid" || state == "skipped" {
		return SampleDetail{}, fmt.Errorf("%w: legacy record", ErrInvalidBoundary)
	}
	// Expected label comes from the session label snapshot.
	var expectedID string
	if err := s.db.QueryRowContext(ctx,
		`SELECT sign_id FROM session_labels WHERE session_id=? AND ordinal=(SELECT label_ordinal FROM samples WHERE id=?)`,
		sessionID, sampleID).Scan(&expectedID); err != nil {
		return SampleDetail{}, fmt.Errorf("sample has no expected label: %w", err)
	}
	// Validate against the session's vocabulary snapshot.
	var n int
	if err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM session_labels WHERE session_id=? AND sign_id=?`, sessionID, signID).Scan(&n); err != nil {
		return SampleDetail{}, err
	}
	if n == 0 {
		return SampleDetail{}, fmt.Errorf("sign %q does not exist in the session vocabulary", signID)
	}
	effectiveBefore := corrected
	if effectiveBefore == "" {
		effectiveBefore = expectedID
	}
	if signID == effectiveBefore {
		// No-op: return current without a revision.
		return s.GetSample(ctx, sampleID)
	}
	newCorrected := signID
	if signID == expectedID {
		newCorrected = "" // restore expected label
	}
	in := SampleUpdate{ExpectedVersion: expectedVersion, CorrectedLabel: &newCorrected}
	if state == "reviewed" {
		st := "proposed" // approval invalidated by effective label change
		in.State = &st
	}
	out, err := s.EditAnnotation(ctx, sampleID, in, "label")
	if err != nil {
		return out, err
	}
	return s.GetSample(ctx, sampleID)
}

// BulkTrim applies absolute trim offsets to the automatic proposal boundaries.
// preview=true returns the affected/protected counts without writing.
func (s *Store) BulkTrim(ctx context.Context, sessionID string, startOffsetMs, endOffsetMs int64, selectedIDs []string, includeApproved, includeEdited, preview bool) (map[string]any, error) {
	if startOffsetMs < 0 || endOffsetMs < 0 {
		return nil, fmt.Errorf("%w: negative removal offsets", ErrInvalidBoundary)
	}
	var result map[string]any
	err := s.tx(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx,
			`SELECT id, state, auto_start_ms, auto_end_ms, start_ms, end_ms, edit_source, attempt_start_ms, attempt_end_ms, version
			 FROM samples
			 WHERE session_id=? AND label_ordinal>0 AND state NOT IN ('invalid','skipped')`, sessionID)
		if err != nil {
			return err
		}
		type row struct {
			id, state, editSource      string
			aStart, aEnd, cStart, cEnd sql.NullInt64
			atStart, atEnd             sql.NullInt64
			version                    int
		}
		var candidates []row
		for rows.Next() {
			var r row
			if err := rows.Scan(&r.id, &r.state, &r.aStart, &r.aEnd, &r.cStart, &r.cEnd, &r.editSource, &r.atStart, &r.atEnd, &r.version); err != nil {
				rows.Close()
				return err
			}
			if len(selectedIDs) > 0 {
				match := false
				for _, id := range selectedIDs {
					if id == r.id {
						match = true
					}
				}
				if !match {
					continue
				}
			}
			candidates = append(candidates, r)
		}
		rows.Close()
		var sourceMs int64
		_ = tx.QueryRowContext(ctx,
			`SELECT duration_ms FROM media_assets WHERE session_id=? AND kind='source' ORDER BY created_at_ms DESC LIMIT 1`,
			sessionID).Scan(&sourceMs)

		affected := []map[string]any{}
		protected := []map[string]any{}
		skipped := []map[string]any{}
		var undoEntries, redoEntries []any
		for _, r := range candidates {
			if !r.aStart.Valid || !r.aEnd.Valid {
				skipped = append(skipped, map[string]any{"id": r.id, "reason": "no automatic proposal boundaries"})
				continue
			}
			manuallyEdited := r.editSource == "manual"
			if r.state == "reviewed" && !includeApproved {
				protected = append(protected, map[string]any{"id": r.id, "reason": "approved"})
				continue
			}
			if manuallyEdited && !includeEdited {
				protected = append(protected, map[string]any{"id": r.id, "reason": "individually edited"})
				continue
			}
			newStart := r.aStart.Int64 + startOffsetMs
			newEnd := r.aEnd.Int64 - endOffsetMs
			if newEnd <= newStart || newStart < 0 || (sourceMs > 0 && newEnd > sourceMs) {
				skipped = append(skipped, map[string]any{"id": r.id, "reason": fmt.Sprintf("invalid resulting interval %d-%d", newStart, newEnd)})
				continue
			}
			if r.atStart.Valid && newStart < r.atStart.Int64 {
				skipped = append(skipped, map[string]any{"id": r.id, "reason": "start precedes attempt window"})
				continue
			}
			if r.atEnd.Valid && newEnd > r.atEnd.Int64 {
				skipped = append(skipped, map[string]any{"id": r.id, "reason": "end exceeds attempt window"})
				continue
			}
			var n int
			_ = tx.QueryRowContext(ctx,
				`SELECT COUNT(*) FROM samples WHERE session_id=? AND id<>? AND state IN ('pending','provisional','proposed','reviewed')
				 AND start_ms IS NOT NULL AND end_ms IS NOT NULL AND ? < end_ms AND ? > start_ms
				 AND NOT (label_ordinal=0 AND state='proposed' AND edit_source='automatic' AND algorithm_version=?)`,
				sessionID, r.id, newStart, newEnd, NegativeCoverageAlgorithm).Scan(&n)
			if n > 0 {
				skipped = append(skipped, map[string]any{"id": r.id, "reason": "would overlap an active sample"})
				continue
			}
			// Before snapshot (actual current values).
			var us, ue any
			if r.cStart.Valid {
				us = r.cStart.Int64
			}
			if r.cEnd.Valid {
				ue = r.cEnd.Int64
			}
			var neg, note, label string
			_ = tx.QueryRowContext(ctx, `SELECT negative_class, note, corrected_label FROM samples WHERE id=?`, r.id).Scan(&neg, &note, &label)
			undoEntries = append(undoEntries, map[string]any{"id": r.id, "start": us, "end": ue,
				"state": r.state, "negativeClass": neg, "note": note, "correctedLabel": label, "editSource": r.editSource})
			affected = append(affected, map[string]any{"id": r.id, "start": newStart, "end": newEnd})
			redoState := r.state
			if redoState == "reviewed" || redoState == "exported" {
				redoState = "proposed"
			}
			redoEntries = append(redoEntries, map[string]any{"id": r.id, "start": newStart, "end": newEnd,
				"state": redoState, "negativeClass": neg, "note": note, "correctedLabel": label, "editSource": "bulk"})
		}
		if preview {
			result = map[string]any{"preview": true, "startOffsetMs": startOffsetMs, "endOffsetMs": endOffsetMs,
				"affected": affected, "protected": protected, "skipped": skipped}
			return nil
		}
		for _, a := range affected {
			id, _ := a["id"].(string)
			ns, _ := a["start"].(int64)
			ne, _ := a["end"].(int64)
			var oldState string
			newState := ""
			_ = tx.QueryRowContext(ctx, `SELECT state FROM samples WHERE id=?`, id).Scan(&oldState)
			newState = oldState
			if oldState == "reviewed" || oldState == "exported" {
				newState = "proposed" // approval invalidated by changed boundaries
			}
			nv, verr := nextAnnotationVersion(tx, id)
			if verr != nil {
				return verr
			}
			if _, err := tx.ExecContext(ctx,
				`UPDATE samples SET start_ms=?, end_ms=?, state=?, edit_source='bulk', version=?, updated_at_ms=?,
				 processing_state=CASE WHEN processing_state IN ('ready','queued','processing') THEN 'outdated' ELSE processing_state END WHERE id=?`,
				ns, ne, newState, nv, NowMs(), id); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, created_at_ms)
				 VALUES(?,?,?,?,?,?,?,?,?,?)`,
				ids.New("svs"), id, nv, ns, ne, newState, "", "bulk trim (absolute offsets from automatic proposal)", "bulk", NowMs()); err != nil {
				return err
			}
		}
		if len(affected) > 0 {
			_, covUndo, covRedo, cerr := s.reconcileCoverageTx(ctx, tx, sessionID, NegativeCoverageOptions{})
			if cerr != nil && !errors.Is(cerr, ErrNotFound) {
				return cerr
			}
			undoEntries = append(undoEntries, covUndo...)
			redoEntries = append(redoEntries, covRedo...)
			pj, _ := json.Marshal(affected)
			uj, _ := json.Marshal(undoEntries)
			rj, _ := json.Marshal(redoEntries)
			if _, err := tx.ExecContext(ctx, `INSERT INTO session_ops_cursor(session_id, position) VALUES(?,0) ON CONFLICT(session_id) DO UPDATE SET position=position+1`, sessionID); err != nil {
				return err
			}
			var position int
			_ = tx.QueryRowContext(ctx, `SELECT position FROM session_ops_cursor WHERE session_id=?`, sessionID).Scan(&position)
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO session_operations(id, session_id, seq, kind, payload_json, undo_json, redo_json, created_at_ms) VALUES(?,?,?,'bulk_trim',?,?,?,?)`,
				ids.New("op"), sessionID, position, string(pj), string(uj), string(rj), NowMs()); err != nil {
				return err
			}
		}
		result = map[string]any{"startOffsetMs": startOffsetMs, "endOffsetMs": endOffsetMs,
			"affected": affected, "protected": protected, "skipped": skipped}
		return nil
	})
	return result, err
}

// Undo reverts the most recent applied operation using its stored prior values.
func (s *Store) Undo(ctx context.Context, sessionID string) (map[string]any, error) {
	var opID, kind string
	var undoJSON, redoJSON string
	err := s.db.QueryRowContext(ctx,
		`SELECT id, kind, undo_json, redo_json FROM session_operations WHERE session_id=? AND undone=0 ORDER BY seq DESC LIMIT 1`,
		sessionID).Scan(&opID, &kind, &undoJSON, &redoJSON)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return map[string]any{"undone": false}, nil
		}
		return nil, err
	}
	var entries, redoEntries []map[string]any
	if err := json.Unmarshal([]byte(undoJSON), &entries); err != nil {
		return nil, err
	}
	if err := json.Unmarshal([]byte(redoJSON), &redoEntries); err != nil {
		return nil, err
	}
	err = s.tx(ctx, func(tx *sql.Tx) error {
		before, serr := snapshotCoverageTx(ctx, tx, sessionID)
		if serr != nil {
			return serr
		}
		for _, e := range entries {
			id, _ := e["id"].(string)
			var version int
			var curAutoStart, curAutoEnd, curAttemptStart, curAttemptEnd sql.NullInt64
			var curStartSource, curEndSource, curProcessing string
			if err := tx.QueryRowContext(ctx,
				`SELECT version, auto_start_ms, auto_end_ms, attempt_start_ms, attempt_end_ms,
				        COALESCE(start_source,''), COALESCE(end_source,''), COALESCE(processing_state,'')
				 FROM samples WHERE id=?`, id).Scan(&version, &curAutoStart, &curAutoEnd,
				&curAttemptStart, &curAttemptEnd, &curStartSource, &curEndSource, &curProcessing); err != nil {
				return err
			}
			ns, ne, st := nullInt64(nullInt64FromAny(e["start"])), nullInt64(nullInt64FromAny(e["end"])), "proposed"
			if raw, ok := e["state"].(string); ok && raw != "" {
				st = raw
			}
			neg, _ := e["negativeClass"].(string)
			note, _ := e["note"].(string)
			lbl, _ := e["correctedLabel"].(string)
			proc := versionSafeProcessing(entryString(e, "processingState", curProcessing))
			if _, err := tx.ExecContext(ctx,
				`UPDATE samples SET start_ms=?, end_ms=?, state=?, negative_class=?, note=?, corrected_label=?,
				 auto_start_ms=?, auto_end_ms=?, attempt_start_ms=?, attempt_end_ms=?,
				 start_source=?, end_source=?, processing_state=?,
				 edit_source=COALESCE(NULLIF(?,''), edit_source), version=version+1, updated_at_ms=? WHERE id=?`,
				ns, ne, st, neg, note, lbl,
				nullAny(entryNullInt(e, "autoStart", curAutoStart)), nullAny(entryNullInt(e, "autoEnd", curAutoEnd)),
				nullAny(entryNullInt(e, "attemptStart", curAttemptStart)), nullAny(entryNullInt(e, "attemptEnd", curAttemptEnd)),
				entryString(e, "startSource", curStartSource), entryString(e, "endSource", curEndSource), proc,
				esrcOf(e), NowMs(), id); err != nil {
				return err
			}
			nv, verr := nextAnnotationVersion(tx, id)
			if verr != nil {
				return verr
			}
			if _, err := tx.ExecContext(ctx,
				`UPDATE samples SET version=? WHERE id=?`, nv, id); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, created_at_ms)
				 VALUES(?,?,?,?,?,?,?,?,?,?)`,
				ids.New("svs"), id, nv, ns, ne, st, neg, note, "undo", NowMs()); err != nil {
				return err
			}
		}
		if kind != "negative_coverage" && !entriesReferenceCoverage(entries, before) && hasActiveCoverage(before) {
			if _, _, _, cerr := s.reconcileCoverageTx(ctx, tx, sessionID, NegativeCoverageOptions{}); cerr != nil && !errors.Is(cerr, ErrNotFound) {
				return cerr
			}
		}
		after, serr := snapshotCoverageTx(ctx, tx, sessionID)
		if serr != nil {
			return serr
		}
		if changed := diffCoverageSnapshots(before, after); len(changed) > 0 {
			ids := coverageIDsOf(before, after)
			uj, _ := json.Marshal(mergeCoverageEntries(entries, ids, changed, after))
			rj, _ := json.Marshal(mergeCoverageEntries(redoEntries, ids, changed, before))
			if _, err := tx.ExecContext(ctx,
				`UPDATE session_operations SET undo_json=?, redo_json=? WHERE id=?`, string(uj), string(rj), opID); err != nil {
				return err
			}
		}
		_, err := tx.ExecContext(ctx, `UPDATE session_operations SET undone=1 WHERE id=?`, opID)
		return err
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"undone": true, "entries": len(entries)}, nil
}

// Redo re-applies the most recently undone operation using stored redo values.
func (s *Store) Redo(ctx context.Context, sessionID string) (map[string]any, error) {
	var opID, kind, undoJSON, redoJSON string
	err := s.db.QueryRowContext(ctx,
		`SELECT id, kind, undo_json, redo_json FROM session_operations WHERE session_id=? AND undone=1 ORDER BY seq ASC LIMIT 1`,
		sessionID).Scan(&opID, &kind, &undoJSON, &redoJSON)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return map[string]any{"redone": false}, nil
		}
		return nil, err
	}
	var entries, undoEntries []map[string]any
	if err := json.Unmarshal([]byte(redoJSON), &entries); err != nil {
		return nil, err
	}
	if err := json.Unmarshal([]byte(undoJSON), &undoEntries); err != nil {
		return nil, err
	}
	if kind == "bulk_trim" {
		// Older bulk history stored the pre-trim approval in the redo entry.
		// Coverage entries never carry approval in a bulk redo.
		for _, entry := range entries {
			if entry["state"] == "reviewed" || entry["state"] == "exported" {
				entry["state"] = "proposed"
			}
		}
	}
	err = s.tx(ctx, func(tx *sql.Tx) error {
		before, serr := snapshotCoverageTx(ctx, tx, sessionID)
		if serr != nil {
			return serr
		}
		for _, e := range entries {
			id, _ := e["id"].(string)
			var ns, ne sql.NullInt64
			if v, ok := e["start"].(float64); ok {
				ns = sql.NullInt64{Int64: int64(v), Valid: true}
			}
			if v, ok := e["end"].(float64); ok {
				ne = sql.NullInt64{Int64: int64(v), Valid: true}
			}
			st := "proposed"
			if raw, ok := e["state"].(string); ok && raw != "" {
				st = raw
			}
			neg, _ := e["negativeClass"].(string)
			note, _ := e["note"].(string)
			lbl, _ := e["correctedLabel"].(string)
			var curAutoStart, curAutoEnd, curAttemptStart, curAttemptEnd sql.NullInt64
			var curStartSource, curEndSource, curProcessing string
			if err := tx.QueryRowContext(ctx,
				`SELECT auto_start_ms, auto_end_ms, attempt_start_ms, attempt_end_ms,
				        COALESCE(start_source,''), COALESCE(end_source,''), COALESCE(processing_state,'')
				 FROM samples WHERE id=?`, id).Scan(&curAutoStart, &curAutoEnd,
				&curAttemptStart, &curAttemptEnd, &curStartSource, &curEndSource, &curProcessing); err != nil {
				return err
			}
			proc := versionSafeProcessing(entryString(e, "processingState", curProcessing))
			nv, verr := nextAnnotationVersion(tx, id)
			if verr != nil {
				return verr
			}
			if _, err := tx.ExecContext(ctx,
				`UPDATE samples SET start_ms=?, end_ms=?, state=?, negative_class=?, note=?, corrected_label=?,
					 auto_start_ms=?, auto_end_ms=?, attempt_start_ms=?, attempt_end_ms=?,
					 start_source=?, end_source=?, processing_state=?,
					 edit_source=COALESCE(NULLIF(?,''), edit_source), version=?, updated_at_ms=? WHERE id=?`,
				ns, ne, st, neg, note, lbl,
				nullAny(entryNullInt(e, "autoStart", curAutoStart)), nullAny(entryNullInt(e, "autoEnd", curAutoEnd)),
				nullAny(entryNullInt(e, "attemptStart", curAttemptStart)), nullAny(entryNullInt(e, "attemptEnd", curAttemptEnd)),
				entryString(e, "startSource", curStartSource), entryString(e, "endSource", curEndSource), proc,
				esrcOf(e), nv, NowMs(), id); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, created_at_ms)
				 VALUES(?,?,?,?,?,?,?,?,?,?)`,
				ids.New("svs"), id, nv, ns, ne, st, neg, note, "redo", NowMs()); err != nil {
				return err
			}
		}
		if kind != "negative_coverage" && !entriesReferenceCoverage(entries, before) && hasActiveCoverage(before) {
			if _, _, _, cerr := s.reconcileCoverageTx(ctx, tx, sessionID, NegativeCoverageOptions{}); cerr != nil && !errors.Is(cerr, ErrNotFound) {
				return cerr
			}
		}
		after, serr := snapshotCoverageTx(ctx, tx, sessionID)
		if serr != nil {
			return serr
		}
		if changed := diffCoverageSnapshots(before, after); len(changed) > 0 {
			ids := coverageIDsOf(before, after)
			uj, _ := json.Marshal(mergeCoverageEntries(undoEntries, ids, changed, before))
			rj, _ := json.Marshal(mergeCoverageEntries(entries, ids, changed, after))
			if _, err := tx.ExecContext(ctx,
				`UPDATE session_operations SET undo_json=?, redo_json=? WHERE id=?`, string(uj), string(rj), opID); err != nil {
				return err
			}
		}
		_, err := tx.ExecContext(ctx, `UPDATE session_operations SET undone=0 WHERE id=?`, opID)
		return err
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"redone": true, "entries": len(entries)}, nil
}

// SessionOperations returns the persistent history for diagnostics.
func (s *Store) SessionOperations(ctx context.Context, sessionID string, limit int) ([]map[string]any, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.db.QueryContext(ctx,
		`SELECT seq, kind, payload_json, undone, created_at_ms FROM session_operations
		 WHERE session_id=? ORDER BY seq DESC LIMIT ?`, sessionID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var seq int
		var kind, payload string
		var undone bool
		var at int64
		if err := rows.Scan(&seq, &kind, &payload, &undone, &at); err != nil {
			return nil, err
		}
		out = append(out, map[string]any{"seq": seq, "kind": kind, "payload": json.RawMessage(payload), "undone": undone, "atMs": at})
	}
	return out, rows.Err()
}

func toPtr(v int64) *int64 { return &v }

func nullInt64FromAny(v any) *int64 {
	if f, ok := v.(float64); ok {
		x := int64(f)
		return &x
	}
	return nil
}

// entryNullInt preserves the current value when an older operation entry does
// not contain the optional field; an explicit null clears it.
func entryNullInt(e map[string]any, key string, current sql.NullInt64) sql.NullInt64 {
	v, ok := e[key]
	if !ok {
		return current
	}
	p := nullInt64FromAny(v)
	if p == nil {
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: *p, Valid: true}
}

func entryString(e map[string]any, key, current string) string {
	v, ok := e[key]
	if !ok {
		return current
	}
	s, _ := v.(string)
	return s
}

func versionSafeProcessing(target string) string {
	switch target {
	case "ready", "queued", "processing":
		return "outdated"
	default:
		return target
	}
}

var negativeClasses = map[string]bool{
	"idle": true, "transition": true, "button_reach": true,
	"unrelated_movement": true, "no_signer": true, "other": true, "unknown": true,
}

// CreateManualNegative creates a reviewable negative interval with full
// validation, revision and operation history. Undo marks it invalid; redo
// restores it as proposed. Source footage is never touched.
func (s *Store) CreateManualNegative(ctx context.Context, sessionID string, start, end int64, class, note string) (SampleDetail, error) {
	if !negativeClasses[class] {
		return SampleDetail{}, fmt.Errorf("%w: unknown negative class %q", ErrInvalidBoundary, class)
	}
	if start < 0 || end <= start {
		return SampleDetail{}, fmt.Errorf("%w: interval must be positive", ErrInvalidBoundary)
	}
	var id string
	err := s.tx(ctx, func(tx *sql.Tx) error {
		var sourceMs sql.NullInt64
		_ = tx.QueryRowContext(ctx,
			`SELECT duration_ms FROM media_assets WHERE session_id=? AND kind='source' ORDER BY created_at_ms DESC LIMIT 1`,
			sessionID).Scan(&sourceMs)
		if sourceMs.Valid && end > sourceMs.Int64 {
			return fmt.Errorf("%w: interval exceeds captured media", ErrInvalidBoundary)
		}
		var overlaps int
		_ = tx.QueryRowContext(ctx,
			`SELECT COUNT(*) FROM samples WHERE session_id=? AND state NOT IN ('invalid','skipped')
			 AND start_ms IS NOT NULL AND end_ms IS NOT NULL AND ? < end_ms AND ? > start_ms
			 AND NOT (label_ordinal=0 AND state='proposed' AND edit_source='automatic' AND algorithm_version=?)`,
			sessionID, start, end, NegativeCoverageAlgorithm).Scan(&overlaps)
		if overlaps > 0 {
			return fmt.Errorf("%w: interval overlaps an active annotation", ErrInvalidBoundary)
		}
		protected, err := overlapsRejectedAttempt(ctx, tx, sessionID, start, end)
		if err != nil {
			return err
		}
		if protected {
			return fmt.Errorf("%w: interval overlaps a protected rejected attempt", ErrInvalidBoundary)
		}
		var idx int
		_ = tx.QueryRowContext(ctx,
			`SELECT COALESCE(MAX(repetition_index),0)+1 FROM samples WHERE session_id=? AND label_ordinal=0`, sessionID).Scan(&idx)
		id = ids.New("smp")
		now := NowMs()
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms,
			 start_source, end_source, negative_class, note, edit_source, version, created_at_ms, updated_at_ms)
			 VALUES(?,?,0,?,'proposed',?,?, 'manual','manual', ?, ?, 'manual', 1, ?, ?)`,
			id, sessionID, idx, start, end, class, note, now, now); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, created_at_ms)
			 VALUES(?,?,1,?,?,'proposed',?,?,'manual',?)`,
			ids.New("svs"), id, start, end, class, note, now); err != nil {
			return err
		}
		undo := map[string]any{"id": id, "start": start, "end": end, "state": "invalid", "negativeClass": class, "note": note, "editSource": "manual"}
		redo := map[string]any{"id": id, "start": start, "end": end, "state": "proposed", "negativeClass": class, "note": note, "editSource": "manual"}
		undoEntries := []any{undo}
		redoEntries := []any{redo}
		_, covUndo, covRedo, cerr := s.reconcileCoverageTx(ctx, tx, sessionID, NegativeCoverageOptions{})
		if cerr != nil && !errors.Is(cerr, ErrNotFound) {
			return cerr
		}
		undoEntries = append(undoEntries, covUndo...)
		redoEntries = append(redoEntries, covRedo...)
		return s.recordOperationTx(ctx, tx, sessionID, "negative_create", []any{map[string]any{"id": id}}, undoEntries, redoEntries)
	})
	if err != nil {
		return SampleDetail{}, err
	}
	s.Audit(ctx, "negative.create", "sample", id, map[string]any{"class": class, "start": start, "end": end})
	return s.GetSample(ctx, id)
}
