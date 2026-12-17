package app

import (
	"bufio"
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
	Commit  string
	Branch  string
	BuiltAt string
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
	case "extract_features", "export_sample_clip", "extract_sample_landmarks", "build_export":
		work, release, err := a.Store.BeginBackgroundMedia(ctx)
		if err != nil {
			return err
		}
		defer release()
		result := a.handleJob(work, j)
		if result != nil && ctx.Err() == nil && errors.Is(work.Err(), context.Canceled) {
			return store.ErrBackgroundBusy
		}
		return result
	default:
		return a.handleJob(ctx, j)
	}
}

func (a *App) handleJob(ctx context.Context, j store.Job) error {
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
	case "extract_sample_landmarks":
		return a.extractSampleLandmarks(ctx, j)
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
	volumeRoot, err := os.OpenRoot(root)
	if err != nil {
		return err
	}
	defer volumeRoot.Close()
	chunkFiles := make([]media.RegisteredChunk, 0, len(chunks))
	for _, c := range chunks {
		chunkFiles = append(chunkFiles, media.RegisteredChunk{Path: c.RelPath, Bytes: c.Bytes, SHA256: c.SHA256})
	}
	outRel := a.sourceRel(p.SessionID)
	started := store.NowMs()
	bytes, sum, err := media.ConcatRegisteredChunks(volumeRoot, chunkFiles, outRel)
	if err != nil {
		return a.handleConcatFinalizeError(ctx, p.SessionID, err)
	}
	existing, existingErr := a.Store.Asset(ctx, p.SessionID, "source", "")
	matchesRegistration := existingErr == nil &&
		existing.RelPath == outRel && existing.Bytes == bytes &&
		strings.EqualFold(existing.SHA256, sum) && existing.Format == "webm"
	if !matchesRegistration {
		if chunks[len(chunks)-1].ClientMediaMs > 0 {
			if err := a.Store.SetAssetDuration(ctx, p.SessionID, "source", chunks[len(chunks)-1].ClientMediaMs+1000); err != nil {
				return err
			}
		}
		if err := a.Store.DeleteAssets(ctx, p.SessionID, "source"); err != nil {
			return err
		}
		if err := a.Store.InsertAsset(ctx, store.MediaAsset{
			SessionID: p.SessionID, Kind: "source", RelPath: outRel, Bytes: bytes, SHA256: sum, Format: "webm",
		}); err != nil {
			return err
		}
	}
	a.Log.Info("source finalized", "session", p.SessionID, "bytes", bytes, "ms", store.NowMs()-started)
	if _, err := a.Store.EnqueueJob(ctx, "probe_source", "probe:"+p.SessionID, sessionPayload{p.SessionID}); err != nil {
		return err
	}
	a.Bus.Publish("session", map[string]any{"sessionId": p.SessionID, "stage": "source_written"})
	return nil
}

