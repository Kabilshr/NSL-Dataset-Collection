package store

import (
	"context"
	"database/sql"
	"fmt"
	"sort"

	"nslcollector/internal/ids"
)

// NegativeCoverageAlgorithm identifies samples that are automatically proposed
// to cover intervals that are not recognized as any sign. These rows are safe
// to reconcile: manual and approved negatives are never modified.
const NegativeCoverageAlgorithm = "negative-coverage-v1"

const (
	defaultCoverageMinGapMs int64 = 500
	negativeCoverageNote          = "automatic unrecognized coverage; review required"
)

// NegativeCoverageOptions controls automatic unrecognized-interval coverage.
// Class defaults to "unknown" and MinDurationMs to 500 ms.
type NegativeCoverageOptions struct {
	Class         string `json:"class,omitempty"`
	MinDurationMs int64  `json:"minDurationMs,omitempty"`

	// releases are intervals freed by trimming a positive annotation. They are
	// internal hints for forward-only UNKNOWN merging; never serialized.
	releases []interval
}

// NegativeCoverageResult reports what the idempotent reconciliation changed.
type NegativeCoverageResult struct {
	Created     int   `json:"created"`
	Adjusted    int   `json:"adjusted"`
	Unchanged   int   `json:"unchanged"`
	Invalidated int   `json:"invalidated"`
	Protected   int   `json:"protected"`
	Gaps        int   `json:"gaps"`
	CoveredMs   int64 `json:"coveredMs"`

	createdIDs     []string
	adjustedIDs    []string
	invalidatedIDs []string
}

type coverageRow struct {
	id           string
	repetition   int
	labelOrdinal int
	state        string
	start, end   sql.NullInt64
	negClass     string
	note         string
	editSource   string
	algorithm    string
	version      int
	confidence   sql.NullFloat64
}

func (r coverageRow) active() bool {
	switch r.state {
	case "pending", "provisional", "proposed", "reviewed", "exported":
		return r.start.Valid && r.end.Valid && r.end.Int64 > r.start.Int64
	default:
		return false
	}
}

// reconcilable rows are automatic, still proposed coverage. Reviewed or
// manually edited rows (including approved negatives) are protected.
func (r coverageRow) reconcilable() bool {
	return r.labelOrdinal == 0 &&
		r.algorithm == NegativeCoverageAlgorithm &&
		r.state == "proposed" &&
		r.editSource == "automatic" &&
		r.start.Valid && r.end.Valid &&
		r.end.Int64 > r.start.Int64
}

type interval struct{ s, e int64 }

// A rejection spans the preceding capture boundary up to the error event.
// Both trim validation and coverage use these half-open source intervals.
const rejectedAttemptWindows = `
	SELECT COALESCE((SELECT MAX(e2.client_media_ms) FROM events e2
		WHERE e2.session_id=e.session_id AND e2.client_media_ms IS NOT NULL
		AND e2.client_media_ms < e.client_media_ms
		AND e2.type IN ('next','repeat','skip','repetition_done','error','label_dismissed')), 0) AS start_ms,
		e.client_media_ms AS end_ms
	FROM events e WHERE e.session_id=? AND e.type='error' AND e.client_media_ms IS NOT NULL`

type coverageSnapshot struct {
	Start          any
	End            any
	State          string
	NegativeClass  string
	Note           string
	CorrectedLabel string
	EditSource     string
}

func (c coverageSnapshot) entry(id string) map[string]any {
	return map[string]any{"id": id, "start": c.Start, "end": c.End, "state": c.State,
		"negativeClass": c.NegativeClass, "note": c.Note, "correctedLabel": c.CorrectedLabel,
		"editSource": c.EditSource}
}

// EnsureNegativeCoverage is the user-visible reconciliation. It records one
// undoable operation when it changes anything.
func (s *Store) EnsureNegativeCoverage(ctx context.Context, sessionID string, opts NegativeCoverageOptions) (NegativeCoverageResult, error) {
	return s.runNegativeCoverage(ctx, sessionID, opts, true)
}

// ReconcileNegativeCoverage applies the same coverage without adding a
// user-facing operation. It is used by automatic proposal jobs, whose boundary
// proposals are not undoable either.
func (s *Store) ReconcileNegativeCoverage(ctx context.Context, sessionID string, opts NegativeCoverageOptions) (NegativeCoverageResult, error) {
	return s.runNegativeCoverage(ctx, sessionID, opts, false)
}

