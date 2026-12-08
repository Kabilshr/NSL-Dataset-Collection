package app

import (
	"context"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/xuri/excelize/v2"

	"nslcollector/internal/boundary"
	"nslcollector/internal/events"
	"nslcollector/internal/ids"
	"nslcollector/internal/jobs"
	"nslcollector/internal/media"
	"nslcollector/internal/paths"
	"nslcollector/internal/store"
	"nslcollector/internal/vision"
)

type App struct {
	Store   *store.Store
	Tools   media.Tool
	Vision  vision.Client
	Bus     *events.Bus
	DataDir string
	Version string
	WebDist string
	Log     *slog.Logger
}

func (a *App) sourceRel(sessionID string) string {
	return filepath.ToSlash(filepath.Join("sessions", sessionID, "source", "source.webm"))
}

func (a *App) featuresRel(sessionID string) string {
	return filepath.ToSlash(filepath.Join("sessions", sessionID, "features", "features-v1.jsonl"))
}

func (a *App) abs(volumeRoot, rel string) (string, error) { return paths.Join(volumeRoot, rel) }

func (a *App) HandleJob(ctx context.Context, j store.Job) error {
	switch j.Kind {
	case "concat_finalize":
		return a.concatFinalize(ctx, j)
	case "probe_source":
		return a.probeSource(ctx, j)
	case "propose_boundaries":
		return a.proposeBoundaries(ctx, j)
	case "extract_features":
		return a.extractFeatures(ctx, j)
	case "export_sample_clip":
		return a.exportSampleClip(ctx, j)
	case "build_export":
		return a.buildExport(ctx, j)
	default:
		return jobs.Permanent(fmt.Errorf("unknown job kind %q", j.Kind))
	}
}

type sessionPayload struct {
	SessionID string `json:"sessionId"`
}

type exportPayload struct {
	ExportID string `json:"exportId"`
}

func decodePayload[T any](j store.Job) (T, error) {
	var p T
	if err := json.Unmarshal([]byte(j.PayloadJSON), &p); err != nil {
		return p, jobs.Permanent(fmt.Errorf("bad payload: %w", err))
	}
	return p, nil
}

func (a *App) concatFinalize(ctx context.Context, j store.Job) error {
	p, err := decodePayload[sessionPayload](j)
	if err != nil {
		return err
	}
	sess, err := a.Store.GetSession(ctx, p.SessionID)
	if err != nil {
		return jobs.Permanent(err)
	}
	if sess.State == "completed" {
		return nil
	}
	chunks, err := a.Store.ListChunks(ctx, p.SessionID)
	if err != nil {
		return err
	}
	if len(chunks) == 0 {
		if err := a.Store.FailSession(ctx, p.SessionID, "no chunks were durably stored"); err != nil {
			return err
		}
		return jobs.Permanent(errors.New("no chunks were durably stored"))
	}
	for i, c := range chunks {
		if c.Seq != i+1 {
			return jobs.Permanent(fmt.Errorf("chunk sequence gap at %d", i+1))
		}
	}
	root, err := a.Store.SessionVolumeRoot(ctx, p.SessionID)
	if err != nil {
		return err
	}
	full := make([]string, 0, len(chunks))
	for _, c := range chunks {
		abs, err := a.abs(root, c.RelPath)
		if err != nil {
			return jobs.Permanent(err)
		}
		full = append(full, abs)
	}
	outRel := a.sourceRel(p.SessionID)
	outAbs, err := a.abs(root, outRel)
	if err != nil {
		return jobs.Permanent(err)
	}
	started := store.NowMs()
	bytes, sum, err := media.ConcatBytes(full, outAbs)
	if err != nil {
		_ = a.Store.FailSession(ctx, p.SessionID, "finalize failed: "+err.Error())
		return jobs.Permanent(err)
	}
	if chunks[len(chunks)-1].ClientMediaMs > 0 {
		_ = a.Store.SetAssetDuration(ctx, p.SessionID, "source", chunks[len(chunks)-1].ClientMediaMs+1000)
	}
	_ = a.Store.DeleteAssets(ctx, p.SessionID, "source")
	if err := a.Store.InsertAsset(ctx, store.MediaAsset{
		SessionID: p.SessionID, Kind: "source", RelPath: outRel, Bytes: bytes, SHA256: sum, Format: "webm",
	}); err != nil {
		return err
	}
	a.Log.Info("source finalized", "session", p.SessionID, "bytes", bytes, "ms", store.NowMs()-started)
	if _, err := a.Store.EnqueueJob(ctx, "probe_source", "probe:"+p.SessionID, sessionPayload{p.SessionID}); err != nil {
		return err
	}
	a.Bus.Publish("session", map[string]any{"sessionId": p.SessionID, "stage": "source_written"})
	return nil
}