// handleConcatFinalizeError keeps the session finalizing and returns a
// retryable error when the source was already published but a durability step
// failed. Retry can verify/reuse the exact source without marking success first.
// Errors before publication remain visible permanent session failures.
func (a *App) handleConcatFinalizeError(ctx context.Context, sessionID string, err error) error {
	if errors.Is(err, media.ErrSourcePublished) {
		return err
	}
	if failErr := a.Store.FailSession(ctx, sessionID, "finalize failed: "+err.Error()); failErr != nil {
		return errors.Join(err, failErr)
	}
	return jobs.Permanent(err)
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
	volumeRoot, err := os.OpenRoot(root)
	if err != nil {
		return err
	}
	abs, verifyErr := media.VerifyRootFile(volumeRoot, asset.RelPath, asset.Bytes, asset.SHA256)
	closeErr := volumeRoot.Close()
	if verifyErr != nil {
		reason := "source verification failed: " + verifyErr.Error()
		_ = a.Store.FailSession(ctx, p.SessionID, reason)
		return jobs.Permanent(errors.New(reason))
	}
	if closeErr != nil {
		reason := "source verification failed: " + closeErr.Error()
		_ = a.Store.FailSession(ctx, p.SessionID, reason)
		return jobs.Permanent(errors.New(reason))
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
	captureMs, cerr := a.Store.MaxChunkMediaMs(ctx, p.SessionID)
	if cerr != nil {
		reason := "capture verification failed: " + cerr.Error()
		_ = a.Store.FailSession(ctx, p.SessionID, reason)
		a.Bus.Publish("session", map[string]any{"sessionId": p.SessionID, "stage": "capture_verification_failed"})
		return jobs.Permanent(errors.New(reason))
	}
	if captureMs <= 0 {
		reason := fmt.Sprintf("capture verification failed: recording clock is missing or non-positive (%d ms)", captureMs)
		_ = a.Store.FailSession(ctx, p.SessionID, reason)
		a.Bus.Publish("session", map[string]any{"sessionId": p.SessionID, "stage": "capture_verification_failed"})
		return jobs.Permanent(errors.New(reason))
	}
	if captureMs-dur > 2000 {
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
		// A proposal pass with nothing pending may still need to reconcile
		// automatic coverage (for example after boundary edits).
		cov, cerr := a.Store.ReconcileNegativeCoverage(ctx, p.SessionID, store.NegativeCoverageOptions{})
		if cerr != nil && !errors.Is(cerr, store.ErrNotFound) {
			return cerr
		}
		if cerr == nil && cov.Created > 0 {
			a.Bus.Publish("samples", map[string]any{"sessionId": p.SessionID, "negatives": cov.Created})
		}
		return nil
	}
	anchorWindows, err := a.Store.AnchorWindows(ctx, p.SessionID)
	if err != nil {
		return err
	}
	anchors := []boundary.Anchor{}
	anchorSample := []string{}
	for _, s := range pending {
		if s.LabelOrdinal <= 0 || s.AnchorEventID == "" {
			continue
		}
		// Bind each proposal to the sample's persisted anchor event. Duplicate
		// same-key next/repeat events do not create new rows (ON CONFLICT DO
		// NOTHING keeps the first anchor_event_id), so matching by label and
		// repetition could propose a different interval than the row's verified
		// window. Anchorless or non-positive anchors stay pending.
		window, ok := anchorWindows[s.AnchorEventID]
		if !ok {
			continue
		}
		anchors = append(anchors, boundary.Anchor{TMs: window.End, StartMs: window.Start})
		anchorSample = append(anchorSample, s.ID)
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
	skippedProposals := 0
	for i, prop := range proposals {
		if i >= len(anchorSample) {
			break
		}
		if err := a.Store.ApplyProposal(ctx, anchorSample[i], prop.StartMs, prop.EndMs, anchors[i].StartMs, anchors[i].TMs, prop.Confidence, prop.UncertaintyMs, "", boundary.AlgorithmVer); err != nil {
			if errors.Is(err, store.ErrProposalSkipped) {
				skippedProposals++
				continue
			}
			return err
		}
		// Editing and proposal must not initiate FFmpeg. Clips are generated by
		// the explicit Process operation; review previews the source recording.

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
	negativeCount := len(negs)
	// Coverage is timeline-based and also runs for sessions without features.
	cov, cerr := a.Store.ReconcileNegativeCoverage(ctx, p.SessionID, store.NegativeCoverageOptions{})
	if cerr != nil && !errors.Is(cerr, store.ErrNotFound) {
		return cerr
	}
	if cerr == nil {
		negativeCount += cov.Created
	}
	a.Bus.Publish("samples", map[string]any{"sessionId": p.SessionID, "proposed": len(proposals) - skippedProposals, "skipped": skippedProposals, "negatives": negativeCount})
	return nil
}

func (a *App) extractFeatures(ctx context.Context, j store.Job) (result error) {
	p, err := decodePayload[sessionPayload](j)
	if err != nil {
		return err
	}
	defer func() {
		if result != nil && ctx.Err() == nil {
			_, err := a.Store.ReconcileNegativeCoverage(ctx, p.SessionID, store.NegativeCoverageOptions{})
			if err != nil && !errors.Is(err, store.ErrNotFound) {
				result = errors.Join(result, err)
			}
		}
	}()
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
		Version  int    `json:"version"`
		StartMs  int64  `json:"startMs"`
		EndMs    int64  `json:"endMs"`
	}](j)
	if err != nil {
		return err
	}
	s, err := a.Store.GetSample(ctx, p.SampleID)
	if err != nil {
		return jobs.Permanent(err)
	}
	// Snapshot eligibility: the annotation must still be the requested approved
	// version. Stale jobs are rejected and never publish assets.
	if p.Version != 0 && s.Version != p.Version {
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "outdated")
		return jobs.Permanent(fmt.Errorf("stale processing job: annotation v%d, job v%d", s.Version, p.Version))
	}
	if s.State != "reviewed" && s.State != "exported" {
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "outdated")
		return jobs.Permanent(errors.New("sample is not approved"))
	}
	if s.StartMs == nil || s.EndMs == nil {
		return jobs.Permanent(errors.New("sample has no boundary"))
	}
	src, err := a.Store.Asset(ctx, s.SessionID, "source", "")
	if err != nil {
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "failed")
		return jobs.Permanent(errors.New("source asset missing"))
	}
	root, _ := a.Store.SessionVolumeRoot(ctx, s.SessionID)
	srcAbs, _ := a.abs(root, src.RelPath)
	allocation, err := a.Store.AllocateClipName(ctx, p.SampleID)
	if err != nil {
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "failed")
		return err
	}
	outRel := store.ClipAssetRelPath(s.SessionID, s.ID, s.Version, allocation)
	outAbs, _ := a.abs(root, outRel)
	want := *s.EndMs - *s.StartMs
	if p.StartMs != 0 || p.EndMs != 0 {
		if p.StartMs != *s.StartMs || p.EndMs != *s.EndMs {
			return jobs.Permanent(errors.New("annotation interval changed since processing was queued"))
		}
	}
	if err := a.Tools.Cut(ctx, srcAbs, outAbs, *s.StartMs, *s.EndMs); err != nil {
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "failed")
		return err
	}
	info, statErr := os.Stat(outAbs)
	if statErr != nil || info.Size() == 0 {
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "failed")
		return jobs.Permanent(errors.New("clip output missing or empty"))
	}
	dur, probeErr := a.Tools.ProbeDurationMs(ctx, outAbs)
	if probeErr != nil {
		_ = os.Remove(outAbs)
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "failed")
		return jobs.Permanent(fmt.Errorf("clip is not decodable: %w", probeErr))
	}
	// Frame-aware tolerance: ~2 frames at 30 fps, floor 120 ms.
	if dur < want-120 || dur > want+120 {
		_ = os.Remove(outAbs)
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "failed")
		return jobs.Permanent(fmt.Errorf("clip duration %dms does not match interval %dms", dur, want))
	}
	// Re-check eligibility after rendering: an edit during processing must not
	// publish this asset as current.
	latest, lerr := a.Store.GetSample(ctx, p.SampleID)
	if lerr != nil || latest.Version != p.Version || (latest.State != "reviewed" && latest.State != "exported") {
		_ = os.Remove(outAbs)
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "outdated")
		return jobs.Permanent(errors.New("annotation changed during processing"))
	}
	sum, hashErr := fileSHA256(outAbs)
	if hashErr != nil {
		return hashErr
	}
	// Keep earlier clip registrations and physical files for legacy/history
	// reads. Current-version selection is by annotation-version metadata.
	version := s.Version
	if err := a.Store.InsertAsset(ctx, store.MediaAsset{
		SessionID: s.SessionID, SampleID: p.SampleID, Kind: "clip", RelPath: outRel,
		Bytes: info.Size(), SHA256: sum, DurationMs: &dur, Format: "mp4",
		SampleVersion: &version, AllocationID: allocation.ID,
	}); err != nil {
		return err
	}
	// Landmarks are derived from the existing full-session features artifact.
	if _, err := a.Store.EnqueueJob(ctx, "extract_sample_landmarks", fmt.Sprintf("landmarks:%s:v%d", p.SampleID, s.Version), map[string]any{
		"sampleId": p.SampleID, "version": s.Version,
	}); err != nil {
		return err
	}
	_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "processing")
	a.Bus.Publish("processing", map[string]any{"sessionId": s.SessionID, "sampleId": p.SampleID})
	return nil
}

