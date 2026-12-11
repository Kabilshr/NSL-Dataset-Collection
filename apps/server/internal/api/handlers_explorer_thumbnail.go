package api

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"nslcollector/internal/media"
	"nslcollector/internal/paths"
	"nslcollector/internal/store"
)

// Explorer thumbnails are single stills decoded from the registered immutable
// source recording. They are NOT frames of a processed sample clip: the sample
// interval only chooses the seek position. Generation is global and bounded
// (exactly one FFmpeg process for this surface), never queued, and published by
// atomic rename into a cache on the session's own volume.

// Cache privacy caveat: thumbnails are derived participant imagery. Entries are
// published 0600 inside a 0700 directory (subject to the process umask and the
// volume's own ownership/permissions), but they are NOT encrypted and remain
// readable by any process running as the same OS user, by volume backups and by
// anyone with direct access to the volume. The cache is volume-scoped, not
// participant- or consent-scoped: its TTL, entry caps, no-store response and
// explicit clear are cache hygiene, not consent enforcement. A still can outlive
// an individual consent revocation until retention cleanup, an explicit clear,
// or removal of the volume. There is no per-thumbnail ACL or encryption.
const (
	explorerThumbnailWidth   = 320
	explorerThumbnailTimeout = 20 * time.Second
	explorerThumbnailCache   = "cache/explorer-thumbs"
	explorerThumbnailIdle    = "thumbnail generation is busy; retry shortly"

	// A generation that is already running must yield when a recording starts.
	// The watcher polls the session state at this bounded interval so capture
	// gets the disk and CPU back without requiring a callback from the session
	// handlers (which are owned elsewhere).
	explorerThumbnailWatchInterval = 200 * time.Millisecond

	explorerThumbnailProvenanceSample  = "source-midpoint"
	explorerThumbnailProvenanceSession = "session-midpoint"
)

// explorerThumbnailSem admits one generation at a time process-wide. Requests
// never wait: a second caller gets 503 instead of building an unbounded queue.
var explorerThumbnailSem = make(chan struct{}, 1)

// explorerThumbnailRender is the single FFmpeg invocation. It is a package
// variable so synthetic tests can observe the resolved seek without encoding.
var explorerThumbnailRender = renderExplorerThumbnail

// registerExplorerThumbnailRoutes mounts the still-image endpoints that the
// dataset explorer uses for session and sample cards.
func (s *Server) registerExplorerThumbnailRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/explorer/samples/{sampleId}/thumbnail", s.handleExplorerSampleThumbnail)
	mux.HandleFunc("GET /api/v1/explorer/sessions/{sessionId}/thumbnail", s.handleExplorerSessionThumbnail)
	// Explicit operator action: clears only derived explorer thumbnails for one
	// registered volume. Mounting this in Handler is reported to the coordinator.
	mux.HandleFunc("POST /api/v1/explorer/thumbnail-cache/clear", s.handleExplorerThumbnailCacheClear)
}

// handleExplorerSampleThumbnail returns one still at the midpoint of the
// sample's validated interval inside the session's source recording.
func (s *Server) handleExplorerSampleThumbnail(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	sampleID := pathID(r, "sampleId")
	detail, err := s.App.Store.GetSample(ctx, sampleID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) || errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "not_found", "sample not registered", nil)
			return
		}
		writeError(w, http.StatusInternalServerError, "internal", "Unable to read the sample", nil)
		return
	}
	sm := detail.Sample
	root, asset, dur, ok := s.explorerThumbnailContext(w, ctx, sm.SessionID)
	if !ok {
		return
	}
	if sm.StartMs == nil || sm.EndMs == nil {
		writeError(w, http.StatusConflict, "state_invalid", "sample boundaries are not set", nil)
		return
	}
	start, end := *sm.StartMs, *sm.EndMs
	if start < 0 || end <= start {
		writeError(w, http.StatusConflict, "state_invalid", "sample boundaries are invalid", nil)
		return
	}
	if start >= dur {
		writeError(w, http.StatusConflict, "state_invalid", "sample interval is outside the source recording", nil)
		return
	}
	atMs := start + (end-start)/2
	if atMs >= dur {
		atMs = dur - 1
	}
	if atMs < 0 {
		atMs = 0
	}
	key := explorerThumbnailKey(sampleID, asset, atMs)
	s.serveExplorerThumbnail(w, r, root, asset.RelPath, key, atMs, explorerThumbnailProvenanceSample)
}

