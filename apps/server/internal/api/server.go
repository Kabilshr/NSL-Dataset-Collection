package api

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"nslcollector/internal/app"
	"nslcollector/internal/store"
)

type Server struct {
	App       *app.App
	Log       *slog.Logger
	Version   string
	DevOrigin string
	secret    []byte
	startedAt time.Time
	activity  *activityCache
}

const maxJSONBody = 4 << 20

// Static UI documents, worker scripts, WASM loaders/models, and fallbacks are
// same-origin only. In particular this blocks third-party telemetry fetches
// embedded in the MediaPipe browser bundle.
const uiContentSecurityPolicy = "connect-src 'self'"

func New(a *app.App, version, devOrigin, dataDir string, log *slog.Logger) (*Server, error) {
	secret, err := loadSecret(dataDir)
	if err != nil {
		return nil, err
	}
	return &Server{App: a, Log: log, Version: version, DevOrigin: devOrigin, secret: secret, startedAt: time.Now(), activity: newActivityCache()}, nil
}

func loadSecret(dataDir string) ([]byte, error) {
	path := filepath.Join(dataDir, ".ingest_secret")
	if b, err := os.ReadFile(path); err == nil && len(b) >= 32 {
		return b, nil
	}
	buf := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, buf, 0o600); err != nil {
		return nil, err
	}
	return buf, nil
}

func (s *Server) tokenFor(sessionID string) string {
	mac := hmac.New(sha256.New, s.secret)
	mac.Write([]byte(sessionID))
	return hex.EncodeToString(mac.Sum(nil))
}