func (a *App) extractSampleLandmarks(ctx context.Context, j store.Job) error {
	p, err := decodePayload[struct {
		SampleID string `json:"sampleId"`
		Version  int    `json:"version"`
	}](j)
	if err != nil {
		return err
	}
	s, err := a.Store.GetSample(ctx, p.SampleID)
	if err != nil {
		return jobs.Permanent(err)
	}
	if s.Version != p.Version || (s.State != "reviewed" && s.State != "exported") || s.StartMs == nil || s.EndMs == nil {
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "outdated")
		return jobs.Permanent(errors.New("stale or unapproved landmark job"))
	}
	feat, err := a.Store.Asset(ctx, s.SessionID, "features", "")
	if err != nil {
		// Features are optional: clip remains ready, landmarks unavailable.
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "ready")
		return nil
	}
	root, _ := a.Store.SessionVolumeRoot(ctx, s.SessionID)
	featAbs, _ := a.abs(root, feat.RelPath)
	allocation, aerr := a.Store.AllocateClipName(ctx, p.SampleID)
	if aerr != nil {
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "failed")
		return aerr
	}
	outRel := store.LandmarkAssetRelPath(s.SessionID, s.ID, s.Version, allocation)
	outAbs, _ := a.abs(root, outRel)
	if err := os.MkdirAll(filepath.Dir(outAbs), 0o755); err != nil {
		return err
	}
	n, err := clipLandmarks(featAbs, outAbs, *s.StartMs, *s.EndMs)
	if err != nil {
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "failed")
		return jobs.Permanent(err)
	}
	latest, lerr := a.Store.GetSample(ctx, p.SampleID)
	if lerr != nil || latest.Version != p.Version {
		_ = os.Remove(outAbs)
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "outdated")
		return jobs.Permanent(errors.New("annotation changed during landmark processing"))
	}
	sum, hashErr := fileSHA256(outAbs)
	if hashErr != nil {
		_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "failed")
		return hashErr
	}
	info, _ := os.Stat(outAbs)
	var size int64
	if info != nil {
		size = info.Size()
	}
	// Retain earlier landmark registrations and physical files for version
	// history; current-version selection uses media_assets.sample_version.
	version := p.Version
	if err := a.Store.InsertAsset(ctx, store.MediaAsset{
		SessionID: s.SessionID, SampleID: p.SampleID, Kind: "landmarks", RelPath: outRel,
		Bytes: size, SHA256: sum, Format: "jsonl", Model: feat.Model, ModelVersion: feat.ModelVersion,
		SampleVersion: &version, AllocationID: allocation.ID,
	}); err != nil {
		return err
	}
	_ = n
	_ = a.Store.SetProcessingStateForVersion(ctx, p.SampleID, p.Version, "ready")
	a.Bus.Publish("processing", map[string]any{"sessionId": s.SessionID, "sampleId": p.SampleID})
	return nil
}

