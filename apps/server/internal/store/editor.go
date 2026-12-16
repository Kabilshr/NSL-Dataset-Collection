package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"nslcollector/internal/ids"
)

// Annotation foundation for the non-destructive review editor.
// Timestamps are integer milliseconds; intervals are half-open [start, end).

var (
	ErrInvalidBoundary = errors.New("invalid boundary")
	// ErrAnnotationConflict reports an overlap or protected rejected-claim
	// conflict. It wraps ErrInvalidBoundary for backward compatibility.
	ErrAnnotationConflict = fmt.Errorf("%w: annotation conflict", ErrInvalidBoundary)
	// ErrInvalidTransition reports a disallowed state transition. Invalid and
	// skipped annotations are terminal in this scope.
	ErrInvalidTransition = errors.New("invalid state transition")
	// ErrSourceDurationUnavailable reports that no positive authoritative
	// source-media duration is registered for the session. Interval mutations
	// and approvals that depend on the source upper bound must fail closed.
	ErrSourceDurationUnavailable = errors.New("source duration unavailable")
)

// SourceDuration returns the verified/estimated media duration for a session.
func (s *Store) SourceDuration(ctx context.Context, sessionID string) (int64, error) {
	return sourceDurationMs(ctx, s.db, sessionID)
}

func validateInterval(start, end, source int64) error {
	if start < 0 || end <= start {
		return fmt.Errorf("%w: start=%d end=%d", ErrInvalidBoundary, start, end)
	}
	if source <= 0 {
		return fmt.Errorf("%w: authoritative source duration is required", ErrSourceDurationUnavailable)
	}
	if end > source {
		return fmt.Errorf("%w: end %d exceeds source duration %d", ErrInvalidBoundary, end, source)
	}
	return nil
}

// overlaps checks active samples of the same session (any classification).
// Automatic coverage proposals are excluded so positives and manual annotations
// may expand into them; reconciliation then shrinks/invalidates coverage in the
// same transaction.

// activeOverlapCountTx is the final safety gate after reconciliation. Active
// annotations must never overlap, including automatic UNKNOWN rows.
func activeOverlapCountTx(ctx context.Context, tx *sql.Tx, sessionID string) (int, error) {
	var overlaps int
	err := tx.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM samples a JOIN samples b
		   ON a.session_id=b.session_id AND a.id<b.id
		 WHERE a.session_id=? AND a.state IN ('pending','provisional','proposed','reviewed','exported')
		   AND b.state IN ('pending','provisional','proposed','reviewed','exported')
		   AND a.start_ms IS NOT NULL AND a.end_ms IS NOT NULL
		   AND b.start_ms IS NOT NULL AND b.end_ms IS NOT NULL
		   AND a.start_ms < b.end_ms AND a.end_ms > b.start_ms`, sessionID).Scan(&overlaps)
	return overlaps, err
}

func (s *Store) overlaps(ctx context.Context, tx *sql.Tx, sessionID, sampleID string, start, end int64) (bool, error) {
	var n int
	err := tx.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM samples
		 WHERE session_id=? AND id<>? AND state IN ('pending','provisional','proposed','reviewed','exported')
		   AND start_ms IS NOT NULL AND end_ms IS NOT NULL AND ? < end_ms AND ? > start_ms
		   AND NOT (label_ordinal=0 AND state='proposed' AND edit_source='automatic' AND algorithm_version=?)`,
		sessionID, sampleID, start, end, NegativeCoverageAlgorithm).Scan(&n)
	return n > 0, err
}