func (a *App) probeSource(ctx context.Context, j store.Job) error {
	p, err := decodePayload[sessionPayload](j)
	if err != nil {
		return err
	}
	settings, _ := a.Store.GetSettings(ctx)
	asset, err := a.Store.Asset(ctx, p.SessionID, "source", "")
	if err != nil {
		return jobs.Permanent(errors.New("source asset missing"))
	}
	root, err := a.Store.SessionVolumeRoot(ctx, p.SessionID)
	if err != nil {
		return err
	}
	abs, err := a.abs(root, asset.RelPath)
	if err != nil {
		return jobs.Permanent(err)
	}
	dur, err := a.Tools.ProbeDurationMs(ctx, abs)
	if err != nil {
		_ = a.Store.FailSession(ctx, p.SessionID, "source is not decodable: "+err.Error())
		return jobs.Permanent(err)
	}
	if err := a.Store.SetAssetDuration(ctx, p.SessionID, "source", dur); err != nil {
		return err
	}
	// Guard against silent capture loss: the client capture clock must agree with
	// the decoded media. Pause/resume that restarted MediaRecorder produced a
	// container much shorter than the counted activity (NSL02: 25.8 s vs 61.8 s).
	if captureMs, cerr := a.Store.MaxChunkMediaMs(ctx, p.SessionID); cerr == nil && captureMs-dur > 2000 {
		reason := fmt.Sprintf("captured media (%d ms) is much shorter than the recording clock (%d ms); the source is incomplete and no samples were approved", dur, captureMs)
		_ = a.Store.FailSession(ctx, p.SessionID, reason)
		a.Bus.Publish("session", map[string]any{"sessionId": p.SessionID, "stage": "capture_mismatch"})
		return jobs.Permanent(errors.New(reason))
	}
	if err := a.Store.SetSessionCompleted(ctx, p.SessionID, &dur); err != nil {
		return err
	}
	a.Bus.Publish("session", map[string]any{"sessionId": p.SessionID, "stage": "completed", "durationMs": dur})
	if settings.AutoProvisional {
		_, err = a.Store.EnqueueJob(ctx, "propose_boundaries", "propose:"+p.SessionID, sessionPayload{p.SessionID})
	}
	return err
}

func (a *App) proposeBoundaries(ctx context.Context, j store.Job) error {
	p, err := decodePayload[sessionPayload](j)
	if err != nil {
		return err
	}
	pending, err := a.Store.PendingSamples(ctx, p.SessionID)
	if err != nil {
		return err
	}
	if len(pending) == 0 {
		return nil
	}
	events, err := a.Store.ListEvents(ctx, p.SessionID)
	if err != nil {
		return err
	}
	byKey := map[string]store.Sample{}
	for _, s := range pending {
		byKey[fmt.Sprintf("%d:%d", s.LabelOrdinal, s.RepetitionIndex)] = s
	}
	anchors := []boundary.Anchor{}
	anchorSample := []string{}
	prevMs := int64(0)
	for _, e := range events {
		if e.Type == "error" && e.LabelOrdinal != nil && e.ClientMediaMs != nil {
			// A rejected attempt is its own interval; the next accepted anchor
			// must start after it, never at the beginning of the session.
			prevMs = *e.ClientMediaMs
		}
		if (e.Type == "next" || e.Type == "repeat") && e.LabelOrdinal != nil && e.RepetitionIndex != nil && e.ClientMediaMs != nil {
			key := fmt.Sprintf("%d:%d", *e.LabelOrdinal, *e.RepetitionIndex)
			if s, ok := byKey[key]; ok {
				anchors = append(anchors, boundary.Anchor{TMs: *e.ClientMediaMs, Type: e.Type, StartMs: prevMs})
				anchorSample = append(anchorSample, s.ID)
				prevMs = *e.ClientMediaMs
			}
		}
	}
	if _, featuresErr := a.Store.Asset(ctx, p.SessionID, "features", ""); featuresErr != nil && a.Vision.Available() && a.Vision.ModelsPresent() {
		// Defer to the worker; extraction re-enqueues proposal analysis.
		_, err := a.Store.EnqueueJob(ctx, "extract_features", "features:"+p.SessionID, sessionPayload{p.SessionID})
		return err
	}
	var frames []boundary.Frame
	if asset, err := a.Store.Asset(ctx, p.SessionID, "features", ""); err == nil {
		root, _ := a.Store.SessionVolumeRoot(ctx, p.SessionID)
		if abs, err := a.abs(root, asset.RelPath); err == nil {
			if f, err := os.Open(abs); err == nil {
				frames, _ = boundary.ParseFeatures(f)
				f.Close()
			}
		}
	}
	var duration int64
	if src, err := a.Store.Asset(ctx, p.SessionID, "source", ""); err == nil && src.DurationMs != nil {
		duration = *src.DurationMs
	}
	proposals, negs := boundary.Propose(frames, anchors, duration)
	for i, prop := range proposals {
		if i >= len(anchorSample) {
			break
		}
		if err := a.Store.ApplyProposal(ctx, anchorSample[i], prop.StartMs, prop.EndMs, prop.Confidence, prop.UncertaintyMs, "", boundary.AlgorithmVer); err != nil {
			return err
		}
		// Review must open trimmed clips, not the whole source. Queue clip cuts
		// once per proposal; the review UI polls until the asset exists.
		if _, err := a.Store.EnqueueJob(ctx, "export_sample_clip", fmt.Sprintf("clip:v%d", 2)+":"+anchorSample[i], map[string]any{"sampleId": anchorSample[i]}); err != nil {
			return err
		}
	}
	if len(frames) > 0 && len(negs) > 0 {
		var existing int
		_ = a.Store.CountNegativeCandidates(ctx, p.SessionID, boundary.AlgorithmVer, &existing)
		if existing == 0 {
			for i, n := range negs {
				if i >= 4 {
					break
				}
				if _, err := a.Store.CreateNegativeCandidate(ctx, p.SessionID, n.StartMs, n.EndMs, n.Class, n.Confidence, 500, boundary.AlgorithmVer); err != nil {
					return err
				}
			}
		}
	}
	a.Bus.Publish("samples", map[string]any{"sessionId": p.SessionID, "proposed": len(proposals), "negatives": len(negs)})
	return nil
}