// clipLandmarks slices the full-session features into the approved interval,
// rebasing tMs to clip-relative time and keeping every landmark group intact.
func clipLandmarks(src, out string, startMs, endMs int64) (int, error) {
	in, err := os.Open(src)
	if err != nil {
		return 0, err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(out), 0o755); err != nil {
		return 0, err
	}
	tmp := out + ".part"
	f, err := os.Create(tmp)
	if err != nil {
		return 0, err
	}
	sc := bufio.NewScanner(in)
	sc.Buffer(make([]byte, 64*1024), 16<<20)
	w := bufio.NewWriterSize(f, 1<<20)
	count := 0
	for sc.Scan() {
		line := sc.Bytes()
		if len(line) < 2 || line[0] != '{' {
			continue
		}
		var probe struct {
			TMs int64 `json:"tMs"`
		}
		if err := json.Unmarshal(line, &probe); err != nil {
			continue
		}
		if probe.TMs < startMs || probe.TMs >= endMs {
			continue
		}
		var obj map[string]any
		if err := json.Unmarshal(line, &obj); err != nil {
			continue
		}
		obj["tMs"] = probe.TMs - startMs
		obj["sourceTMs"] = probe.TMs
		obj["clipStartMs"] = startMs
		b, err := json.Marshal(obj)
		if err != nil {
			continue
		}
		if _, err := w.Write(append(b, '\n')); err != nil {
			f.Close()
			os.Remove(tmp)
			return 0, err
		}
		count++
	}
	if err := sc.Err(); err != nil {
		f.Close()
		os.Remove(tmp)
		return 0, err
	}
	if err := w.Flush(); err != nil {
		f.Close()
		os.Remove(tmp)
		return 0, err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		os.Remove(tmp)
		return 0, err
	}
	f.Close()
	if err := os.Rename(tmp, out); err != nil {
		os.Remove(tmp)
		return 0, err
	}
	return count, nil
}

