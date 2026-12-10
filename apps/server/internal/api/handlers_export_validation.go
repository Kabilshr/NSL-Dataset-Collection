package api

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
)

// handleValidateExport independently checks that the published dataset matches
// its manifest: files, checksums, decodability, interval durations, landmark
// frame counts, duplicate ids and participant-name leakage.
//
// Resolution is deliberately delegated to openExplorerExport + registeredFile:
// the manifest is parsed and checksum-verified by the same code path that
// serves it, and every clip/landmark path must resolve to a regular file inside
// the registered export directory after symlink resolution. No path from the
// manifest is joined to disk directly.
func (s *Server) handleValidateExport(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	ex, ok := s.openExplorerExport(w, r)
	if !ok {
		return
	}
	type issue struct {
		SampleID string `json:"sampleId"`
		Problem  string `json:"problem"`
	}
	issues := []issue{}
	add := func(sampleID, problem string) {
		issues = append(issues, issue{sampleID, problem})
	}

	if ex.Integrity != explorerExportVerified {
		add("dataset", "manifest checksum is not registered; export cannot be verified")
	}

	// Re-read the exact manifest bytes for the participant-name check, bounded
	// by the same cap used by the reader. The hash must still match what
	// openExplorerExport verified moments earlier, otherwise the export changed
	// during validation and cannot be trusted.
	raw, err := readValidatedManifest(ex.Dir)
	if err != nil {
		writeError(w, http.StatusConflict, "state_invalid", "manifest missing or unreadable", nil)
		return
	}
	sum := sha256.Sum256(raw)
	if hex.EncodeToString(sum[:]) != ex.ManifestSHA {
		writeError(w, http.StatusConflict, "state_invalid", "manifest changed during validation", nil)
		return
	}
	m := ex.Manifest
	for _, problem := range checkExportRepresentations(ex.Dir, m) {
		add("dataset", problem)
	}

	seen := map[string]bool{}
	checked := 0
	landmarksChecked := 0
	for _, c := range m.Clips {
		if seen[c.SampleID] {
			add(c.SampleID, "duplicate sample record")
		}
		seen[c.SampleID] = true
		if c.EffectiveSignID == "" && c.NegativeClass == "" {
			add(c.SampleID, "missing effective sign id")
		}
		if c.RelPath == "" && c.LandmarkPath == "" {
			add(c.SampleID, "no video or landmark path in manifest")
			continue
		}
		if c.RelPath != "" {
			checked++
			full, info, err := registeredFile(ex.Dir, c.RelPath)
			if err != nil {
				add(c.SampleID, "video file missing or outside export")
			} else if info.Size() == 0 {
				add(c.SampleID, "video file is empty")
			} else {
				if c.SHA256 == "" {
					add(c.SampleID, "video checksum unavailable")
				} else if have, herr := localSHA(full); herr != nil || have != c.SHA256 {
					add(c.SampleID, "video checksum mismatch")
				}
				if dur, derr := s.App.Tools.ProbeDurationMs(ctx, full); derr != nil {
					add(c.SampleID, "video does not decode")
				} else if want := c.EndMs - c.StartMs; dur < want-750 || dur > want+750 {
					add(c.SampleID, "video duration does not match interval")
				}
			}
		}
		if c.LandmarkPath != "" {
			landmarksChecked++
			// New manifests carry an independent landmark hash. A legacy
			// landmarks-only export (no video path) stored the landmark hash in
			// sha256; use it as a fallback so old datasets stay verifiable.
			landmarkSHA := c.LandmarkSHA256
			if landmarkSHA == "" && c.RelPath == "" {
				landmarkSHA = c.SHA256
			}
			if landmarkSHA == "" {
				add(c.SampleID, "landmark checksum unavailable; landmark file cannot be verified")
			}
			full, info, err := registeredFile(ex.Dir, c.LandmarkPath)
			if err != nil {
				add(c.SampleID, "landmark file missing or outside export")
				continue
			}
			if info.Size() == 0 {
				add(c.SampleID, "landmark file is empty")
				continue
			}
			n, cerr := countLines(full)
			if cerr != nil || n == 0 {
				add(c.SampleID, "landmark file missing or empty")
			} else if c.LandmarkFrames != 0 && n != c.LandmarkFrames {
				add(c.SampleID, "landmark frame count mismatch")
			}
			if landmarkSHA != "" {
				if have, herr := localSHA(full); herr != nil || have != landmarkSHA {
					add(c.SampleID, "landmark checksum mismatch")
				}
			}
		}
	}
	// Participant-name leakage check against the local participant table.
	participants, _ := s.App.Store.ListParticipants(ctx)
	manifestText := string(raw)
	for _, p := range participants {
		if p.Name != "" && strings.Contains(manifestText, p.Name) {
			add("dataset", "participant name leaked into manifest")
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"valid":             len(issues) == 0,
		"checked":           checked,
		"landmarksChecked":  landmarksChecked,
		"clips":             len(m.Clips),
		"excluded":          len(m.Excluded),
		"manifestIntegrity": ex.Integrity,
		"issues":            issues,
	})
}

// readValidatedManifest re-reads manifest.json through the same containment and
// size checks as the explorer reader. It exists only for the participant-name
// scan, which needs the exact bytes; the parsed manifest and checksum come from
// openExplorerExport.
func readValidatedManifest(dir string) ([]byte, error) {
	full, info, err := registeredFile(dir, "manifest.json")
	if err != nil {
		return nil, err
	}
	if info.Size() > explorerExportManifestMax {
		return nil, errors.New("manifest too large")
	}
	f, err := os.Open(full)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, explorerExportManifestMax+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > explorerExportManifestMax {
		return nil, errors.New("manifest too large")
	}
	return raw, nil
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
		if len(bytes.TrimSpace(sc.Bytes())) > 0 {
			n++
		}
	}
	return n, sc.Err()
}
