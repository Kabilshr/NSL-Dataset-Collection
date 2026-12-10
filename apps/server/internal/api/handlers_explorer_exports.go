package api

import (
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"nslcollector/internal/paths"
	"nslcollector/internal/store"
)

// The export browser is read-only and allowlist based: the only names that can
// ever be resolved are entries copied into the completed export's manifest plus
// the fixed set of metadata files the exporter itself writes. Callers never
// supply a filesystem path that is trusted, so there is no directory listing,
// no globbing and no path that can escape the registered export directory.

const (
	// explorerExportManifestMax bounds manifest parsing so a corrupt or
	// replaced manifest cannot exhaust memory during a browse request.
	explorerExportManifestMax = 64 << 20

	// The file listing is paginated so a large export is never fully stat'ed
	// (or serialised) by one request.
	explorerExportFilesDefault = 200
	explorerExportFilesMax     = 500
	explorerExportOffsetMax    = 1_000_000

	explorerExportVerified       = "verified"
	explorerExportUnverified     = "unverified"
	explorerExportUnverifiedNote = "registered export has no manifest checksum; file integrity cannot be verified locally"
)

// explorerExportMetadataNames is the complete, fixed set of manifest-side
// metadata the exporter writes next to the dataset (see writeManifests).
// Nothing is discovered by scanning the directory.
var explorerExportMetadataNames = []string{
	"manifest.json",
	"manifest.csv",
	"manifest.xlsx",
	"checksums.sha256",
	"README.txt",
}

// explorerExportEntry is one resolvable file of a completed export.
type explorerExportEntry struct {
	Path string
	Kind string // "clip", "landmarks" or "metadata"
	Clip *store.ManifestClip
}

// explorerExport is the in-memory view of one registered completed export.
type explorerExport struct {
	Export        store.Export
	Dir           string
	Manifest      store.Manifest
	ManifestSHA   string // computed over the exact manifest.json bytes
	Integrity     string // "verified" or "unverified"
	IntegrityNote string
	entries       map[string]explorerExportEntry
	ordered       []string
}

// registerExplorerExportRoutes mounts the read-only export browser endpoints.
// It is kept separate from Handler so the routes stay explicit and greppable.
func (s *Server) registerExplorerExportRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/explorer/exports/{exportId}/files", s.handleExplorerExportFiles)
	mux.HandleFunc("GET /api/v1/explorer/exports/{exportId}/file", s.handleExplorerExportFile)
	mux.HandleFunc("GET /api/v1/explorer/exports/{exportId}/preview", s.handleExplorerExportPreview)
}

// handleExplorerExportFiles lists the files of a completed export from its
// manifest only. Metadata entries are the fixed known names, not directory
// contents, and only the requested page is stat'ed.
func (s *Server) handleExplorerExportFiles(w http.ResponseWriter, r *http.Request) {
	ex, ok := s.openExplorerExport(w, r)
	if !ok {
		return
	}
	offset := 0
	if raw := r.URL.Query().Get("offset"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 0 || n > explorerExportOffsetMax {
			writeError(w, http.StatusBadRequest, "bad_request", "offset is out of range", nil)
			return
		}
		offset = n
	}
	limit := parseLimit(r, explorerExportFilesDefault, explorerExportFilesMax)
	all := ex.allEntries()
	total := len(all)
	if offset > total {
		offset = total
	}
	end := offset + limit
	if end > total {
		end = total
	}
	files := make([]map[string]any, 0, end-offset)
	for _, entry := range all[offset:end] {
		_, info, err := registeredFile(ex.Dir, entry.Path)
		present := err == nil
		item := map[string]any{
			"path":       entry.Path,
			"kind":       entry.Kind,
			"present":    present,
			"bytes":      int64(0),
			"url":        ex.fileURL(entry.Path),
			"previewUrl": "",
		}
		if present {
			item["bytes"] = info.Size()
		}
		if c := entry.Clip; c != nil {
			item["sampleId"] = c.SampleID
			item["participantCode"] = c.ParticipantCode
			item["signId"] = c.SignID
			item["labelNe"] = c.LabelNe
			item["labelEn"] = c.LabelEn
			item["repetitionIndex"] = c.RepetitionIndex
			item["startMs"] = c.StartMs
			item["endMs"] = c.EndMs
			// The manifest stores one checksum (the video) and one frame count
			// (the landmark artifact). Publishing either on the other kind
			// would misrepresent the file being browsed.
			if entry.Kind == "clip" {
				item["sha256"] = c.SHA256
			}
			if entry.Kind == "landmarks" {
				item["frames"] = c.LandmarkFrames
				item["previewUrl"] = ex.previewURL(entry.Path)
			}
		}
		files = append(files, item)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"exportId":               ex.Export.ID,
		"name":                   ex.Export.Name,
		"state":                  ex.Export.State,
		"manifestSha256":         ex.Export.ManifestSHA256,
		"computedManifestSha256": ex.ManifestSHA,
		"manifestIntegrity":      ex.Integrity,
		"manifestNote":           ex.IntegrityNote,
		"datasetId":              ex.Manifest.DatasetID,
		"formatVersion":          ex.Manifest.FormatVersion,
		"createdAtMs":            ex.Manifest.CreatedAtMs,
		"clipCount":              len(ex.Manifest.Clips),
		"excludedCount":          len(ex.Manifest.Excluded),
		"total":                  total,
		"limit":                  limit,
		"offset":                 offset,
		"hasMore":                end < total,
		"files":                  files,
	})
}

