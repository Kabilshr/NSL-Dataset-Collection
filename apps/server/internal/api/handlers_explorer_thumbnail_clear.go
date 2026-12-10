package api

import (
	"database/sql"
	"errors"
	"net/http"
	"os"
	"strings"
	"time"

	"nslcollector/internal/store"
)

// Explorer thumbnail cache clearing is an explicit operator action, never part
// of browsing. It accepts only a registered volume id (never a caller-supplied
// path), clears only the derived `cache/explorer-thumbs` namespace on that
// volume, and refuses while a still is being generated so an in-flight
// temporary is not pulled from under FFmpeg.
func (s *Server) handleExplorerThumbnailCacheClear(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var in struct {
		VolumeID string `json:"volumeId"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	volumeID := strings.TrimSpace(in.VolumeID)
	if volumeID == "" || len(volumeID) > 200 || strings.ContainsAny(volumeID, "/\\\x00") {
		writeError(w, http.StatusBadRequest, "bad_request", "volumeId must be a registered volume identifier", nil)
		return
	}
	root, err := s.App.Store.VolumeRoot(ctx, volumeID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) || errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "not_found", "volume not registered", nil)
			return
		}
		writeError(w, http.StatusInternalServerError, "internal", "Unable to read the volume", nil)
		return
	}
	// This is a point-in-time guard, not an atomic lock: recording can start
	// immediately after the check. The clear is refused while capture is active so
	// it does not compete for the recording volume.
	active, err := s.explorerThumbnailRecordingActive(ctx)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "Unable to check recording activity", nil)
		return
	}
	if active {
		w.Header().Set("Retry-After", "2")
		writeError(w, http.StatusConflict, "state_invalid", "a recording is in progress; the thumbnail cache cannot be cleared", nil)
		return
	}
	// The generation slot is the same process-local guard used by thumbnail
	// rendering. It is not an OS-wide lock and does not coordinate with external
	// FFmpeg processes; it only prevents this server from clearing a temp file
	// while its own renderer is writing it.
	select {
	case explorerThumbnailSem <- struct{}{}:
		defer func() { <-explorerThumbnailSem }()
	default:
		w.Header().Set("Retry-After", "1")
		writeError(w, http.StatusConflict, "state_invalid", "thumbnail generation is in progress; retry the cache clear", nil)
		return
	}
	removed, scanned, failed, truncated, err := clearExplorerThumbnailCache(root, explorerThumbnailClearScanLimit)
	if err != nil {
		switch {
		case errors.Is(err, errExplorerThumbnailCacheUnsafe):
			writeError(w, http.StatusConflict, "state_invalid", "thumbnail cache directory is outside the registered volume; refusing to clear", nil)
		case errors.Is(err, os.ErrNotExist):
			writeError(w, http.StatusConflict, "state_invalid", "registered volume is not available", nil)
		default:
			writeError(w, http.StatusInternalServerError, "internal", "Unable to clear the thumbnail cache", nil)
		}
		return
	}
	// The next browse request should not immediately repeat a retention scan on
	// the directory that was just cleared.
	explorerThumbnailCleanupGate.mu.Lock()
	explorerThumbnailCleanupGate.last[root] = time.Now()
	explorerThumbnailCleanupGate.mu.Unlock()

	out := map[string]any{
		"volumeId":  volumeID,
		"removed":   removed,
		"scanned":   scanned,
		"failed":    failed,
		"truncated": truncated,
	}
	switch {
	case truncated:
		out["note"] = "scan limit reached; retry the same clear request to continue"
	case failed > 0:
		out["note"] = "some entries could not be removed; retry before assuming the cache is empty"
	case removed == 0:
		out["note"] = "no derived thumbnails were present"
	}
	writeJSON(w, http.StatusOK, out)
}