func (s *Store) runNegativeCoverage(ctx context.Context, sessionID string, opts NegativeCoverageOptions, record bool) (NegativeCoverageResult, error) {
	res := NegativeCoverageResult{}
	err := s.tx(ctx, func(tx *sql.Tx) error {
		var undoEntries, redoEntries []any
		var err error
		res, undoEntries, redoEntries, err = s.reconcileCoverageTx(ctx, tx, sessionID, opts)
		if err != nil {
			return err
		}
		if record && len(undoEntries) > 0 {
			payload := map[string]any{"created": res.createdIDs, "adjusted": res.adjustedIDs, "invalidated": res.invalidatedIDs}
			return s.recordOperationTx(ctx, tx, sessionID, "negative_coverage", payload, undoEntries, redoEntries)
		}
		return nil
	})
	if err != nil {
		return NegativeCoverageResult{}, err
	}
	s.Audit(ctx, "negative.coverage", "session", sessionID, map[string]any{
		"created": res.Created, "adjusted": res.Adjusted, "invalidated": res.Invalidated,
		"protected": res.Protected, "gaps": res.Gaps,
	})
	return res, nil
}

// reconcileCoverageTx proposes negative samples for intervals that are not
// covered by any active annotation (positive or negative). It is idempotent,
// runs only inside the caller's transaction, records sample revisions, and
// returns undo/redo entries so the caller can fold them into its own operation.
// Manual and approved annotations are treated as fixed claims.
func (s *Store) reconcileCoverageTx(ctx context.Context, tx *sql.Tx, sessionID string, opts NegativeCoverageOptions) (NegativeCoverageResult, []any, []any, error) {
	res := NegativeCoverageResult{}
	if opts.Class == "" {
		opts.Class = "unknown"
	}
	if !negativeClasses[opts.Class] {
		return res, nil, nil, fmt.Errorf("%w: unknown negative class %q", ErrInvalidBoundary, opts.Class)
	}
	if opts.MinDurationMs <= 0 {
		opts.MinDurationMs = defaultCoverageMinGapMs
	}
	var source sql.NullInt64
	if err := tx.QueryRowContext(ctx,
		`SELECT duration_ms FROM media_assets WHERE session_id=? AND kind='source' ORDER BY created_at_ms DESC LIMIT 1`,
		sessionID).Scan(&source); err != nil {
		if err == sql.ErrNoRows {
			return res, nil, nil, ErrNotFound
		}
		return res, nil, nil, err
	}
	if !source.Valid || source.Int64 <= 0 {
		return res, nil, nil, ErrNotFound
	}
	sourceMs := source.Int64

	rows, err := tx.QueryContext(ctx,
		`SELECT id, label_ordinal, repetition_index, state, start_ms, end_ms,
		        COALESCE(negative_class,''), COALESCE(note,''), COALESCE(edit_source,''),
		        COALESCE(algorithm_version,''), version, confidence
		 FROM samples WHERE session_id=? ORDER BY label_ordinal, repetition_index, id`, sessionID)
	if err != nil {
		return res, nil, nil, err
	}
	var all []coverageRow
	for rows.Next() {
		var r coverageRow
		if err := rows.Scan(&r.id, &r.labelOrdinal, &r.repetition, &r.state, &r.start, &r.end,
			&r.negClass, &r.note, &r.editSource, &r.algorithm, &r.version, &r.confidence); err != nil {
			rows.Close()
			return res, nil, nil, err
		}
		all = append(all, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return res, nil, nil, err
	}
	rows.Close()

	assigned := map[string]bool{}
	var undoEntries, redoEntries []any
	reconcilable := func() []*coverageRow {
		out := []*coverageRow{}
		for i := range all {
			if all[i].reconcilable() && !assigned[all[i].id] {
				out = append(out, &all[i])
			}
		}
		return out
	}

	// Existing automatic coverage samples are claims only when they are
	// protected (approved/manual). Reconcilable rows are re-derived below.
	claims := make([]interval, 0, len(all))
	for _, r := range all {
		if !r.active() || r.reconcilable() {
			continue
		}
		if r.algorithm == NegativeCoverageAlgorithm {
			res.Protected++
		}
		start, end := r.start.Int64, r.end.Int64
		if start < 0 {
			start = 0
		}
		if end > sourceMs {
			end = sourceMs
		}
		if end > start {
			claims = append(claims, interval{start, end})
		}
	}
	// Rejected attempts are protected review regions: never propose automatic
	// negatives over them. The attempt starts at the preceding timeline
	// boundary (same rule as boundary repair) and ends at the error event.
	rejectedRows, err := tx.QueryContext(ctx, rejectedAttemptWindows, sessionID)
	if err != nil {
		return res, nil, nil, err
	}
	for rejectedRows.Next() {
		var start, end int64
		if err := rejectedRows.Scan(&start, &end); err != nil {
			rejectedRows.Close()
			return res, nil, nil, err
		}
		if start < 0 {
			start = 0
		}
		if end > sourceMs {
			end = sourceMs
		}
		if end > start {
			claims = append(claims, interval{start, end})
		}
	}
	if err := rejectedRows.Err(); err != nil {
		rejectedRows.Close()
		return res, nil, nil, err
	}
	rejectedRows.Close()
	// Snapshot of protected claims before release merging. An automatic
	// UNKNOWN must never be expanded across an active claim, even if legacy or
	// corrupt rows overlap the release range.
	protectedClaims := append([]interval{}, claims...)

	// Forward-only merge for footage released by trimming. A release is
	// absorbed only by the immediately subsequent eligible automatic UNKNOWN
	// that starts exactly at the release end. Preceding or overlapping rows are
	// never expanded. Otherwise the release becomes its own proposed UNKNOWN.
	var releaseClaims []interval
	for _, rel := range opts.releases {
		if rel.s < 0 {
			rel.s = 0
		}
		if rel.e > sourceMs {
			rel.e = sourceMs
		}
		if rel.e <= rel.s {
			continue
		}
		if overlapsIntervals(rel.s, rel.e, protectedClaims) {
			// The released range is not actually free; let the gap reconciler
			// cover only the truly uncovered portions.
			continue
		}
		var best *coverageRow
		for _, r := range reconcilable() {
			if !r.start.Valid || !r.end.Valid {
				continue
			}
			if r.start.Int64 != rel.e || r.end.Int64 < rel.e {
				continue
			}
			if overlapsIntervals(r.start.Int64, r.end.Int64, protectedClaims) {
				continue
			}
			if best == nil || r.id < best.id {
				best = r
			}
		}
		if best != nil {
			newStart, newEnd := rel.s, best.end.Int64
			if newEnd < rel.e {
				newEnd = rel.e
			}
			if !overlapsIntervals(newStart, newEnd, protectedClaims) {
				assigned[best.id] = true
				releaseClaims = append(releaseClaims, interval{newStart, newEnd})
				res.CoveredMs += rel.e - rel.s
				if best.start.Int64 == newStart && best.end.Int64 == newEnd {
					continue
				}
				undoEntries = append(undoEntries, map[string]any{"id": best.id, "start": best.start.Int64, "end": best.end.Int64,
					"state": best.state, "negativeClass": best.negClass, "note": best.note, "correctedLabel": "", "editSource": best.editSource})
				if err := adjustCoverageSampleTx(ctx, tx, best, interval{newStart, newEnd}); err != nil {
					return res, nil, nil, err
				}
				redoEntries = append(redoEntries, map[string]any{"id": best.id, "start": newStart, "end": newEnd,
					"state": best.state, "negativeClass": best.negClass, "note": best.note, "correctedLabel": "", "editSource": best.editSource})
				best.start = sql.NullInt64{Int64: newStart, Valid: true}
				best.end = sql.NullInt64{Int64: newEnd, Valid: true}
				res.adjustedIDs = append(res.adjustedIDs, best.id)
				res.Adjusted++
				continue
			}
		}
		id, err := createCoverageSampleTx(ctx, tx, sessionID, rel, opts.Class)
		if err != nil {
			return res, nil, nil, err
		}
		res.createdIDs = append(res.createdIDs, id)
		assigned[id] = true
		undoEntries = append(undoEntries, map[string]any{"id": id, "start": rel.s, "end": rel.e, "state": "invalid",
			"negativeClass": opts.Class, "note": negativeCoverageNote, "correctedLabel": "", "editSource": "automatic"})
		redoEntries = append(redoEntries, map[string]any{"id": id, "start": rel.s, "end": rel.e, "state": "proposed",
			"negativeClass": opts.Class, "note": negativeCoverageNote, "correctedLabel": "", "editSource": "automatic"})
		releaseClaims = append(releaseClaims, rel)
		res.Created++
		res.CoveredMs += rel.e - rel.s
	}

	claims = append(claims, releaseClaims...)
	sort.Slice(claims, func(i, j int) bool {
		if claims[i].s == claims[j].s {
			return claims[i].e < claims[j].e
		}
		return claims[i].s < claims[j].s
	})
	var gaps []interval
	cursor := int64(0)
	for _, c := range claims {
		if c.s > cursor {
			gaps = append(gaps, interval{cursor, c.s})
		}
		if c.e > cursor {
			cursor = c.e
		}
	}
	if cursor < sourceMs {
		gaps = append(gaps, interval{cursor, sourceMs})
	}
	// Only intervals at or above the configured minimum are proposed.
	kept := gaps[:0]
	for _, g := range gaps {
		if g.e-g.s >= opts.MinDurationMs {
			kept = append(kept, g)
		}
	}
	gaps = kept
	res.Gaps = len(gaps)

	for _, g := range gaps {
		var best *coverageRow
		var bestOverlap int64
		for _, r := range reconcilable() {
			if assigned[r.id] {
				continue
			}
			os, oe := r.start.Int64, r.end.Int64
			if os < g.s {
				os = g.s
			}
			if oe > g.e {
				oe = g.e
			}
			overlap := oe - os
			if overlap <= 0 {
				continue
			}
			if overlap > bestOverlap ||
				(overlap == bestOverlap && best != nil && (r.start.Int64 < best.start.Int64 ||
					(r.start.Int64 == best.start.Int64 && r.id < best.id))) {
				best, bestOverlap = r, overlap
			}
		}
		res.CoveredMs += g.e - g.s
		if best == nil {
			id, err := createCoverageSampleTx(ctx, tx, sessionID, g, opts.Class)
			if err != nil {
				return res, nil, nil, err
			}
			res.createdIDs = append(res.createdIDs, id)
			created := map[string]any{"id": id, "start": g.s, "end": g.e, "state": "proposed",
				"negativeClass": opts.Class, "note": negativeCoverageNote, "correctedLabel": "", "editSource": "automatic"}
			undoEntries = append(undoEntries, map[string]any{"id": id, "start": g.s, "end": g.e, "state": "invalid",
				"negativeClass": opts.Class, "note": negativeCoverageNote, "correctedLabel": "", "editSource": "automatic"})
			redoEntries = append(redoEntries, created)
			res.Created++
			continue
		}
		assigned[best.id] = true
		if best.start.Int64 == g.s && best.end.Int64 == g.e {
			res.Unchanged++
			continue
		}
		if err := adjustCoverageSampleTx(ctx, tx, best, g); err != nil {
			return res, nil, nil, err
		}
		undoEntries = append(undoEntries, map[string]any{"id": best.id, "start": best.start.Int64, "end": best.end.Int64,
			"state": best.state, "negativeClass": best.negClass, "note": best.note, "correctedLabel": "", "editSource": best.editSource})
		redoEntries = append(redoEntries, map[string]any{"id": best.id, "start": g.s, "end": g.e,
			"state": best.state, "negativeClass": best.negClass, "note": best.note, "correctedLabel": "", "editSource": best.editSource})
		res.adjustedIDs = append(res.adjustedIDs, best.id)
		res.Adjusted++
	}

	for i := range all {
		r := &all[i]
		if !r.reconcilable() || assigned[r.id] {
			continue
		}
		// The interval is now claimed by a positive, manual or approved
		// annotation (or by another selected coverage row). Invalidate the
		// stale automatic proposal but keep its history.
		if err := invalidateCoverageSampleTx(ctx, tx, r); err != nil {
			return res, nil, nil, err
		}
		undoEntries = append(undoEntries, map[string]any{"id": r.id, "start": r.start.Int64, "end": r.end.Int64,
			"state": r.state, "negativeClass": r.negClass, "note": r.note, "correctedLabel": "", "editSource": r.editSource})
		redoEntries = append(redoEntries, map[string]any{"id": r.id, "start": r.start.Int64, "end": r.end.Int64,
			"state": "invalid", "negativeClass": r.negClass, "note": r.note, "correctedLabel": "", "editSource": r.editSource})
		res.invalidatedIDs = append(res.invalidatedIDs, r.id)
		res.Invalidated++
	}
	return res, undoEntries, redoEntries, nil
}

func createCoverageSampleTx(ctx context.Context, tx *sql.Tx, sessionID string, g interval, class string) (string, error) {
	var idx int
	if err := tx.QueryRowContext(ctx,
		`SELECT COALESCE(MAX(repetition_index),0)+1 FROM samples WHERE session_id=? AND label_ordinal=0`, sessionID).Scan(&idx); err != nil {
		return "", err
	}
	id := ids.New("smp")
	now := NowMs()
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms,
		 start_source, end_source, confidence, negative_class, note, edit_source, algorithm_version,
		 version, created_at_ms, updated_at_ms)
		 VALUES(?,?,0,?,'proposed',?,?,'proposal','proposal',0.25,?,?,'automatic',?,1,?,?)`,
		id, sessionID, idx, g.s, g.e, class, negativeCoverageNote, NegativeCoverageAlgorithm, now, now); err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, confidence, created_at_ms)
		 VALUES(?,?,1,?,?,'proposed',?,?,'automatic',0.25,?)`,
		ids.New("svs"), id, g.s, g.e, class, negativeCoverageNote, now); err != nil {
		return "", err
	}
	return id, nil
}