// handleExplorerExportFile streams one manifest-listed export file. The path
// query must match an exact manifest entry or fixed metadata name; anything
// else is a 404 and never touches the filesystem.
func (s *Server) handleExplorerExportFile(w http.ResponseWriter, r *http.Request) {
	ex, ok := s.openExplorerExport(w, r)
	if !ok {
		return
	}
	entry, ok := ex.lookup(w, r)
	if !ok {
		return
	}
	full, _, err := registeredFile(ex.Dir, entry.Path)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "registered export file is missing", nil)
		return
	}
	contentType, inline := explorerExportMime(entry.Path)
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	// Defense in depth for anything a browser could treat as a document: the
	// sandbox also neutralises script in HTML/SVG if a future allowlist entry
	// were ever rendered inline.
	w.Header().Set("Content-Security-Policy", "sandbox; default-src 'none'")
	ex.setIntegrityHeaders(w)
	if !inline || r.URL.Query().Get("download") == "1" {
		if disp := mime.FormatMediaType("attachment", map[string]string{"filename": filepath.Base(full)}); disp != "" {
			w.Header().Set("Content-Disposition", disp)
		}
	}
	// ServeFile handles Range/If-Range so multi-gigabyte exports are never
	// buffered in memory.
	http.ServeFile(w, r, full)
}

// handleExplorerExportPreview returns a bounded JSONL window from a
// manifest-listed landmark file. It reuses the same byte/line caps as the
// registered-asset preview and never regenerates processing.
func (s *Server) handleExplorerExportPreview(w http.ResponseWriter, r *http.Request) {
	ex, ok := s.openExplorerExport(w, r)
	if !ok {
		return
	}
	entry, ok := ex.lookup(w, r)
	if !ok {
		return
	}
	if entry.Kind != "landmarks" {
		writeError(w, http.StatusBadRequest, "bad_request", "preview is only available for landmark files", nil)
		return
	}
	limit := explorerPreviewDefault
	if raw := r.URL.Query().Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > explorerPreviewMax {
			writeError(w, http.StatusBadRequest, "bad_request", "limit must be between 1 and 500", nil)
			return
		}
		limit = n
	}
	offset := 0
	if raw := r.URL.Query().Get("offset"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 0 || n > 1_000_000 {
			writeError(w, http.StatusBadRequest, "bad_request", "offset is out of range", nil)
			return
		}
		offset = n
	}
	full, info, err := registeredFile(ex.Dir, entry.Path)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "registered export file is missing", nil)
		return
	}
	frames, invalid, truncated, note, err := readLandmarkPreview(full, offset, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "Unable to read the registered export file", nil)
		return
	}
	out := map[string]any{
		"exportId":          ex.Export.ID,
		"path":              entry.Path,
		"kind":              entry.Kind,
		"offset":            offset,
		"limit":             limit,
		"frames":            frames,
		"invalidLines":      invalid,
		"truncated":         truncated,
		"fileBytes":         info.Size(),
		"note":              note,
		"manifestIntegrity": ex.Integrity,
	}
	if c := entry.Clip; c != nil {
		out["sampleId"] = c.SampleID
		out["manifestFrames"] = c.LandmarkFrames
	}
	w.Header().Set("Cache-Control", "private, no-store")
	ex.setIntegrityHeaders(w)
	writeJSON(w, http.StatusOK, out)
}

