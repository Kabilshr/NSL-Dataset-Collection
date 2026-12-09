package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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

// adoptClipIfValid registers an existing clip file when it matches the current
// annotation version and decodes to the expected duration.
func (s *Server) adoptClipIfValid(ctx context.Context, sample store.SampleDetail) (bool, error) {
	if sample.StartMs == nil || sample.EndMs == nil {
		return false, errors.New("no boundary")
	}
	root, err := s.App.Store.SessionVolumeRoot(ctx, sample.SessionID)
	if err != nil {
		return false, err
	}
	rel := fmt.Sprintf("sessions/%s/clips/%s-v%d.mp4", sample.SessionID, sample.ID, sample.Version)
	abs, err := filepath.Join(root, filepath.FromSlash(rel)), error(nil)
	if err != nil {
		return false, err
	}
	info, err := os.Stat(abs)
	if err != nil || info.Size() == 0 {
		return false, errors.New("no clip file")
	}
	dur, err := s.App.Tools.ProbeDurationMs(ctx, abs)
	if err != nil {
		return false, err
	}
	want := *sample.EndMs - *sample.StartMs
	if dur < want-750 || dur > want+750 {
		return false, errors.New("duration mismatch")
	}
	_ = s.App.Store.DeleteAssets(ctx, sample.SessionID, "clip")
	return true, s.App.Store.InsertAsset(ctx, store.MediaAsset{
		SessionID: sample.SessionID, SampleID: sample.ID, Kind: "clip", RelPath: rel,
		Bytes: info.Size(), DurationMs: &dur, Format: "mp4",
	})
}

// clipJobKey binds generation to the annotation version so a retry after a
// trim always produces a fresh job instead of colliding with an older one.
func clipJobKey(sampleID string, version int) string {
	return fmt.Sprintf("clip:%s:v%d", sampleID, version)
}

func (s *Server) handleSampleClip(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	sample, err := s.App.Store.GetSample(ctx, pathID(r, "sampleId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	key := clipJobKey(sample.ID, sample.Version)
	expectedSuffix := fmt.Sprintf("-v%d.mp4", sample.Version)
	asset, err := s.App.Store.Asset(ctx, sample.SessionID, "clip", sample.ID)
	if err == nil && !strings.HasSuffix(asset.RelPath, expectedSuffix) {
		// Stale asset from an older annotation version: never serve it.
		err = fmt.Errorf("stale clip")
	}
	if err != nil {
		// Self-healing: if a validated clip for this exact version already
		// exists on disk (e.g. a job validated it but failed to register), adopt
		// it instead of keeping the sample stuck in "preparing".
		if adopted, aerr := s.adoptClipIfValid(ctx, sample); aerr == nil && adopted {
			asset, err = s.App.Store.Asset(ctx, sample.SessionID, "clip", sample.ID)
		}
		if err != nil {
		if _, qerr := s.App.Store.EnqueueJob(ctx, "export_sample_clip", key, map[string]any{"sampleId": sample.ID}); qerr != nil {
			mapStoreError(w, qerr)
			return
		}
		w.Header().Set("Retry-After", "2")
		writeError(w, http.StatusAccepted, "state_invalid", "clip is being prepared for this annotation version", nil)
		return
		}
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
		if _, err := s.App.Store.EnqueueJob(ctx, "export_sample_clip", clipJobKey(sample.ID, sample.Version), map[string]any{"sampleId": sample.ID}); err != nil {
			mapStoreError(w, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"repaired": n, "queuedClips": len(list)})
}

func (s *Server) handleBulkTrim(w http.ResponseWriter, r *http.Request) {
	var in struct {
		StartOffsetMs  int64    `json:"startOffsetMs"`
		EndOffsetMs    int64    `json:"endOffsetMs"`
		SelectedIDs    []string `json:"selectedIds"`
		IncludeApproved bool    `json:"includeApproved"`
		Preview        bool     `json:"preview"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	result, err := s.App.Store.BulkTrim(r.Context(), pathID(r, "sessionId"), in.StartOffsetMs, in.EndOffsetMs, in.SelectedIDs, in.IncludeApproved, in.Preview)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) handleShift(w http.ResponseWriter, r *http.Request) {
	var in struct {
		DeltaMs         int64 `json:"deltaMs"`
		ExpectedVersion int   `json:"expectedVersion"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	d, err := s.App.Store.ShiftAnnotation(r.Context(), pathID(r, "sampleId"), in.DeltaMs, in.ExpectedVersion)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, d)
}

func (s *Server) handleReset(w http.ResponseWriter, r *http.Request) {
	var in struct {
		ExpectedVersion int `json:"expectedVersion"`
	}
	if r.ContentLength > 0 && !decodeJSON(w, r, &in) {
		return
	}
	d, err := s.App.Store.ResetAnnotation(r.Context(), pathID(r, "sampleId"), in.ExpectedVersion)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, d)
}

func (s *Server) handleCorrectLabel(w http.ResponseWriter, r *http.Request) {
	var in struct {
		SignID          string `json:"signId"`
		ExpectedVersion int    `json:"expectedVersion"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	d, err := s.App.Store.CorrectLabel(r.Context(), pathID(r, "sampleId"), in.SignID, in.ExpectedVersion)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, d)
}

func (s *Server) handleUndo(w http.ResponseWriter, r *http.Request) {
	result, err := s.App.Store.Undo(r.Context(), pathID(r, "sessionId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) handleRedo(w http.ResponseWriter, r *http.Request) {
	result, err := s.App.Store.Redo(r.Context(), pathID(r, "sessionId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (s *Server) handleOperations(w http.ResponseWriter, r *http.Request) {
	ops, err := s.App.Store.SessionOperations(r.Context(), pathID(r, "sessionId"), parseLimit(r, 50, 200))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"operations": ops})
}