func (a *App) buildExport(ctx context.Context, j store.Job) (result error) {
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
	defer func() {
		if result != nil && ctx.Err() == nil {
			if err := a.Store.UpdateExport(ctx, exp.ID, "failed", "", 0, 0, "", result.Error()); err != nil {
				result = errors.Join(result, err)
			} else {
				result = jobs.Permanent(result)
			}
		}
	}()
	root, err := a.Store.VolumeRoot(ctx, exp.VolumeID)
	if err != nil {
		return jobs.Permanent(err)
	}
	format := exp.Filters.Format
	if format == "" {
		format = "videos"
	}
	if format != "videos" && format != "landmarks" && format != "both" {
		return jobs.Permanent(fmt.Errorf("unknown export format %q", format))
	}
	slug := slugify(exp.Name)
	if raw, ok := strings.CutPrefix(exp.ID, "exp_"); !ok || len(raw) != 24 || strings.Trim(raw, "0123456789abcdef") != "" {
		return fmt.Errorf("invalid registered export ID")
	}
	dirRel := filepath.Join("exports", slug+"-"+exp.ID)
	stageRel := filepath.Join("exports", ".pending-"+exp.ID)
	volume, err := os.OpenRoot(root)
	if err != nil {
		return err
	}
	defer volume.Close()
	if _, err := volume.Lstat(dirRel); err == nil {
		return errors.New("export destination already exists; retained for inspection")
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := volume.RemoveAll(stageRel); err != nil {
		return err
	}
	if err := volume.MkdirAll(stageRel, 0o700); err != nil {
		return err
	}
	defer volume.RemoveAll(stageRel)
	if err := a.Store.ResetExportItems(ctx, exp.ID); err != nil {
		return err
	}
	dirAbs, err := a.abs(root, stageRel)
	if err != nil {
		return jobs.Permanent(err)
	}
	if err := os.MkdirAll(filepath.Join(dirAbs, "clips"), 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(dirAbs, "landmarks"), 0o755); err != nil {
		return err
	}
	filters := exp.Filters
	if format == "videos" || format == "both" {
		filters.IncludeStates = []string{"reviewed"}
	} else {
		filters.IncludeStates = []string{"reviewed"}
	}
	rows, excluded, err := a.Store.ExportCandidates(ctx, filters)
	if err != nil {
		return err
	}
	// Set/version IDs are collection routing/filter metadata, not dataset
	// identity: never persist them into filenames or the published manifest.
	manifestFilters := exp.Filters
	manifestFilters.VocabularySetIDs = nil
	manifest := store.Manifest{DatasetID: exp.ID, FormatVersion: "manifest-v3", CreatedAtMs: store.NowMs(), Filters: manifestFilters, Clips: []store.ManifestClip{}}
	for _, ex := range excluded {
		manifest.Excluded = append(manifest.Excluded, struct {
			SampleID string `json:"sampleId"`
			Reason   string `json:"reason"`
		}{SampleID: ex.SampleID, Reason: ex.Reason})
	}
	exported := 0
	guard := newExportRowsGuard()
	for _, row := range rows {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := guard.claimSample(row.ID); err != nil {
			return err
		}
		if row.LabelOrdinal == 0 && !exp.Filters.IncludeNegatives {
			manifest.Excluded = append(manifest.Excluded, struct {
				SampleID string `json:"sampleId"`
				Reason   string `json:"reason"`
			}{SampleID: row.ID, Reason: "negative sample excluded by configuration"})
			continue
		}
		if row.StartMs == nil || row.EndMs == nil {
			continue
		}
		// Processing must be explicit and current: never render during export.
		if row.State != "reviewed" {
			manifest.Excluded = append(manifest.Excluded, struct {
				SampleID string `json:"sampleId"`
				Reason   string `json:"reason"`
			}{SampleID: row.ID, Reason: "not approved"})
			continue
		}
		trainingLabel := row.EffectiveSignID
		if row.LabelOrdinal == 0 {
			trainingLabel = row.NegativeClass
			if exp.Filters.GroupNegativesAsUnknown {
				trainingLabel = "UNKNOWN"
			}
		}
		allocation, aerr := a.Store.AllocateClipName(ctx, row.ID)
		if aerr != nil {
			return fmt.Errorf("allocate clip name for %s: %w", row.ID, aerr)
		}
		nameBase := allocation.Token
		if nameBase == "" || nameBase != filepath.Base(nameBase) || strings.ContainsAny(nameBase, `/\`) {
			return fmt.Errorf("allocated clip name for %s is not a safe basename", row.ID)
		}
		inputRoot, err := a.Store.SessionVolumeRoot(ctx, row.SessionID)
		if err != nil {
			return fmt.Errorf("resolve source volume for %s: %w", row.ID, err)
		}
		clipSHA, landSHA := "", ""
		clipRel := ""
		landRel := ""
		landFrames := 0
		clipPathOut := filepath.Join(dirAbs, "clips", nameBase+".mp4")
		// Reuse the current-version processed clip; never re-render silently.
		if format == "videos" || format == "both" {
			clipRel = filepath.ToSlash(filepath.Join("clips", nameBase+".mp4"))
			// The allocated basename must be unique within each export destination,
			// including against a duplicate row for the same sample.
			if err := guard.claimClipDestination(clipRel, row.ID); err != nil {
				return err
			}
			clipAsset, aerr := a.Store.CurrentSampleAsset(ctx, row.SessionID, row.ID, "clip", row.Version)
			if aerr != nil {
				manifest.Excluded = append(manifest.Excluded, struct {
					SampleID string `json:"sampleId"`
					Reason   string `json:"reason"`
				}{SampleID: row.ID, Reason: "processed clip missing or outdated"})
				continue
			}
			if clipAsset.DurationMs == nil || *clipAsset.DurationMs <= 0 {
				return fmt.Errorf("clip %s has no validated duration", row.ID)
			}
			if cerr := copyRegisteredAsset(inputRoot, clipAsset, clipPathOut); cerr != nil {
				return fmt.Errorf("copy clip %s: %w", row.ID, cerr)
			}
			clipSHA = clipAsset.SHA256
		}
		if format == "landmarks" || format == "both" {
			landRel = filepath.ToSlash(filepath.Join("landmarks", nameBase+".jsonl"))
			if err := guard.claimLandmarkDestination(landRel, row.ID); err != nil {
				return err
			}
			landAsset, aerr := a.Store.CurrentSampleAsset(ctx, row.SessionID, row.ID, "landmarks", row.Version)
			if aerr != nil {
				if format == "both" {
					manifest.Excluded = append(manifest.Excluded, struct {
						SampleID string `json:"sampleId"`
						Reason   string `json:"reason"`
					}{SampleID: row.ID, Reason: "landmarks missing or outdated"})
					_ = os.Remove(clipPathOut)
					continue
				}
				manifest.Excluded = append(manifest.Excluded, struct {
					SampleID string `json:"sampleId"`
					Reason   string `json:"reason"`
				}{SampleID: row.ID, Reason: "landmarks unavailable (no feature artifact)"})
				continue
			}
			landPathOut := filepath.Join(dirAbs, "landmarks", nameBase+".jsonl")
			if cerr := copyRegisteredAsset(inputRoot, landAsset, landPathOut); cerr != nil {
				return fmt.Errorf("copy landmarks %s: %w", row.ID, cerr)
			}
			landSHA = landAsset.SHA256
			landFrames, _ = countLines(landPathOut)
			if landFrames == 0 {
				manifest.Excluded = append(manifest.Excluded, struct {
					SampleID string `json:"sampleId"`
					Reason   string `json:"reason"`
				}{SampleID: row.ID, Reason: "empty landmark interval"})
				_ = os.Remove(landPathOut)
				_ = os.Remove(clipPathOut)
				continue
			}
			landRel = filepath.ToSlash(filepath.Join("landmarks", nameBase+".jsonl"))
		}
		// Keep sha256 meaningful for landmarks-only exports (legacy field) while
		// recording the independent landmark hash for every manifest version.
		sum := clipSHA
		if sum == "" {
			sum = landSHA
		}
		manifest.Clips = append(manifest.Clips, store.ManifestClip{
			SampleID: row.ID, ParticipantCode: row.ParticipantCode,
			ExpectedSignID:   row.SignID,
			EffectiveSignID:  row.EffectiveSignID,
			EffectiveLabelNe: row.EffectiveLabelNe,
			EffectiveLabelEn: row.EffectiveLabelEn,
			SignID:           trainingLabel, LabelNe: row.EffectiveLabelNe, LabelEn: row.EffectiveLabelEn,
			TrainingLabel:   trainingLabel,
			RepetitionIndex: row.RepetitionIndex, NegativeClass: row.NegativeClass,
			StartMs: *row.StartMs, EndMs: *row.EndMs, RelPath: clipRel, SHA256: sum,
			AnnotationVersion: row.Version, LandmarkPath: landRel, LandmarkFrames: landFrames,
			LandmarkSHA256:  landSHA,
			ProcessingState: row.ProcessingState,
		})
		if err := a.Store.InsertExportItem(ctx, exp.ID, row.ID, pick(clipRel, landRel, ""), sum); err != nil {
			return err
		}
		exported++
	}
	manifestSHA, err := writeManifests(dirAbs, manifest)
	if err != nil {
		return err
	}
	if err := a.Store.PublishExport(ctx, exp.ID, filepath.ToSlash(dirRel), manifestSHA, manifest, func() error {
		return volume.Rename(stageRel, dirRel)
	}); err != nil {
		return err
	}
	a.Bus.Publish("export", map[string]any{"exportId": exp.ID, "samples": exported})
	return nil
}

// exportRowsGuard tracks logical samples and destination paths claimed while
// assembling an export. Any repeated sample row or repeated destination is a
// hard integrity failure, including a duplicate row for the same sample ID.
type exportRowsGuard struct {
	samples       map[string]bool
	clipDests     map[string]string
	landmarkDests map[string]string
}

func newExportRowsGuard() *exportRowsGuard {
	return &exportRowsGuard{
		samples:       map[string]bool{},
		clipDests:     map[string]string{},
		landmarkDests: map[string]string{},
	}
}

func (g *exportRowsGuard) claimSample(sampleID string) error {
	if sampleID == "" {
		return errors.New("export candidate has empty sample id")
	}
	if g.samples[sampleID] {
		return fmt.Errorf("duplicate sample %s in export candidates", sampleID)
	}
	g.samples[sampleID] = true
	return nil
}

func (g *exportRowsGuard) claimClipDestination(rel, sampleID string) error {
	return g.claimDestination(g.clipDests, "clip", rel, sampleID)
}

func (g *exportRowsGuard) claimLandmarkDestination(rel, sampleID string) error {
	return g.claimDestination(g.landmarkDests, "landmark", rel, sampleID)
}

func (g *exportRowsGuard) claimDestination(dests map[string]string, kind, rel, sampleID string) error {
	if prev, ok := dests[rel]; ok {
		return fmt.Errorf("export %s destination %q collides between %s and %s", kind, rel, prev, sampleID)
	}
	dests[rel] = sampleID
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
	_ = w.Write([]string{"sample_id", "participant_code", "sign_id", "label_ne", "label_en", "repetition", "negative_class", "start_ms", "end_ms", "relpath", "sha256", "landmark_relpath", "landmark_sha256"})
	for _, c := range m.Clips {
		_ = w.Write([]string{c.SampleID, c.ParticipantCode, c.SignID, c.LabelNe, c.LabelEn, fmt.Sprint(c.RepetitionIndex), c.NegativeClass, fmt.Sprint(c.StartMs), fmt.Sprint(c.EndMs), c.RelPath, c.SHA256, c.LandmarkPath, c.LandmarkSHA256})
	}
	w.Flush()
	csvFile.Sync()
	csvFile.Close()

	f := excelize.NewFile()
	defer f.Close()
	sheet := "clips"
	f.SetSheetName("Sheet1", sheet)
	headers := []string{"sample_id", "participant_code", "sign_id", "label_ne", "label_en", "repetition", "negative_class", "start_ms", "end_ms", "relpath", "sha256", "landmark_relpath", "landmark_sha256"}
	for i, h := range headers {
		cell, _ := excelize.CoordinatesToCellName(i+1, 1)
		f.SetCellValue(sheet, cell, h)
	}
	for r, c := range m.Clips {
		vals := []any{c.SampleID, c.ParticipantCode, c.SignID, c.LabelNe, c.LabelEn, c.RepetitionIndex, c.NegativeClass, c.StartMs, c.EndMs, c.RelPath, c.SHA256, c.LandmarkPath, c.LandmarkSHA256}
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
		if c.RelPath != "" && c.SHA256 != "" {
			checks.WriteString(c.SHA256 + "  " + filepath.ToSlash(c.RelPath) + "\n")
		}
		if c.LandmarkPath != "" && c.LandmarkSHA256 != "" {
			checks.WriteString(c.LandmarkSHA256 + "  " + filepath.ToSlash(c.LandmarkPath) + "\n")
		}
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

func pick(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func copyRegisteredAsset(root string, asset store.MediaAsset, dst string) error {
	digest, err := hex.DecodeString(asset.SHA256)
	if err != nil || len(digest) != sha256.Size || asset.Bytes <= 0 {
		return errors.New("registered asset size or checksum is missing")
	}
	volume, err := os.OpenRoot(root)
	if err != nil {
		return err
	}
	defer volume.Close()
	in, err := volume.Open(filepath.FromSlash(asset.RelPath))
	if err != nil {
		return err
	}
	defer in.Close()
	info, err := in.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() != asset.Bytes {
		return errors.New("asset size differs from registration")
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	tmp := dst + ".part"
	out, err := os.Create(tmp)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(out, hash), io.LimitReader(in, asset.Bytes+1))
	if err != nil {
		out.Close()
		return err
	}
	if n != asset.Bytes || hex.EncodeToString(hash.Sum(nil)) != asset.SHA256 {
		out.Close()
		return errors.New("asset checksum differs from registration")
	}
	if err := out.Sync(); err != nil {
		out.Close()
		os.Remove(tmp)
		return err
	}
	if err := out.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, dst)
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

func orDefault(v, d string) string {
	if v != "" {
		return v
	}
	return d
}

var _ = ids.New