func adjustCoverageSampleTx(ctx context.Context, tx *sql.Tx, r *coverageRow, g interval) error {
	nv, err := nextAnnotationVersion(tx, r.id)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx,
		`UPDATE samples SET start_ms=?, end_ms=?, version=?, updated_at_ms=? WHERE id=?`,
		g.s, g.e, nv, NowMs(), r.id); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx,
		`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, confidence, created_at_ms)
		 VALUES(?,?,?,?,?,?,?,?,'automatic',?,?)`,
		ids.New("svs"), r.id, nv, g.s, g.e, r.state, r.negClass, r.note, nullableFloat(r.confidence), NowMs())
	return err
}

func invalidateCoverageSampleTx(ctx context.Context, tx *sql.Tx, r *coverageRow) error {
	nv, err := nextAnnotationVersion(tx, r.id)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx,
		`UPDATE samples SET state='invalid', version=?, updated_at_ms=? WHERE id=?`,
		nv, NowMs(), r.id); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx,
		`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, confidence, created_at_ms)
		 VALUES(?,?,?,?,?,'invalid',?,?,'automatic',?,?)`,
		ids.New("svs"), r.id, nv, r.start.Int64, r.end.Int64, r.negClass, r.note, nullableFloat(r.confidence), NowMs())
	return err
}

