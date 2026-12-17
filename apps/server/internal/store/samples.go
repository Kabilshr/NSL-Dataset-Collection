package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"nslcollector/internal/ids"
)

var ErrVersionConflict = errors.New("sample version conflict")

// ErrProposalSkipped reports that an automatic proposal was intentionally not
// applied because it was invalid bound or overlapped an active annotation.
var ErrProposalSkipped = errors.New("proposal skipped")

// ErrRepairConflict reports that boundary repair could not safely reconcile the
// session without changing protected annotations or creating an overlap.
var ErrRepairConflict = errors.New("boundary repair conflict")

func (s *Store) sampleColumns() string {
	return `sm.id, sm.session_id, sm.label_ordinal, COALESCE(sl.sign_id,''), COALESCE(sl.label_ne,''),
		sm.repetition_index, sm.state, sm.start_ms, sm.end_ms, sm.start_source, sm.end_source,
		sm.confidence, sm.uncertainty_ms, sm.negative_class, sm.version, sm.created_at_ms, sm.updated_at_ms,
		sm.note, COALESCE(sl.label_en,''), sm.corrected_label, sm.auto_start_ms, sm.auto_end_ms,
		sm.attempt_start_ms, sm.attempt_end_ms, sm.edit_source, sm.processing_state, COALESCE(sm.algorithm_version,''),
		sm.anchor_event_id`
}

func scanSample(sc interface{ Scan(...any) error }) (Sample, error) {
	var v Sample
	var start, end, unc sql.NullInt64
	var conf sql.NullFloat64
	err := sc.Scan(&v.ID, &v.SessionID, &v.LabelOrdinal, &v.SignID, &v.LabelNe, &v.RepetitionIndex, &v.State,
		&start, &end, &v.StartSource, &v.EndSource, &conf, &unc, &v.NegativeClass, &v.Version, &v.CreatedAtMs, &v.UpdatedAtMs, &v.Note,
		&v.ExpectedLabelEn, &v.CorrectedLabel, &v.AutoStartMs, &v.AutoEndMs, &v.AttemptStartMs, &v.AttemptEndMs,
		&v.EditSource, &v.ProcessingState, &v.AlgorithmVersion, &v.AnchorEventID)
	if err != nil {
		return v, err
	}
	v.StartMs, v.EndMs, v.UncertaintyMs = toNullInt64(start), toNullInt64(end), toNullInt64(unc)
	v.Confidence = toNullFloat(conf)
	return v, nil
}

func (s *Store) ListSamples(ctx context.Context, sessionID, state, negative string, limit, offset int) ([]Sample, int, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	where := []string{"1=1"}
	args := []any{}
	if sessionID != "" {
		where = append(where, "sm.session_id=?")
		args = append(args, sessionID)
	}
	if state != "" {
		where = append(where, "sm.state=?")
		args = append(args, state)
	}
	if negative != "" {
		where = append(where, "sm.negative_class=?")
		args = append(args, negative)
	}
	clause := strings.Join(where, " AND ")
	var total int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM samples sm WHERE `+clause, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	q := `SELECT ` + s.sampleColumns() + ` FROM samples sm
		LEFT JOIN session_labels sl ON sl.session_id=sm.session_id AND sl.ordinal=sm.label_ordinal
		WHERE ` + clause + ` ORDER BY sm.created_at_ms, sm.label_ordinal, sm.repetition_index, sm.id LIMIT ? OFFSET ?`
	rows, err := s.db.QueryContext(ctx, q, append(args, limit, offset)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []Sample{}
	for rows.Next() {
		v, err := scanSample(rows)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, v)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	s.attachEditWindows(ctx, out)
	return out, total, nil
}

func (s *Store) GetSample(ctx context.Context, id string) (SampleDetail, error) {
	q := `SELECT ` + s.sampleColumns() + ` FROM samples sm
		LEFT JOIN session_labels sl ON sl.session_id=sm.session_id AND sl.ordinal=sm.label_ordinal WHERE sm.id=?`
	d := SampleDetail{Versions: []SampleVersion{}}
	sm, err := scanSample(s.db.QueryRowContext(ctx, q, id))
	d.Note = sm.Note
	if err != nil {
		return d, err
	}
	d.Sample = sm
	// Effective label resolution: corrected label wins when present.
	d.Sample.EffectiveSignID = sm.SignID
	d.Sample.EffectiveLabelNe = sm.LabelNe
	d.Sample.EffectiveLabelEn = sm.ExpectedLabelEn
	if sm.CorrectedLabel != "" {
		corrected := canonicalVocabularyText(sm.CorrectedLabel)
		ne, en, found, cerr := resolveSessionSignLabels(ctx, s.db, sm.SessionID, corrected)
		if cerr != nil {
			return d, cerr
		}
		if found {
			d.Sample.EffectiveSignID = corrected
			d.Sample.EffectiveLabelNe = canonicalVocabularyText(ne)
			d.Sample.EffectiveLabelEn = canonicalVocabularyText(en)
		}
	}
	var anchorEvent string
	if sm.AnchorEventID != "" {
		anchorEvent = sm.AnchorEventID
	}
	if anchorEvent != "" || sm.AlgorithmVersion != "" {
		d.Provenance = map[string]any{"anchorEventId": anchorEvent, "algorithmVersion": sm.AlgorithmVersion}
	}
	var rel, model, modelVersion string
	if err := s.db.QueryRowContext(ctx,
		`SELECT relpath, model, model_version FROM media_assets WHERE session_id=? AND kind='features' ORDER BY created_at_ms DESC LIMIT 1`,
		sm.SessionID).Scan(&rel, &model, &modelVersion); err == nil {
		d.FeaturesPath, d.Model, d.FeaturesVersion = rel, model, modelVersion
	}
	if clipAsset, cerr := s.CurrentSampleAsset(ctx, sm.SessionID, id, "clip", sm.Version); cerr == nil {
		d.ClipPath = clipAsset.RelPath
	}
	d.Versions, _ = s.SampleVersions(ctx, id)
	one := []Sample{d.Sample}
	s.attachEditWindows(ctx, one)
	d.Sample = one[0]
	return d, nil
}

func (s *Store) SampleVersions(ctx context.Context, sampleID string) ([]SampleVersion, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT sample_id, version, start_ms, end_ms, state, negative_class, note, source, confidence, created_at_ms
		 FROM sample_versions WHERE sample_id=? ORDER BY version DESC`, sampleID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SampleVersion{}
	for rows.Next() {
		var v SampleVersion
		var start, end sql.NullInt64
		var conf sql.NullFloat64
		if err := rows.Scan(&v.SampleID, &v.Version, &start, &end, &v.State, &v.NegativeClass, &v.Note, &v.Source, &conf, &v.CreatedAtMs); err != nil {
			return nil, err
		}
		v.StartMs, v.EndMs = toNullInt64(start), toNullInt64(end)
		v.Confidence = toNullFloat(conf)
		out = append(out, v)
	}
	return out, rows.Err()
}

