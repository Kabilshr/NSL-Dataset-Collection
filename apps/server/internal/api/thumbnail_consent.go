package api

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

var thumbnailConsentMu sync.Mutex

func (s *Server) thumbnailRetentionAllowed(ctx context.Context, participantID string) bool {
	consent, err := s.App.Store.ActiveConsent(ctx, participantID)
	return err == nil && consent.ScopeRetention
}

func (s *Server) sessionThumbnailRetentionAllowed(w http.ResponseWriter, r *http.Request, id string) bool {
	session, err := s.App.Store.GetSession(r.Context(), id)
	if err != nil {
		mapStoreError(w, err)
		return false
	}
	if !s.thumbnailRetentionAllowed(r.Context(), session.ParticipantID) {
		writeError(w, http.StatusForbidden, "retention_required", "Active retention consent is required to view derived thumbnails", nil)
		return false
	}
	return true
}

// Purge only registered subjects from the thumbnail caches. The source and
// exported data are neither opened nor changed by consent revocation.
func (s *Server) purgeParticipantThumbnails(ctx context.Context, participantID string) error {
	rows, err := s.App.Store.DB().QueryContext(ctx, `
		SELECT v.root_path, s.id, COALESCE(m.sha256,''), COALESCE(sm.id,'')
		FROM sessions s JOIN volumes v ON v.id=s.volume_id
		LEFT JOIN media_assets m ON m.session_id=s.id AND m.kind='source'
		LEFT JOIN samples sm ON sm.session_id=s.id
		WHERE s.participant_id=?`, participantID)
	if err != nil {
		return err
	}
	defer rows.Close()
	type subjects struct {
		explorer map[string]bool
		timeline map[string]bool
	}
	byRoot := map[string]subjects{}
	for rows.Next() {
		var root, session, sha, sample string
		if err := rows.Scan(&root, &session, &sha, &sample); err != nil {
			return err
		}
		entry, ok := byRoot[root]
		if !ok {
			entry = subjects{make(map[string]bool), make(map[string]bool)}
			byRoot[root] = entry
		}
		entry.explorer[session] = true
		if sample != "" {
			entry.explorer[sample] = true
		}
		entry.timeline[shortSha(sha, session)] = true
	}
	if err := rows.Err(); err != nil {
		return err
	}
	rows.Close()
	var failures error
	for root, entry := range byRoot {
		volume, err := os.OpenRoot(root)
		if err != nil {
			failures = errors.Join(failures, fmt.Errorf("cache volume unavailable: %w", err))
			continue
		}
		explorerErr := removeSubjectThumbnails(volume, "cache/explorer-thumbs", func(name string) bool {
			subject, _, ok := strings.Cut(name, "-")
			return ok && entry.explorer[subject] && strings.HasSuffix(name, ".jpg")
		})
		failures = errors.Join(failures, explorerErr)
		for hash := range entry.timeline {
			if hash == "" || strings.ContainsAny(hash, `/\`) || hash == "." || hash == ".." {
				continue
			}
			for _, count := range []int{20, 40, 80, 160} {
				dir := filepath.Join("cache", "thumbs", fmt.Sprintf("%s-%d", hash, count))
				err := removeSubjectThumbnails(volume, dir, func(name string) bool {
					return len(name) == len("0000.jpg") && strings.HasSuffix(name, ".jpg") && strings.Trim(name[:4], "0123456789") == ""
				})
				failures = errors.Join(failures, err)
			}
		}
		volume.Close()
	}
	return failures
}

func removeSubjectThumbnails(volume *os.Root, dir string, match func(string) bool) error {
	cache, err := volume.OpenRoot(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer cache.Close()
	list, err := cache.Open(".")
	if err != nil {
		return err
	}
	defer list.Close()
	entries, err := list.ReadDir(10_001)
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	if len(entries) > 10_000 {
		return errors.New("thumbnail cache exceeds the withdrawal scan limit")
	}
	var failures error
	for _, entry := range entries {
		if !entry.IsDir() && match(entry.Name()) {
			if err := cache.Remove(entry.Name()); err != nil && !errors.Is(err, os.ErrNotExist) {
				failures = errors.Join(failures, err)
			}
		}
	}
	return failures
}
