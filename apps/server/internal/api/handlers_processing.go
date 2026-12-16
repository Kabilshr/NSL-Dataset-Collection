package api

import (
	"context"
	"fmt"
	"net/http"

	"nslcollector/internal/store"
)

// processPageSize is the ListSamples page size used by whole-session handlers.
// It is a paging size, not a result cap: callers keep going until total is met.
const processPageSize = 500

// listSessionSamples returns every matching sample in a session. Processing and
// its summary must cover the whole session, so this pages instead of inheriting
// the ListSamples page limit (which silently hides samples after 500).
func (s *Server) listSessionSamples(ctx context.Context, sessionID, state string) ([]store.Sample, error) {
	out := []store.Sample{}
	for offset := 0; ; {
		page, total, err := s.App.Store.ListSamples(ctx, sessionID, state, "", processPageSize, offset)
		if err != nil {
			return nil, err
		}
		out = append(out, page...)
		offset += len(page)
		if len(page) == 0 || offset >= total {
			break
		}
	}
	return out, nil
}

// hasCurrentClip reports a registered clip rendered for the sample's current
// annotation version with a validated duration. Current-version matching uses
// authoritative asset metadata with legacy -vN suffix fallback, never the
// human-readable basename alone. It does not require processing_state "ready":
// a clip already valid for videos must stay usable while an optional landmark
// job is queued or has failed.
func (s *Server) hasCurrentClip(ctx context.Context, smp store.Sample) bool {
	asset, err := s.App.Store.CurrentSampleAsset(ctx, smp.SessionID, smp.ID, "clip", smp.Version)
	if err != nil {
		return false
	}
	return asset.DurationMs != nil && *asset.DurationMs > 0
}

// hasCurrentLandmarks reports a landmark asset sliced for the current version.
func (s *Server) hasCurrentLandmarks(ctx context.Context, smp store.Sample) bool {
	_, err := s.App.Store.CurrentSampleAsset(ctx, smp.SessionID, smp.ID, "landmarks", smp.Version)
	return err == nil
}