var manualStates = map[string]bool{"proposed": true, "reviewed": true, "invalid": true, "skipped": true}

func (s *Store) UpdateSample(ctx context.Context, id string, in SampleUpdate) (SampleDetail, error) {
	if in.State != nil && !manualStates[*in.State] {
		return SampleDetail{}, fmt.Errorf("%w: state %q cannot be set manually", ErrInvalidTransition, *in.State)
	}
	return s.EditAnnotation(ctx, id, in, "manual")

}

func (s *Store) PendingSamples(ctx context.Context, sessionID string) ([]Sample, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT `+s.sampleColumns()+` FROM samples sm
		 LEFT JOIN session_labels sl ON sl.session_id=sm.session_id AND sl.ordinal=sm.label_ordinal
		 WHERE sm.session_id=? AND sm.state='pending' ORDER BY sm.label_ordinal, sm.repetition_index`, sessionID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Sample{}
	for rows.Next() {
		v, err := scanSample(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// ApplyProposal writes an automatic boundary proposal (never auto-approves).
// It refuses to overwrite reviewer-edited (manual/bulk) pending or provisional
// annotations, overlap an active annotation (manual/approved negatives and
// other samples) or a protected rejected attempt, and reconciles automatic
// coverage inside the same transaction.
func (s *Store) ApplyProposal(ctx context.Context, id string, start, end, attemptStart, attemptEnd int64, conf float64, uncertaintyMs int64, negativeClass, algorithm string) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		var sessionID, curState, editSource string
		var version int
		if err := tx.QueryRowContext(ctx,
			`SELECT session_id, state, version, COALESCE(edit_source,'') FROM samples WHERE id=?`, id).
			Scan(&sessionID, &curState, &version, &editSource); err != nil {
			return err
		}
		if curState != "pending" && curState != "provisional" {
			return nil
		}
		if editSource == "manual" || editSource == "bulk" {
			// A bounds-only reviewer edit keeps pending/provisional state, so
			// provenance is the transactional protection against background
			// proposals replacing saved human bounds.
			return fmt.Errorf("%w: annotation has reviewer-edited bounds", ErrProposalSkipped)
		}
		sourceMs, err := sourceDurationMs(ctx, tx, sessionID)
		if err != nil {
			return err
		}
		attemptStart = max(0, attemptStart)
		attemptEnd = min(attemptEnd, sourceMs)
		start, end = max(start, attemptStart), min(end, attemptEnd)
		if end <= start {
			return fmt.Errorf("%w: interval is empty or inverted", ErrProposalSkipped)
		}
		overlapping, err := s.overlaps(ctx, tx, sessionID, id, start, end)
		if err != nil {
			return err
		}
		if overlapping {
			// A proposal must never overwrite or overlap a protected/human
			// annotation. Surface the skip instead of pretending it succeeded.
			return fmt.Errorf("%w: overlaps an active annotation", ErrProposalSkipped)
		}
		rejected, err := overlapsRejectedAttempt(ctx, tx, sessionID, start, end)
		if err != nil {
			return err
		}
		if rejected {
			// Equal-time accepted/rejected anchors can derive the identical
			// canonical interval; never propose over a protected rejection.
			return fmt.Errorf("%w: overlaps a protected rejected attempt", ErrProposalSkipped)
		}
		ver := version + 1
		now := NowMs()
		if _, err := tx.ExecContext(ctx,
			`UPDATE samples SET state='proposed', start_ms=?, end_ms=?, start_source='proposal', end_source='proposal',
			 auto_start_ms=?, auto_end_ms=?, attempt_start_ms=?, attempt_end_ms=?,
			 confidence=?, uncertainty_ms=?, negative_class=?, algorithm_version=?, version=?, updated_at_ms=? WHERE id=?`,
			start, end, start, end, attemptStart, attemptEnd, conf, uncertaintyMs, negativeClass, algorithm, ver, now, id); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, confidence, created_at_ms)
			 VALUES(?,?,?,?,?,'proposed',?,'automatic proposal; review required','proposal',?,?)`,
			ids.New("svs"), id, ver, start, end, negativeClass, conf, now); err != nil {
			return err
		}
		if _, _, _, cerr := s.reconcileCoverageTx(ctx, tx, sessionID, NegativeCoverageOptions{}); cerr != nil && !errors.Is(cerr, ErrNotFound) && !errors.Is(cerr, ErrSourceDurationUnavailable) {
			return cerr
		}
		return nil
	})
}