func overlapsIntervals(start, end int64, other []interval) bool {
	for _, o := range other {
		if start < o.e && end > o.s {
			return true
		}
	}
	return false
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
	err := s.tx(ctx, func(tx *sql.Tx) error {
		var (
			curStart, curEnd, attemptStart, attemptEnd sql.NullInt64
			autoStart, autoEnd                         sql.NullInt64
			state                                      string
			version                                    int
			curNeg, curNote, curLabel                  string
			editSourceOf, anchorEventID, sessionID     string
			labelOrdinal                               int
			confidence                                 sql.NullFloat64
		)
		if err := tx.QueryRowContext(ctx,
			`SELECT session_id, label_ordinal, start_ms, end_ms, version, state, auto_start_ms, auto_end_ms,
			        attempt_start_ms, attempt_end_ms, negative_class, note, corrected_label, edit_source,
			        COALESCE(anchor_event_id,''), confidence
			 FROM samples WHERE id=?`,
			sampleID).Scan(&sessionID, &labelOrdinal, &curStart, &curEnd, &version, &state, &autoStart, &autoEnd,
			&attemptStart, &attemptEnd, &curNeg, &curNote, &curLabel, &editSourceOf, &anchorEventID, &confidence); err != nil {
			return err
		}
		if in.ExpectedVersion != version {
			return ErrVersionConflict
		}
		var correctedLabel *string
		if in.CorrectedLabel != nil {
			validated, verr := validateCorrectedLabel(ctx, tx, sessionID, labelOrdinal, *in.CorrectedLabel)
			if verr != nil {
				return verr
			}
			correctedLabel = validated
		}
		sourceMs, err := sourceDurationMs(ctx, tx, sessionID)
		if err != nil && !errors.Is(err, ErrSourceDurationUnavailable) {
			return err
		}
		tl, err := loadSessionTimeline(ctx, tx, sessionID)
		if err != nil {
			return err
		}
		window := deriveTrustedWindow(windowInput{
			LabelOrdinal: labelOrdinal, AnchorEventID: anchorEventID,
			AttemptStart: attemptStart, AttemptEnd: attemptEnd,
			AutoStart: autoStart, AutoEnd: autoEnd,
		}, sourceMs, tl)

		// Partial edits preserve the unspecified boundary.
		newStart, newEnd := toNullInt64(curStart), toNullInt64(curEnd)
		boundariesProvided := in.StartMs != nil || in.EndMs != nil
		boundariesChanged := false
		if boundariesProvided {
			if in.StartMs != nil {
				newStart = in.StartMs
			}
			if in.EndMs != nil {
				newEnd = in.EndMs
			}
			if newStart == nil || newEnd == nil {
				return ErrInvalidBoundary
			}
			boundariesChanged = (in.StartMs != nil && (!curStart.Valid || curStart.Int64 != *in.StartMs)) ||
				(in.EndMs != nil && (!curEnd.Valid || curEnd.Int64 != *in.EndMs))
		}
		if boundariesChanged {
			if labelOrdinal > 0 && !window.OK {
				return ErrWindowUnavailable
			}
			if err := validateInterval(*newStart, *newEnd, sourceMs); err != nil {
				return err
			}
			if labelOrdinal > 0 {
				if *newStart < window.Start || *newEnd > window.End {
					return fmt.Errorf("%w: start=%d end=%d window=%d-%d (%s)",
						ErrOutsideWindow, *newStart, *newEnd, window.Start, window.End, window.Source)
				}
			}
			overlapping, err := s.overlaps(ctx, tx, sessionID, sampleID, *newStart, *newEnd)
			if err != nil {
				return err
			}
			if overlapping {
				return fmt.Errorf("%w: active samples must not overlap", ErrAnnotationConflict)
			}
			rejected, err := overlapsRejectedAttempt(ctx, tx, sessionID, *newStart, *newEnd)
			if err != nil {
				return err
			}
			if rejected {
				return fmt.Errorf("%w: interval overlaps a protected rejected attempt", ErrAnnotationConflict)
			}
		}

		note := curNote
		if in.Note != nil {
			note = *in.Note
		}
		newState := state
		if in.State != nil {
			newState = *in.State
		}
		newNeg, newLabel := curNeg, curLabel
		if correctedLabel != nil {
			newLabel = *correctedLabel
		}
		if in.NegativeClass != nil {
			newNeg = *in.NegativeClass
			if labelOrdinal != 0 || !negativeClasses[newNeg] {
				return fmt.Errorf("%w: invalid negative classification", ErrInvalidBoundary)
			}
		}

		changed := boundariesChanged ||
			(in.Note != nil && *in.Note != curNote) ||
			(correctedLabel != nil && *correctedLabel != curLabel) ||
			(in.NegativeClass != nil && *in.NegativeClass != curNeg) ||
			(in.State != nil && *in.State != state)
		if state == "invalid" || state == "skipped" {
			if !changed {
				return nil // terminal no-op
			}
			return fmt.Errorf("%w: %s annotations are terminal", ErrInvalidTransition, state)
		}
		if !changed {
			return nil
		}

		approving := newState == "reviewed" && state != "reviewed"
		if approving && !boundariesChanged {
			if newStart == nil || newEnd == nil {
				return fmt.Errorf("%w: reviewed requires a bounded interval", ErrInvalidBoundary)
			}
			if labelOrdinal > 0 && !window.OK {
				return ErrWindowUnavailable
			}
			if err := validateInterval(*newStart, *newEnd, sourceMs); err != nil {
				return err
			}
			if labelOrdinal > 0 {
				if *newStart < window.Start || *newEnd > window.End {
					return fmt.Errorf("%w: start=%d end=%d window=%d-%d (%s)",
						ErrOutsideWindow, *newStart, *newEnd, window.Start, window.End, window.Source)
				}
			}
			overlapping, err := s.overlaps(ctx, tx, sessionID, sampleID, *newStart, *newEnd)
			if err != nil {
				return err
			}
			if overlapping {
				return fmt.Errorf("%w: active samples must not overlap", ErrAnnotationConflict)
			}
			rejected, err := overlapsRejectedAttempt(ctx, tx, sessionID, *newStart, *newEnd)
			if err != nil {
				return err
			}
			if rejected {
				return fmt.Errorf("%w: interval overlaps a protected rejected attempt", ErrAnnotationConflict)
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
		newVersion, err := nextAnnotationVersion(tx, sampleID)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx,
			`UPDATE samples SET start_ms=?, end_ms=?, state=?, negative_class=COALESCE(?, negative_class), note=?,
			 corrected_label=COALESCE(?, corrected_label), edit_source=?,
			 processing_state=CASE WHEN processing_state IN ('ready','queued','processing') THEN 'outdated' ELSE processing_state END,
			 version=?, updated_at_ms=? WHERE id=?`,
			nullInt64(newStart), nullInt64(newEnd), newState, in.NegativeClass, note, correctedLabel, provenance, newVersion, NowMs(), sampleID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, confidence, created_at_ms)
			 VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
			ids.New("svs"), sampleID, newVersion, nullInt64(newStart), nullInt64(newEnd), newState,
			newNeg, note, source, nullableFloat(confidence), NowMs()); err != nil {
			return err
		}
		var undoEntries, redoEntries []any
		var us, ue any
		if curStart.Valid {
			us = curStart.Int64
		}
		if curEnd.Valid {
			ue = curEnd.Int64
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
		// Coverage is reconciled inside the same transaction; its changes are
		// folded into this edit's undo/redo arrays, never a separate operation.
		if boundariesChanged || in.State != nil || in.NegativeClass != nil {
			var releases []interval
			if labelOrdinal > 0 {
				if curStart.Valid && newStart != nil && *newStart > curStart.Int64 {
					releases = append(releases, interval{curStart.Int64, *newStart})
				}
				if curEnd.Valid && newEnd != nil && *newEnd < curEnd.Int64 {
					releases = append(releases, interval{*newEnd, curEnd.Int64})
				}
			}
			_, covUndo, covRedo, cerr := s.reconcileCoverageTx(ctx, tx, sessionID, NegativeCoverageOptions{releases: releases})
			if cerr != nil && !errors.Is(cerr, ErrNotFound) && !errors.Is(cerr, ErrSourceDurationUnavailable) {
				return cerr
			}
			undoEntries = append(undoEntries, covUndo...)
			redoEntries = append(redoEntries, covRedo...)
			overlaps, oerr := activeOverlapCountTx(ctx, tx, sessionID)
			if oerr != nil {
				return oerr
			}
			if overlaps > 0 {
				return fmt.Errorf("%w: reconciliation left %d overlapping active annotation(s)", ErrAnnotationConflict, overlaps)
			}
		}
		if len(undoEntries) > 0 {
			if err := s.recordOperationTx(ctx, tx, sessionID, "edit", map[string]any{"id": sampleID}, undoEntries, redoEntries); err != nil {
				return err
			}
		}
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
	var attemptStart, attemptEnd sql.NullInt64
	var version, labelOrdinal int
	var state, sessionID, anchorEventID string
	if err := s.db.QueryRowContext(ctx,
		`SELECT auto_start_ms, auto_end_ms, attempt_start_ms, attempt_end_ms, version, state, session_id,
		        label_ordinal, COALESCE(anchor_event_id,'')
		 FROM samples WHERE id=?`,
		sampleID).Scan(&autoStart, &autoEnd, &attemptStart, &attemptEnd, &version, &state, &sessionID,
		&labelOrdinal, &anchorEventID); err != nil {
		return SampleDetail{}, err
	}
	if !autoStart.Valid || !autoEnd.Valid {
		return SampleDetail{}, fmt.Errorf("%w: no automatic proposal stored for this sample", ErrInvalidBoundary)
	}
	if expectedVersion != version {
		return SampleDetail{}, ErrVersionConflict
	}
	if state == "invalid" || state == "skipped" {
		return SampleDetail{}, fmt.Errorf("%w: %s annotations are terminal", ErrInvalidTransition, state)
	}
	if labelOrdinal > 0 {
		sourceMs, err := sourceDurationMs(ctx, s.db, sessionID)
		if err != nil && !errors.Is(err, ErrSourceDurationUnavailable) {
			return SampleDetail{}, err
		}
		tl, err := loadSessionTimeline(ctx, s.db, sessionID)
		if err != nil {
			return SampleDetail{}, err
		}
		w := deriveTrustedWindow(windowInput{
			LabelOrdinal: labelOrdinal, AnchorEventID: anchorEventID,
			AttemptStart: attemptStart, AttemptEnd: attemptEnd,
			AutoStart: autoStart, AutoEnd: autoEnd,
		}, sourceMs, tl)
		if !w.OK {
			return SampleDetail{}, fmt.Errorf("%w: stored automatic proposal is outside the trusted edit window", ErrWindowUnavailable)
		}
		if autoStart.Int64 < w.Start || autoEnd.Int64 > w.End {
			return SampleDetail{}, fmt.Errorf("%w: stored automatic proposal %d-%d is outside the trusted edit window %d-%d (%s)",
				ErrOutsideWindow, autoStart.Int64, autoEnd.Int64, w.Start, w.End, w.Source)
		}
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
	signID = canonicalVocabularyText(signID)
	if signID == "" {
		return SampleDetail{}, fmt.Errorf("%w: signId is required", ErrInvalidLabel)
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
	// Validate against the session's canonical vocabulary snapshot (legacy
	// import fallback only when the session has no snapshot rows).
	_, _, found, err := resolveSessionSignLabels(ctx, s.db, sessionID, signID)
	if err != nil {
		return SampleDetail{}, err
	}
	if !found {
		return SampleDetail{}, fmt.Errorf("%w: sign %q does not exist in the session vocabulary", ErrInvalidLabel, signID)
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
		if verr := s.validateHistoryEntriesTx(ctx, tx, sessionID, entries); verr != nil {
			return verr
		}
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
				 edit_source=COALESCE(NULLIF(?,''), edit_source), updated_at_ms=? WHERE id=?`,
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
			if _, _, _, cerr := s.reconcileCoverageTx(ctx, tx, sessionID, NegativeCoverageOptions{}); cerr != nil && !errors.Is(cerr, ErrNotFound) && !errors.Is(cerr, ErrSourceDurationUnavailable) {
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
		if verr := s.validateHistoryEntriesTx(ctx, tx, sessionID, entries); verr != nil {
			return verr
		}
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
			if _, _, _, cerr := s.reconcileCoverageTx(ctx, tx, sessionID, NegativeCoverageOptions{}); cerr != nil && !errors.Is(cerr, ErrNotFound) && !errors.Is(cerr, ErrSourceDurationUnavailable) {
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

type historyEntryCheck struct {
	entry           map[string]any
	id              string
	sessionID       string
	labelOrdinal    int
	currentState    string
	curStart        sql.NullInt64
	curEnd          sql.NullInt64
	ns              sql.NullInt64
	ne              sql.NullInt64
	targetState     string
	boundsChanged   bool
	restoreReviewed bool
	curAutoStart    sql.NullInt64
	curAutoEnd      sql.NullInt64
	curAttemptStart sql.NullInt64
	curAttemptEnd   sql.NullInt64
	anchorEventID   string
	editSource      string
	algorithm       string
}

type historyProjectionRow struct {
	labelOrdinal int
	state        string
	start        sql.NullInt64
	end          sql.NullInt64
	editSource   string
	algorithm    string
}

func entryTargetBounds(e map[string]any) (sql.NullInt64, sql.NullInt64) {
	var ns, ne sql.NullInt64
	if p := nullInt64FromAny(e["start"]); p != nil {
		ns = sql.NullInt64{Int64: *p, Valid: true}
	}
	if p := nullInt64FromAny(e["end"]); p != nil {
		ne = sql.NullInt64{Int64: *p, Valid: true}
	}
	return ns, ne
}

func entryTargetState(e map[string]any) string {
	if raw, ok := e["state"].(string); ok && raw != "" {
		return raw
	}
	return "proposed"
}

func sameNullBounds(current, target sql.NullInt64) bool {
	if !current.Valid && !target.Valid {
		return true
	}
	return current.Valid && target.Valid && current.Int64 == target.Int64
}

func historyActiveState(state string) bool {
	switch state {
	case "pending", "provisional", "proposed", "reviewed", "exported":
		return true
	default:
		return false
	}
}

func historyProjectionOverlaps(rows map[string]historyProjectionRow, selfID string, start, end int64) bool {
	for id, r := range rows {
		if id == selfID || !historyActiveState(r.state) || !r.start.Valid || !r.end.Valid {
			continue
		}
		if r.labelOrdinal == 0 && r.state == "proposed" && r.editSource == "automatic" && r.algorithm == NegativeCoverageAlgorithm {
			continue
		}
		if start < r.end.Int64 && end > r.start.Int64 {
			return true
		}
	}
	return false
}

// validateHistoryEntriesTx gates undo/redo history before writes. Boundary
// changes and reactivating an inactive annotation require an authoritative
// source duration. Reactivations rerun the current window, source bounds,
// overlap and protected rejected-attempt checks. Metadata-only history and safe
// approval downgrades (reviewed -> proposed with unchanged bounds) remain
// available without source duration.
func (s *Store) validateHistoryEntriesTx(ctx context.Context, tx *sql.Tx, sessionID string, entries []map[string]any) error {
	sourceMs, sourceErr := sourceDurationMs(ctx, tx, sessionID)
	if sourceErr != nil && !errors.Is(sourceErr, ErrSourceDurationUnavailable) {
		return sourceErr
	}
	sourceAvailable := sourceErr == nil

	checks := make([]historyEntryCheck, 0, len(entries))
	anyRestore := false
	for _, e := range entries {
		id, _ := e["id"].(string)
		if id == "" {
			continue
		}
		c := historyEntryCheck{entry: e, id: id, targetState: entryTargetState(e)}
		c.ns, c.ne = entryTargetBounds(e)
		var rowSession string
		err := tx.QueryRowContext(ctx,
			`SELECT session_id, label_ordinal, state, start_ms, end_ms,
			        auto_start_ms, auto_end_ms, attempt_start_ms, attempt_end_ms,
			        COALESCE(anchor_event_id,''), COALESCE(edit_source,''), COALESCE(algorithm_version,'')
			 FROM samples WHERE id=?`, id).Scan(&rowSession, &c.labelOrdinal, &c.currentState,
			&c.curStart, &c.curEnd, &c.curAutoStart, &c.curAutoEnd, &c.curAttemptStart, &c.curAttemptEnd,
			&c.anchorEventID, &c.editSource, &c.algorithm)
		if errors.Is(err, sql.ErrNoRows) {
			if !sourceAvailable {
				return sourceErr
			}
			continue
		}
		if err != nil {
			return err
		}
		c.sessionID = rowSession
		c.boundsChanged = !sameNullBounds(c.curStart, c.ns) || !sameNullBounds(c.curEnd, c.ne)
		c.restoreReviewed = c.targetState == "reviewed" && (c.currentState != "reviewed" || c.boundsChanged)
		restoreActive := historyActiveState(c.targetState) && !historyActiveState(c.currentState)
		if c.boundsChanged || restoreActive || c.restoreReviewed {
			if !sourceAvailable {
				return sourceErr
			}
		}
		if restoreActive || c.restoreReviewed || (historyActiveState(c.targetState) && c.boundsChanged) {
			anyRestore = true
		}
		checks = append(checks, c)
	}
	if !anyRestore {
		return nil
	}

	timelines := map[string]*sessionTimeline{}
	projections := map[string]map[string]historyProjectionRow{}
	loadTimeline := func(sid string) (*sessionTimeline, error) {
		if tl, ok := timelines[sid]; ok {
			return tl, nil
		}
		tl, err := loadSessionTimeline(ctx, tx, sid)
		if err != nil {
			return nil, err
		}
		timelines[sid] = tl
		return tl, nil
	}
	loadProjection := func(sid string) (map[string]historyProjectionRow, error) {
		if p, ok := projections[sid]; ok {
			return p, nil
		}
		rows, err := tx.QueryContext(ctx,
			`SELECT id, label_ordinal, state, start_ms, end_ms,
			        COALESCE(edit_source,''), COALESCE(algorithm_version,'')
			 FROM samples WHERE session_id=?`, sid)
		if err != nil {
			return nil, err
		}
		proj := map[string]historyProjectionRow{}
		for rows.Next() {
			var id string
			var r historyProjectionRow
			if err := rows.Scan(&id, &r.labelOrdinal, &r.state, &r.start, &r.end, &r.editSource, &r.algorithm); err != nil {
				rows.Close()
				return nil, err
			}
			proj[id] = r
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, err
		}
		rows.Close()
		for _, c := range checks {
			if c.sessionID != sid {
				continue
			}
			r, ok := proj[c.id]
			if !ok {
				continue
			}
			r.labelOrdinal = c.labelOrdinal
			r.state = c.targetState
			r.start = c.ns
			r.end = c.ne
			if esrc := esrcOf(c.entry); esrc != "" {
				r.editSource = esrc
			}
			proj[c.id] = r
		}
		projections[sid] = proj
		return proj, nil
	}

	for _, c := range checks {
		restoreActive := historyActiveState(c.targetState) && !historyActiveState(c.currentState)
		if !restoreActive && !c.restoreReviewed && !(historyActiveState(c.targetState) && c.boundsChanged) {
			continue
		}
		// History can restore older, unbounded or out-of-window legacy values,
		// including undoing an explicit repair. Preserve those audited states,
		// but never let a bounded active interval claim protected footage.
		if !restoreActive && !c.restoreReviewed && c.boundsChanged {
			if !c.ns.Valid || !c.ne.Valid {
				continue
			}
			proj, err := loadProjection(c.sessionID)
			if err != nil {
				return err
			}
			if historyProjectionOverlaps(proj, c.id, c.ns.Int64, c.ne.Int64) {
				return fmt.Errorf("%w: active samples must not overlap", ErrAnnotationConflict)
			}
			rejected, err := overlapsRejectedAttempt(ctx, tx, c.sessionID, c.ns.Int64, c.ne.Int64)
			if err != nil {
				return err
			}
			if rejected {
				return fmt.Errorf("%w: interval overlaps a protected rejected attempt", ErrAnnotationConflict)
			}
			continue
		}
		if !c.ns.Valid || !c.ne.Valid {
			return fmt.Errorf("%w: reviewed requires a bounded interval", ErrInvalidBoundary)
		}
		if c.labelOrdinal > 0 {
			tl, err := loadTimeline(c.sessionID)
			if err != nil {
				return err
			}
			w := deriveTrustedWindow(windowInput{
				LabelOrdinal: c.labelOrdinal, AnchorEventID: c.anchorEventID,
				AttemptStart: entryNullInt(c.entry, "attemptStart", c.curAttemptStart),
				AttemptEnd:   entryNullInt(c.entry, "attemptEnd", c.curAttemptEnd),
				AutoStart:    entryNullInt(c.entry, "autoStart", c.curAutoStart),
				AutoEnd:      entryNullInt(c.entry, "autoEnd", c.curAutoEnd),
			}, sourceMs, tl)
			if !w.OK {
				return ErrWindowUnavailable
			}
			if err := validateInterval(c.ns.Int64, c.ne.Int64, sourceMs); err != nil {
				return err
			}
			if c.ns.Int64 < w.Start || c.ne.Int64 > w.End {
				return fmt.Errorf("%w: start=%d end=%d window=%d-%d (%s)",
					ErrOutsideWindow, c.ns.Int64, c.ne.Int64, w.Start, w.End, w.Source)
			}
		} else {
			if err := validateInterval(c.ns.Int64, c.ne.Int64, sourceMs); err != nil {
				return err
			}
		}
		proj, err := loadProjection(c.sessionID)
		if err != nil {
			return err
		}
		if historyProjectionOverlaps(proj, c.id, c.ns.Int64, c.ne.Int64) {
			return fmt.Errorf("%w: active samples must not overlap", ErrAnnotationConflict)
		}
		rejected, err := overlapsRejectedAttempt(ctx, tx, c.sessionID, c.ns.Int64, c.ne.Int64)
		if err != nil {
			return err
		}
		if rejected {
			return fmt.Errorf("%w: interval overlaps a protected rejected attempt", ErrAnnotationConflict)
		}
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
		sourceMs, err := sourceDurationMs(ctx, tx, sessionID)
		if err != nil {
			return err
		}
		if end > sourceMs {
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
		if cerr != nil && !errors.Is(cerr, ErrNotFound) && !errors.Is(cerr, ErrSourceDurationUnavailable) {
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