func (s *Server) checkIngestToken(r *http.Request, sessionID string) bool {
	got := r.Header.Get("X-NSL-Ingest")
	if got == "" {
		return false
	}
	expected := s.tokenFor(sessionID)
	return hmac.Equal([]byte(got), []byte(expected))
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/health", s.handleHealth)
	mux.HandleFunc("GET /api/v1/time", s.handleTime)
	mux.HandleFunc("GET /api/v1/stream", s.handleStream)
	mux.HandleFunc("GET /api/v1/settings", s.handleGetSettings)
	mux.HandleFunc("PUT /api/v1/settings", s.handlePutSettings)
	mux.HandleFunc("GET /api/v1/volumes", s.handleListVolumes)
	mux.HandleFunc("POST /api/v1/volumes", s.handleCreateVolume)
	mux.HandleFunc("POST /api/v1/volumes/{volumeId}/check", s.handleCheckVolume)

	mux.HandleFunc("POST /api/v1/vocabulary/preview", s.handleVocabularyPreview)
	mux.HandleFunc("GET /api/v1/vocabulary/imports", s.handleListImports)
	mux.HandleFunc("POST /api/v1/vocabulary/imports", s.handleImportVocabulary)
	mux.HandleFunc("GET /api/v1/vocabulary/imports/{importId}", s.handleGetImport)
	mux.HandleFunc("GET /api/v1/vocabulary/sets", s.handleListVocabularySets)
	mux.HandleFunc("POST /api/v1/vocabulary/sets", s.handleCreateVocabularySet)
	mux.HandleFunc("GET /api/v1/vocabulary/sets/{setId}", s.handleGetVocabularySet)
	mux.HandleFunc("PATCH /api/v1/vocabulary/sets/{setId}", s.handleRenameVocabularySet)
	mux.HandleFunc("POST /api/v1/vocabulary/sets/{setId}/archive", s.handleArchiveVocabularySet)
	mux.HandleFunc("POST /api/v1/vocabulary/sets/{setId}/duplicate", s.handleDuplicateVocabularySet)
	mux.HandleFunc("POST /api/v1/vocabulary/sets/{setId}/versions", s.handleCreateVocabularySetVersion)

	mux.HandleFunc("GET /api/v1/participants", s.handleListParticipants)
	mux.HandleFunc("POST /api/v1/participants", s.handleCreateParticipant)
	mux.HandleFunc("GET /api/v1/participants/{participantId}/consents", s.handleListConsents)
	mux.HandleFunc("POST /api/v1/participants/{participantId}/consents", s.handleCreateConsent)
	mux.HandleFunc("POST /api/v1/consents/{consentId}/revoke", s.handleRevokeConsent)
	mux.HandleFunc("GET /api/v1/participants/{participantId}/collection-history", s.handleParticipantCollectionHistory)

	mux.HandleFunc("GET /api/v1/sessions", s.handleListSessions)
	mux.HandleFunc("POST /api/v1/sessions", s.handleCreateSession)
	mux.HandleFunc("GET /api/v1/sessions/{sessionId}", s.handleGetSession)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/start", s.handleStartSession)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/pause", s.handlePauseSession)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/resume", s.handleResumeSession)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/finish", s.handleFinishSession)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/recover", s.handleRecoverSession)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/reprocess", s.handleReprocessSession)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/repair-boundaries", s.handleRepairBoundaries)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/chunks", s.handleUploadChunk)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/events", s.handleRecordEvent)
	mux.HandleFunc("GET /api/v1/sessions/{sessionId}/timeline", s.handleTimeline)
	mux.HandleFunc("GET /api/v1/sessions/{sessionId}/source", s.handleSource)
	mux.HandleFunc("GET /api/v1/sessions/{sessionId}/thumbs", s.handleSessionThumbs)
	mux.HandleFunc("GET /api/v1/sessions/{sessionId}/activity", s.handleSessionActivity)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/negatives", s.handleCreateNegative)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/process", s.handleProcess)
	mux.HandleFunc("GET /api/v1/sessions/{sessionId}/processing-summary", s.handleProcessingSummary)
	mux.HandleFunc("GET /api/v1/sessions/{sessionId}/negative-candidates", s.handleNegativeCandidates)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/negative-coverage", s.handleEnsureNegativeCoverage)
	mux.HandleFunc("GET /api/v1/sessions/{sessionId}/thumbs/{count}/{file}", s.handleThumbFile)

	mux.HandleFunc("GET /api/v1/samples", s.handleListSamples)
	mux.HandleFunc("GET /api/v1/samples/{sampleId}", s.handleGetSample)
	mux.HandleFunc("PATCH /api/v1/samples/{sampleId}", s.handleUpdateSample)
	mux.HandleFunc("GET /api/v1/samples/{sampleId}/versions", s.handleSampleVersions)
	mux.HandleFunc("GET /api/v1/samples/{sampleId}/clip", s.handleSampleClip)
	mux.HandleFunc("POST /api/v1/samples/{sampleId}/shift", s.handleShift)
	mux.HandleFunc("POST /api/v1/samples/{sampleId}/reset", s.handleReset)
	mux.HandleFunc("POST /api/v1/samples/{sampleId}/label", s.handleCorrectLabel)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/bulk-trim", s.handleBulkTrim)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/undo", s.handleUndo)
	mux.HandleFunc("POST /api/v1/sessions/{sessionId}/redo", s.handleRedo)
	mux.HandleFunc("GET /api/v1/sessions/{sessionId}/operations", s.handleOperations)

	mux.HandleFunc("GET /api/v1/jobs", s.handleListJobs)
	mux.HandleFunc("POST /api/v1/jobs/{jobId}/retry", s.handleRetryJob)

	mux.HandleFunc("GET /api/v1/exports", s.handleListExports)
	mux.HandleFunc("POST /api/v1/exports", s.handleCreateExport)
	mux.HandleFunc("GET /api/v1/exports/{exportId}", s.handleGetExport)
	mux.HandleFunc("GET /api/v1/exports/{exportId}/manifest", s.handleExportManifest)
	mux.HandleFunc("POST /api/v1/exports/{exportId}/validate", s.handleValidateExport)

	mux.HandleFunc("GET /api/v1/stats", s.handleStats)
	mux.HandleFunc("GET /api/v1/explorer", s.handleExplorer)
	mux.HandleFunc("GET /api/v1/explorer/assets/{assetId}/media", s.handleExplorerAssetMedia)
	mux.HandleFunc("GET /api/v1/explorer/assets/{assetId}/preview", s.handleExplorerAssetPreview)
	mux.HandleFunc("GET /api/v1/explorer/exports/{exportId}/files", s.handleExplorerExportFiles)
	mux.HandleFunc("GET /api/v1/explorer/exports/{exportId}/file", s.handleExplorerExportFile)
	mux.HandleFunc("GET /api/v1/explorer/exports/{exportId}/preview", s.handleExplorerExportPreview)
	mux.HandleFunc("GET /api/v1/explorer/samples/{sampleId}/thumbnail", s.handleExplorerSampleThumbnail)
	mux.HandleFunc("GET /api/v1/explorer/sessions/{sessionId}/thumbnail", s.handleExplorerSessionThumbnail)
	mux.HandleFunc("POST /api/v1/explorer/thumbnail-cache/clear", s.handleExplorerThumbnailCacheClear)
	mux.HandleFunc("POST /api/v1/collection/reserve", s.handleReserveParticipant)
	mux.HandleFunc("GET /api/v1/collection/config", s.handleGetCollectionConfig)
	mux.HandleFunc("PUT /api/v1/collection/config", s.handlePutCollectionConfig)
	mux.HandleFunc("POST /api/v1/collection/start", s.handleStartCollection)
	mux.HandleFunc("/", s.handleStatic)
	return s.security(mux)
}

