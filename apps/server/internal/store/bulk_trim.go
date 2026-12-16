package store

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"sort"

	"nslcollector/internal/ids"
)

// ErrBulkConflict reports that a bulk-trim apply request no longer matches the
// scope/version snapshot it was previewed against. No writes are made.
var ErrBulkConflict = errors.New("bulk trim conflict")

type BulkTrimConflictItem struct {
	ID      string `json:"id,omitempty"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

type BulkTrimConflict struct {
	Conflicts []BulkTrimConflictItem `json:"conflicts"`
}

func (e *BulkTrimConflict) Error() string {
	if len(e.Conflicts) == 0 {
		return ErrBulkConflict.Error()
	}
	return fmt.Sprintf("%s: %s", ErrBulkConflict, e.Conflicts[0].Message)
}

func (e *BulkTrimConflict) Unwrap() error { return ErrBulkConflict }

// BulkTrimOptions is the preview/apply scope. Offsets are absolute removals from
// each row's stored automatic proposal boundaries, never cumulative.
type BulkTrimOptions struct {
	StartOffsetMs   int64    `json:"startOffsetMs"`
	EndOffsetMs     int64    `json:"endOffsetMs"`
	SelectedIDs     []string `json:"selectedIds,omitempty"`
	IncludeApproved bool     `json:"includeApproved"`
	IncludeEdited   bool     `json:"includeEdited"`
}

type BulkTrimScopeEntry struct {
	ID                string `json:"id"`
	Version           int    `json:"version"`
	LabelOrdinal      int    `json:"labelOrdinal"`
	State             string `json:"state"`
	EditSource        string `json:"editSource,omitempty"`
	StartMs           *int64 `json:"startMs,omitempty"`
	EndMs             *int64 `json:"endMs,omitempty"`
	AutoStartMs       *int64 `json:"autoStartMs,omitempty"`
	AutoEndMs         *int64 `json:"autoEndMs,omitempty"`
	EditWindowStartMs *int64 `json:"editWindowStartMs,omitempty"`
	EditWindowEndMs   *int64 `json:"editWindowEndMs,omitempty"`
	EditWindowSource  string `json:"editWindowSource,omitempty"`
}

type BulkTrimEntry struct {
	ID      string `json:"id"`
	Version int    `json:"version"`
	StartMs int64  `json:"startMs"`
	EndMs   int64  `json:"endMs"`
}

type BulkTrimAffected struct {
	ID                string `json:"id"`
	Version           int    `json:"version"`
	State             string `json:"state"`
	TargetState       string `json:"targetState,omitempty"`
	EditSource        string `json:"editSource,omitempty"`
	StartMs           int64  `json:"startMs"`
	EndMs             int64  `json:"endMs"`
	CurrentStartMs    *int64 `json:"currentStartMs,omitempty"`
	CurrentEndMs      *int64 `json:"currentEndMs,omitempty"`
	AutoStartMs       int64  `json:"autoStartMs"`
	AutoEndMs         int64  `json:"autoEndMs"`
	EditWindowStartMs *int64 `json:"editWindowStartMs,omitempty"`
	EditWindowEndMs   *int64 `json:"editWindowEndMs,omitempty"`
	EditWindowSource  string `json:"editWindowSource,omitempty"`
}

type BulkTrimExclusion struct {
	ID      string `json:"id"`
	Version int    `json:"version"`
	State   string `json:"state"`
	Code    string `json:"code"`
	Reason  string `json:"reason"`
}

// BulkTrimPolicy binds the eligibility policy used by a preview. Apply must
// echo it; toggling includeApproved/includeEdited after preview is a conflict.
type BulkTrimPolicy struct {
	IncludeApproved bool `json:"includeApproved"`
	IncludeEdited   bool `json:"includeEdited"`
}

type BulkTrimPreview struct {
	Preview          bool                 `json:"preview"`
	SessionID        string               `json:"sessionId"`
	StartOffsetMs    int64                `json:"startOffsetMs"`
	EndOffsetMs      int64                `json:"endOffsetMs"`
	SourceDurationMs int64                `json:"sourceDurationMs"`
	Token            string               `json:"token"`
	Policy           BulkTrimPolicy       `json:"policy"`
	Scope            []BulkTrimScopeEntry `json:"scope"`
	Affected         []BulkTrimAffected   `json:"affected"`
	Protected        []BulkTrimExclusion  `json:"protected"`
	Skipped          []BulkTrimExclusion  `json:"skipped"`
	Unchanged        []BulkTrimExclusion  `json:"unchanged"`
}

type BulkTrimResult struct {
	SessionID     string               `json:"sessionId"`
	StartOffsetMs int64                `json:"startOffsetMs"`
	EndOffsetMs   int64                `json:"endOffsetMs"`
	Scope         []BulkTrimScopeEntry `json:"scope"`
	Affected      []BulkTrimAffected   `json:"affected"`
	Protected     []BulkTrimExclusion  `json:"protected"`
	Skipped       []BulkTrimExclusion  `json:"skipped"`
	Unchanged     []BulkTrimExclusion  `json:"unchanged"`
}

type BulkTrimApplyInput struct {
	BulkTrimOptions
	Token   string               `json:"token"`
	Policy  *BulkTrimPolicy      `json:"policy"`
	Scope   []BulkTrimScopeEntry `json:"scope"`
	Entries []BulkTrimEntry      `json:"entries"`
}

type bulkScopeRow struct {
	Sample
	Start   sql.NullInt64
	End     sql.NullInt64
	Auto    sql.NullInt64
	AutoEnd sql.NullInt64
	Attempt sql.NullInt64
	AttEnd  sql.NullInt64
	Conf    sql.NullFloat64
	Window  trustedWindow
}

type bulkWrite struct {
	row      bulkScopeRow
	newStart int64
	newEnd   int64
	newState string
}

type bulkPlan struct {
	sourceMs  int64
	scope     []BulkTrimScopeEntry
	affected  []BulkTrimAffected
	protected []BulkTrimExclusion
	skipped   []BulkTrimExclusion
	unchanged []BulkTrimExclusion
	writes    []bulkWrite
	releases  []interval
}

func ptrToInt(v sql.NullInt64) *int64 {
	if !v.Valid {
		return nil
	}
	x := v.Int64
	return &x
}

func loadBulkRows(ctx context.Context, q queryer, sessionID string, selected []string) ([]bulkScopeRow, error) {
	args := []any{sessionID}
	filter := ""
	if len(selected) > 0 {
		filter = ` AND id IN (` + placeholders(len(selected)) + `)`
		for _, id := range selected {
			args = append(args, id)
		}
	}
	rows, err := q.QueryContext(ctx,
		`SELECT id, label_ordinal, version, state, start_ms, end_ms, auto_start_ms, auto_end_ms,
		        attempt_start_ms, attempt_end_ms, COALESCE(negative_class,''), COALESCE(note,''),
		        COALESCE(corrected_label,''), COALESCE(edit_source,''), COALESCE(processing_state,''),
		        COALESCE(algorithm_version,''), confidence, COALESCE(anchor_event_id,'')
		 FROM samples WHERE session_id=? AND label_ordinal>0`+filter+` ORDER BY id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []bulkScopeRow{}
	for rows.Next() {
		var r bulkScopeRow
		if err := rows.Scan(&r.ID, &r.LabelOrdinal, &r.Version, &r.State, &r.Start, &r.End,
			&r.Auto, &r.AutoEnd, &r.Attempt, &r.AttEnd, &r.NegativeClass, &r.Note,
			&r.CorrectedLabel, &r.EditSource, &r.ProcessingState, &r.AlgorithmVersion,
			&r.Conf, &r.AnchorEventID); err != nil {
			return nil, err
		}
		r.SessionID = sessionID
		out = append(out, r)
	}
	return out, rows.Err()
}

