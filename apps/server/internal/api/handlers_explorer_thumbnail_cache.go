package api

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"nslcollector/internal/paths"
)

// Explorer thumbnails are derived participant imagery. They are cheap to
// regenerate, so they should not accumulate indefinitely on a collection volume:
// a TTL and entry/byte caps bound how long a still exists and how much space the
// cache can occupy. Cleanup is deliberately conservative:
//
//   - it is skipped while any session can still be recording;
//   - it runs only inside `<volume>/cache/explorer-thumbs`, after resolving the
//     real directory and confirming it is still inside the real volume root;
//   - it deletes only regular `.jpg` cache entries and stale `.part.jpg`
//     temporaries, plus symlinks (the link itself, never its target);
//   - it skips subdirectories, non-JPEG files and unreadable entries;
//   - it scans a bounded number of directory entries per run, so a corrupt or
//     legacy cache cannot turn a browse request into unbounded I/O.
//
// These limits are local cache hygiene, not consent enforcement. Entries are
// not linked to a participant or consent record, so a still may outlive a
// revoked consent until TTL cleanup, an explicit clear, or volume removal.
const (
	explorerThumbnailCacheTTL              = 7 * 24 * time.Hour
	explorerThumbnailTempMaxAge            = time.Hour
	explorerThumbnailMaxEntries            = 512
	explorerThumbnailMaxBytes        int64 = 64 << 20
	explorerThumbnailScanLimit             = 4096
	explorerThumbnailCleanupInterval       = 30 * time.Minute
)

type explorerThumbnailCacheLimits struct {
	MaxAge     time.Duration
	TempMaxAge time.Duration
	MaxEntries int
	MaxBytes   int64
	ScanLimit  int
}

var explorerThumbnailDefaultLimits = explorerThumbnailCacheLimits{
	MaxAge:     explorerThumbnailCacheTTL,
	TempMaxAge: explorerThumbnailTempMaxAge,
	MaxEntries: explorerThumbnailMaxEntries,
	MaxBytes:   explorerThumbnailMaxBytes,
	ScanLimit:  explorerThumbnailScanLimit,
}

// explorerThumbnailCleanupGate throttles metadata scans. It is keyed by volume
// root so one busy volume does not delay retention on another. Entries are tiny
// and pruned opportunistically.
var explorerThumbnailCleanupGate = struct {
	mu   sync.Mutex
	last map[string]time.Time
}{last: map[string]time.Time{}}

// maybeCleanupExplorerThumbnailCache is a point-in-time guard, not an atomic
// lock: a recording that starts immediately after the activity check can still
// overlap a metadata scan. It never runs the scan while an active/paused/
// finalizing session is observed, and it leaves the throttle unset so a later
// request retries once recording stops.
func (s *Server) maybeCleanupExplorerThumbnailCache(ctx context.Context, root string, now time.Time) {
	if root == "" {
		return
	}
	gate := &explorerThumbnailCleanupGate
	gate.mu.Lock()
	due := true
	if last, ok := gate.last[root]; ok && now.Sub(last) < explorerThumbnailCleanupInterval {
		due = false
	}
	gate.mu.Unlock()
	if !due {
		return
	}
	active, err := s.explorerThumbnailRecordingActive(ctx)
	if err != nil || active {
		return
	}
	// Another request may have scanned while this one checked activity.
	gate.mu.Lock()
	if last, ok := gate.last[root]; ok && now.Sub(last) < explorerThumbnailCleanupInterval {
		gate.mu.Unlock()
		return
	}
	gate.last[root] = now
	if len(gate.last) > 32 {
		for key, at := range gate.last {
			if now.Sub(at) > 24*time.Hour {
				delete(gate.last, key)
			}
		}
	}
	gate.mu.Unlock()
	cleanupExplorerThumbnailCache(root, now, explorerThumbnailDefaultLimits)
}

// explorerThumbnailCacheDir resolves the derived-thumbnail cache directory and
// proves it is still a real directory inside the real volume root. A missing
// directory is reported through a wrapped os.ErrNotExist so callers can treat
// it as an empty cache; a linked or escaping directory is an unsafe state.
func explorerThumbnailCacheDir(root string) (string, error) {
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", err
	}
	dir, err := paths.Join(root, explorerThumbnailCache)
	if err != nil {
		return "", err
	}
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return "", err
	}
	if !explorerPathInside(realRoot, realDir) {
		return "", errExplorerThumbnailCacheUnsafe
	}
	info, err := os.Stat(realDir)
	if err != nil {
		return "", err
	}
	if !info.IsDir() {
		return "", errExplorerThumbnailCacheUnsafe
	}
	return realDir, nil
}

var errExplorerThumbnailCacheUnsafe = errors.New("explorer thumbnail cache is not inside the registered volume")

