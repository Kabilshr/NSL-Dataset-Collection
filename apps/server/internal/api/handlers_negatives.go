package api

import (
	"errors"
	"net/http"
	"sort"
	"strconv"

	"nslcollector/internal/store"
)

// handleCreateNegative creates a manually annotated negative interval.
func (s *Server) handleCreateNegative(w http.ResponseWriter, r *http.Request) {
	var in struct {
		StartMs       int64  `json:"startMs"`
		EndMs         int64  `json:"endMs"`
		NegativeClass string `json:"negativeClass"`
		Note          string `json:"note"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	d, err := s.App.Store.CreateManualNegative(r.Context(), pathID(r, "sessionId"), in.StartMs, in.EndMs, in.NegativeClass, in.Note)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	s.App.Bus.Publish("sample", map[string]any{"sampleId": d.ID, "state": d.State})
	writeJSON(w, http.StatusCreated, d)
}

// handleEnsureNegativeCoverage proposes negatives for every unrecognized
// interval in a session. It is idempotent, keeps manual/approved annotations,
// and only adjusts its own automatic coverage rows.
func (s *Server) handleEnsureNegativeCoverage(w http.ResponseWriter, r *http.Request) {
	id := pathID(r, "sessionId")
	session, err := s.App.Store.GetSession(r.Context(), id)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	if session.State != "completed" {
		writeError(w, http.StatusConflict, "state_invalid", "Finalize the source before proposing negative coverage", nil)
		return
	}
	q := r.URL.Query()
	minMs, _ := strconv.ParseInt(q.Get("minDurationMs"), 10, 64)
	res, err := s.App.Store.EnsureNegativeCoverage(r.Context(), id, store.NegativeCoverageOptions{
		Class:         q.Get("class"),
		MinDurationMs: minMs,
	})
	if err != nil {
		if errors.Is(err, store.ErrInvalidBoundary) {
			writeError(w, http.StatusBadRequest, "bad_request", err.Error(), nil)
			return
		}
		mapStoreError(w, err)
		return
	}
	s.App.Bus.Publish("samples", map[string]any{"created": res.Created, "adjusted": res.Adjusted})
	writeJSON(w, http.StatusOK, res)
}

// handleNegativeCandidates proposes conservative idle/background intervals.
// Suggestions are never persisted and never approved automatically.
func (s *Server) handleNegativeCandidates(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := pathID(r, "sessionId")
	asset, err := s.App.Store.Asset(ctx, id, "features", "")
	if err != nil {
		writeError(w, http.StatusConflict, "state_invalid", "no landmark features for this session", nil)
		return
	}
	root, err := s.App.Store.SessionVolumeRoot(ctx, id)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	featuresPath, err := s.App.Store.JoinPaths(root, asset.RelPath)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "bad feature path", nil)
		return
	}
	points, err := s.activity.activityFor("act:"+id+":"+activityAlgorithmVersion, featuresPath)
	if err != nil {
		writeError(w, http.StatusConflict, "state_invalid", "activity unavailable", nil)
		return
	}
	dur, _ := s.App.Store.SourceDuration(ctx, id)
	samples, _, err := s.App.Store.ListSamples(ctx, id, "", "", 500, 0)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	events, _ := s.App.Store.ListEvents(ctx, id)
	rejected := []int64{}
	for _, e := range events {
		if e.Type == "error" && e.ClientMediaMs != nil {
			rejected = append(rejected, *e.ClientMediaMs)
		}
	}
	busy := make([]struct{ s, e int64 }, 0, len(samples))
	for _, smp := range samples {
		if smp.State == "invalid" || smp.State == "skipped" || smp.StartMs == nil || smp.EndMs == nil {
			continue
		}
		busy = append(busy, struct{ s, e int64 }{*smp.StartMs, *smp.EndMs})
	}
	overlaps := func(a, b int64) bool {
		for _, w := range busy {
			if a < w.e && b > w.s {
				return true
			}
		}
		for _, t := range rejected {
			if t >= a && t < b {
				return true
			}
		}
		return false
	}
	type candidate struct {
		StartMs       int64   `json:"startMs"`
		EndMs         int64   `json:"endMs"`
		NegativeClass string  `json:"negativeClass"`
		Confidence    float64 `json:"confidence"`
		Reason        string  `json:"reason"`
	}
	out := []candidate{}
	minRun := int64(1500)
	runStart := int64(-1)
	flush := func(endAt int64) {
		if runStart < 0 || endAt-runStart < minRun {
			runStart = -1
			return
		}
		if !overlaps(runStart, endAt) && len(out) < 20 {
			out = append(out, candidate{StartMs: runStart, EndMs: endAt, NegativeClass: "idle", Confidence: 0.4,
				Reason: "low movement in both hands over an unassigned interval"})
		}
		runStart = -1
	}
	quietPoint := func(p activityPoint) bool {
		// Missing tracking alone is NOT evidence of inactivity. Require at least
		// one tracked hand at low movement, plus low arm and face movement when known.
		if p.Left == nil && p.Right == nil {
			return false
		}
		lowHand := func(v *float64) bool { return v == nil || *v < 0.10 }
		if !lowHand(p.Left) || !lowHand(p.Right) {
			return false
		}
		if p.Arms != nil && *p.Arms >= 0.15 {
			return false
		}
		if p.Face != nil && *p.Face >= 0.15 {
			return false
		}
		return true
	}
	for _, p := range points {
		if p.TMs > dur && dur > 0 {
			break
		}
		quiet := quietPoint(p)
		if quiet {
			if runStart < 0 {
				runStart = p.TMs
			}
		} else {
			flush(p.TMs)
		}
	}
	if runStart >= 0 && dur > 0 {
		flush(dur)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].StartMs < out[j].StartMs })
	writeJSON(w, http.StatusOK, map[string]any{
		"algorithm":   activityAlgorithmVersion,
		"suggestions": out,
		"note":        "Suggestions only. They are not persisted and require manual creation and review.",
	})
}

var _ = store.NowMs