// openExplorerExport loads one registered export, its directory and its
// manifest. It writes the error response and returns false on failure.
func (s *Server) openExplorerExport(w http.ResponseWriter, r *http.Request) (*explorerExport, bool) {
	ctx := r.Context()
	exp, err := s.App.Store.GetExport(ctx, pathID(r, "exportId"))
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) || errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "not_found", "export not registered", nil)
			return nil, false
		}
		writeError(w, http.StatusInternalServerError, "internal", "Unable to read the export registration", nil)
		return nil, false
	}
	if exp.State != "succeeded" || exp.RelPath == "" {
		writeError(w, http.StatusConflict, "state_invalid", "export is not complete", nil)
		return nil, false
	}
	root, err := s.App.Store.VolumeRoot(ctx, exp.VolumeID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) || errors.Is(err, store.ErrNotFound) {
			writeError(w, http.StatusNotFound, "not_found", "export volume not registered", nil)
			return nil, false
		}
		writeError(w, http.StatusInternalServerError, "internal", "Unable to read the export volume", nil)
		return nil, false
	}
	dir, err := paths.Join(root, exp.RelPath)
	if err != nil {
		writeError(w, http.StatusConflict, "state_invalid", "export location is invalid", nil)
		return nil, false
	}
	// The registration is trusted for the relative path, but the directory on
	// disk can be replaced by a symlink. Resolve it and require the real
	// directory to stay inside the volume root before any manifest entry is
	// honoured; otherwise registeredFile's containment check would validate
	// files against the link target instead of the volume.
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		writeError(w, http.StatusConflict, "state_invalid", "export volume is unavailable", nil)
		return nil, false
	}
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		writeError(w, http.StatusConflict, "state_invalid", "export directory is missing", nil)
		return nil, false
	}
	if realDir != realRoot && !strings.HasPrefix(realDir, realRoot+string(os.PathSeparator)) {
		writeError(w, http.StatusConflict, "state_invalid", "export directory is outside the registered volume", nil)
		return nil, false
	}
	info, err := os.Stat(realDir)
	if err != nil || !info.IsDir() {
		writeError(w, http.StatusConflict, "state_invalid", "export directory is missing", nil)
		return nil, false
	}
	dir = realDir
	manifest, manifestSHA, err := readExplorerExportManifest(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeError(w, http.StatusConflict, "state_invalid", "export manifest is missing", nil)
			return nil, false
		}
		writeError(w, http.StatusConflict, "state_invalid", "export manifest is corrupt", nil)
		return nil, false
	}
	// exports.manifest_sha256 is the SHA-256 of the exact manifest.json bytes
	// written by writeManifests, so it can be verified before any manifest
	// entry is resolved. A mismatch means the manifest was rewritten after
	// registration and the listed files can no longer be trusted.
	integrity := explorerExportUnverified
	note := explorerExportUnverifiedNote
	if exp.ManifestSHA256 != "" {
		if subtle.ConstantTimeCompare([]byte(manifestSHA), []byte(exp.ManifestSHA256)) != 1 {
			writeError(w, http.StatusConflict, "state_invalid",
				"export manifest does not match its registered checksum; refusing to serve unverified files", nil)
			return nil, false
		}
		integrity = explorerExportVerified
		note = ""
	}
	return newExplorerExport(exp, dir, manifest, manifestSHA, integrity, note), true
}

// newExplorerExport indexes manifest entries by their exact manifest path.
// Unsafe manifest values are dropped instead of being resolved, so a tampered
// manifest cannot widen the allowlist to a path outside the export directory.
func newExplorerExport(exp store.Export, dir string, manifest store.Manifest, manifestSHA, integrity, note string) *explorerExport {
	ex := &explorerExport{
		Export: exp, Dir: dir, Manifest: manifest,
		ManifestSHA: manifestSHA, Integrity: integrity, IntegrityNote: note,
		entries: map[string]explorerExportEntry{},
	}
	add := func(c *store.ManifestClip, rel, kind string) {
		if _, ok := safeExplorerExportRel(rel); !ok {
			return
		}
		if _, seen := ex.entries[rel]; seen {
			return
		}
		ex.entries[rel] = explorerExportEntry{Path: rel, Kind: kind, Clip: c}
		ex.ordered = append(ex.ordered, rel)
	}
	for i := range manifest.Clips {
		c := &manifest.Clips[i]
		add(c, c.RelPath, "clip")
		add(c, c.LandmarkPath, "landmarks")
	}
	return ex
}

// allEntries returns the complete allowlist in manifest order followed by the
// fixed metadata names that exist. Only these fixed names are probed; the
// export directory is never enumerated.
func (ex *explorerExport) allEntries() []explorerExportEntry {
	out := make([]explorerExportEntry, 0, len(ex.ordered)+len(explorerExportMetadataNames))
	for _, name := range ex.ordered {
		out = append(out, ex.entries[name])
	}
	for _, name := range explorerExportMetadataNames {
		if _, _, err := registeredFile(ex.Dir, name); err == nil {
			out = append(out, explorerExportEntry{Path: name, Kind: "metadata"})
		}
	}
	return out
}