// CreateNegativeCandidate adds a reviewable negative sample (labelOrdinal 0).
func (s *Store) CreateNegativeCandidate(ctx context.Context, sessionID string, start, end int64, class string, conf float64, uncertainty int64, algorithm string) (string, error) {
	var id string
	err := s.tx(ctx, func(tx *sql.Tx) error {
		sourceMs, err := sourceDurationMs(ctx, tx, sessionID)
		if err != nil {
			return err
		}
		if err := validateInterval(start, end, sourceMs); err != nil {
			return err
		}
		var idx int
		if err := tx.QueryRowContext(ctx,
			`SELECT COALESCE(MAX(repetition_index),0)+1 FROM samples WHERE session_id=? AND label_ordinal=0`, sessionID).Scan(&idx); err != nil {
			return err
		}
		id = ids.New("smp")
		now := NowMs()
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms, start_source, end_source,
			 confidence, uncertainty_ms, negative_class, algorithm_version, version, created_at_ms, updated_at_ms)
			 VALUES(?,?,0,?,'proposed',?,?,'proposal','proposal',?,?,?,?,1,?,?)`,
			id, sessionID, idx, start, end, conf, uncertainty, class, algorithm, now, now); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx,
			`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, confidence, created_at_ms)
			 VALUES(?,?,1,?,?,'proposed',?,'negative candidate; review required','proposal',?,?)`,
			ids.New("svs"), id, start, end, class, conf, now)
		return err
	})
	return id, err
}

// CountNegativeCandidates reports how many automatic negatives exist for a session.
func (s *Store) CountNegativeCandidates(ctx context.Context, sessionID, algorithm string, out *int) error {
	return s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM samples WHERE session_id=? AND label_ordinal=0 AND algorithm_version=?`,
		sessionID, algorithm).Scan(out)
}

type ExportRow struct {
	Sample
	ParticipantID    string
	ParticipantCode  string
	LabelEn          string
	SourceRelPath    string
	EffectiveSignID  string
	EffectiveLabelNe string
	EffectiveLabelEn string
}

// resolveEffective fills effective labels from the corrected sign when present,
// falling back to the expected session snapshot. It uses the same canonical
// snapshot/legacy-import resolution as filename allocation so manifest labels
// and allocated basenames cannot disagree.
func (s *Store) resolveEffective(ctx context.Context, row *ExportRow) error {
	row.EffectiveSignID = row.SignID
	row.EffectiveLabelNe = row.LabelNe
	row.EffectiveLabelEn = row.LabelEn
	if row.CorrectedLabel == "" {
		return nil
	}
	corrected := canonicalVocabularyText(row.CorrectedLabel)
	ne, en, found, err := resolveSessionSignLabels(ctx, s.db, row.SessionID, corrected)
	if err != nil {
		return err
	}
	if !found {
		return fmt.Errorf("%w: sign %q does not exist in the session vocabulary", ErrInvalidLabel, corrected)
	}
	row.EffectiveSignID = corrected
	row.EffectiveLabelNe = canonicalVocabularyText(ne)
	row.EffectiveLabelEn = canonicalVocabularyText(en)
	return nil
}

