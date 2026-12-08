package api

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"nslcollector/internal/store"
)

func (s *Server) handleListSamples(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	list, total, err := s.App.Store.ListSamples(r.Context(), q.Get("sessionId"), q.Get("state"), q.Get("negativeClass"),
		parseLimit(r, 100, 500), parseOffset(r))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"samples": list, "total": total})
}

func parseOffset(r *http.Request) int {
	if raw := r.URL.Query().Get("offset"); raw != "" {
		var n int
		for _, c := range raw {
			if c < '0' || c > '9' {
				return 0
			}
			n = n*10 + int(c-'0')
		}
		return n
	}
	return 0
}

func (s *Server) handleGetSample(w http.ResponseWriter, r *http.Request) {
	d, err := s.App.Store.GetSample(r.Context(), pathID(r, "sampleId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, d)
}

func (s *Server) handleUpdateSample(w http.ResponseWriter, r *http.Request) {
	var in store.SampleUpdate
	if !decodeJSON(w, r, &in) {
		return
	}
	if in.ExpectedVersion < 1 {
		writeError(w, http.StatusBadRequest, "bad_request", "expectedVersion is required", nil)
		return
	}
	d, err := s.App.Store.UpdateSample(r.Context(), pathID(r, "sampleId"), in)
	if err != nil {
		msg := err.Error()
		if strings.Contains(msg, "startMs") || strings.Contains(msg, "endMs") || strings.Contains(msg, "cannot be set manually") {
			writeError(w, http.StatusBadRequest, "bad_request", msg, nil)
			return
		}
		mapStoreError(w, err)
		return
	}
	s.App.Bus.Publish("sample", map[string]any{"sampleId": d.ID, "state": d.State})
	writeJSON(w, http.StatusOK, d)
}

func (s *Server) handleSampleVersions(w http.ResponseWriter, r *http.Request) {
	vs, err := s.App.Store.SampleVersions(r.Context(), pathID(r, "sampleId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"versions": vs})
}

func (s *Server) handleSampleClip(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	sample, err := s.App.Store.GetSample(ctx, pathID(r, "sampleId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	asset, err := s.App.Store.Asset(ctx, sample.SessionID, "clip", sample.ID)
	if err != nil {
		// Generate on demand; the reviewer can retry the request shortly.
		_, _ = s.App.Store.EnqueueJob(ctx, "export_sample_clip", "clip:"+sample.ID, map[string]any{"sampleId": sample.ID})
		writeError(w, http.StatusNotFound, "not_found", "clip is being generated; retry shortly", nil)
		return
	}
	root, err := s.App.Store.SessionVolumeRoot(ctx, sample.SessionID)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	full, err := filepath.Abs(filepath.Join(root, filepath.FromSlash(asset.RelPath)))
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "bad path", nil)
		return
	}
	if _, err := os.Stat(full); err != nil {
		writeError(w, http.StatusNotFound, "not_found", "clip file missing", nil)
		return
	}
	w.Header().Set("Content-Type", "video/mp4")
	http.ServeFile(w, r, full)
}

func (s *Server) handleListJobs(w http.ResponseWriter, r *http.Request) {
	jobs, err := s.App.Store.ListJobs(r.Context(), r.URL.Query().Get("status"), parseLimit(r, 50, 200))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"jobs": jobs})
}

func (s *Server) handleRetryJob(w http.ResponseWriter, r *http.Request) {
	j, err := s.App.Store.RetryJob(r.Context(), pathID(r, "jobId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, j)
}

func (s *Server) handleListExports(w http.ResponseWriter, r *http.Request) {
	ex, err := s.App.Store.ListExports(r.Context())
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"exports": ex})
}

func (s *Server) handleCreateExport(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name     string             `json:"name"`
		VolumeID string             `json:"volumeId"`
		Filters  store.ExportFilters `json:"filters"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	exp, err := s.App.Store.CreateExport(r.Context(), in.Name, in.VolumeID, in.Filters)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, exp)
}

func (s *Server) handleGetExport(w http.ResponseWriter, r *http.Request) {
	exp, err := s.App.Store.GetExport(r.Context(), pathID(r, "exportId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, exp)
}

func (s *Server) handleExportManifest(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	exp, err := s.App.Store.GetExport(ctx, pathID(r, "exportId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	if exp.State != "succeeded" || exp.RelPath == "" {
		writeError(w, http.StatusConflict, "state_invalid", "export has not finished", nil)
		return
	}
	root, err := s.App.Store.VolumeRoot(ctx, exp.VolumeID)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	if r.URL.Query().Get("format") == "csv" {
		full := filepath.Join(root, filepath.FromSlash(exp.RelPath), "manifest.csv")
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		http.ServeFile(w, r, full)
		return
	}
	full := filepath.Join(root, filepath.FromSlash(exp.RelPath), "manifest.json")
	raw, err := os.ReadFile(full)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "manifest missing", nil)
		return
	}
	var m store.Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "manifest corrupt", nil)
		return
	}
	writeJSON(w, http.StatusOK, m)
}

func (s *Server) handleRepairBoundaries(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := pathID(r, "sessionId")
	n, err := s.App.Store.RepairBoundaries(ctx, id)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	list, _, err := s.App.Store.ListSamples(ctx, id, "proposed", "", 500, 0)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	for _, sample := range list {
		if _, err := s.App.Store.EnqueueJob(ctx, "export_sample_clip", "clip:"+sample.ID, map[string]any{"sampleId": sample.ID}); err != nil {
			mapStoreError(w, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"repaired": n, "queuedClips": len(list)})
}
