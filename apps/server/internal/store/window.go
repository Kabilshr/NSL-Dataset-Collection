package store

import (
	"context"
	"database/sql"
	"fmt"
	"sort"
)

// Trusted edit windows constrain positive annotations to the footage that can
// actually belong to the repetition. All derivation is conservative: windows
// are never unioned or broadened beyond their source.
type EditWindowSource string

const (
	EditWindowAttempt  EditWindowSource = "attempt"
	EditWindowCapture  EditWindowSource = "capture"
	EditWindowProposal EditWindowSource = "proposal"
)

var (
	// ErrWindowUnavailable reports that a positive annotation has no verified
	// attempt, capture or proposal window. Boundary changes and approvals are
	// refused rather than guessing a range.
	ErrWindowUnavailable = fmt.Errorf("%w: no trusted edit window", ErrInvalidBoundary)
	// ErrOutsideWindow reports that the requested interval is outside the
	// trusted edit window.
	ErrOutsideWindow = fmt.Errorf("%w: interval outside trusted edit window", ErrInvalidBoundary)
)

type trustedWindow struct {
	Start  int64
	End    int64
	Source EditWindowSource
	OK     bool
}

type queryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

// sessionTimeline is the authoritative capture timeline for one session. The
// event clock (client_media_ms) is the only source for attempt/capture bounds.
type sessionTimeline struct {
	boundaries []int64
	anchorMs   map[string]int64
}

func timelineAnchorType(typ string) bool {
	switch typ {
	case "next", "repeat", "skip":
		return true
	default:
		return false
	}
}

func timelineBoundaryType(typ string) bool {
	switch typ {
	case "next", "repeat", "skip", "repetition_done", "error", "label_dismissed":
		return true
	default:
		return false
	}
}

// AnchorWindow is the canonical preceding-boundary interval for an accepted
// anchor event. Bounds are half-open [Start, End) in the event capture clock.
type AnchorWindow struct {
	Start int64
	End   int64
}

// AnchorWindows derives canonical capture predecessor bounds for every anchor
// event in one session, keyed by event id. It uses the same media-time
// ordering, boundary event types and strictly preceding half-open rule as
// trusted edit windows so new proposals and persisted attempt bounds cannot
// drift outside video that can belong to the repetition.
func (s *Store) AnchorWindows(ctx context.Context, sessionID string) (map[string]AnchorWindow, error) {
	tl, err := loadSessionTimeline(ctx, s.db, sessionID)
	if err != nil {
		return nil, err
	}
	out := make(map[string]AnchorWindow, len(tl.anchorMs))
	for id := range tl.anchorMs {
		if start, end, ok := tl.anchorBounds(id); ok {
			out[id] = AnchorWindow{Start: start, End: end}
		}
	}
	return out, nil
}

