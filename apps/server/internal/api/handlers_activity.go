package api

import (
	"net/http"
	"strconv"
)

// handleSessionActivity returns downsampled, source-relative movement channels
// (left hand, right hand, arms, face) derived from the existing features-v1
// artifact. Missing tracking is null — never zero.
func (s *Server) handleSessionActivity(w http.ResponseWriter, r *http.Request) {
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
		writeError(w, http.StatusConflict, "state_invalid", "activity could not be derived from the feature artifact", nil)
		return
	}
	dur, _ := s.App.Store.SourceDuration(ctx, id)
	from, to := int64(0), dur
	if raw := r.URL.Query().Get("from"); raw != "" {
		if v, err := strconv.ParseInt(raw, 10, 64); err == nil {
			from = v
		}
	}
	if raw := r.URL.Query().Get("to"); raw != "" {
		if v, err := strconv.ParseInt(raw, 10, 64); err == nil {
			to = v
		}
	}
	if to <= from {
		to = dur
	}
	buckets := 240
	if raw := r.URL.Query().Get("buckets"); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil {
			buckets = v
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"algorithm": activityAlgorithmVersion,
		"bucketMs":  activityBucketMs,
		"fromMs":    from,
		"toMs":      to,
		"points":    downsample(points, from, to, buckets),
	})
}
