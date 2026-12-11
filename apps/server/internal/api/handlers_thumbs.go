package api

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"

	"nslcollector/internal/paths"
)

var thumbLocks sync.Map // sessionID+count -> *sync.Mutex

func thumbLock(key string) *sync.Mutex {
	m, _ := thumbLocks.LoadOrStore(key, &sync.Mutex{})
	return m.(*sync.Mutex)
}

// handleSessionThumbs returns cached thumbnail tiles for the timeline. Tiles are
// derived from the immutable source via ONE bounded FFmpeg pass per (source,
// count) and cached on disk. It never renders sample clips and never blocks
// annotation review: callers poll `ready` while generation happens.
func (s *Server) handleSessionThumbs(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := pathID(r, "sessionId")
	if !s.sessionThumbnailRetentionAllowed(w, r, id) {
		return
	}
	count := 40
	if raw := r.URL.Query().Get("count"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			switch {
			case n <= 20:
				count = 20
			case n <= 40:
				count = 40
			case n <= 80:
				count = 80
			default:
				count = 160
			}
		}
	}
	asset, err := s.App.Store.Asset(ctx, id, "source", "")
	if err != nil {
		writeError(w, http.StatusConflict, "state_invalid", "source recording not finalized", nil)
		return
	}
	dur, err := s.App.Store.SourceDuration(ctx, id)
	if err != nil || dur <= 0 {
		dur = 0
		if asset.DurationMs != nil {
			dur = *asset.DurationMs
		}
	}
	if dur <= 0 {
		writeError(w, http.StatusConflict, "state_invalid", "source duration unknown", nil)
		return
	}
	root, err := s.App.Store.SessionVolumeRoot(ctx, id)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	key := fmt.Sprintf("%s-%d", shortSha(asset.SHA256, id), count)
	dirRel := filepath.ToSlash(filepath.Join("cache", "thumbs", key))
	full, err := paths.Join(root, dirRel)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "bad cache path", nil)
		return
	}
	names, ready := existingTiles(full, count)
	if !ready {
		mu := thumbLock(id + ":" + strconv.Itoa(count))
		if mu.TryLock() {
			defer mu.Unlock()
			work, release, err := s.App.Store.BeginBackgroundMedia(ctx)
			if err != nil {
				writeError(w, http.StatusServiceUnavailable, "busy", "Thumbnail work is deferred", nil)
				return
			}
			defer release()
			srcAbs, _, perr := registeredFile(root, asset.RelPath)
			if perr != nil {
				writeError(w, http.StatusInternalServerError, "internal", "bad source path", nil)
				return
			}
			if _, gerr := s.App.Tools.Thumbnails(work, srcAbs, full, dur, count); gerr != nil {
				writeError(w, http.StatusConflict, "state_invalid", "thumbnail generation unavailable for this source", nil)
				return
			}
			names, _ = existingTiles(full, count)
			if len(names) > 0 {
				ready = true
			}
		}
	}
	tiles := make([]map[string]any, 0, len(names))
	for i, name := range names {
		tMs := int64(0)
		if len(names) > 1 {
			tMs = int64(i) * dur / int64(len(names)-1)
		}
		tiles = append(tiles, map[string]any{
			"tMs": tMs,
			"url": fmt.Sprintf("/api/v1/sessions/%s/thumbs/%d/%s", id, count, name),
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"tiles": tiles, "ready": ready, "count": count})
}

func (s *Server) handleThumbFile(w http.ResponseWriter, r *http.Request) {
	id := pathID(r, "sessionId")
	if !s.sessionThumbnailRetentionAllowed(w, r, id) {
		return
	}
	asset, err := s.App.Store.Asset(r.Context(), id, "source", "")
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "source missing", nil)
		return
	}
	count, err := strconv.Atoi(pathID(r, "count"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", "bad count", nil)
		return
	}
	root, err := s.App.Store.SessionVolumeRoot(r.Context(), id)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	key := fmt.Sprintf("%s-%d", shortSha(asset.SHA256, id), count)
	name := pathID(r, "file")
	if name == "" || filepath.Base(name) != name {
		writeError(w, http.StatusBadRequest, "bad_request", "bad file name", nil)
		return
	}
	full, _, err := registeredFile(root, filepath.ToSlash(filepath.Join("cache", "thumbs", key, name)))
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "thumbnail not ready", nil)
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "private, no-store")
	http.ServeFile(w, r, full)
}

func existingTiles(dir string, count int) ([]string, bool) {
	names := make([]string, 0, count)
	for i := 1; i <= count; i++ {
		name := fmt.Sprintf("%04d.jpg", i)
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			return names, false
		}
		names = append(names, name)
	}
	return names, true
}

func shortSha(sha, fallback string) string {
	if len(sha) >= 16 {
		return sha[:16]
	}
	if len(fallback) > 8 {
		return "s" + fallback[len(fallback)-8:]
	}
	return "s" + fallback
}