// security rejects non-loopback hosts and unknown browser origins.
func (s *Server) security(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if h, _, err := net.SplitHostPort(host); err == nil {
			host = h
		}
		if host != "127.0.0.1" && host != "localhost" && host != "::1" && host != "[::1]" {
			writeError(w, http.StatusForbidden, "bad_request", "non-loopback host rejected", nil)
			return
		}
		origin := r.Header.Get("Origin")
		if origin != "" {
			allowed := origin == "http://localhost:5173" || origin == "http://127.0.0.1:5173" ||
				origin == "http://localhost:"+portOf(r.Host) || origin == "http://127.0.0.1:"+portOf(r.Host)
			if !allowed {
				writeError(w, http.StatusForbidden, "bad_request", "origin not allowed", nil)
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-NSL-Ingest")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func portOf(host string) string {
	if _, p, err := net.SplitHostPort(host); err == nil {
		return p
	}
	return "80"
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

func writeError(w http.ResponseWriter, status int, code, msg string, detail any) {
	writeJSON(w, status, map[string]any{"error": map[string]any{"code": code, "message": msg, "detail": detail}})
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	defer r.Body.Close()
	body := http.MaxBytesReader(w, r.Body, maxJSONBody)
	dec := json.NewDecoder(body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", "invalid JSON: "+err.Error(), nil)
		return false
	}
	return true
}

func pathID(r *http.Request, name string) string { return r.PathValue(name) }

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	settings, _ := s.App.Store.GetSettings(ctx)
	vol, err := s.App.Store.EnsureDefaultVolume(ctx, s.App.DataDir)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", err.Error(), nil)
		return
	}
	if settings.DefaultVolumeID != "" {
		if v, err := s.App.Store.CheckVolumeByID(ctx, settings.DefaultVolumeID); err == nil {
			vol = v
		}
	}
	health := map[string]any{
		"ok": true, "version": s.Version, "dataDir": s.App.DataDir,
		"commit": s.App.Commit, "branch": s.App.Branch, "builtAt": s.App.BuiltAt,
		"web":     webBuildInfo(s.App.WebDist),
		"storage": map[string]any{"volumeId": vol.ID, "freeBytes": vol.FreeBytes, "writable": vol.Writable, "lowSpace": vol.LowSpace},
	}
	ff := map[string]any{"available": s.App.Tools.Available()}
	if s.App.Tools.Available() {
		ff["version"] = s.App.Tools.Version(ctx)
	}
	health["ffmpeg"] = ff
	workerReady := s.App.Vision.Available() && s.App.Vision.ModelsPresent()
	worker := map[string]any{"available": workerReady}
	switch {
	case !s.App.Vision.Available():
		worker["note"] = "run bun run setup to install the uv worker environment"
	case !s.App.Vision.ModelsPresent():
		worker["note"] = "worker installed but MediaPipe models are missing; run workers/vision/fetch_models.py"
		worker["missingModels"] = s.App.Vision.MissingModels()
	}
	health["worker"] = worker
	writeJSON(w, http.StatusOK, health)
}

func (s *Server) handleTime(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"serverTimeMs": store.NowMs()})
}

func (s *Server) handleStream(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "internal", "streaming unsupported", nil)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	ch := s.App.Bus.Subscribe()
	defer s.App.Bus.Unsubscribe(ch)
	fmt.Fprintf(w, "event: ready\ndata: {\"ok\":true}\n\n")
	flusher.Flush()
	ping := time.NewTicker(20 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case msg, ok := <-ch:
			if !ok {
				return
			}
			fmt.Fprintf(w, "event: update\ndata: %s\n\n", msg)
			flusher.Flush()
		case <-ping.C:
			fmt.Fprint(w, ": ping\n\n")
			flusher.Flush()
		}
	}
}

