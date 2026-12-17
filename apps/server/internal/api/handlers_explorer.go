package api

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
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

const (
	explorerPreviewDefault = 100
	explorerPreviewMax     = 500
	explorerPreviewBytes   = 4 << 20
	explorerPreviewLine    = 1 << 20
)

func (s *Server) handleExplorer(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	query := r.URL.Query()
	category := query.Get("category")
	if category == "" {
		writeError(w, http.StatusBadRequest, "bad_request", "category is required", nil)
		return
	}
	group := query.Get("group")
	if group == "" {
		group = "category"
	}
	offset := 0
	if raw := query.Get("offset"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 0 {
			writeError(w, http.StatusBadRequest, "bad_request", "offset must be a non-negative integer", nil)
			return
		}
		offset = n
	}
	limit := parseLimit(r, 50, 200)
	assetVersion := 0
	if raw := query.Get("assetVersion"); raw != "" {
		var err error
		assetVersion, err = strconv.Atoi(raw)
		if err != nil || assetVersion < 1 || assetVersion > 9999999 {
			writeError(w, http.StatusBadRequest, "bad_request", "assetVersion must be a positive integer", nil)
			return
		}
	}
	folders, items, total, err := s.App.Store.Explorer(ctx, store.ExplorerQuery{
		Category:        category,
		Group:           group,
		Key:             query.Get("key"),
		Search:          query.Get("q"),
		Sort:            query.Get("sort"),
		Limit:           limit,
		Offset:          offset,
		Participant:     query.Get("participant"),
		Session:         query.Get("session"),
		Sign:            query.Get("sign"),
		NegativeClass:   query.Get("negativeClass"),
		ReviewState:     query.Get("reviewState"),
		ProcessingState: query.Get("processingState"),
		AssetVersion:    assetVersion,
		Video:           query.Get("video"),
		Landmarks:       query.Get("landmarks"),
		Volume:          query.Get("volume"),
		VocabularySetID: query.Get("vocabularySetId"),
	})
	if err != nil {
		if errors.Is(err, store.ErrExplorerQuery) {
			writeError(w, http.StatusBadRequest, "bad_request", err.Error(), nil)
			return
		}
		writeError(w, http.StatusInternalServerError, "internal", "Unable to load the inventory", nil)
		return
	}
	for i := range items {
		item := &items[i]
		if (category == "positive" || category == "negative") && item.SampleID != "" {
			item.ThumbnailURL = "/api/v1/explorer/samples/" + url.PathEscape(item.SampleID) + "/thumbnail"
		} else if category == "originals" && item.SessionID != "" {
			item.ThumbnailURL = "/api/v1/explorer/sessions/" + url.PathEscape(item.SessionID) + "/thumbnail"
		}
	}
	// Availability is verified only for the returned page, after URLs are set,
	// so a row can never advertise a link to a file that is not visible now.
	s.applyExplorerAvailability(ctx, category, items)
	writeJSON(w, http.StatusOK, map[string]any{
		"folders": folders,
		"items":   items,
		"total":   total,
		"limit":   limit,
		"offset":  offset,
	})
}

// handleExplorerAssetMedia serves bytes for a registered media asset only. The
// asset id is resolved in SQLite; no caller-provided path is accepted. Range
// requests are handled by http.ServeFile, so large originals are never buffered.
func (s *Server) handleExplorerAssetMedia(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	asset, err := s.App.Store.AssetByID(ctx, pathID(r, "assetId"))
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "asset not registered", nil)
		return
	}
	root, err := s.App.Store.SessionVolumeRoot(ctx, asset.SessionID)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "session volume not registered", nil)
		return
	}
	full, _, err := registeredFile(root, asset.RelPath)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "registered asset file is missing", nil)
		return
	}
	w.Header().Set("Content-Type", store.MediaMime(asset.Kind, asset.Format, asset.RelPath))
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if r.URL.Query().Get("download") == "1" {
		name := filepath.Base(full)
		if disp := mime.FormatMediaType("attachment", map[string]string{"filename": name}); disp != "" {
			w.Header().Set("Content-Disposition", disp)
		}
	}
	http.ServeFile(w, r, full)
}

// handleExplorerAssetPreview returns a bounded line window from a registered
// landmark/feature JSONL artifact. It never reads a whole session artifact and
// never regenerates processing.
func (s *Server) handleExplorerAssetPreview(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	asset, err := s.App.Store.AssetByID(ctx, pathID(r, "assetId"))
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "asset not registered", nil)
		return
	}
	if asset.Kind != "landmarks" && asset.Kind != "features" {
		writeError(w, http.StatusBadRequest, "bad_request", "preview is only available for landmark assets", nil)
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
	root, err := s.App.Store.SessionVolumeRoot(ctx, asset.SessionID)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "session volume not registered", nil)
		return
	}
	full, info, err := registeredFile(root, asset.RelPath)
	if err != nil {
		writeError(w, http.StatusNotFound, "not_found", "registered asset file is missing", nil)
		return
	}
	frames, invalid, truncated, note, err := readLandmarkPreview(full, offset, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal", "Unable to read the registered asset", nil)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	writeJSON(w, http.StatusOK, map[string]any{
		"assetId":      asset.ID,
		"kind":         asset.Kind,
		"offset":       offset,
		"limit":        limit,
		"frames":       frames,
		"invalidLines": invalid,
		"truncated":    truncated,
		"fileBytes":    info.Size(),
		"note":         note,
	})
}

func registeredFile(root, rel string) (string, os.FileInfo, error) {
	full, err := paths.Join(root, rel)
	if err != nil {
		return "", nil, err
	}
	// Resolve symlinks and assert the real file still lives inside the volume.
	// This blocks intermediate-directory links as well as a linked asset file.
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return "", nil, err
	}
	realFull, err := filepath.EvalSymlinks(full)
	if err != nil {
		return "", nil, err
	}
	if realFull != realRoot && !strings.HasPrefix(realFull, realRoot+string(os.PathSeparator)) {
		return "", nil, errors.New("asset escapes volume")
	}
	info, err := os.Stat(realFull)
	if err != nil {
		return "", nil, err
	}
	if !info.Mode().IsRegular() {
		return "", nil, errors.New("not a regular file")
	}
	return realFull, info, nil
}

func readLandmarkPreview(full string, offset, limit int) ([]json.RawMessage, int, bool, string, error) {
	f, err := os.Open(full)
	if err != nil {
		return nil, 0, false, "", err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), explorerPreviewLine)
	frames := []json.RawMessage{}
	invalid := 0
	seen := 0
	readBytes := 0
	truncated := false
	note := ""
	for sc.Scan() {
		line := bytes.TrimSpace(sc.Bytes())
		readBytes += len(sc.Bytes()) + 1
		if readBytes > explorerPreviewBytes {
			truncated = true
			note = "preview stopped at the byte limit"
			break
		}
		if len(line) == 0 {
			continue
		}
		if seen < offset {
			seen++
			continue
		}
		if len(frames) >= limit {
			truncated = true
			break
		}
		seen++
		if !json.Valid(line) {
			invalid++
			continue
		}
		frames = append(frames, append(json.RawMessage(nil), line...))
	}
	if err := sc.Err(); err != nil {
		truncated = true
		note = "preview stopped at the line or byte limit"
	}
	return frames, invalid, truncated, note, nil
}