func (a *App) extractFeatures(ctx context.Context, j store.Job) error {
	p, err := decodePayload[sessionPayload](j)
	if err != nil {
		return err
	}
	if !a.Vision.Available() {
		return jobs.Permanent(errors.New("vision worker not installed"))
	}
	src, err := a.Store.Asset(ctx, p.SessionID, "source", "")
	if err != nil {
		return jobs.Permanent(errors.New("source asset missing"))
	}
	if src.DurationMs == nil {
		return jobs.Permanent(errors.New("source duration unknown"))
	}
	root, err := a.Store.SessionVolumeRoot(ctx, p.SessionID)
	if err != nil {
		return err
	}
	srcAbs, err := a.abs(root, src.RelPath)
	if err != nil {
		return jobs.Permanent(err)
	}
	outRel := a.featuresRel(p.SessionID)
	outAbs, err := a.abs(root, outRel)
	if err != nil {
		return jobs.Permanent(err)
	}
	if err := os.MkdirAll(filepath.Dir(outAbs), 0o755); err != nil {
		return err
	}
	resp, err := a.Vision.Run(ctx, vision.Request{
		ProtocolVersion: "1.0", JobID: j.ID, Kind: "extract_features",
		Input:   map[string]any{"videoPath": srcAbs, "startMs": 0, "endMs": *src.DurationMs},
		Output:  map[string]any{"featuresPath": outAbs},
		Options: map[string]any{"sampleFps": 10, "includeFace": true, "includePose": true, "includeHands": true},
	}, 30*time.Minute)
	if err != nil {
		return err
	}
	info, _ := os.Stat(outAbs)
	var size int64
	if info != nil {
		size = info.Size()
	}
	model, modelVersion := "mediapipe", ""
	if v, ok := resp.Result.Meta["model"].(string); ok {
		model = v
	}
	if v, ok := resp.Result.Meta["modelVersion"].(string); ok {
		modelVersion = v
	}
	_ = a.Store.DeleteAssets(ctx, p.SessionID, "features")
	if err := a.Store.InsertAsset(ctx, store.MediaAsset{
		SessionID: p.SessionID, Kind: "features", RelPath: outRel, Bytes: size,
		Format: "jsonl", Model: model, ModelVersion: modelVersion,
	}); err != nil {
		return err
	}
	_, err = a.Store.EnqueueJob(ctx, "propose_boundaries", "propose:"+p.SessionID+":features", sessionPayload{p.SessionID})
	return err
}