func nullableFloat(v sql.NullFloat64) any {
	if !v.Valid {
		return nil
	}
	return v.Float64
}

// snapshotCoverageTx captures the mutable coverage rows so Undo/Redo can repair
// and update their stored history arrays atomically.
func snapshotCoverageTx(ctx context.Context, tx *sql.Tx, sessionID string) (map[string]coverageSnapshot, error) {
	rows, err := tx.QueryContext(ctx,
		`SELECT id, start_ms, end_ms, state, COALESCE(negative_class,''), COALESCE(note,''),
		        COALESCE(corrected_label,''), COALESCE(edit_source,'')
		 FROM samples WHERE session_id=? AND algorithm_version=?`, sessionID, NegativeCoverageAlgorithm)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]coverageSnapshot{}
	for rows.Next() {
		var id string
		var start, end sql.NullInt64
		var s coverageSnapshot
		if err := rows.Scan(&id, &start, &end, &s.State, &s.NegativeClass, &s.Note, &s.CorrectedLabel, &s.EditSource); err != nil {
			return nil, err
		}
		if start.Valid {
			s.Start = start.Int64
		}
		if end.Valid {
			s.End = end.Int64
		}
		out[id] = s
	}
	return out, rows.Err()
}

func diffCoverageSnapshots(before, after map[string]coverageSnapshot) map[string]bool {
	changed := map[string]bool{}
	for id, s := range before {
		if after[id] != s {
			changed[id] = true
		}
	}
	for id, s := range after {
		if before[id] != s {
			changed[id] = true
		}
	}
	return changed
}