func bulkActiveIntervals(ctx context.Context, q queryer, sessionID string) ([]exportInterval, error) {
	rows, err := q.QueryContext(ctx,
		`SELECT id, start_ms, end_ms FROM samples
		 WHERE session_id=? AND state IN ('pending','provisional','proposed','reviewed','exported')
		   AND start_ms IS NOT NULL AND end_ms IS NOT NULL
		   AND NOT (label_ordinal=0 AND state='proposed' AND edit_source='automatic' AND algorithm_version=?)`,
		sessionID, NegativeCoverageAlgorithm)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []exportInterval{}
	for rows.Next() {
		var v exportInterval
		if err := rows.Scan(&v.id, &v.start, &v.end); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func bulkRejectedIntervals(ctx context.Context, q queryer, sessionID string, sourceMs int64) ([]interval, error) {
	rows, err := q.QueryContext(ctx, rejectedAttemptWindows, sessionID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []interval{}
	for rows.Next() {
		var r interval
		if err := rows.Scan(&r.s, &r.e); err != nil {
			return nil, err
		}
		if r.s < 0 {
			r.s = 0
		}
		if sourceMs > 0 && r.e > sourceMs {
			r.e = sourceMs
		}
		if r.e > r.s {
			out = append(out, r)
		}
	}
	return out, rows.Err()
}

func overlapsAny(start, end int64, other []exportInterval, selfID string) bool {
	for _, o := range other {
		if o.id == selfID {
			continue
		}
		if start < o.end && end > o.start {
			return true
		}
	}
	return false
}

const bulkPreviewTokenVersion = 1

type bulkPreviewTokenScope struct {
	ID      string `json:"id"`
	Version int    `json:"version"`
}

type bulkPreviewTokenTarget struct {
	ID      string `json:"id"`
	Version int    `json:"version"`
	StartMs int64  `json:"startMs"`
	EndMs   int64  `json:"endMs"`
}

type bulkPreviewTokenPayload struct {
	Version         int                      `json:"v"`
	SessionID       string                   `json:"sessionId"`
	StartOffsetMs   int64                    `json:"startOffsetMs"`
	EndOffsetMs     int64                    `json:"endOffsetMs"`
	IncludeApproved bool                     `json:"includeApproved"`
	IncludeEdited   bool                     `json:"includeEdited"`
	Scope           []bulkPreviewTokenScope  `json:"scope"`
	Affected        []bulkPreviewTokenTarget `json:"affected"`
}

func tokenTargetsFromEntries(entries []BulkTrimEntry) []bulkPreviewTokenTarget {
	out := make([]bulkPreviewTokenTarget, 0, len(entries))
	for _, e := range entries {
		out = append(out, bulkPreviewTokenTarget{ID: e.ID, Version: e.Version, StartMs: e.StartMs, EndMs: e.EndMs})
	}
	return out
}

func tokenTargetsFromAffected(affected []BulkTrimAffected) []bulkPreviewTokenTarget {
	out := make([]bulkPreviewTokenTarget, 0, len(affected))
	for _, a := range affected {
		out = append(out, bulkPreviewTokenTarget{ID: a.ID, Version: a.Version, StartMs: a.StartMs, EndMs: a.EndMs})
	}
	return out
}

func (s *Store) bulkPreviewPayload(sessionID string, opts BulkTrimOptions, scope []BulkTrimScopeEntry, targets []bulkPreviewTokenTarget) bulkPreviewTokenPayload {
	p := bulkPreviewTokenPayload{
		Version: bulkPreviewTokenVersion, SessionID: sessionID,
		StartOffsetMs: opts.StartOffsetMs, EndOffsetMs: opts.EndOffsetMs,
		IncludeApproved: opts.IncludeApproved, IncludeEdited: opts.IncludeEdited,
		Scope: make([]bulkPreviewTokenScope, 0, len(scope)), Affected: append([]bulkPreviewTokenTarget{}, targets...),
	}
	for _, e := range scope {
		p.Scope = append(p.Scope, bulkPreviewTokenScope{ID: e.ID, Version: e.Version})
	}
	sort.Slice(p.Scope, func(i, j int) bool { return p.Scope[i].ID < p.Scope[j].ID })
	sort.Slice(p.Affected, func(i, j int) bool { return p.Affected[i].ID < p.Affected[j].ID })
	return p
}

func (s *Store) signBulkPreview(payload bulkPreviewTokenPayload) string {
	raw, _ := json.Marshal(payload)
	mac := hmac.New(sha256.New, s.previewKey)
	_, _ = mac.Write(raw)
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}

func (s *Store) verifyBulkPreview(token string, payload bulkPreviewTokenPayload) bool {
	if token == "" || len(s.previewKey) == 0 {
		return false
	}
	expected := s.signBulkPreview(payload)
	return hmac.Equal([]byte(token), []byte(expected))
}

func planBulkTrim(ctx context.Context, q queryer, sessionID string, opts BulkTrimOptions) (bulkPlan, error) {
	plan := bulkPlan{
		scope:     []BulkTrimScopeEntry{},
		affected:  []BulkTrimAffected{},
		protected: []BulkTrimExclusion{},
		skipped:   []BulkTrimExclusion{},
		unchanged: []BulkTrimExclusion{},
	}
	if opts.StartOffsetMs < 0 || opts.EndOffsetMs < 0 {
		return plan, fmt.Errorf("%w: negative removal offsets", ErrInvalidBoundary)
	}
	sourceMs, err := sourceDurationMs(ctx, q, sessionID)
	if err != nil {
		return plan, err
	}
	plan.sourceMs = sourceMs
	tl, err := loadSessionTimeline(ctx, q, sessionID)
	if err != nil {
		return plan, err
	}
	rows, err := loadBulkRows(ctx, q, sessionID, opts.SelectedIDs)
	if err != nil {
		return plan, err
	}
	if len(opts.SelectedIDs) > 0 {
		seen := map[string]bool{}
		for _, r := range rows {
			seen[r.ID] = true
		}
		for _, id := range opts.SelectedIDs {
			if !seen[id] {
				return plan, &BulkTrimConflict{Conflicts: []BulkTrimConflictItem{{ID: id, Code: "unknown_scope_id", Message: "not a positive annotation in this session"}}}
			}
		}
	}
	active, err := bulkActiveIntervals(ctx, q, sessionID)
	if err != nil {
		return plan, err
	}
	rejected, err := bulkRejectedIntervals(ctx, q, sessionID, sourceMs)
	if err != nil {
		return plan, err
	}
	var planned []interval
	for _, r := range rows {
		r.Window = deriveTrustedWindow(windowInput{
			LabelOrdinal: r.LabelOrdinal, AnchorEventID: r.AnchorEventID,
			AttemptStart: r.Attempt, AttemptEnd: r.AttEnd,
			AutoStart: r.Auto, AutoEnd: r.AutoEnd,
		}, sourceMs, tl)
		plan.scope = append(plan.scope, BulkTrimScopeEntry{
			ID: r.ID, Version: r.Version, LabelOrdinal: r.LabelOrdinal, State: r.State,
			EditSource: r.EditSource, StartMs: ptrToInt(r.Start), EndMs: ptrToInt(r.End),
			AutoStartMs: ptrToInt(r.Auto), AutoEndMs: ptrToInt(r.AutoEnd),
			EditWindowStartMs: ptrToIntOfWindow(r.Window, true), EditWindowEndMs: ptrToIntOfWindow(r.Window, false),
			EditWindowSource: windowSourceLabel(r.Window),
		})
		exclude := func(code, reason string) {
			plan.skipped = append(plan.skipped, BulkTrimExclusion{ID: r.ID, Version: r.Version, State: r.State, Code: code, Reason: reason})
		}
		if r.State == "invalid" || r.State == "skipped" {
			exclude("terminal_state", "invalid and skipped annotations are terminal")
			continue
		}
		if !r.Auto.Valid || !r.AutoEnd.Valid {
			exclude("no_proposal", "no automatic proposal boundaries")
			continue
		}
		if (r.State == "reviewed" || r.State == "exported") && !opts.IncludeApproved {
			plan.protected = append(plan.protected, BulkTrimExclusion{ID: r.ID, Version: r.Version, State: r.State, Code: "approved", Reason: "approved"})
			continue
		}
		if r.EditSource == "manual" && !opts.IncludeEdited {
			plan.protected = append(plan.protected, BulkTrimExclusion{ID: r.ID, Version: r.Version, State: r.State, Code: "edited", Reason: "individually edited"})
			continue
		}
		newStart := r.Auto.Int64 + opts.StartOffsetMs
		newEnd := r.AutoEnd.Int64 - opts.EndOffsetMs
		if err := validateInterval(newStart, newEnd, sourceMs); err != nil {
			exclude("invalid_interval", err.Error())
			continue
		}
		if !r.Window.OK {
			exclude("no_window", "no trusted edit window")
			continue
		}
		if newStart < r.Window.Start || newEnd > r.Window.End {
			exclude("outside_window", "result would be outside the trusted edit window")
			continue
		}
		if r.Start.Valid && r.End.Valid && newStart == r.Start.Int64 && newEnd == r.End.Int64 {
			plan.unchanged = append(plan.unchanged, BulkTrimExclusion{ID: r.ID, Version: r.Version, State: r.State, Code: "no_change", Reason: "boundaries already equal the requested result"})
			continue
		}
		if overlapsAny(newStart, newEnd, active, r.ID) {
			exclude("overlap", "would overlap an active sample")
			continue
		}
		if overlapsIntervals(newStart, newEnd, rejected) {
			exclude("rejected_attempt", "would overlap a protected rejected attempt")
			continue
		}
		if overlapsIntervals(newStart, newEnd, planned) {
			exclude("overlap", "would overlap another trimmed sample")
			continue
		}
		planned = append(planned, interval{newStart, newEnd})
		newState := r.State
		if newState == "reviewed" || newState == "exported" {
			newState = "proposed"
		}
		plan.writes = append(plan.writes, bulkWrite{row: r, newStart: newStart, newEnd: newEnd, newState: newState})
		plan.affected = append(plan.affected, BulkTrimAffected{
			ID: r.ID, Version: r.Version, State: r.State, TargetState: newState, EditSource: r.EditSource,
			StartMs: newStart, EndMs: newEnd, CurrentStartMs: ptrToInt(r.Start), CurrentEndMs: ptrToInt(r.End),
			AutoStartMs: r.Auto.Int64, AutoEndMs: r.AutoEnd.Int64,
			EditWindowStartMs: ptrToIntOfWindow(r.Window, true), EditWindowEndMs: ptrToIntOfWindow(r.Window, false),
			EditWindowSource: windowSourceLabel(r.Window),
		})
		if r.Start.Valid && newStart > r.Start.Int64 {
			plan.releases = append(plan.releases, interval{r.Start.Int64, newStart})
		}
		if r.End.Valid && newEnd < r.End.Int64 {
			plan.releases = append(plan.releases, interval{newEnd, r.End.Int64})
		}
	}
	return plan, nil
}

func windowSourceLabel(w trustedWindow) string {
	if !w.OK {
		return ""
	}
	return string(w.Source)
}

func ptrToIntOfWindow(w trustedWindow, start bool) *int64 {
	if !w.OK {
		return nil
	}
	v := w.Start
	if !start {
		v = w.End
	}
	return &v
}

// BulkTrimPreview is strictly read-only: it makes no revisions, no operations
// and no UNKNOWN projection. Apply re-plans and validates inside one tx.
func (s *Store) BulkTrimPreview(ctx context.Context, sessionID string, opts BulkTrimOptions) (BulkTrimPreview, error) {
	plan, err := planBulkTrim(ctx, s.db, sessionID, opts)
	if err != nil {
		return BulkTrimPreview{}, err
	}
	token := s.signBulkPreview(s.bulkPreviewPayload(sessionID, opts, plan.scope, tokenTargetsFromAffected(plan.affected)))
	return BulkTrimPreview{
		Preview: true, SessionID: sessionID,
		StartOffsetMs: opts.StartOffsetMs, EndOffsetMs: opts.EndOffsetMs,
		SourceDurationMs: plan.sourceMs,
		Token:            token,
		Policy:           BulkTrimPolicy{IncludeApproved: opts.IncludeApproved, IncludeEdited: opts.IncludeEdited},
		Scope:            plan.scope, Affected: plan.affected,
		Protected: plan.protected, Skipped: plan.skipped, Unchanged: plan.unchanged,
	}, nil
}

func scopeMismatch(want, got []BulkTrimScopeEntry) *BulkTrimConflict {
	wantMap := map[string]int{}
	for _, e := range want {
		wantMap[e.ID] = e.Version
	}
	gotMap := map[string]int{}
	var conflicts []BulkTrimConflictItem
	for _, e := range got {
		if _, dup := gotMap[e.ID]; dup {
			conflicts = append(conflicts, BulkTrimConflictItem{ID: e.ID, Code: "duplicate_id", Message: "duplicate scope entry"})
			continue
		}
		gotMap[e.ID] = e.Version
	}
	for id, v := range wantMap {
		gv, ok := gotMap[id]
		if !ok {
			conflicts = append(conflicts, BulkTrimConflictItem{ID: id, Code: "scope_missing", Message: "scope entry missing from apply request"})
			continue
		}
		if gv != v {
			conflicts = append(conflicts, BulkTrimConflictItem{ID: id, Code: "scope_stale", Message: "scope version changed since preview"})
		}
	}
	for id := range gotMap {
		if _, ok := wantMap[id]; !ok {
			conflicts = append(conflicts, BulkTrimConflictItem{ID: id, Code: "scope_unknown", Message: "scope entry is not eligible in the current session"})
		}
	}
	if len(conflicts) > 0 {
		return &BulkTrimConflict{Conflicts: conflicts}
	}
	return nil
}

func entriesMismatch(plan []BulkTrimAffected, got []BulkTrimEntry) *BulkTrimConflict {
	want := map[string]BulkTrimEntry{}
	for _, e := range plan {
		want[e.ID] = BulkTrimEntry{ID: e.ID, Version: e.Version, StartMs: e.StartMs, EndMs: e.EndMs}
	}
	seen := map[string]bool{}
	var conflicts []BulkTrimConflictItem
	for _, e := range got {
		if seen[e.ID] {
			conflicts = append(conflicts, BulkTrimConflictItem{ID: e.ID, Code: "duplicate_entry", Message: "duplicate affected entry"})
			continue
		}
		seen[e.ID] = true
		w, ok := want[e.ID]
		if !ok {
			conflicts = append(conflicts, BulkTrimConflictItem{ID: e.ID, Code: "not_affected", Message: "entry is not affected by the current preview"})
			continue
		}
		if e.Version != w.Version {
			conflicts = append(conflicts, BulkTrimConflictItem{ID: e.ID, Code: "version_stale", Message: "annotation changed since preview"})
			continue
		}
		if e.StartMs != w.StartMs || e.EndMs != w.EndMs {
			conflicts = append(conflicts, BulkTrimConflictItem{ID: e.ID, Code: "bounds_mismatch", Message: "entry boundaries do not match the offsets and proposal"})
		}
	}
	for id := range want {
		if !seen[id] {
			conflicts = append(conflicts, BulkTrimConflictItem{ID: id, Code: "entry_missing", Message: "affected entry missing from apply request"})
		}
	}
	if len(conflicts) > 0 {
		return &BulkTrimConflict{Conflicts: conflicts}
	}
	return nil
}

// BulkTrimApply validates the exact preview scope and affected set, then writes
// one revision per affected row, reconciles UNKNOWN coverage and records one
// undoable operation. Any mismatch is all-or-nothing: no writes, versions or ops.
func (s *Store) BulkTrimApply(ctx context.Context, sessionID string, in BulkTrimApplyInput) (BulkTrimResult, error) {
	var result BulkTrimResult
	err := s.tx(ctx, func(tx *sql.Tx) error {
		if len(in.Scope) == 0 {
			return &BulkTrimConflict{Conflicts: []BulkTrimConflictItem{{Code: "empty_scope", Message: "preview scope is required"}}}
		}
		if in.Policy == nil {
			return &BulkTrimConflict{Conflicts: []BulkTrimConflictItem{{Code: "policy_required", Message: "preview policy snapshot is required"}}}
		}
		if in.Policy.IncludeApproved != in.IncludeApproved || in.Policy.IncludeEdited != in.IncludeEdited {
			return &BulkTrimConflict{Conflicts: []BulkTrimConflictItem{{Code: "policy_mismatch", Message: "preview eligibility policy changed since preview"}}}
		}
		opts := in.BulkTrimOptions
		opts.IncludeApproved = in.Policy.IncludeApproved
		opts.IncludeEdited = in.Policy.IncludeEdited
		payload := s.bulkPreviewPayload(sessionID, opts, in.Scope, tokenTargetsFromEntries(in.Entries))
		if in.Token == "" {
			return &BulkTrimConflict{Conflicts: []BulkTrimConflictItem{{Code: "token_required", Message: "preview token is required"}}}
		}
		if !s.verifyBulkPreview(in.Token, payload) {
			return &BulkTrimConflict{Conflicts: []BulkTrimConflictItem{{Code: "preview_token_invalid", Message: "preview snapshot no longer matches the apply request"}}}
		}
		opts.SelectedIDs = nil
		for _, e := range in.Scope {
			opts.SelectedIDs = append(opts.SelectedIDs, e.ID)
		}
		plan, err := planBulkTrim(ctx, tx, sessionID, opts)
		if err != nil {
			return err
		}
		if c := scopeMismatch(plan.scope, in.Scope); c != nil {
			return c
		}
		if c := entriesMismatch(plan.affected, in.Entries); c != nil {
			return c
		}
		var undoEntries, redoEntries []any
		affectedIDs := make([]string, 0, len(plan.writes))
		for i, w := range plan.writes {
			newVersion, err := nextAnnotationVersion(tx, w.row.ID)
			if err != nil {
				return err
			}
			proc := versionSafeProcessing(w.row.ProcessingState)
			if _, err := tx.ExecContext(ctx,
				`UPDATE samples SET start_ms=?, end_ms=?, state=?, edit_source='bulk', processing_state=?,
				 version=?, updated_at_ms=? WHERE id=?`,
				w.newStart, w.newEnd, w.newState, proc, newVersion, NowMs(), w.row.ID); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, confidence, created_at_ms)
				 VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
				ids.New("svs"), w.row.ID, newVersion, w.newStart, w.newEnd, w.newState,
				w.row.NegativeClass, w.row.Note, "bulk", nullableFloat(w.row.Conf), NowMs()); err != nil {
				return err
			}
			undoEntries = append(undoEntries, map[string]any{"id": w.row.ID, "start": ptrAny(w.row.Start), "end": ptrAny(w.row.End),
				"state": w.row.State, "negativeClass": w.row.NegativeClass, "note": w.row.Note,
				"correctedLabel": w.row.CorrectedLabel, "editSource": w.row.EditSource})
			redoEntries = append(redoEntries, map[string]any{"id": w.row.ID, "start": w.newStart, "end": w.newEnd,
				"state": w.newState, "negativeClass": w.row.NegativeClass, "note": w.row.Note,
				"correctedLabel": w.row.CorrectedLabel, "editSource": "bulk"})
			affectedIDs = append(affectedIDs, w.row.ID)
			plan.affected[i].Version = int(newVersion)
		}
		if len(plan.writes) > 0 {
			_, covUndo, covRedo, cerr := s.reconcileCoverageTx(ctx, tx, sessionID, NegativeCoverageOptions{releases: plan.releases})
			if cerr != nil && !errors.Is(cerr, ErrNotFound) && !errors.Is(cerr, ErrSourceDurationUnavailable) {
				return cerr
			}
			undoEntries = append(undoEntries, covUndo...)
			redoEntries = append(redoEntries, covRedo...)
		}
		// Final gate: no active annotations may overlap, including automatic
		// UNKNOWN rows after reconciliation.
		overlaps, err := activeOverlapCountTx(ctx, tx, sessionID)
		if err != nil {
			return err
		}
		if overlaps > 0 {
			return &BulkTrimConflict{Conflicts: []BulkTrimConflictItem{{Code: "overlap", Message: "the planned trim would leave overlapping annotations"}}}
		}
		if len(plan.writes) > 0 {
			payload := make([]any, 0, len(affectedIDs))
			for _, id := range affectedIDs {
				payload = append(payload, id)
			}
			if err := s.recordOperationTx(ctx, tx, sessionID, "bulk_trim", payload, undoEntries, redoEntries); err != nil {
				return err
			}
		}
		result = BulkTrimResult{
			SessionID: sessionID, StartOffsetMs: in.StartOffsetMs, EndOffsetMs: in.EndOffsetMs,
			Scope: plan.scope, Affected: plan.affected,
			Protected: plan.protected, Skipped: plan.skipped, Unchanged: plan.unchanged,
		}
		return nil
	})
	return result, err
}

func ptrAny(v sql.NullInt64) any {
	if !v.Valid {
		return nil
	}
	return v.Int64
}