// handleExplorerSessionThumbnail returns one still at the midpoint of the
// session's registered source duration.
func (s *Server) handleExplorerSessionThumbnail(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	sessionID := pathID(r, "sessionId")
	root, asset, dur, ok := s.explorerThumbnailContext(w, ctx, sessionID)
	if !ok {
		return
	}
	atMs := dur / 2
	key := explorerThumbnailKey(sessionID, asset, atMs)
	s.serveExplorerThumbnail(w, r, root, asset.RelPath, key, atMs, explorerThumbnailProvenanceSession)
}

// explorerThumbnailContext resolves the registered immutable source for a
// session. It refuses while the recording is still active so no still is
// decoded from a file that is being written.
func (s *Server) explorerThumbnailContext(w http.ResponseWriter, ctx context.Context, sessionID string) (string, store.MediaAsset, int64, bool) {
	sess, err := s.App.Store.GetSession(ctx, sessionID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) || errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "not_found", "session not registered", nil)
			return "", store.MediaAsset{}, 0, false
		}
		writeError(w, http.StatusInternalServerError, "internal", "Unable to read the session", nil)
		return "", store.MediaAsset{}, 0, false
	}
	if !explorerThumbnailSourceSettled(sess.State) {
		writeError(w, http.StatusConflict, "state_invalid", "session recording is still in progress", nil)
		return "", store.MediaAsset{}, 0, false
	}
	if !s.thumbnailRetentionAllowed(ctx, sess.ParticipantID) {
		writeError(w, http.StatusForbidden, "retention_required", "Active retention consent is required to view derived thumbnails", nil)
		return "", store.MediaAsset{}, 0, false
	}
	asset, err := s.App.Store.Asset(ctx, sess.ID, "source", "")
	if err != nil {
		writeError(w, http.StatusConflict, "state_invalid", "source recording not finalized", nil)
		return "", store.MediaAsset{}, 0, false
	}
	root, err := s.App.Store.SessionVolumeRoot(ctx, sess.ID)
	if err != nil {
		mapStoreError(w, err)
		return "", store.MediaAsset{}, 0, false
	}
	dur := int64(0)
	if asset.DurationMs != nil {
		dur = *asset.DurationMs
	}
	if dur <= 0 {
		if d, derr := s.App.Store.SourceDuration(ctx, sess.ID); derr == nil {
			dur = d
		}
	}
	if dur <= 0 {
		writeError(w, http.StatusConflict, "state_invalid", "source duration is unknown", nil)
		return "", store.MediaAsset{}, 0, false
	}
	return root, asset, dur, true
}