// exportSessionCheck caches the timeline evidence used to reject reviewed rows
// whose boundaries are no longer trustworthy or conflict with other claims.
type exportSessionCheck struct {
	timeline *sessionTimeline
	sourceMs int64
	sourceOK bool
	active   []exportInterval
	rejected []interval
}

type exportInterval struct {
	id    string
	start int64
	end   int64
}

func (s *Store) loadExportSessionCheck(ctx context.Context, sessionID string) (*exportSessionCheck, error) {
	tl, err := loadSessionTimeline(ctx, s.db, sessionID)
	if err != nil {
		return nil, err
	}
	source, sourceErr := sourceDurationMs(ctx, s.db, sessionID)
	if sourceErr != nil && !errors.Is(sourceErr, ErrSourceDurationUnavailable) {
		return nil, sourceErr
	}
	chk := &exportSessionCheck{timeline: tl, sourceMs: source, sourceOK: sourceErr == nil}
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, start_ms, end_ms FROM samples
		 WHERE session_id=? AND state IN ('pending','provisional','proposed','reviewed','exported')
		   AND start_ms IS NOT NULL AND end_ms IS NOT NULL
		   AND NOT (label_ordinal=0 AND state='proposed' AND edit_source='automatic' AND algorithm_version=?)`,
		sessionID, NegativeCoverageAlgorithm)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var v exportInterval
		if err := rows.Scan(&v.id, &v.start, &v.end); err != nil {
			rows.Close()
			return nil, err
		}
		chk.active = append(chk.active, v)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	rej, err := s.db.QueryContext(ctx, rejectedAttemptWindows, sessionID)
	if err != nil {
		return nil, err
	}
	for rej.Next() {
		var r interval
		if err := rej.Scan(&r.s, &r.e); err != nil {
			rej.Close()
			return nil, err
		}
		if r.s < 0 {
			r.s = 0
		}
		if source > 0 && r.e > source {
			r.e = source
		}
		if r.e > r.s {
			chk.rejected = append(chk.rejected, r)
		}
	}
	if err := rej.Err(); err != nil {
		rej.Close()
		return nil, err
	}
	rej.Close()
	return chk, nil
}

// exclusionReason applies the same trusted-window and overlap guards used by
// review. Export eligibility is the last line of defence for reviewed rows
// created before the guard existed or restored by undo/redo.
func (chk *exportSessionCheck) exclusionReason(row ExportRow) string {
	if row.LabelOrdinal > 0 {
		w := deriveTrustedWindow(windowInputOf(row.Sample), chk.sourceMs, chk.timeline)
		if !w.OK {
			return "no trusted edit window"
		}
		if *row.StartMs < w.Start || *row.EndMs > w.End {
			return "boundary outside trusted edit window"
		}
	}
	if !chk.sourceOK {
		return "source duration unavailable"
	}
	start, end := *row.StartMs, *row.EndMs
	if start < 0 || end <= start {
		return "invalid boundary interval"
	}
	if start > chk.sourceMs || end > chk.sourceMs {
		return "boundary outside source duration"
	}
	for _, other := range chk.active {
		if other.id == row.ID {
			continue
		}
		if *row.StartMs < other.end && *row.EndMs > other.start {
			return "overlapping annotation"
		}
	}
	for _, r := range chk.rejected {
		if *row.StartMs < r.e && *row.EndMs > r.s {
			return "overlaps a protected rejected attempt"
		}
	}
	return ""
}

// ExportCandidates applies state and consent filters, returning eligible samples
// plus exclusion reasons for the manifest.
func (s *Store) ExportCandidates(ctx context.Context, f ExportFilters) ([]ExportRow, []struct{ SampleID, Reason string }, error) {
	states := f.IncludeStates
	if len(states) == 0 {
		states = []string{"reviewed"}
	}
	args := []any{}
	ph := make([]string, len(states))
	for i, st := range states {
		ph[i] = "?"
		args = append(args, st)
	}
	q := `SELECT ` + s.sampleColumns() + `, s.participant_id, p.code, COALESCE(sl.label_en,''), COALESCE(ma.relpath,'')
		FROM samples sm
		JOIN sessions s ON s.id = sm.session_id
		JOIN participants p ON p.id = s.participant_id
		LEFT JOIN session_labels sl ON sl.session_id=sm.session_id AND sl.ordinal=sm.label_ordinal
		LEFT JOIN media_assets ma ON ma.id = (
			SELECT latest.id FROM media_assets latest
			WHERE latest.session_id=s.id AND latest.kind='source'
			ORDER BY latest.created_at_ms DESC, latest.rowid DESC LIMIT 1
		)
		WHERE sm.state IN (` + strings.Join(ph, ",") + `)`
	if len(f.SessionIDs) > 0 {
		q += ` AND sm.session_id IN (` + placeholders(len(f.SessionIDs)) + `)`
		for _, v := range f.SessionIDs {
			args = append(args, v)
		}
	}
	if len(f.ParticipantIDs) > 0 {
		q += ` AND s.participant_id IN (` + placeholders(len(f.ParticipantIDs)) + `)`
		for _, v := range f.ParticipantIDs {
			args = append(args, v)
		}
	}
	if len(f.VocabularySetIDs) > 0 {
		// Opt-in set scope matches explicit session origins only; legacy
		// origin-less sessions never gain fabricated set membership.
		q += ` AND EXISTS (SELECT 1 FROM session_vocabulary_origins svo_exp
			WHERE svo_exp.session_id=s.id AND svo_exp.vocabulary_set_id IN (` + placeholders(len(f.VocabularySetIDs)) + `))`
		for _, v := range f.VocabularySetIDs {
			args = append(args, v)
		}
	}
	q += ` ORDER BY p.code, sm.label_ordinal, sm.repetition_index`
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	out := []ExportRow{}
	seenSample := map[string]bool{}
	for rows.Next() {
		var v ExportRow
		var start, end, unc sql.NullInt64
		var conf sql.NullFloat64
		var nAutoStart, nAutoEnd, nAttStart, nAttEnd sql.NullInt64
		if err := rows.Scan(&v.ID, &v.SessionID, &v.LabelOrdinal, &v.SignID, &v.LabelNe, &v.RepetitionIndex, &v.State,
			&start, &end, &v.StartSource, &v.EndSource, &conf, &unc, &v.NegativeClass, &v.Version, &v.CreatedAtMs, &v.UpdatedAtMs, &v.Note,
			&v.ExpectedLabelEn, &v.CorrectedLabel, &nAutoStart, &nAutoEnd, &nAttStart, &nAttEnd,
			&v.EditSource, &v.ProcessingState, &v.AlgorithmVersion, &v.AnchorEventID,
			&v.ParticipantID, &v.ParticipantCode, &v.LabelEn, &v.SourceRelPath); err != nil {
			return nil, nil, err
		}
		v.StartMs, v.EndMs, v.UncertaintyMs = toNullInt64(start), toNullInt64(end), toNullInt64(unc)
		v.Confidence = toNullFloat(conf)
		v.AutoStartMs, v.AutoEndMs = toNullInt64(nAutoStart), toNullInt64(nAutoEnd)
		v.AttemptStartMs, v.AttemptEndMs = toNullInt64(nAttStart), toNullInt64(nAttEnd)
		if seenSample[v.ID] {
			return nil, nil, fmt.Errorf("duplicate export candidate %s", v.ID)
		}
		seenSample[v.ID] = true
		if err := s.resolveEffective(ctx, &v); err != nil {
			return nil, nil, err
		}
		out = append(out, v)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	// Consent filter, evaluated explicitly so exclusions carry reasons.
	trainReq, retReq := true, true
	if f.RequireTrainingConsent != nil {
		trainReq = *f.RequireTrainingConsent
	}
	if f.RequireRetentionConsent != nil {
		retReq = *f.RequireRetentionConsent
	}
	kept := out[:0]
	excluded := []struct{ SampleID, Reason string }{}
	checks := map[string]*exportSessionCheck{}
	for _, row := range out {
		c, err := s.ActiveConsent(ctx, row.ParticipantID)
		if trainReq && (err != nil || !c.ScopeTraining) {
			excluded = append(excluded, struct{ SampleID, Reason string }{row.ID, "no active training consent"})
			continue
		}
		if retReq && (err != nil || !c.ScopeRetention) {
			excluded = append(excluded, struct{ SampleID, Reason string }{row.ID, "no active retention consent"})
			continue
		}
		if row.StartMs == nil || row.EndMs == nil {
			excluded = append(excluded, struct{ SampleID, Reason string }{row.ID, "missing boundary"})
			continue
		}
		if checks[row.SessionID] == nil {
			chk, err := s.loadExportSessionCheck(ctx, row.SessionID)
			if err != nil {
				return nil, nil, err
			}
			checks[row.SessionID] = chk
		}
		if reason := checks[row.SessionID].exclusionReason(row); reason != "" {
			excluded = append(excluded, struct{ SampleID, Reason string }{row.ID, reason})
			continue
		}
		if f.FromMs != nil && *row.EndMs < *f.FromMs {
			continue
		}
		if f.ToMs != nil && *row.StartMs > *f.ToMs {
			continue
		}
		kept = append(kept, row)
	}
	return kept, excluded, nil
}

func placeholders(n int) string {
	parts := make([]string, n)
	for i := range parts {
		parts[i] = "?"
	}
	return strings.Join(parts, ",")
}

func nullAny(v sql.NullInt64) any {
	if !v.Valid {
		return nil
	}
	return v.Int64
}

// RepairBoundaries recomputes intervals from the timeline: each accepted
// repetition ends at its Next/repeat anchor and starts at the previous event
// boundary. It is idempotent, preserves human/approved/manual/bulk annotations,
// and runs entirely in one transaction. It never touches the source recording.
func (s *Store) RepairBoundaries(ctx context.Context, sessionID string) (int, error) {
	repaired := 0
	err := s.tx(ctx, func(tx *sql.Tx) error {
		sourceMs, err := sourceDurationMs(ctx, tx, sessionID)
		if err != nil {
			return err
		}
		tl, err := loadSessionTimeline(ctx, tx, sessionID)
		if err != nil {
			return err
		}
		var undoEntries, redoEntries []any
		var changedIDs []string

		exclude := func(sampleID, reason string) error {
			var curStart, curEnd, curAutoStart, curAutoEnd, curAttemptStart, curAttemptEnd sql.NullInt64
			var curState, curNeg, curNote, curLabel, curSource, curStartSource, curEndSource, curProcessing string
			if err := tx.QueryRowContext(ctx,
				`SELECT start_ms, end_ms, state, COALESCE(negative_class,''), COALESCE(note,''),
				        COALESCE(corrected_label,''), COALESCE(edit_source,''),
				        auto_start_ms, auto_end_ms, attempt_start_ms, attempt_end_ms,
				        COALESCE(start_source,''), COALESCE(end_source,''), COALESCE(processing_state,'')
				 FROM samples WHERE id=?`,
				sampleID).Scan(&curStart, &curEnd, &curState, &curNeg, &curNote, &curLabel, &curSource,
				&curAutoStart, &curAutoEnd, &curAttemptStart, &curAttemptEnd, &curStartSource, &curEndSource, &curProcessing); err != nil {
				return err
			}
			nv, err := nextAnnotationVersion(tx, sampleID)
			if err != nil {
				return err
			}
			newProc := versionSafeProcessing(curProcessing)
			if _, err := tx.ExecContext(ctx,
				`UPDATE samples SET state='invalid', note=?, processing_state=?, version=?, updated_at_ms=? WHERE id=?`,
				reason, newProc, nv, NowMs(), sampleID); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, created_at_ms)
				 VALUES(?,?,?,?,?,'invalid',?,?,'reconciliation',?)`,
				ids.New("svs"), sampleID, nv, curStart, curEnd, curNeg, reason, NowMs()); err != nil {
				return err
			}
			undoEntries = append(undoEntries, map[string]any{"id": sampleID, "start": nullAny(curStart), "end": nullAny(curEnd),
				"state": curState, "negativeClass": curNeg, "note": curNote, "correctedLabel": curLabel, "editSource": curSource,
				"autoStart": nullAny(curAutoStart), "autoEnd": nullAny(curAutoEnd),
				"attemptStart": nullAny(curAttemptStart), "attemptEnd": nullAny(curAttemptEnd),
				"startSource": curStartSource, "endSource": curEndSource, "processingState": curProcessing})
			redoEntries = append(redoEntries, map[string]any{"id": sampleID, "start": nullAny(curStart), "end": nullAny(curEnd),
				"state": "invalid", "negativeClass": curNeg, "note": reason, "correctedLabel": curLabel, "editSource": curSource,
				"autoStart": nullAny(curAutoStart), "autoEnd": nullAny(curAutoEnd),
				"attemptStart": nullAny(curAttemptStart), "attemptEnd": nullAny(curAttemptEnd),
				"startSource": curStartSource, "endSource": curEndSource, "processingState": newProc})
			changedIDs = append(changedIDs, sampleID)
			repaired++
			return nil
		}

		// Anchorless legacy negatives have ambiguous provenance. Never invalidate
		// them solely because an older migration defaulted their edit source.

		// Load anchored positives; human/approved/manual/bulk rows are filtered
		// below and never rewritten.
		rows, err := tx.QueryContext(ctx,
			`SELECT id, anchor_event_id, state, COALESCE(edit_source,''),
			        start_ms, end_ms, auto_start_ms, auto_end_ms,
			        attempt_start_ms, attempt_end_ms, COALESCE(start_source,''), COALESCE(end_source,''),
			        COALESCE(processing_state,'')
			 FROM samples WHERE session_id=? AND label_ordinal>0 AND anchor_event_id<>''`, sessionID)
		if err != nil {
			return err
		}
		type pair struct {
			id, anchor, state, editSource string
			curStart, curEnd              sql.NullInt64
			autoStart, autoEnd            sql.NullInt64
			attemptStart, attemptEnd      sql.NullInt64
			startSource, endSource        string
			processing                    string
		}
		var pairs []pair
		for rows.Next() {
			var p pair
			if err := rows.Scan(&p.id, &p.anchor, &p.state, &p.editSource, &p.curStart, &p.curEnd,
				&p.autoStart, &p.autoEnd, &p.attemptStart, &p.attemptEnd,
				&p.startSource, &p.endSource, &p.processing); err != nil {
				rows.Close()
				return err
			}
			pairs = append(pairs, p)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return err
		}
		rows.Close()

		for _, p := range pairs {
			// Never resurrect skipped/invalid records or overwrite manual/bulk
			// boundaries or approved samples.
			switch p.state {
			case "invalid", "skipped", "reviewed", "exported":
				continue
			}
			if p.editSource == "manual" || p.editSource == "bulk" {
				continue
			}
			prevMs, anchorMs, ok := tl.anchorBounds(p.anchor)
			if !ok {
				if err := exclude(p.id, "legacy record without a trustworthy timeline anchor"); err != nil {
					return err
				}
				continue
			}
			if sourceMs > 0 && prevMs > sourceMs {
				if err := exclude(p.id, "timeline continues past the captured media; footage does not exist for this repetition"); err != nil {
					return err
				}
				continue
			}
			if sourceMs > 0 && anchorMs > sourceMs {
				anchorMs = sourceMs
			}
			// Minimum duration is a review warning, never a terminal repair rule.
			// Only genuinely empty or inverted canonical intervals are excluded.
			if prevMs >= anchorMs {
				if err := exclude(p.id, "timeline interval is empty or inverted"); err != nil {
					return err
				}
				continue
			}
			// Never turn a protected/manual negative into an orphaned overlap.
			// Automatic coverage is excluded here and reconciled in this same
			// transaction below.
			var protectedOverlap int
			_ = tx.QueryRowContext(ctx,
				`SELECT COUNT(*) FROM samples WHERE session_id=? AND label_ordinal=0
				   AND state IN ('pending','provisional','proposed','reviewed','exported')
				   AND start_ms IS NOT NULL AND end_ms IS NOT NULL AND ? < end_ms AND ? > start_ms
				   AND NOT (state='proposed' AND edit_source='automatic' AND algorithm_version=?)`,
				sessionID, prevMs, anchorMs, NegativeCoverageAlgorithm).Scan(&protectedOverlap)
			rejectedOverlap, err := overlapsRejectedAttempt(ctx, tx, sessionID, prevMs, anchorMs)
			if err != nil {
				return err
			}
			if protectedOverlap > 0 || rejectedOverlap {
				if !p.curStart.Valid || !p.curEnd.Valid {
					// No active current interval to heal; leave it pending rather
					// than inventing a conflicting proposal.
					continue
				}
				if protectedOverlap > 0 {
					var currentOverlap int
					_ = tx.QueryRowContext(ctx,
						`SELECT COUNT(*) FROM samples WHERE session_id=? AND label_ordinal=0
						   AND state IN ('pending','provisional','proposed','reviewed','exported')
						   AND start_ms IS NOT NULL AND end_ms IS NOT NULL AND ? < end_ms AND ? > start_ms
						   AND NOT (state='proposed' AND edit_source='automatic' AND algorithm_version=?)`,
						sessionID, p.curStart.Int64, p.curEnd.Int64, NegativeCoverageAlgorithm).Scan(&currentOverlap)
					if currentOverlap > 0 {
						return fmt.Errorf("%w: existing positive overlaps a protected negative", ErrRepairConflict)
					}
				}
				currentRejected, err := overlapsRejectedAttempt(ctx, tx, sessionID, p.curStart.Int64, p.curEnd.Int64)
				if err != nil {
					return err
				}
				if currentRejected {
					return fmt.Errorf("%w: existing positive overlaps a protected rejected attempt", ErrRepairConflict)
				}
				// Keep the existing non-overlapping positive; never move it
				// over a protected negative or rejected attempt.
				continue
			}
			// Idempotency: skip samples already in the actual post-write state.
			// Current and attempt bounds become the timeline-derived interval;
			// automatic bounds stay present (COALESCE preserves any existing
			// automatic interval, so it need not equal the canonical target).
			if p.curStart.Valid && p.curEnd.Valid && p.curStart.Int64 == prevMs && p.curEnd.Int64 == anchorMs &&
				p.attemptStart.Valid && p.attemptEnd.Valid && p.attemptStart.Int64 == prevMs && p.attemptEnd.Int64 == anchorMs &&
				p.autoStart.Valid && p.autoEnd.Valid {
				continue
			}
			nv, err := nextAnnotationVersion(tx, p.id)
			if err != nil {
				return err
			}
			var curNeg, curNote, curLabel string
			if err := tx.QueryRowContext(ctx,
				`SELECT COALESCE(negative_class,''), COALESCE(note,''), COALESCE(corrected_label,'') FROM samples WHERE id=?`,
				p.id).Scan(&curNeg, &curNote, &curLabel); err != nil {
				return err
			}
			newState := "proposed"
			newProc := versionSafeProcessing(p.processing)
			autoStartAfter, autoEndAfter := nullAny(p.autoStart), nullAny(p.autoEnd)
			if !p.autoStart.Valid {
				autoStartAfter = prevMs
			}
			if !p.autoEnd.Valid {
				autoEndAfter = anchorMs
			}
			if _, err := tx.ExecContext(ctx,
				`UPDATE samples SET start_ms=?, end_ms=?, start_source='event_anchor', end_source='event_anchor',
				 auto_start_ms=COALESCE(auto_start_ms,?), auto_end_ms=COALESCE(auto_end_ms,?),
				 attempt_start_ms=?, attempt_end_ms=?, state=?, processing_state=?, version=?, updated_at_ms=?
				 WHERE id=?`,
				prevMs, anchorMs, prevMs, anchorMs, prevMs, anchorMs, newState, newProc, nv, NowMs(), p.id); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, note, source, created_at_ms)
				 VALUES(?,?,?,?,?,?,?,?,?)`,
				ids.New("svs"), p.id, nv, prevMs, anchorMs, newState, "boundary reconciliation", "reconciliation", NowMs()); err != nil {
				return err
			}
			undoEntries = append(undoEntries, map[string]any{"id": p.id, "start": nullAny(p.curStart), "end": nullAny(p.curEnd),
				"state": p.state, "negativeClass": curNeg, "note": curNote, "correctedLabel": curLabel, "editSource": p.editSource,
				"autoStart": nullAny(p.autoStart), "autoEnd": nullAny(p.autoEnd),
				"attemptStart": nullAny(p.attemptStart), "attemptEnd": nullAny(p.attemptEnd),
				"startSource": p.startSource, "endSource": p.endSource, "processingState": p.processing})
			redoEntries = append(redoEntries, map[string]any{"id": p.id, "start": prevMs, "end": anchorMs,
				"state": newState, "negativeClass": curNeg, "note": curNote, "correctedLabel": curLabel, "editSource": p.editSource,
				"autoStart": autoStartAfter, "autoEnd": autoEndAfter,
				"attemptStart": prevMs, "attemptEnd": anchorMs,
				"startSource": "event_anchor", "endSource": "event_anchor", "processingState": newProc})
			changedIDs = append(changedIDs, p.id)
			repaired++
		}

		var coverageRows int
		if err := tx.QueryRowContext(ctx,
			`SELECT COUNT(*) FROM samples WHERE session_id=? AND algorithm_version=?`, sessionID, NegativeCoverageAlgorithm).Scan(&coverageRows); err != nil {
			return err
		}
		if coverageRows > 0 {
			_, covUndo, covRedo, err := s.reconcileCoverageTx(ctx, tx, sessionID, NegativeCoverageOptions{})
			if err != nil && !errors.Is(err, ErrNotFound) && !errors.Is(err, ErrSourceDurationUnavailable) {
				return err
			}
			undoEntries = append(undoEntries, covUndo...)
			redoEntries = append(redoEntries, covRedo...)
		}
		// Final safety gate: never report success while any active annotations
		// still overlap (including existing protected conflicts and equal-time
		// anchors). Returning an error rolls the whole transaction back.
		var overlaps int
		if err := tx.QueryRowContext(ctx,
			`SELECT COUNT(*) FROM samples a JOIN samples b
			   ON a.session_id=b.session_id AND a.id<b.id
			 WHERE a.session_id=? AND a.state IN ('pending','provisional','proposed','reviewed','exported')
			   AND b.state IN ('pending','provisional','proposed','reviewed','exported')
			   AND a.start_ms IS NOT NULL AND a.end_ms IS NOT NULL
			   AND b.start_ms IS NOT NULL AND b.end_ms IS NOT NULL
			   AND a.start_ms < b.end_ms AND a.end_ms > b.start_ms`, sessionID).Scan(&overlaps); err != nil {
			return err
		}
		if overlaps > 0 {
			return fmt.Errorf("%w: %d active annotation overlap(s) remain", ErrRepairConflict, overlaps)
		}
		if len(undoEntries) > 0 {
			payload := map[string]any{"changed": changedIDs, "repaired": repaired}
			if err := s.recordOperationTx(ctx, tx, sessionID, "repair_boundaries", payload, undoEntries, redoEntries); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	s.Audit(ctx, "samples.repair_boundaries", "session", sessionID, map[string]any{"repaired": repaired})
	return repaired, nil
}

// SetProcessingState updates the independent processing lifecycle of a sample.
func (s *Store) SetProcessingState(ctx context.Context, sampleID, state string) error {
	if err := validProcessingState(state); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx, `UPDATE samples SET processing_state=? WHERE id=?`, state, sampleID)
	return err
}

// SetProcessingStateForVersion applies a job's processing state only while the
// sample still has the annotation version that job rendered. A stale job
// finishing after a correction must never overwrite the newer version's state.
func (s *Store) SetProcessingStateForVersion(ctx context.Context, sampleID string, version int, state string) error {
	if err := validProcessingState(state); err != nil {
		return err
	}
	_, err := s.db.ExecContext(ctx,
		`UPDATE samples SET processing_state=? WHERE id=? AND version=?`, state, sampleID, version)
	return err
}

func validProcessingState(state string) error {
	switch state {
	case "", "not_processed", "queued", "processing", "ready", "outdated", "failed":
		return nil
	default:
		return fmt.Errorf("invalid processing state %q", state)
	}
}