// mergeCoverageEntries drops older coverage entries and appends the exact
// target values for the rows that changed, leaving all non-coverage entries
// untouched.
func mergeCoverageEntries(existing []map[string]any, coverageIDs, changed map[string]bool, target map[string]coverageSnapshot) []any {
	out := make([]any, 0, len(existing)+len(changed))
	for _, e := range existing {
		id, _ := e["id"].(string)
		if coverageIDs[id] {
			continue
		}
		out = append(out, e)
	}
	ids := make([]string, 0, len(changed))
	for id := range changed {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if s, ok := target[id]; ok {
			out = append(out, s.entry(id))
		} else {
			out = append(out, coverageSnapshot{State: "invalid"}.entry(id))
		}
	}
	return out
}

func coverageIDsOf(m ...map[string]coverageSnapshot) map[string]bool {
	ids := map[string]bool{}
	for _, snap := range m {
		for id := range snap {
			ids[id] = true
		}
	}
	return ids
}

func hasActiveCoverage(snap map[string]coverageSnapshot) bool {
	for _, s := range snap {
		switch s.State {
		case "pending", "provisional", "proposed", "reviewed":
			if s.Start != nil && s.End != nil {
				return true
			}
		}
	}
	return false
}

func entriesReferenceCoverage(entries []map[string]any, snap map[string]coverageSnapshot) bool {
	for _, e := range entries {
		if id, _ := e["id"].(string); id != "" {
			if _, ok := snap[id]; ok {
				return true
			}
		}
	}
	return false
}
