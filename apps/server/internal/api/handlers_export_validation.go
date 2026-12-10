package api

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"nslcollector/internal/store"
)

// handleValidateExport independently checks that the published dataset matches
// its manifest: files, checksums, decodability, interval durations, landmark
// frame counts, duplicate ids and participant-name leakage.
func (s *Server) handleValidateExport(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	exp, err := s.App.Store.GetExport(ctx, pathID(r, "exportId"))
	if err != nil {
		mapStoreError(w, err)
		return
	}
	if exp.State != "succeeded" || exp.RelPath == "" {
		writeError(w, http.StatusConflict, "state_invalid", "export is not complete", nil)
		return
	}
	root, err := s.App.Store.VolumeRoot(ctx, exp.VolumeID)
	if err != nil {
		mapStoreError(w, err)
		return
	}
	dir := filepath.Join(root, filepath.FromSlash(exp.RelPath))
	raw, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err != nil {
		writeError(w, http.StatusConflict, "state_invalid", "manifest missing", nil)
		return
	}
	var m store.Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		writeError(w, http.StatusConflict, "state_invalid", "manifest corrupt", nil)
		return
	}
	type issue struct {
		SampleID string `json:"sampleId"`
		Problem  string `json:"problem"`
	}
	issues := []issue{}
	seen := map[string]bool{}
	checked := 0
	for _, c := range m.Clips {
		if seen[c.SampleID] {
			issues = append(issues, issue{c.SampleID, "duplicate sample record"})
		}
		seen[c.SampleID] = true
		if c.EffectiveSignID == "" {
			issues = append(issues, issue{c.SampleID, "missing effective sign id"})
		}
		if c.RelPath != "" {
			checked++
			full := filepath.Join(dir, filepath.FromSlash(c.RelPath))
			info, err := os.Stat(full)
			if err != nil || info.Size() == 0 {
				issues = append(issues, issue{c.SampleID, "video file missing"})
			} else {
				sum, _ := localSHA(full)
				if sum != c.SHA256 {
					issues = append(issues, issue{c.SampleID, "video checksum mismatch"})
				}
				if dur, derr := s.App.Tools.ProbeDurationMs(ctx, full); derr != nil {
					issues = append(issues, issue{c.SampleID, "video does not decode"})
				} else if want := c.EndMs - c.StartMs; dur < want-750 || dur > want+750 {
					issues = append(issues, issue{c.SampleID, "video duration does not match interval"})
				}
			}
		}
		if c.LandmarkPath != "" {
			full := filepath.Join(dir, filepath.FromSlash(c.LandmarkPath))
			n, err := countLines(full)
			if err != nil || n == 0 {
				issues = append(issues, issue{c.SampleID, "landmark file missing or empty"})
			} else if c.LandmarkFrames != 0 && n != c.LandmarkFrames {
				issues = append(issues, issue{c.SampleID, "landmark frame count mismatch"})
			}
		}
	}
	// Participant-name leakage check against the local participant table.
	participants, _ := s.App.Store.ListParticipants(ctx)
	manifestText := string(raw)
	for _, p := range participants {
		if p.Name != "" && strings.Contains(manifestText, p.Name) {
			issues = append(issues, issue{"dataset", "participant name leaked into manifest"})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"valid": len(issues) == 0, "checked": checked, "clips": len(m.Clips),
		"excluded": len(m.Excluded), "issues": issues,
	})
}

func localSHA(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func countLines(path string) (int, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 16<<20)
	n := 0
	for sc.Scan() {
		if len(sc.Bytes()) > 2 {
			n++
		}
	}
	return n, sc.Err()
}
