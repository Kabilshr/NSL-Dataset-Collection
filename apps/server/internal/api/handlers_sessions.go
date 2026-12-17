package api

import (
	"database/sql"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"nslcollector/internal/ingest"
	"nslcollector/internal/store"
)

func (s *Server) handleListSessions(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	offset := 0
	if raw := q.Get("offset"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 0 {
			writeError(w, http.StatusBadRequest, "bad_request", "offset must be a non-negative integer", nil)
			return
		}
		offset = n
	}
	limit := parseLimit(r, 50, 200)
	list, total, err := s.App.Store.ListSessionsPage(r.Context(), store.SessionListFilter{
		State:           q.Get("state"),
		ParticipantID:   q.Get("participantId"),
		VocabularySetID: q.Get("vocabularySetId"),
		Limit:           limit,
		Offset:          offset,
	})
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"sessions": list,
		"total":    total,
		"limit":    limit,
		"offset":   offset,
	})
}

func (s *Server) handleCreateSession(w http.ResponseWriter, r *http.Request) {
	var in store.SessionCreateInput
	if !decodeJSON(w, r, &in) {
		return
	}
	if in.VolumeID == "" {
		settings, _ := s.App.Store.GetSettings(r.Context())
		if settings.DefaultVolumeID != "" {
			in.VolumeID = settings.DefaultVolumeID
		} else if v, err := s.App.Store.EnsureDefaultVolume(r.Context(), s.App.DataDir); err == nil {
			in.VolumeID = v.ID
		}
	}
	detail, _, err := s.App.Store.CreateSession(r.Context(), in)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	detail.IngestToken = s.tokenFor(detail.ID)
	writeJSON(w, http.StatusCreated, detail)
}

