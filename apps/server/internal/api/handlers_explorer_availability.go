package api

import (
	"context"
	"path/filepath"

	"nslcollector/internal/store"
)

// Availability is presence, not integrity. The explorer reports a file as
// available only after the exact registered path on the returned page resolves
// to a regular file inside the owning volume. Older behaviour marked every
// registered row available, which stayed true after a volume was detached or a
// file was removed outside the application.
//
// The check is deliberately bounded to the requested page (at most
// store.Explorer's 200-item limit) and stats only paths the page already needs:
// no directory scan, no whole-inventory pass. Content checksums and media
// decodability are separate, explicit operations.
const explorerAvailabilityMaxItems = 200

// explorerAvailabilityRoots caches volume-root lookups for one page request.
type explorerAvailabilityRoots struct {
	sessions map[string]string
	volumes  map[string]string
	failed   map[string]bool
}

func newExplorerAvailabilityRoots() *explorerAvailabilityRoots {
	return &explorerAvailabilityRoots{
		sessions: map[string]string{},
		volumes:  map[string]string{},
		failed:   map[string]bool{},
	}
}

func (r *explorerAvailabilityRoots) session(ctx context.Context, s *Server, id string) (string, bool) {
	if id == "" {
		return "", false
	}
	if root, ok := r.sessions[id]; ok {
		return root, true
	}
	if r.failed["session:"+id] {
		return "", false
	}
	root, err := s.App.Store.SessionVolumeRoot(ctx, id)
	if err != nil {
		r.failed["session:"+id] = true
		return "", false
	}
	r.sessions[id] = root
	return root, true
}

func (r *explorerAvailabilityRoots) volume(ctx context.Context, s *Server, id string) (string, bool) {
	if id == "" {
		return "", false
	}
	if root, ok := r.volumes[id]; ok {
		return root, true
	}
	if r.failed["volume:"+id] {
		return "", false
	}
	root, err := s.App.Store.VolumeRoot(ctx, id)
	if err != nil {
		r.failed["volume:"+id] = true
		return "", false
	}
	r.volumes[id] = root
	return root, true
}

// applyExplorerAvailability updates the visible page in place. It never
// changes registration metadata: only `available`, preview/manifest links and
// a human-readable note reflect that bytes are (or are not) visible right now.
func (s *Server) applyExplorerAvailability(ctx context.Context, category string, items []store.ExplorerItem) {
	if len(items) == 0 {
		return
	}
	if len(items) > explorerAvailabilityMaxItems {
		items = items[:explorerAvailabilityMaxItems]
	}
	roots := newExplorerAvailabilityRoots()
	for i := range items {
		it := &items[i]
		switch category {
		case "positive", "negative":
			s.applyExplorerSampleAvailability(ctx, roots, it)
		case "originals", "storage":
			if it.Path == "" || it.Available == nil || !*it.Available {
				continue
			}
			root, ok := roots.session(ctx, s, it.SessionID)
			if !ok {
				it.Available = explorerBoolPtr(false)
				appendExplorerNote(it, "owning volume is not available")
				continue
			}
			if !explorerPathVisible(root, it.Path) {
				it.Available = explorerBoolPtr(false)
				appendExplorerNote(it, "registered file is not visible on disk")
			}
		case "exports":
			if it.Path == "" || it.Available == nil || !*it.Available {
				continue
			}
			root, ok := roots.volume(ctx, s, it.ExportVolumeID)
			if !ok {
				it.Available = explorerBoolPtr(false)
				it.ManifestURL = ""
				appendExplorerNote(it, "owning volume is not available")
				continue
			}
			manifest := filepath.ToSlash(filepath.Join(it.Path, "manifest.json"))
			if !explorerPathVisible(root, manifest) {
				it.Available = explorerBoolPtr(false)
				it.ManifestURL = ""
				appendExplorerNote(it, "registered export manifest is not visible on disk")
			}
		}
	}
}

// applyExplorerSampleAvailability checks the two artifacts a sample row can
// expose. A missing clip makes the playable item unavailable; a missing
// landmark removes only the preview link, because the sample and clip can still
// be valid without a processed landmark file.
func (s *Server) applyExplorerSampleAvailability(ctx context.Context, roots *explorerAvailabilityRoots, it *store.ExplorerItem) {
	if it.CurrentClipPath == "" && it.CurrentLandmarkPath == "" {
		return
	}
	root, ok := roots.session(ctx, s, it.SessionID)
	if !ok {
		if it.CurrentClipPath != "" && it.Available != nil && *it.Available {
			it.Available = explorerBoolPtr(false)
		}
		if it.CurrentLandmarkPath != "" {
			it.PreviewURL = ""
		}
		appendExplorerNote(it, "owning volume is not available")
		return
	}
	if it.CurrentClipPath != "" && it.Available != nil && *it.Available &&
		!explorerPathVisible(root, it.CurrentClipPath) {
		it.Available = explorerBoolPtr(false)
		appendExplorerNote(it, "registered clip file is not visible on disk")
	}
	if it.CurrentLandmarkPath != "" && !explorerPathVisible(root, it.CurrentLandmarkPath) {
		it.PreviewURL = ""
		appendExplorerNote(it, "registered landmark file is not visible on disk")
	}
}

func explorerPathVisible(root, rel string) bool {
	if root == "" || rel == "" {
		return false
	}
	_, _, err := registeredFile(root, rel)
	return err == nil
}

func appendExplorerNote(it *store.ExplorerItem, note string) {
	if note == "" {
		return
	}
	if it.Note == "" {
		it.Note = note
		return
	}
	it.Note += "; " + note
}

func explorerBoolPtr(v bool) *bool { return &v }