func (s *Server) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	settings, err := s.App.Store.GetSettings(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", err.Error(), nil)
		return
	}
	if settings.DefaultVolumeID == "" {
		if v, err := s.App.Store.EnsureDefaultVolume(r.Context(), s.App.DataDir); err == nil {
			settings.DefaultVolumeID = v.ID
		}
	}
	writeJSON(w, http.StatusOK, settings)
}

func (s *Server) handlePutSettings(w http.ResponseWriter, r *http.Request) {
	var in store.Settings
	if !decodeJSON(w, r, &in) {
		return
	}
	saved, err := s.App.Store.SaveSettings(r.Context(), in)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleListVolumes(w http.ResponseWriter, r *http.Request) {
	if _, err := s.App.Store.EnsureDefaultVolume(r.Context(), s.App.DataDir); err != nil {
		writeError(w, http.StatusInternalServerError, "internal", err.Error(), nil)
		return
	}
	vols, err := s.App.Store.ListVolumes(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"volumes": vols})
}

func (s *Server) handleCreateVolume(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Label    string `json:"label"`
		RootPath string `json:"rootPath"`
		Mode     string `json:"mode"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	if in.Label == "" || in.RootPath == "" {
		writeError(w, http.StatusBadRequest, "bad_request", "label and rootPath are required", nil)
		return
	}
	if in.Mode == "" {
		in.Mode = "local"
	}
	v, err := s.App.Store.CreateVolume(r.Context(), in.Label, in.RootPath, in.Mode)
	if err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusCreated, v)
}

func (s *Server) handleCheckVolume(w http.ResponseWriter, r *http.Request) {
	v, err := s.App.Store.CheckVolumeByID(r.Context(), pathID(r, "volumeId"))
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "volume not found", nil)
		return
	}
	writeJSON(w, http.StatusOK, v)
}

func (s *Server) handleStats(w http.ResponseWriter, r *http.Request) {
	st, err := s.App.Store.Stats(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", err.Error(), nil)
		return
	}
	writeJSON(w, http.StatusOK, st)
}

// webBuildInfo reports the frontend build actually on disk, so a running server
// can be compared with the assets a browser loaded. It parses only the hashed
// entry names from index.html; no files are written.
func webBuildInfo(dist string) map[string]any {
	info := map[string]any{"main": "", "css": "", "builtAt": int64(0)}
	raw, err := os.ReadFile(filepath.Join(dist, "index.html"))
	if err != nil {
		return info
	}
	info["main"] = firstAsset(raw, "js")
	info["css"] = firstAsset(raw, "css")
	if fi, err := os.Stat(filepath.Join(dist, "index.html")); err == nil {
		info["builtAt"] = fi.ModTime().UnixMilli()
	}
	return info
}

func firstAsset(index []byte, ext string) string {
	re := regexp.MustCompile(`assets/index-[A-Za-z0-9_-]+\.` + ext)
	if match := re.Find(index); match != nil {
		return string(match)
	}
	return ""
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Security-Policy", uiContentSecurityPolicy)
	// index.html must revalidate so a new build is picked up; hashed assets are
	// safe to cache forever.
	if r.URL.Path == "/" || strings.HasSuffix(r.URL.Path, "/index.html") {
		w.Header().Set("Cache-Control", "no-cache")
	} else if strings.HasPrefix(r.URL.Path, "/assets/") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	if strings.HasPrefix(r.URL.Path, "/api/") {
		writeError(w, http.StatusNotFound, "not_found", "no such endpoint", nil)
		return
	}
	dist := s.App.WebDist
	index := filepath.Join(dist, "index.html")
	if _, err := os.Stat(index); err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"service": "nsl-collector", "version": s.Version,
			"note": "UI build not found; run bun run build (dev mode: bun run dev)",
		})
		return
	}
	clean := filepath.Clean(strings.TrimPrefix(r.URL.Path, "/"))
	if clean == "." {
		http.ServeFile(w, r, index)
		return
	}
	full := filepath.Join(dist, clean)
	if fi, err := os.Stat(full); err == nil && !fi.IsDir() {
		http.ServeFile(w, r, full)
		return
	}
	http.ServeFile(w, r, index)
}

func parseLimit(r *http.Request, def, max int) int {
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n > 0 && n <= max {
			return n
		}
	}
	return def
}

func mapStoreError(w http.ResponseWriter, err error) {
	var bulkConflict *store.BulkTrimConflict
	if errors.As(err, &bulkConflict) {
		writeError(w, http.StatusConflict, "bulk_conflict", "bulk trim preview is stale or no longer applicable", bulkConflict.Conflicts)
		return
	}
	var identityConflict *store.VocabularyIdentityConflictError
	if errors.As(err, &identityConflict) {
		writeError(w, http.StatusConflict, "vocabulary_identity_conflict", err.Error(), identityConflict.Conflicts)
		return
	}
	switch {
	case errors.Is(err, store.ErrInvalidVocabularyInput):
		writeError(w, http.StatusBadRequest, "bad_request", err.Error(), nil)
	case errors.Is(err, store.ErrVocabularySetArchived):
		writeError(w, http.StatusConflict, "vocabulary_set_archived", "vocabulary set is archived; create or select an active set", nil)
	case errors.Is(err, store.ErrVocabularySetVersionNotCurrent):
		writeError(w, http.StatusConflict, "vocabulary_set_version_not_current", "the selected vocabulary set version is no longer current", nil)
	case errors.Is(err, store.ErrVocabularySetVersionNotFound):
		writeError(w, http.StatusNotFound, "not_found", "vocabulary set version not found", nil)
	case errors.Is(err, store.ErrVocabularyIdentityConflict):
		writeError(w, http.StatusConflict, "vocabulary_identity_conflict", err.Error(), nil)
	case errors.Is(err, store.ErrNotFound):
		writeError(w, http.StatusNotFound, "not_found", "not found", nil)
	case errors.Is(err, store.ErrConsentRequired):
		writeError(w, http.StatusConflict, "consent_required", "active training consent is required", nil)
	case errors.Is(err, store.ErrSourceDurationUnavailable):
		writeError(w, http.StatusConflict, "state_invalid", "authoritative source duration is unavailable; annotation changes are disabled", nil)
	case errors.Is(err, store.ErrStateInvalid):
		writeError(w, http.StatusConflict, "state_invalid", "operation not allowed in the current state", nil)
	case errors.Is(err, store.ErrVersionConflict):
		writeError(w, http.StatusConflict, "version_conflict", "sample was changed by another review", nil)
	case errors.Is(err, store.ErrInvalidTransition):
		writeError(w, http.StatusConflict, "state_invalid", "state transition is not allowed", nil)
	case errors.Is(err, store.ErrWindowUnavailable):
		writeError(w, http.StatusConflict, "boundary_window", "no trusted edit window is available for this annotation", nil)
	case errors.Is(err, store.ErrOutsideWindow):
		writeError(w, http.StatusConflict, "boundary_window", "the annotation is outside its trusted edit window", nil)
	case errors.Is(err, store.ErrAnnotationConflict):
		writeError(w, http.StatusConflict, "conflict", "annotation overlaps another active claim or a protected rejected attempt", nil)
	case errors.Is(err, store.ErrInvalidLabel):
		writeError(w, http.StatusBadRequest, "invalid_label", err.Error(), nil)
	case errors.Is(err, store.ErrInvalidBoundary):
		writeError(w, http.StatusBadRequest, "invalid_boundary", err.Error(), nil)
	case errors.Is(err, store.ErrRepairConflict):
		writeError(w, http.StatusConflict, "conflict", err.Error(), nil)
	case errors.Is(err, store.ErrChunkConflict):
		writeError(w, http.StatusConflict, "chunk_conflict", "chunk sequence already stored with different content", nil)
	case errors.Is(err, store.ErrBadEvent):
		writeError(w, http.StatusBadRequest, "bad_request", err.Error(), nil)
	case errors.Is(err, store.ErrEventConflict):
		writeError(w, http.StatusConflict, "conflict", "event sequence or client event id conflict", nil)
	case errors.Is(err, store.ErrChunkGap):
		writeError(w, http.StatusUnprocessableEntity, "chunk_gap", err.Error(), nil)
	default:
		writeError(w, http.StatusInternalServerError, "internal", err.Error(), nil)
	}
}

var _ = context.Background
var _ = slog.LevelInfo