// setIntegrityHeaders surfaces manifest provenance on binary and preview
// responses so a caller can tell verified bytes from an unverified export.
func (ex *explorerExport) setIntegrityHeaders(w http.ResponseWriter) {
	w.Header().Set("X-NSL-Manifest-Integrity", ex.Integrity)
	w.Header().Set("X-NSL-Manifest-Sha256", ex.ManifestSHA)
}

// lookup resolves the caller-supplied path against the allowlist. A path is
// accepted only when it is byte-identical to a listed entry, so "clips/../x",
// absolute paths, encoded traversal and unlisted files all fail the same way.
func (ex *explorerExport) lookup(w http.ResponseWriter, r *http.Request) (explorerExportEntry, bool) {
	raw := r.URL.Query().Get("path")
	if raw == "" {
		writeError(w, http.StatusBadRequest, "bad_request", "path is required", nil)
		return explorerExportEntry{}, false
	}
	clean, ok := safeExplorerExportRel(raw)
	if !ok || clean != raw {
		writeError(w, http.StatusNotFound, "not_found", "file is not part of this export", nil)
		return explorerExportEntry{}, false
	}
	entry, ok := ex.entries[raw]
	if !ok {
		entry, ok = ex.metadataEntry(raw)
	}
	if !ok {
		writeError(w, http.StatusNotFound, "not_found", "file is not part of this export", nil)
		return explorerExportEntry{}, false
	}
	return entry, true
}

func (ex *explorerExport) metadataEntry(name string) (explorerExportEntry, bool) {
	for _, known := range explorerExportMetadataNames {
		if name == known {
			return explorerExportEntry{Path: name, Kind: "metadata"}, true
		}
	}
	return explorerExportEntry{}, false
}

func (ex *explorerExport) fileURL(rel string) string {
	return "/api/v1/explorer/exports/" + url.PathEscape(ex.Export.ID) + "/file?path=" + url.QueryEscape(rel)
}

func (ex *explorerExport) previewURL(rel string) string {
	return "/api/v1/explorer/exports/" + url.PathEscape(ex.Export.ID) + "/preview?path=" + url.QueryEscape(rel)
}

// safeExplorerExportRel accepts only clean, relative slash paths. It rejects
// absolute paths, backslashes, NUL bytes and any non-canonical form so an
// allowlist key always equals the string that will be joined to disk.
func safeExplorerExportRel(rel string) (string, bool) {
	if rel == "" || strings.ContainsAny(rel, "\\\x00") || strings.HasPrefix(rel, "/") || filepath.IsAbs(rel) {
		return "", false
	}
	clean, err := paths.SafeRel(rel)
	if err != nil || filepath.ToSlash(clean) != rel {
		return "", false
	}
	return rel, true
}

// readExplorerExportManifest reads manifest.json with a hard size cap. The
// manifest is export-owned metadata, never caller-supplied, but it is still
// resolved through the same containment check so a linked manifest cannot read
// bytes from outside the export directory.
func readExplorerExportManifest(dir string) (store.Manifest, string, error) {
	var m store.Manifest
	full, info, err := registeredFile(dir, "manifest.json")
	if err != nil {
		return m, "", err
	}
	if info.Size() > explorerExportManifestMax {
		return m, "", errors.New("manifest too large")
	}
	f, err := os.Open(full)
	if err != nil {
		return m, "", err
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, explorerExportManifestMax+1))
	if err != nil {
		return m, "", err
	}
	if len(raw) > explorerExportManifestMax {
		return m, "", errors.New("manifest too large")
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return m, "", err
	}
	sum := sha256.Sum256(raw)
	return m, hex.EncodeToString(sum[:]), nil
}

// explorerExportMime pins exactly the types an export may render inline. The
// platform MIME table is deliberately NOT consulted: a manifest entry (or an
// unverified export) naming notes.html, icon.svg or payload.xhtml must not be
// served as active same-origin content. Everything not on this list is served
// as opaque bytes and forced to download.
func explorerExportMime(rel string) (contentType string, inline bool) {
	switch strings.ToLower(filepath.Ext(rel)) {
	case ".mp4":
		return "video/mp4", true
	case ".webm":
		return "video/webm", true
	case ".jsonl":
		return "application/x-ndjson", true
	case ".json":
		return "application/json", true
	case ".csv":
		return "text/csv; charset=utf-8", true
	case ".txt", ".sha256":
		return "text/plain; charset=utf-8", true
	case ".xlsx":
		return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", false
	}
	return "application/octet-stream", false
}