func (a *App) exportSampleClip(ctx context.Context, j store.Job) error {
	p, err := decodePayload[struct {
		SampleID string `json:"sampleId"`
	}](j)
	if err != nil {
		return err
	}
	s, err := a.Store.GetSample(ctx, p.SampleID)
	if err != nil || s.StartMs == nil || s.EndMs == nil {
		return jobs.Permanent(errors.New("sample has no boundary"))
	}
	src, err := a.Store.Asset(ctx, s.SessionID, "source", "")
	if err != nil {
		return jobs.Permanent(errors.New("source asset missing"))
	}
	root, _ := a.Store.SessionVolumeRoot(ctx, s.SessionID)
	srcAbs, _ := a.abs(root, src.RelPath)
	outRel := filepath.ToSlash(filepath.Join("sessions", s.SessionID, "clips", fmt.Sprintf("%s-v%d.mp4", p.SampleID, s.Version)))
	outAbs, _ := a.abs(root, outRel)
	if err := a.Tools.Cut(ctx, srcAbs, outAbs, *s.StartMs, *s.EndMs); err != nil {
		return err
	}
	// Validate before registering: never expose a partial or wrong clip.
	info, statErr := os.Stat(outAbs)
	if statErr != nil || info.Size() == 0 {
		return jobs.Permanent(errors.New("clip output missing or empty"))
	}
	dur, probeErr := a.Tools.ProbeDurationMs(ctx, outAbs)
	if probeErr != nil {
		_ = os.Remove(outAbs)
		return jobs.Permanent(fmt.Errorf("clip is not decodable: %w", probeErr))
	}
	want := *s.EndMs - *s.StartMs
	if dur < want-750 || dur > want+750 {
		_ = os.Remove(outAbs)
		return jobs.Permanent(fmt.Errorf("clip duration %dms does not match interval %dms", dur, want))
	}
	sum, hashErr := fileSHA256(outAbs)
	if hashErr != nil {
		return hashErr
	}
	_ = a.Store.DeleteAssets(ctx, s.SessionID, "clip")
	if _, err := a.Store.DB().ExecContext(ctx, `DELETE FROM media_assets WHERE sample_id=? AND kind='clip'`, p.SampleID); err != nil {
		return err
	}
	return a.Store.InsertAsset(ctx, store.MediaAsset{
		SessionID: s.SessionID, SampleID: p.SampleID, Kind: "clip", RelPath: outRel,
		Bytes: info.Size(), SHA256: sum, DurationMs: &dur, Format: "mp4",
	})
}

func (a *App) buildExport(ctx context.Context, j store.Job) error {
	p, err := decodePayload[exportPayload](j)
	if err != nil {
		return err
	}
	exp, err := a.Store.GetExport(ctx, p.ExportID)
	if err != nil {
		return jobs.Permanent(err)
	}
	if exp.State == "succeeded" {
		return nil
	}
	root, err := a.Store.VolumeRoot(ctx, exp.VolumeID)
	if err != nil {
		return jobs.Permanent(err)
	}
	slug := slugify(exp.Name)
	dirRel := filepath.ToSlash(filepath.Join("exports", slug+"-"+exp.ID[len(exp.ID)-8:]))
	dirAbs, err := a.abs(root, dirRel)
	if err != nil {
		return jobs.Permanent(err)
	}
	if err := os.MkdirAll(filepath.Join(dirAbs, "clips"), 0o755); err != nil {
		return err
	}
	rows, excluded, err := a.Store.ExportCandidates(ctx, exp.Filters)
	if err != nil {
		return err
	}
	manifest := store.Manifest{DatasetID: exp.ID, FormatVersion: "manifest-v1", CreatedAtMs: store.NowMs(), Filters: exp.Filters, Clips: []store.ManifestClip{}}
	for _, ex := range excluded {
		manifest.Excluded = append(manifest.Excluded, struct {
			SampleID string `json:"sampleId"`
			Reason   string `json:"reason"`
		}{SampleID: ex.SampleID, Reason: ex.Reason})
	}
	for _, row := range rows {
		if row.StartMs == nil || row.EndMs == nil {
			continue
		}
		srcAbs, err := a.abs(root, row.SourceRelPath)
		if err != nil {
			continue
		}
		name := fmt.Sprintf("%s_%s_r%d_%s.mp4", safeName(row.ParticipantCode), safeName(orDefault(row.SignID, row.NegativeClass)), row.RepetitionIndex, row.ID[len(row.ID)-6:])
		if row.LabelOrdinal == 0 {
			name = fmt.Sprintf("negative_%s_%s.mp4", safeName(row.NegativeClass), row.ID[len(row.ID)-6:])
		}
		clipRel := filepath.ToSlash(filepath.Join("clips", name))
		clipAbs := filepath.Join(dirAbs, "clips", name)
		if err := a.Tools.Cut(ctx, srcAbs, clipAbs, *row.StartMs, *row.EndMs); err != nil {
			return fmt.Errorf("clip %s: %w", row.ID, err)
		}
		sum, err := fileSHA256(clipAbs)
		if err != nil {
			return err
		}
		manifest.Clips = append(manifest.Clips, store.ManifestClip{
			SampleID: row.ID, ParticipantCode: row.ParticipantCode, SignID: row.SignID, LabelNe: row.LabelNe,
			LabelEn: row.LabelEn, RepetitionIndex: row.RepetitionIndex, NegativeClass: row.NegativeClass,
			StartMs: *row.StartMs, EndMs: *row.EndMs, RelPath: clipRel, SHA256: sum,
		})
		if err := a.Store.InsertExportItem(ctx, exp.ID, row.ID, clipRel, sum); err != nil {
			return err
		}
	}
	manifestSHA, err := writeManifests(dirAbs, manifest)
	if err != nil {
		return err
	}
	if err := a.Store.UpdateExport(ctx, exp.ID, "succeeded", dirRel, len(manifest.Clips), len(excluded), manifestSHA, ""); err != nil {
		return err
	}
	a.Bus.Publish("export", map[string]any{"exportId": exp.ID, "samples": len(manifest.Clips)})
	return nil
}