func (s *Server) handleGetSession(w http.ResponseWriter, r *http.Request) {
	detail, err := s.App.Store.SessionDetail(r.Context(), pathID(r, "sessionId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleStartSession(w http.ResponseWriter, r *http.Request) {
	id := pathID(r, "sessionId")
	sess, err := s.App.Store.StartSession(r.Context(), id)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	detail, err := s.App.Store.SessionDetail(r.Context(), sess.ID)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	detail.IngestToken = s.tokenFor(id)
	s.App.Bus.Publish("session", map[string]any{"sessionId": id, "state": "recording"})
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handlePauseSession(w http.ResponseWriter, r *http.Request) {
	sess, err := s.App.Store.PauseSession(r.Context(), pathID(r, "sessionId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, sess)
}

func (s *Server) handleResumeSession(w http.ResponseWriter, r *http.Request) {
	sess, err := s.App.Store.ResumeSession(r.Context(), pathID(r, "sessionId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, sess)
}

func (s *Server) handleFinishSession(w http.ResponseWriter, r *http.Request) {
	id := pathID(r, "sessionId")
	sess, err := s.App.Store.FinishSession(r.Context(), id)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	if _, err := s.App.Store.EnqueueJob(r.Context(), "concat_finalize", "concat:"+id, map[string]any{"sessionId": id}); err != nil {
		mapStoreError(w, err)
		return
	}
	s.App.Bus.Publish("session", map[string]any{"sessionId": id, "state": "finalizing"})
	writeJSON(w, http.StatusAccepted, sess)
}

func (s *Server) handleRecoverSession(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := pathID(r, "sessionId")
	sess, err := s.App.Store.GetSession(ctx, id)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	root, err := s.App.Store.SessionVolumeRoot(ctx, id)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	exists := func(seq int, rel string) bool {
		full, err := filepath.Abs(filepath.Join(root, filepath.FromSlash(rel)))
		if err != nil {
			return false
		}
		fi, err := os.Stat(full)
		return err == nil && !fi.IsDir()
	}
	removed, gapAt, err := s.App.Store.RecoverChunks(ctx, id, exists)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	if sess.State == "recording" || sess.State == "paused" {
		_ = s.App.Store.MarkInterrupted(ctx, id)
	}
	_ = removed
	_ = gapAt
	if sess.State == "finalizing" {
		_, _ = s.App.Store.EnqueueJob(ctx, "concat_finalize", "concat:"+id, map[string]any{"sessionId": id})
	}
	detail, err := s.App.Store.SessionDetail(ctx, id)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleReprocessSession(w http.ResponseWriter, r *http.Request) {
	id := pathID(r, "sessionId")
	if _, err := s.App.Store.ReprocessSession(r.Context(), id); err != nil {
		mapStoreError(w, err)
		return
	}
	if _, err := s.App.Store.EnqueueJob(r.Context(), "probe_source", "probe-retry:"+id+":"+strconv.FormatInt(store.NowMs(), 10), map[string]any{"sessionId": id}); err != nil {
		mapStoreError(w, err)
		return
	}
	detail, err := s.App.Store.SessionDetail(r.Context(), id)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, detail)
}

func (s *Server) handleUploadChunk(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := pathID(r, "sessionId")
	if !s.checkIngestToken(r, id) {
		writeError(w, http.StatusForbidden, "bad_request", "missing or invalid ingest token", nil)
		return
	}
	sess, err := s.App.Store.GetSession(ctx, id)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	if sess.State != "recording" && sess.State != "paused" {
		writeError(w, http.StatusConflict, "state_invalid", "session is not accepting chunks", nil)
		return
	}
	q := r.URL.Query()
	seq, err := strconv.Atoi(q.Get("seq"))
	if err != nil || seq < 1 {
		writeError(w, http.StatusBadRequest, "bad_request", "seq must be a positive integer", nil)
		return
	}
	sha := strings.ToLower(q.Get("sha256"))
	if len(sha) != 64 {
		writeError(w, http.StatusBadRequest, "bad_request", "sha256 must be 64 hex characters", nil)
		return
	}
	mediaMs, _ := strconv.ParseInt(q.Get("mediaMs"), 10, 64)
	wallMs, _ := strconv.ParseInt(q.Get("wallMs"), 10, 64)
	container := q.Get("container")
	if container == "" {
		container = "webm"
	}
	r.Body = http.MaxBytesReader(w, r.Body, ingest.MaxChunkBytes+1024)
	ack, err := ingest.WriteChunk(ctx, s.App.Store, id, seq, sha, container, mediaMs, wallMs, r.Body)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) || errors.Is(err, ingest.ErrStorageUnavailable) {
			writeError(w, http.StatusServiceUnavailable, "storage_unavailable", "storage volume is not available; recording is paused to avoid data loss", nil)
			return
		}
		switch {
		case err == ingest.ErrTooLarge:
			writeError(w, http.StatusRequestEntityTooLarge, "too_large", err.Error(), nil)
		case err == ingest.ErrHashMismatch:
			writeError(w, http.StatusBadRequest, "bad_request", err.Error(), nil)
		default:
			mapStoreError(w, err)
		}
		return
	}
	if ack.Duplicate {
		writeJSON(w, http.StatusOK, ack)
		return
	}
	s.App.Bus.Publish("chunk", map[string]any{"sessionId": id, "seq": seq, "bytes": ack.Bytes})
	writeJSON(w, http.StatusCreated, ack)
}

func (s *Server) handleRecordEvent(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := pathID(r, "sessionId")
	if !s.checkIngestToken(r, id) {
		writeError(w, http.StatusForbidden, "bad_request", "missing or invalid ingest token", nil)
		return
	}
	var in store.Event
	if !decodeJSON(w, r, &in) {
		return
	}
	switch in.Type {
	case "start", "label_shown", "label_dismissed", "repetition_done", "next", "repeat", "skip", "pause", "resume", "finish", "marker", "error":
	default:
		writeError(w, http.StatusBadRequest, "bad_request", "unknown event type", nil)
		return
	}
	in.SessionID = id
	stored, duplicate, err := s.App.Store.AppendEvent(ctx, in)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	if duplicate {
		writeJSON(w, http.StatusOK, stored)
		return
	}
	writeJSON(w, http.StatusCreated, stored)
}

func (s *Server) handleTimeline(w http.ResponseWriter, r *http.Request) {
	tl, err := s.App.Store.Timeline(r.Context(), pathID(r, "sessionId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, tl)
}

func (s *Server) handleSource(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := pathID(r, "sessionId")
	asset, err := s.App.Store.Asset(ctx, id, "source", "")
	if err != nil {
		writeError(w, http.StatusConflict, "state_invalid", "source not finalized yet", nil)
		return
	}
	root, err := s.App.Store.SessionVolumeRoot(ctx, id)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	full, _, err := registeredFile(root, asset.RelPath)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "source file missing", nil)
		return
	}
	w.Header().Set("Content-Type", store.MediaMime(asset.Kind, asset.Format, asset.RelPath))
	w.Header().Set("Cache-Control", "no-store")
	http.ServeFile(w, r, full)
}