// explorerThumbnailRecordingActive reports whether any session is in a state
// that can still write source media. The check is global on purpose: a preview
// request for a finished session must not spawn FFmpeg while another session is
// being captured or finalized.
func (s *Server) explorerThumbnailRecordingActive(ctx context.Context) (bool, error) {
	var n int
	err := s.App.Store.DB().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM sessions WHERE state IN ('recording','paused','finalizing')`).Scan(&n)
	if err != nil {
		return false, err
	}
	return n > 0, nil
}

// watchExplorerThumbnailRecording cancels an in-flight generation when capture
// starts. Thumbnail work is best-effort; recording is latency-sensitive, so the
// still is abandoned and the caller is told to retry. The returned stop function
// ends the watcher as soon as the render completes or times out.
func (s *Server) watchExplorerThumbnailRecording(ctx context.Context, cancel context.CancelFunc, started *atomic.Bool) func() {
	done := make(chan struct{})
	go func() {
		ticker := time.NewTicker(explorerThumbnailWatchInterval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				active, err := s.explorerThumbnailRecordingActive(ctx)
				if err == nil && active {
					started.Store(true)
					cancel()
					return
				}
			}
		}
	}()
	return func() { close(done) }
}

// explorerThumbnailSourceSettled blocks decoding while a recording can still
// change on disk. The immutable source is registered by finalize, so the
// transitional states are the only ones that must be refused.
func explorerThumbnailSourceSettled(state string) bool {
	switch state {
	case "draft", "recording", "paused", "interrupted", "finalizing":
		return false
	}
	return true
}

// explorerThumbnailKey is stable for a (source, seek, width) triple, so a
// cached still is immutable and safe to revalidate with an ETag.
func explorerThumbnailKey(subject string, asset store.MediaAsset, atMs int64) string {
	safe := strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
			return r
		}
		return -1
	}, subject)
	return fmt.Sprintf("%s-%s-%d", safe, shortSha(asset.SHA256, asset.ID), atMs)
}

// serveExplorerThumbnail answers from cache when possible; otherwise it takes
// the single generation slot, renders one still and atomically publishes it.
func (s *Server) serveExplorerThumbnail(w http.ResponseWriter, r *http.Request, root, sourceRel, key string, atMs int64, provenance string) {
	// Retention is checked before the cache lookup so an expired still is never
	// served. The scan is skipped while recording is active, throttled per volume
	// and bounded by entry count.
	s.maybeCleanupExplorerThumbnailCache(r.Context(), root, time.Now())
	cacheRel := filepath.ToSlash(filepath.Join(explorerThumbnailCache, key+".jpg"))
	cacheFull, err := paths.Join(root, cacheRel)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "bad thumbnail cache path", nil)
		return
	}
	if full, _, err := registeredFile(root, cacheRel); err == nil {
		s.writeExplorerThumbnail(w, r, full, key, atMs, provenance)
		return
	}
	if s.App.Tools.FFmpeg == "" {
		w.Header().Set("Retry-After", "5")
		writeError(w, http.StatusServiceUnavailable, "unavailable", "FFmpeg is not available for thumbnails", nil)
		return
	}
	// Capture and finalize are latency-sensitive. A still may be decoded for any
	// settled session, but once ANY session on this machine is recording,
	// paused or finalizing, best-effort thumbnail work yields instead of
	// competing for CPU and disk with the source being written.
	active, err := s.explorerThumbnailRecordingActive(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "Unable to check recording activity", nil)
		return
	}
	if active {
		writeError(w, http.StatusConflict, "state_invalid", "a recording is in progress; thumbnail generation is paused", nil)
		return
	}
	select {
	case explorerThumbnailSem <- struct{}{}:
		defer func() { <-explorerThumbnailSem }()
	default:
		w.Header().Set("Retry-After", "1")
		writeError(w, http.StatusServiceUnavailable, "busy", explorerThumbnailIdle, nil)
		return
	}
	workCtx, release, err := s.App.Store.BeginBackgroundMedia(r.Context())
	if err != nil {
		if errors.Is(err, store.ErrBackgroundBusy) {
			w.Header().Set("Retry-After", "1")
			writeError(w, http.StatusServiceUnavailable, "busy", explorerThumbnailIdle, nil)
		} else {
			writeError(w, http.StatusInternalServerError, "internal", "Unable to reserve thumbnail work", nil)
		}
		return
	}
	defer release()
	// Another request may have completed while this one waited on the slot.
	if full, _, err := registeredFile(root, cacheRel); err == nil {
		s.writeExplorerThumbnail(w, r, full, key, atMs, provenance)
		return
	}
	srcFull, _, err := registeredFile(root, sourceRel)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "registered source recording is missing", nil)
		return
	}
	cacheDir := filepath.Dir(cacheFull)
	if err := os.MkdirAll(cacheDir, 0o700); err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "Unable to prepare the thumbnail cache", nil)
		return
	}
	nonce := make([]byte, 8)
	if _, err := rand.Read(nonce); err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "Unable to prepare the thumbnail cache", nil)
		return
	}
	// FFmpeg writes a temporary sibling with a .jpg suffix so the muxer is
	// inferred, then rename makes the still visible only when complete.
	tmp := fmt.Sprintf("%s.%s.part.jpg", cacheFull, hex.EncodeToString(nonce))
	defer os.Remove(tmp)

	ctx, cancel := context.WithTimeout(workCtx, explorerThumbnailTimeout)
	defer cancel()
	var recordingStarted atomic.Bool
	stopWatch := s.watchExplorerThumbnailRecording(ctx, cancel, &recordingStarted)
	renderErr := explorerThumbnailRender(ctx, s.App.Tools, srcFull, tmp, atMs, explorerThumbnailWidth)
	stopWatch()
	if renderErr != nil {
		if r.Context().Err() != nil {
			return
		}
		if recordingStarted.Load() || workCtx.Err() != nil {
			w.Header().Set("Retry-After", "2")
			writeError(w, http.StatusConflict, "state_invalid", "a recording started; thumbnail generation was cancelled", nil)
			return
		}
		if errors.Is(renderErr, context.DeadlineExceeded) || ctx.Err() != nil {
			w.Header().Set("Retry-After", "2")
			writeError(w, http.StatusServiceUnavailable, "busy", "thumbnail generation timed out", nil)
			return
		}
		writeError(w, http.StatusConflict, "state_invalid", "thumbnail generation failed for this source", nil)
		return
	}
	// A recording can start just as the frame finishes. Discard the still rather
	// than publish work that was superseded by capture.
	if recordingStarted.Load() || workCtx.Err() != nil {
		w.Header().Set("Retry-After", "2")
		writeError(w, http.StatusConflict, "state_invalid", "a recording started; thumbnail generation was cancelled", nil)
		return
	}
	info, err := os.Stat(tmp)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		writeError(w, http.StatusConflict, "state_invalid", "thumbnail generation produced no image", nil)
		return
	}
	// Tighten before publish so the cache is not group/other readable even when
	// the process umask is permissive. Best effort: the caveat above still
	// applies because this is not encryption.
	_ = os.Chmod(tmp, 0o600)
	if err := os.Rename(tmp, cacheFull); err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "Unable to publish the thumbnail", nil)
		return
	}
	published, _, err := registeredFile(root, cacheRel)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "Unable to publish the thumbnail", nil)
		return
	}
	s.writeExplorerThumbnail(w, r, published, key, atMs, provenance)
}

// writeExplorerThumbnail serves one cached JPEG with provenance headers that
// state the still came from the source recording, not a processed clip.
func (s *Server) writeExplorerThumbnail(w http.ResponseWriter, r *http.Request, full, key string, atMs int64, provenance string) {
	w.Header().Set("Content-Type", "image/jpeg")
	// Derived participant imagery must not persist in the browser's HTTP cache.
	// no-store keeps the still out of disk/memory HTTP caches; it still exists in
	// the server-side volume cache and in the page's object URL while displayed.
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("ETag", `"expthumb-`+key+`"`)
	w.Header().Set("X-NSL-Thumbnail-From", "source-recording")
	w.Header().Set("X-NSL-Thumbnail-Provenance", provenance)
	w.Header().Set("X-NSL-Thumbnail-Frame-Ms", strconv.FormatInt(atMs, 10))
	http.ServeFile(w, r, full)
}

// renderExplorerThumbnail decodes exactly one frame at atMs. The seek is placed
// before the input for a fast keyframe seek, which is sufficient for a card
// still and avoids reading the whole source.
func renderExplorerThumbnail(ctx context.Context, tools media.Tool, src, out string, atMs int64, width int) error {
	if tools.FFmpeg == "" {
		return errors.New("ffmpeg not available")
	}
	if atMs < 0 {
		return errors.New("invalid thumbnail position")
	}
	if width < 64 || width > 640 {
		return errors.New("invalid thumbnail width")
	}
	seek := strconv.FormatFloat(float64(atMs)/1000.0, 'f', 3, 64)
	args := []string{
		"-hide_banner", "-loglevel", "error", "-nostdin", "-y",
		"-ss", seek,
		"-i", src,
		"-frames:v", "1",
		"-vf", fmt.Sprintf("scale=%d:-2", width),
		"-q:v", "5",
		out,
	}
	if err := exec.CommandContext(ctx, tools.FFmpeg, args...).Run(); err != nil {
		return fmt.Errorf("thumbnail render failed: %w", err)
	}
	return nil
}