func writeManifests(dir string, m store.Manifest) (string, error) {
	raw, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), raw, 0o644); err != nil {
		return "", err
	}
	sum := sha256.Sum256(raw)
	manifestSHA := hex.EncodeToString(sum[:])

	csvFile, err := os.Create(filepath.Join(dir, "manifest.csv"))
	if err != nil {
		return "", err
	}
	csvFile.WriteString("\ufeff")
	w := csv.NewWriter(csvFile)
	_ = w.Write([]string{"sample_id", "participant_code", "sign_id", "label_ne", "label_en", "repetition", "negative_class", "start_ms", "end_ms", "relpath", "sha256"})
	for _, c := range m.Clips {
		_ = w.Write([]string{c.SampleID, c.ParticipantCode, c.SignID, c.LabelNe, c.LabelEn, fmt.Sprint(c.RepetitionIndex), c.NegativeClass, fmt.Sprint(c.StartMs), fmt.Sprint(c.EndMs), c.RelPath, c.SHA256})
	}
	w.Flush()
	csvFile.Sync()
	csvFile.Close()

	f := excelize.NewFile()
	defer f.Close()
	sheet := "clips"
	f.SetSheetName("Sheet1", sheet)
	headers := []string{"sample_id", "participant_code", "sign_id", "label_ne", "label_en", "repetition", "negative_class", "start_ms", "end_ms", "relpath", "sha256"}
	for i, h := range headers {
		cell, _ := excelize.CoordinatesToCellName(i+1, 1)
		f.SetCellValue(sheet, cell, h)
	}
	for r, c := range m.Clips {
		vals := []any{c.SampleID, c.ParticipantCode, c.SignID, c.LabelNe, c.LabelEn, c.RepetitionIndex, c.NegativeClass, c.StartMs, c.EndMs, c.RelPath, c.SHA256}
		for i, v := range vals {
			cell, _ := excelize.CoordinatesToCellName(i+1, r+2)
			f.SetCellValue(sheet, cell, v)
		}
	}
	if err := f.SaveAs(filepath.Join(dir, "manifest.xlsx")); err != nil {
		return "", err
	}

	var checks strings.Builder
	for _, c := range m.Clips {
		checks.WriteString(c.SHA256 + "  " + filepath.ToSlash(c.RelPath) + "\n")
	}
	if err := os.WriteFile(filepath.Join(dir, "checksums.sha256"), []byte(checks.String()), 0o644); err != nil {
		return "", err
	}
	note := fmt.Sprintf("NSL dataset export\ncreated: %d\ndataset: %s\nclips: %d\nexcluded: %d\nConsent was verified at export time; revocation after export cannot retract existing copies.\n",
		m.CreatedAtMs, m.DatasetID, len(m.Clips), len(m.Excluded))
	if err := os.WriteFile(filepath.Join(dir, "README.txt"), []byte(note), 0o644); err != nil {
		return "", err
	}
	return manifestSHA, nil
}

func fileSHA256(path string) (string, error) {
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

func slugify(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case r == ' ' || r == '-' || r == '_':
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		out = "dataset"
	}
	if len(out) > 40 {
		out = out[:40]
	}
	return out
}

func safeName(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r == '/' || r == '\\' || r == ':' || r == '\x00' || r == ' ' {
			b.WriteByte('_')
		} else {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "item"
	}
	return b.String()
}

func orDefault(v, d string) string {
	if v != "" {
		return v
	}
	return d
}

var _ = ids.New