// cleanupExplorerThumbnailCache returns the number of removed entries. Errors
// are intentionally best-effort: a cache miss is always recoverable by
// rendering the still again, while failing a browse request over cleanup would
// not be.
func cleanupExplorerThumbnailCache(root string, now time.Time, limits explorerThumbnailCacheLimits) int {
	if limits.ScanLimit <= 0 {
		limits.ScanLimit = explorerThumbnailScanLimit
	}
	if limits.MaxAge <= 0 {
		limits.MaxAge = explorerThumbnailCacheTTL
	}
	if limits.TempMaxAge <= 0 {
		limits.TempMaxAge = explorerThumbnailTempMaxAge
	}
	if limits.MaxEntries <= 0 {
		limits.MaxEntries = explorerThumbnailMaxEntries
	}
	if limits.MaxBytes <= 0 {
		limits.MaxBytes = explorerThumbnailMaxBytes
	}
	realDir, err := explorerThumbnailCacheDir(root)
	if err != nil {
		return 0
	}
	f, err := os.Open(realDir)
	if err != nil {
		return 0
	}
	defer f.Close()

	type entry struct {
		name    string
		modTime time.Time
		size    int64
	}
	published := []entry{}
	removed := 0
	remove := func(name string) {
		// name comes from ReadDir (no separators) and is joined under the
		// already-validated cache directory.
		if err := os.Remove(filepath.Join(realDir, name)); err == nil {
			removed++
		}
	}
	scanned := 0
	for scanned < limits.ScanLimit {
		batch, err := f.ReadDir(128)
		if err != nil || len(batch) == 0 {
			break
		}
		for _, de := range batch {
			scanned++
			name := de.Name()
			info, err := de.Info() // lstat: a symlink is reported as a link.
			if err != nil {
				continue
			}
			if info.Mode()&os.ModeSymlink != 0 {
				// Removing the link never follows it to a target outside the
				// cache directory.
				remove(name)
				continue
			}
			if !info.Mode().IsRegular() || !strings.HasSuffix(strings.ToLower(name), ".jpg") {
				continue
			}
			age := now.Sub(info.ModTime())
			if strings.HasSuffix(strings.ToLower(name), ".part.jpg") {
				// A recent temp file may belong to the single in-flight render;
				// only crashed/abandoned temporaries are removed.
				if age > limits.TempMaxAge {
					remove(name)
				}
				continue
			}
			if age > limits.MaxAge {
				remove(name)
				continue
			}
			published = append(published, entry{name: name, modTime: info.ModTime(), size: info.Size()})
		}
	}
	// Oldest first, so retention trims the least recently useful stills.
	sort.Slice(published, func(i, j int) bool {
		if published[i].modTime.Equal(published[j].modTime) {
			return published[i].name < published[j].name
		}
		return published[i].modTime.Before(published[j].modTime)
	})
	var total int64
	for _, e := range published {
		total += e.size
	}
	for len(published) > 0 && (len(published) > limits.MaxEntries || total > limits.MaxBytes) {
		oldest := published[0]
		remove(oldest.name)
		total -= oldest.size
		published = published[1:]
	}
	return removed
}

// explorerPathInside reports whether target is root or a descendant of it.
// Both paths are already resolved by the caller.
func explorerPathInside(root, target string) bool {
	root = filepath.Clean(root)
	target = filepath.Clean(target)
	return target == root || strings.HasPrefix(target, root+string(os.PathSeparator))
}

// explorerThumbnailClearScanLimit bounds one explicit clear request. A legacy
// cache with more entries is cleared over several explicit requests instead of
// allowing one request to walk an unbounded directory.
const explorerThumbnailClearScanLimit = 10000

// clearExplorerThumbnailCache removes every derived still and stale temporary
// under the validated explorer-thumbnail cache, plus cache-internal symlinks.
// It never recurses, never follows a link, and never removes non-JPEG files or
// subdirectories (so unrelated caches and source data are untouched).
func clearExplorerThumbnailCache(root string, scanLimit int) (removed, scanned, failed int, truncated bool, err error) {
	if scanLimit <= 0 {
		scanLimit = explorerThumbnailClearScanLimit
	}
	dir, err := explorerThumbnailCacheDir(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, 0, 0, false, nil
		}
		return 0, 0, 0, false, err
	}
	f, err := os.Open(dir)
	if err != nil {
		return 0, 0, 0, false, err
	}
	defer f.Close()
	remove := func(name string) {
		err := os.Remove(filepath.Join(dir, name))
		switch {
		case err == nil:
			removed++
		case errors.Is(err, os.ErrNotExist):
			// Already gone (for example a concurrent expiry cleanup).
		default:
			failed++
		}
	}
	for {
		batch, err := f.ReadDir(256)
		if err != nil && !errors.Is(err, io.EOF) {
			return removed, scanned, failed, truncated, err
		}
		if len(batch) == 0 {
			return removed, scanned, failed, false, nil
		}
		for _, de := range batch {
			if scanned >= scanLimit {
				return removed, scanned, failed, true, nil
			}
			scanned++
			info, err := de.Info() // lstat: symlinks are never followed.
			if err != nil {
				continue
			}
			switch {
			case info.Mode()&os.ModeSymlink != 0:
				remove(de.Name())
			case info.Mode().IsRegular() && strings.HasSuffix(strings.ToLower(de.Name()), ".jpg"):
				remove(de.Name())
			}
		}
	}
}