// handleProcess enqueues explicit, version-snapshot processing for approved
// samples. It is the ONLY path that renders clips; approval/editing never do.
func (s *Server) handleProcess(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Scope           string   `json:"scope"` // "approved" | "selected"
		SampleIDs       []string `json:"sampleIds"`
		IncludeNegative bool     `json:"includeNegative"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	ctx := r.Context()
	sessionID := pathID(r, "sessionId")
	approved, err := s.listSessionSamples(ctx, sessionID, "reviewed")
	if err != nil {
		mapStoreError(w, err)
		return
	}
	// Processing is an explicit operation, but it must not make malformed or
	// out-of-source reviewed rows look ready or enqueue cuts for invalid bounds.
	// Reuse export's boundary/window/overlap/rejected-attempt and active
	// training/retention consent validation.
	validated, integrityExcluded, err := s.App.Store.ExportCandidates(ctx, store.ExportFilters{
		SessionIDs:    []string{sessionID},
		IncludeStates: []string{"reviewed"},
	})
	if err != nil {
		mapStoreError(w, err)
		return
	}
	validatedIDs := make(map[string]bool, len(validated))
	for _, candidate := range validated {
		validatedIDs[candidate.ID] = true
	}
	integrityReasons := make(map[string]string, len(integrityExcluded))
	for _, item := range integrityExcluded {
		integrityReasons[item.SampleID] = item.Reason
	}
	activeClips, activeLandmarks, err := s.App.Store.ActiveProcessingSampleIDs(ctx)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	want := map[string]bool{}
	for _, id := range in.SampleIDs {
		want[id] = true
	}
	if in.Scope == "selected" && len(want) == 0 {
		writeError(w, http.StatusBadRequest, "invalid_request", "Select at least one sample", nil)
		return
	}
	eligible, ready, queued := 0, 0, 0
	excluded := []map[string]any{}
	ids := []string{}
	for _, smp := range approved {
		if in.Scope == "selected" && !want[smp.ID] {
			continue
		}
		if smp.LabelOrdinal == 0 && !in.IncludeNegative {
			excluded = append(excluded, map[string]any{"id": smp.ID, "reason": "negative sample (not requested)"})
			continue
		}
		if smp.StartMs == nil || smp.EndMs == nil {
			excluded = append(excluded, map[string]any{"id": smp.ID, "reason": "missing boundary"})
			continue
		}
		if !validatedIDs[smp.ID] {
			reason := integrityReasons[smp.ID]
			if reason == "" {
				reason = "annotation failed integrity checks"
			}
			excluded = append(excluded, map[string]any{"id": smp.ID, "reason": reason})
			continue
		}
		eligible++
		key := store.SampleVersionKey{SampleID: smp.ID, Version: smp.Version}
		// A queued/processing state only means "in flight" while a real job for
		// this annotation version exists. Otherwise the state was left behind by
		// an exhausted retry, an interrupted run or a superseded version and
		// must be re-armed, or the sample is stuck.
		if smp.ProcessingState == "ready" && s.hasCurrentClip(ctx, smp) {
			ready++
			continue
		}
		if s.hasCurrentClip(ctx, smp) {
			if activeClips[key] {
				continue
			}
			// Clip is current; landmark slicing is an independent, optional
			// follow-up. Without a features artifact there is nothing left to
			// produce, so the clip alone completes processing.
			if _, ferr := s.App.Store.Asset(ctx, smp.SessionID, "features", ""); ferr != nil {
				_ = s.App.Store.SetProcessingStateForVersion(ctx, smp.ID, smp.Version, "ready")
				ready++
				continue
			}
			if !s.hasCurrentLandmarks(ctx, smp) {
				if activeLandmarks[key] {
					continue
				}
				// Mark queued before enqueue so an extremely fast job cannot
				// finish first and then be overwritten by a stale queued state.
				if serr := s.App.Store.SetProcessingStateForVersion(ctx, smp.ID, smp.Version, "queued"); serr != nil {
					excluded = append(excluded, map[string]any{"id": smp.ID, "reason": serr.Error()})
					continue
				}
				if _, qerr := s.App.Store.RequeueProcessingJob(ctx, "extract_sample_landmarks",
					fmt.Sprintf("landmarks:%s:v%d", smp.ID, smp.Version), map[string]any{
						"sampleId": smp.ID, "version": smp.Version,
					}); qerr != nil {
					_ = s.App.Store.SetProcessingStateForVersion(ctx, smp.ID, smp.Version, "failed")
					excluded = append(excluded, map[string]any{"id": smp.ID, "reason": qerr.Error()})
					continue
				}
				ids = append(ids, smp.ID)
				queued++
				continue
			}
			_ = s.App.Store.SetProcessingStateForVersion(ctx, smp.ID, smp.Version, "ready")
			ready++
			continue
		}
		if activeClips[key] {
			continue
		}
		if serr := s.App.Store.SetProcessingStateForVersion(ctx, smp.ID, smp.Version, "queued"); serr != nil {
			excluded = append(excluded, map[string]any{"id": smp.ID, "reason": serr.Error()})
			continue
		}
		if _, qerr := s.App.Store.RequeueProcessingJob(ctx, "export_sample_clip",
			fmt.Sprintf("clip:%s:v%d", smp.ID, smp.Version), map[string]any{
				"sampleId": smp.ID, "version": smp.Version,
				"startMs": *smp.StartMs, "endMs": *smp.EndMs,
			}); qerr != nil {
			_ = s.App.Store.SetProcessingStateForVersion(ctx, smp.ID, smp.Version, "failed")
			excluded = append(excluded, map[string]any{"id": smp.ID, "reason": qerr.Error()})
			continue
		}
		ids = append(ids, smp.ID)
		queued++
	}
	s.App.Bus.Publish("processing", map[string]any{"sessionId": sessionID, "queued": queued})
	writeJSON(w, http.StatusAccepted, map[string]any{
		"eligible": eligible, "alreadyReady": ready, "queued": queued,
		"excluded": excluded, "sampleIds": ids,
	})
}

// handleProcessingSummary reports counts for the processing panel.
func (s *Server) handleProcessingSummary(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	sessionID := pathID(r, "sessionId")
	all, err := s.listSessionSamples(ctx, sessionID, "")
	if err != nil {
		mapStoreError(w, err)
		return
	}
	activeClips, activeLandmarks, err := s.App.Store.ActiveProcessingSampleIDs(ctx)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	counts := map[string]int{
		"approved": 0, "ready": 0, "outdated": 0, "failed": 0, "queued": 0,
		"processing": 0, "pending": 0, "clipsReady": 0, "clipsInFlight": 0, "requiringProcessing": 0,
	}
	want := map[string]bool{}
	for _, id := range r.URL.Query()["sampleId"] {
		want[id] = true
	}
	for _, smp := range all {
		if smp.State != "reviewed" || (len(want) > 0 && !want[smp.ID]) ||
			(smp.LabelOrdinal == 0 && r.URL.Query().Get("includeNegative") != "true") {
			continue
		}
		counts["approved"]++
		key := store.SampleVersionKey{SampleID: smp.ID, Version: smp.Version}
		clipCurrent := s.hasCurrentClip(ctx, smp)
		if smp.StartMs != nil && smp.EndMs != nil {
			// Videos-only readiness and activity exclude optional landmark jobs.
			if clipCurrent {
				counts["clipsReady"]++
			} else if activeClips[key] {
				counts["clipsInFlight"]++
			}
		}
		if smp.StartMs != nil && smp.EndMs != nil &&
			!(smp.ProcessingState == "ready" && clipCurrent) &&
			!((smp.ProcessingState == "queued" || smp.ProcessingState == "processing") &&
				(activeClips[key] || activeLandmarks[key])) {
			counts["requiringProcessing"]++
		}
		switch smp.ProcessingState {
		case "ready":
			counts["ready"]++
		case "outdated":
			counts["outdated"]++
		case "failed":
			counts["failed"]++
		case "queued":
			counts["queued"]++
		case "processing":
			counts["processing"]++
		default:
			counts["pending"]++
		}
	}
	writeJSON(w, http.StatusOK, counts)
}