func loadSessionTimeline(ctx context.Context, q queryer, sessionID string) (*sessionTimeline, error) {
	rows, err := q.QueryContext(ctx,
		`SELECT id, type, client_media_ms FROM events
		 WHERE session_id=? AND client_media_ms IS NOT NULL
		 ORDER BY client_media_ms, seq`, sessionID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	tl := &sessionTimeline{anchorMs: map[string]int64{}}
	seen := map[int64]bool{}
	for rows.Next() {
		var id, typ string
		var ms int64
		if err := rows.Scan(&id, &typ, &ms); err != nil {
			return nil, err
		}
		if ms < 0 {
			// A negative capture-clock timestamp is not a valid source-axis
			// anchor or boundary predecessor.
			continue
		}
		if timelineAnchorType(typ) {
			tl.anchorMs[id] = ms
		}
		if timelineBoundaryType(typ) && !seen[ms] {
			seen[ms] = true
			tl.boundaries = append(tl.boundaries, ms)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	sort.Slice(tl.boundaries, func(i, j int) bool { return tl.boundaries[i] < tl.boundaries[j] })
	return tl, nil
}

// anchorBounds returns the nearest timeline boundary strictly preceding the
// anchor event's positive capture time, plus the anchor time. Equal-time
// completion events share one boundary instant after deduplication.
func (t *sessionTimeline) anchorBounds(anchorEventID string) (int64, int64, bool) {
	if t == nil || anchorEventID == "" {
		return 0, 0, false
	}
	anchor, ok := t.anchorMs[anchorEventID]
	if !ok || anchor <= 0 {
		return 0, 0, false
	}
	idx := sort.Search(len(t.boundaries), func(i int) bool { return t.boundaries[i] >= anchor })
	prev := int64(0)
	if idx > 0 {
		prev = t.boundaries[idx-1]
	}
	return prev, anchor, true
}

// captureWindow returns the timeline interval for the sample's accepted anchor:
// the nearest preceding timeline boundary up to the anchor event. It mirrors
// boundary repair/proposal semantics and refuses implausibly short windows.
func (t *sessionTimeline) captureWindow(anchorEventID string) (int64, int64, bool) {
	prev, anchor, ok := t.anchorBounds(anchorEventID)
	if !ok || prev >= anchor || anchor-prev < 200 {
		return 0, 0, false
	}
	return prev, anchor, true
}

func sourceDurationMs(ctx context.Context, q queryer, sessionID string) (int64, error) {
	var v sql.NullInt64
	err := q.QueryRowContext(ctx,
		`SELECT duration_ms FROM media_assets WHERE session_id=? AND kind='source'
		 ORDER BY created_at_ms DESC, rowid DESC LIMIT 1`,
		sessionID).Scan(&v)
	if err == sql.ErrNoRows {
		return 0, ErrSourceDurationUnavailable
	}
	if err != nil {
		return 0, err
	}
	if !v.Valid || v.Int64 <= 0 {
		return 0, ErrSourceDurationUnavailable
	}
	return v.Int64, nil
}

type windowInput struct {
	LabelOrdinal  int
	AnchorEventID string
	AttemptStart  sql.NullInt64
	AttemptEnd    sql.NullInt64
	AutoStart     sql.NullInt64
	AutoEnd       sql.NullInt64
}

func validWindowBounds(start, end sql.NullInt64, sourceMs int64) bool {
	if !start.Valid || !end.Valid {
		return false
	}
	if start.Int64 < 0 || end.Int64 <= start.Int64 {
		return false
	}
	if sourceMs > 0 && end.Int64 > sourceMs {
		return false
	}
	return true
}

// deriveTrustedWindow implements the locked priority:
//  1. valid stored attempt bounds, conservatively intersected with a
//     trustworthy anchor-derived capture window when both exist;
//  2. the verified capture window alone when the attempt bounds are absent;
//  3. valid stored automatic proposal bounds only when both attempt and
//     capture metadata are absent.
//
// Attempt bounds that are present but incomplete, malformed, or disjoint from
// verified capture bounds are a contradiction: the window is untrusted and
// never falls back to the broader capture range or proposal. A missing window
// is explicit (OK=false); callers must reject positive boundary changes and
// approvals.
func deriveTrustedWindow(in windowInput, sourceMs int64, tl *sessionTimeline) trustedWindow {
	if in.LabelOrdinal <= 0 {
		// Manual negatives are reviewer claims, not attempted reproductions.
		return trustedWindow{}
	}
	if sourceMs <= 0 {
		// No authoritative upper bound: fail closed instead of exposing or
		// trusting an unbounded edit window.
		return trustedWindow{}
	}
	var capture trustedWindow
	if start, end, ok := tl.captureWindow(in.AnchorEventID); ok {
		if sourceMs > 0 && end > sourceMs {
			end = sourceMs
		}
		if end > start {
			capture = trustedWindow{Start: start, End: end, Source: EditWindowCapture, OK: true}
		}
	}
	attemptPresent := in.AttemptStart.Valid || in.AttemptEnd.Valid
	attemptOK := validWindowBounds(in.AttemptStart, in.AttemptEnd, sourceMs)
	if attemptPresent && !attemptOK {
		// Partial or malformed persisted attempt bounds conflict with the
		// contract: never fall back to capture or proposal.
		return trustedWindow{}
	}
	proposalOK := validWindowBounds(in.AutoStart, in.AutoEnd, sourceMs)

	switch {
	case attemptOK && capture.OK:
		start, end := in.AttemptStart.Int64, in.AttemptEnd.Int64
		if capture.Start > start {
			start = capture.Start
		}
		if capture.End < end {
			end = capture.End
		}
		if end <= start {
			// Persisted attempt and verified capture bounds are disjoint; their
			// contradiction yields no trusted window rather than the broader
			// capture range.
			return trustedWindow{}
		}
		return trustedWindow{Start: start, End: end, Source: EditWindowAttempt, OK: true}
	case attemptOK:
		return trustedWindow{Start: in.AttemptStart.Int64, End: in.AttemptEnd.Int64, Source: EditWindowAttempt, OK: true}
	case capture.OK:
		return capture
	case proposalOK:
		return trustedWindow{Start: in.AutoStart.Int64, End: in.AutoEnd.Int64, Source: EditWindowProposal, OK: true}
	default:
		return trustedWindow{}
	}
}

func windowInputOf(s Sample) windowInput {
	in := windowInput{LabelOrdinal: s.LabelOrdinal, AnchorEventID: s.AnchorEventID}
	if s.AttemptStartMs != nil {
		in.AttemptStart = sql.NullInt64{Int64: *s.AttemptStartMs, Valid: true}
	}
	if s.AttemptEndMs != nil {
		in.AttemptEnd = sql.NullInt64{Int64: *s.AttemptEndMs, Valid: true}
	}
	if s.AutoStartMs != nil {
		in.AutoStart = sql.NullInt64{Int64: *s.AutoStartMs, Valid: true}
	}
	if s.AutoEndMs != nil {
		in.AutoEnd = sql.NullInt64{Int64: *s.AutoEndMs, Valid: true}
	}
	return in
}

// attachEditWindows fills the derived, read-only window fields on samples.
// Invalid or unavailable windows are left empty; they are never guessed.
func (s *Store) attachEditWindows(ctx context.Context, samples []Sample) {
	bySession := map[string][]int{}
	for i := range samples {
		if samples[i].LabelOrdinal <= 0 {
			continue
		}
		bySession[samples[i].SessionID] = append(bySession[samples[i].SessionID], i)
	}
	for sessionID, idxs := range bySession {
		tl, err := loadSessionTimeline(ctx, s.db, sessionID)
		if err != nil {
			continue
		}
		source, err := sourceDurationMs(ctx, s.db, sessionID)
		if err != nil {
			continue
		}
		for _, i := range idxs {
			w := deriveTrustedWindow(windowInputOf(samples[i]), source, tl)
			if !w.OK {
				continue
			}
			start, end := w.Start, w.End
			samples[i].EditWindowStartMs = &start
			samples[i].EditWindowEndMs = &end
			samples[i].EditWindowSource = string(w.Source)
		}
	}
}
