package api

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"nslcollector/internal/store"
)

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
	approved, _, err := s.App.Store.ListSamples(ctx, sessionID, "reviewed", "", 500, 0)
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
		eligible++
		if smp.ProcessingState == "queued" || smp.ProcessingState == "processing" {
			continue
		}
		if s.sampleReady(ctx, smp) {
			ready++
			continue
		}
		suffix := fmt.Sprintf("-v%d.mp4", smp.Version)
		if asset, aerr := s.App.Store.Asset(ctx, smp.SessionID, "clip", smp.ID); aerr == nil && strings.HasSuffix(asset.RelPath, suffix) {
			// Clip exists but landmarks matter independently: if features exist and
			// the landmark asset is missing/outdated, queue only that job.
			if _, lerr := s.App.Store.Asset(ctx, smp.SessionID, "landmarks", smp.ID); lerr != nil {
				if _, ferr := s.App.Store.Asset(ctx, smp.SessionID, "features", ""); ferr == nil {
					if _, qerr := s.App.Store.EnqueueJob(ctx, "extract_sample_landmarks",
						fmt.Sprintf("landmarks:%s:v%d", smp.ID, smp.Version), map[string]any{
							"sampleId": smp.ID, "version": smp.Version,
						}); qerr == nil {
						_ = s.App.Store.SetProcessingState(ctx, smp.ID, "queued")
						ids = append(ids, smp.ID)
						queued++
					}
					continue
				}
			}
		}
		if _, qerr := s.App.Store.EnqueueJob(ctx, "export_sample_clip",
			fmt.Sprintf("clip:%s:v%d", smp.ID, smp.Version), map[string]any{
				"sampleId": smp.ID, "version": smp.Version,
				"startMs": *smp.StartMs, "endMs": *smp.EndMs,
			}); qerr != nil {
			excluded = append(excluded, map[string]any{"id": smp.ID, "reason": qerr.Error()})
			continue
		}
		_ = s.App.Store.SetProcessingState(ctx, smp.ID, "queued")
		ids = append(ids, smp.ID)
		queued++
	}
	s.App.Bus.Publish("processing", map[string]any{"sessionId": sessionID, "queued": queued})
	writeJSON(w, http.StatusAccepted, map[string]any{
		"eligible": eligible, "alreadyReady": ready, "queued": queued,
		"excluded": excluded, "sampleIds": ids,
	})
}

func (s *Server) sampleReady(ctx context.Context, smp store.Sample) bool {
	if smp.ProcessingState != "ready" {
		return false
	}
	asset, err := s.App.Store.Asset(ctx, smp.SessionID, "clip", smp.ID)
	if err != nil || !strings.HasSuffix(asset.RelPath, fmt.Sprintf("-v%d.mp4", smp.Version)) {
		return false
	}
	return true
}

// handleProcessingSummary reports counts for the processing panel.
func (s *Server) handleProcessingSummary(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	sessionID := pathID(r, "sessionId")
	all, _, err := s.App.Store.ListSamples(ctx, sessionID, "", "", 500, 0)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	counts := map[string]int{"approved": 0, "ready": 0, "outdated": 0, "failed": 0, "queued": 0, "processing": 0, "pending": 0}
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
		if smp.StartMs != nil && smp.EndMs != nil &&
			smp.ProcessingState != "queued" && smp.ProcessingState != "processing" && !s.sampleReady(ctx, smp) {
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
