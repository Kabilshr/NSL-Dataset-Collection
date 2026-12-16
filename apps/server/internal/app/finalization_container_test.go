package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"nslcollector/internal/events"
	"nslcollector/internal/jobs"
	"nslcollector/internal/media"
	"nslcollector/internal/store"
)

func syntheticWebMHeader(docType string) []byte {
	body := []byte{
		0x42, 0x86, 0x81, 0x01, // EBMLVersion = 1
		0x42, 0xf7, 0x81, 0x01, // EBMLReadVersion = 1
		0x42, 0xf2, 0x81, 0x04, // EBMLMaxIDLength = 4
		0x42, 0xf3, 0x81, 0x08, // EBMLMaxSizeLength = 8
	}
	body = append(body, 0x42, 0x82, byte(0x80|len(docType)))
	body = append(body, []byte(docType)...)
	body = append(body,
		0x42, 0x87, 0x81, 0x04, // DocTypeVersion = 4
		0x42, 0x85, 0x81, 0x02, // DocTypeReadVersion = 2
	)
	header := []byte{0x1a, 0x45, 0xdf, 0xa3, byte(0x80 | len(body))}
	return append(header, body...)
}

func syntheticFFmpegWebM(t *testing.T) []byte {
	t.Helper()
	tools := media.Locate("", "")
	if !tools.Available() {
		t.Skip("ffmpeg/ffprobe not available")
	}
	video := filepath.Join(t.TempDir(), "synthetic.webm")
	run := exec.Command(tools.FFmpeg, "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "color=c=blue:size=64x64:rate=10",
		"-t", "0.5", "-c:v", "libvpx-vp9", "-b:v", "80k", "-an", video)
	if out, err := run.CombinedOutput(); err != nil {
		t.Skipf("no usable webm encoder: %v %s", err, out)
	}
	doc, err := os.ReadFile(video)
	if err != nil {
		t.Fatal(err)
	}
	return doc
}

func newFinalizationApp(t *testing.T) (context.Context, *App, *store.Store, store.SessionDetail, string) {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	vol, err := st.EnsureDefaultVolume(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.CreateParticipant(ctx, "NSL01", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateConsent(ctx, p.ID, store.ConsentInput{
		Version: "v1", ScopeTraining: true, ScopeRetention: true,
	}); err != nil {
		t.Fatal(err)
	}
	imp, err := st.SaveVocabularyImport(ctx, "v.csv", "s", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क"},
	})
	if err != nil {
		t.Fatal(err)
	}
	sess, _, err := st.CreateSession(ctx, store.SessionCreateInput{
		ParticipantID: p.ID, VocabularyImportID: imp.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.StartSession(ctx, sess.ID); err != nil {
		t.Fatal(err)
	}
	a := &App{
		Store: st, Tools: media.Locate("", ""), DataDir: dir, Bus: events.NewBus(),
		Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	return ctx, a, st, sess, vol.RootPath
}

func addFinalizationChunk(t *testing.T, ctx context.Context, st *store.Store, sess store.SessionDetail, root string, seq int, body []byte) {
	t.Helper()
	rel := fmt.Sprintf("sessions/%s/chunks/%06d.webm", sess.ID, seq)
	writeFile(t, filepath.Join(root, filepath.FromSlash(rel)), body)
	sum := sha256.Sum256(body)
	if err := st.InsertChunk(ctx, store.Chunk{
		Seq: seq, RelPath: rel, Bytes: int64(len(body)), SHA256: hex.EncodeToString(sum[:]),
		ClientMediaMs: int64(seq * 1000), ClientWallMs: int64(seq * 1000), ServerReceivedMs: int64(seq * 1000),
	}, sess.ID); err != nil {
		t.Fatal(err)
	}
}

func finishForConcatFinalize(t *testing.T, ctx context.Context, st *store.Store, id string) {
	t.Helper()
	if _, err := st.FinishSession(ctx, id); err != nil {
		t.Fatal(err)
	}
}

// A raw concatenation containing a second complete EBML/WebM header is an
// independent recorder document. Finalization must fail visibly, leave the
// chunks/source path untouched, and not register a source asset or probe job.
func TestConcatFinalizeRejectsRestartedWebMContainers(t *testing.T) {
	ctx, a, st, sess, root := newFinalizationApp(t)
	first := append(syntheticWebMHeader("webm"), []byte("first-document-payload")...)
	second := append(syntheticWebMHeader("webm"), []byte("second-document-payload")...)
	addFinalizationChunk(t, ctx, st, sess, root, 1, first)
	addFinalizationChunk(t, ctx, st, sess, root, 2, second[:10])
	addFinalizationChunk(t, ctx, st, sess, root, 3, second[10:])
	finishForConcatFinalize(t, ctx, st, sess.ID)

	err := a.concatFinalize(ctx, store.Job{
		ID: "job_restarted", Kind: "concat_finalize",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	})
	if err == nil {
		t.Fatal("finalization accepted two independent WebM documents")
	}
	if !strings.Contains(err.Error(), "multiple WebM documents") {
		t.Fatalf("unexpected finalization error: %v", err)
	}
	got, getErr := st.GetSession(ctx, sess.ID)
	if getErr != nil {
		t.Fatal(getErr)
	}
	if got.State != "failed" || !strings.Contains(got.FailureReason, "finalize failed:") ||
		!strings.Contains(got.FailureReason, "multiple WebM documents") {
		t.Fatalf("session = %+v, want visible finalize failure", got)
	}
	if _, err := st.Asset(ctx, sess.ID, "source", ""); err == nil {
		t.Fatal("failed multi-container finalization registered a source asset")
	}
	source := filepath.Join(root, "sessions", sess.ID, "source", "source.webm")
	for _, path := range []string{source, source + ".part"} {
		if _, statErr := os.Stat(path); !os.IsNotExist(statErr) {
			t.Fatalf("failed finalization left %s: %v", path, statErr)
		}
	}
	jobs, jobErr := st.ListJobs(ctx, "", 50)
	if jobErr != nil {
		t.Fatal(jobErr)
	}
	for _, job := range jobs {
		if job.Kind == "probe_source" && job.UniqueKey == "probe:"+sess.ID {
			t.Fatalf("failed multi-container finalization enqueued probe job: %+v", job)
		}
	}
	chunks, chunkErr := st.ListChunks(ctx, sess.ID)
	if chunkErr != nil {
		t.Fatal(chunkErr)
	}
	if len(chunks) != 3 {
		t.Fatalf("chunk rows after failed finalization = %d, want 3", len(chunks))
	}
}

// Crash window: the previous finalization published source.webm and stopped
// before inserting its media_assets row. Retrying the same concat job must
// verify and reuse those exact bytes without replacing the file.
func TestConcatFinalizeReusesExactExistingSourceAfterCrashWindow(t *testing.T) {
	ctx, a, st, sess, root := newFinalizationApp(t)
	doc := append(syntheticWebMHeader("webm"), []byte("single-document-crash-recovery-payload")...)
	addFinalizationChunk(t, ctx, st, sess, root, 1, doc[:5])
	addFinalizationChunk(t, ctx, st, sess, root, 2, doc[5:13])
	addFinalizationChunk(t, ctx, st, sess, root, 3, doc[13:])
	finishForConcatFinalize(t, ctx, st, sess.ID)

	source := filepath.Join(root, "sessions", sess.ID, "source", "source.webm")
	writeFile(t, source, doc)
	oldTime := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(source, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(source)
	if err != nil {
		t.Fatal(err)
	}

	err = a.concatFinalize(ctx, store.Job{
		ID: "job_crash_retry", Kind: "concat_finalize",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	})
	if err != nil {
		t.Fatalf("crash-window retry failed: %v", err)
	}
	after, err := os.Stat(source)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(before, after) {
		t.Fatal("verified crash-window source was replaced instead of reused")
	}
	if !after.ModTime().Equal(before.ModTime()) {
		t.Fatalf("verified crash-window source was mutated: mtime %v -> %v", before.ModTime(), after.ModTime())
	}
	got, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, doc) {
		t.Fatal("verified crash-window source bytes changed")
	}
	if _, statErr := os.Stat(source + ".part"); !os.IsNotExist(statErr) {
		t.Fatalf("temporary source file left behind: %v", statErr)
	}
	asset, err := st.Asset(ctx, sess.ID, "source", "")
	if err != nil {
		t.Fatal(err)
	}
	wantSum := sha256.Sum256(doc)
	if asset.RelPath != "sessions/"+sess.ID+"/source/source.webm" ||
		asset.Bytes != int64(len(doc)) || asset.SHA256 != hex.EncodeToString(wantSum[:]) ||
		asset.Format != "webm" {
		t.Fatalf("recovered source asset = %+v, want bytes=%d sha=%s", asset, len(doc), hex.EncodeToString(wantSum[:]))
	}
	gotSession, err := st.GetSession(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotSession.State != "finalizing" {
		t.Fatalf("state after crash-window reuse = %s, want finalizing", gotSession.State)
	}
	jobs, err := st.ListJobs(ctx, "", 50)
	if err != nil {
		t.Fatal(err)
	}
	var probeQueued bool
	for _, job := range jobs {
		if job.Kind == "probe_source" && job.UniqueKey == "probe:"+sess.ID && job.State == "queued" {
			probeQueued = true
		}
	}
	if !probeQueued {
		t.Fatalf("probe_source not queued after crash-window reuse: %+v", jobs)
	}
}

// Retrying finalization when the source asset row already matches the verified
// source bytes must preserve that registration instead of deleting/recreating it.
func TestConcatFinalizePreservesMatchingSourceRegistrationOnRetry(t *testing.T) {
	ctx, a, st, sess, root := newFinalizationApp(t)
	doc := append(syntheticWebMHeader("webm"), []byte("registered-source-payload")...)
	addFinalizationChunk(t, ctx, st, sess, root, 1, doc)
	finishForConcatFinalize(t, ctx, st, sess.ID)

	sourceRel := "sessions/" + sess.ID + "/source/source.webm"
	writeFile(t, filepath.Join(root, filepath.FromSlash(sourceRel)), doc)
	sum := sha256.Sum256(doc)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: sourceRel,
		Bytes: int64(len(doc)), SHA256: hex.EncodeToString(sum[:]), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.SetAssetDuration(ctx, sess.ID, "source", 1234); err != nil {
		t.Fatal(err)
	}
	before, err := st.Asset(ctx, sess.ID, "source", "")
	if err != nil {
		t.Fatal(err)
	}
	if before.DurationMs == nil || *before.DurationMs != 1234 {
		t.Fatalf("fixture source asset missing duration: %+v", before)
	}

	err = a.concatFinalize(ctx, store.Job{
		ID: "job_retry_matching_registration", Kind: "concat_finalize",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	})
	if err != nil {
		t.Fatalf("retry with matching source registration failed: %v", err)
	}
	after, err := st.Asset(ctx, sess.ID, "source", "")
	if err != nil {
		t.Fatal(err)
	}
	if after.ID != before.ID || after.DurationMs == nil || *after.DurationMs != 1234 ||
		after.Bytes != before.Bytes || after.SHA256 != before.SHA256 || after.RelPath != before.RelPath {
		t.Fatalf("matching source registration churned: before=%+v after=%+v", before, after)
	}
	var count int
	if err := st.DB().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM media_assets WHERE session_id=? AND kind='source'`, sess.ID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("source asset rows after retry = %d, want 1", count)
	}
}

// A source parent directory symlink must not let finalization write outside the
// trusted volume root.
func TestConcatFinalizeRejectsSourceDirectorySymlinkEscape(t *testing.T) {
	ctx, a, st, sess, root := newFinalizationApp(t)
	doc := append(syntheticWebMHeader("webm"), []byte("single-document-payload")...)
	addFinalizationChunk(t, ctx, st, sess, root, 1, doc)
	finishForConcatFinalize(t, ctx, st, sess.ID)

	outside := t.TempDir()
	sourceDir := filepath.Join(root, "sessions", sess.ID, "source")
	if err := os.Symlink(outside, sourceDir); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	err := a.concatFinalize(ctx, store.Job{
		ID: "job_source_symlink", Kind: "concat_finalize",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	})
	if err == nil {
		t.Fatal("finalization followed a source directory symlink outside the volume")
	}
	entries, readErr := os.ReadDir(outside)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if len(entries) != 0 {
		t.Fatalf("finalization created files outside the volume: %+v", entries)
	}
	if _, assetErr := st.Asset(ctx, sess.ID, "source", ""); assetErr == nil {
		t.Fatal("symlink-escape finalization registered a source asset")
	}
	gotSession, err := st.GetSession(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotSession.State != "failed" {
		t.Fatalf("state after source symlink rejection = %s, want failed", gotSession.State)
	}
}

// If the chunk capture-clock metadata cannot be read, probe must fail closed
// instead of skipping the capture-mismatch guard and completing the session.
func TestProbeSourceFailsClosedWhenCaptureClockMetadataUnavailable(t *testing.T) {
	ctx, a, st, sess, root := newFinalizationApp(t)
	tools := media.Locate("", "")
	if !tools.Available() {
		t.Skip("ffmpeg/ffprobe not available")
	}
	video := filepath.Join(t.TempDir(), "synthetic.webm")
	run := exec.Command(tools.FFmpeg, "-hide_banner", "-loglevel", "error", "-y",
		"-f", "lavfi", "-i", "color=c=blue:size=64x64:rate=10",
		"-t", "0.5", "-c:v", "libvpx-vp9", "-b:v", "80k", "-an", video)
	if out, err := run.CombinedOutput(); err != nil {
		t.Skipf("no usable webm encoder: %v %s", err, out)
	}
	doc, err := os.ReadFile(video)
	if err != nil {
		t.Fatal(err)
	}
	sourceRel := "sessions/" + sess.ID + "/source/source.webm"
	writeFile(t, filepath.Join(root, filepath.FromSlash(sourceRel)), doc)
	sum := sha256.Sum256(doc)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: sourceRel,
		Bytes: int64(len(doc)), SHA256: hex.EncodeToString(sum[:]), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	finishForConcatFinalize(t, ctx, st, sess.ID)
	if _, err := st.DB().ExecContext(ctx, `DROP TABLE chunks`); err != nil {
		t.Fatal(err)
	}
	err = a.probeSource(ctx, store.Job{
		ID: "job_probe_missing_metadata", Kind: "probe_source",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	})
	if err == nil {
		t.Fatal("probe completed despite unavailable capture-clock metadata")
	}
	gotSession, err := st.GetSession(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotSession.State != "failed" || !strings.Contains(gotSession.FailureReason, "capture") {
		t.Fatalf("session = %+v, want visible capture-verification failure", gotSession)
	}
	jobs, jobErr := st.ListJobs(ctx, "", 50)
	if jobErr != nil {
		t.Fatal(jobErr)
	}
	for _, job := range jobs {
		if job.Kind == "propose_boundaries" && job.UniqueKey == "propose:"+sess.ID {
			t.Fatalf("failed capture metadata probe enqueued proposals: %+v", job)
		}
	}
}

func registerProbeFixture(t *testing.T, ctx context.Context, st *store.Store, sess store.SessionDetail, root string, doc []byte) string {
	t.Helper()
	addFinalizationChunk(t, ctx, st, sess, root, 1, doc)
	sourceRel := "sessions/" + sess.ID + "/source/source.webm"
	writeFile(t, filepath.Join(root, filepath.FromSlash(sourceRel)), doc)
	sum := sha256.Sum256(doc)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: sourceRel,
		Bytes: int64(len(doc)), SHA256: hex.EncodeToString(sum[:]), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	return sourceRel
}

func TestProbeSourceRejectsZeroCaptureClock(t *testing.T) {
	ctx, a, st, sess, root := newFinalizationApp(t)
	doc := syntheticFFmpegWebM(t)
	registerProbeFixture(t, ctx, st, sess, root, doc)
	if _, err := st.DB().ExecContext(ctx,
		`UPDATE chunks SET client_media_ms=0 WHERE session_id=?`, sess.ID); err != nil {
		t.Fatal(err)
	}
	finishForConcatFinalize(t, ctx, st, sess.ID)
	err := a.probeSource(ctx, store.Job{
		ID: "job_zero_capture_clock", Kind: "probe_source",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	})
	if err == nil {
		t.Fatal("probe completed with a zero capture clock")
	}
	gotSession, err := st.GetSession(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotSession.State != "failed" || !strings.Contains(gotSession.FailureReason, "capture") {
		t.Fatalf("session = %+v, want visible zero-capture-clock failure", gotSession)
	}
}

func TestProbeSourceRejectsTamperedRegisteredSource(t *testing.T) {
	ctx, a, st, sess, root := newFinalizationApp(t)
	doc := syntheticFFmpegWebM(t)
	sourceRel := registerProbeFixture(t, ctx, st, sess, root, doc)
	tampered := append([]byte(nil), doc...)
	tampered[len(tampered)-1] ^= 0xff
	writeFile(t, filepath.Join(root, filepath.FromSlash(sourceRel)), tampered)
	finishForConcatFinalize(t, ctx, st, sess.ID)
	err := a.probeSource(ctx, store.Job{
		ID: "job_tampered_source", Kind: "probe_source",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	})
	if err == nil {
		t.Fatal("probe accepted a source file whose checksum differs from registration")
	}
	if !strings.Contains(err.Error(), "checksum differs") {
		t.Fatalf("unexpected probe source checksum error: %v", err)
	}
	gotSession, err := st.GetSession(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotSession.State != "failed" || !strings.Contains(gotSession.FailureReason, "checksum differs") {
		t.Fatalf("session = %+v, want visible source checksum failure", gotSession)
	}
}

func TestProbeSourceRejectsSourceSymlinkEscape(t *testing.T) {
	ctx, a, st, sess, root := newFinalizationApp(t)
	doc := syntheticFFmpegWebM(t)
	addFinalizationChunk(t, ctx, st, sess, root, 1, doc)
	outside := filepath.Join(t.TempDir(), "outside-source.webm")
	writeFile(t, outside, doc)
	sourceRel := "sessions/" + sess.ID + "/source/source.webm"
	sourcePath := filepath.Join(root, filepath.FromSlash(sourceRel))
	if err := os.MkdirAll(filepath.Dir(sourcePath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, sourcePath); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	sum := sha256.Sum256(doc)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: sourceRel,
		Bytes: int64(len(doc)), SHA256: hex.EncodeToString(sum[:]), Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	finishForConcatFinalize(t, ctx, st, sess.ID)
	err := a.probeSource(ctx, store.Job{
		ID: "job_source_symlink_probe", Kind: "probe_source",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	})
	if err == nil {
		t.Fatal("probe followed a source symlink outside the volume root")
	}
	gotSession, err := st.GetSession(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotSession.State != "failed" {
		t.Fatalf("state after source symlink probe rejection = %s, want failed", gotSession.State)
	}
}

// Post-publication durability errors must leave the session finalizing and
// retryable instead of marking it failed before registration can complete.
func TestConcatFinalizePublishedSourceFailureIsRetryable(t *testing.T) {
	ctx, a, st, sess, _ := newFinalizationApp(t)
	finishForConcatFinalize(t, ctx, st, sess.ID)

	publishedErr := fmt.Errorf("%w: directory sync failed: synthetic", media.ErrSourcePublished)
	err := a.handleConcatFinalizeError(ctx, sess.ID, publishedErr)
	if err == nil || !errors.Is(err, media.ErrSourcePublished) {
		t.Fatalf("published-source error = %v, want retryable ErrSourcePublished", err)
	}
	var permanent jobs.PermanentError
	if errors.As(err, &permanent) {
		t.Fatalf("published-source error was marked permanent: %v", err)
	}
	got, getErr := st.GetSession(ctx, sess.ID)
	if getErr != nil {
		t.Fatal(getErr)
	}
	if got.State != "finalizing" || got.FailureReason != "" {
		t.Fatalf("session after published-source failure = %+v, want finalizing without failure reason", got)
	}

	prePublishErr := errors.New("synthetic pre-publication failure")
	err = a.handleConcatFinalizeError(ctx, sess.ID, prePublishErr)
	if err == nil || !errors.As(err, &permanent) {
		t.Fatalf("pre-publication error = %v, want permanent failure", err)
	}
	got, getErr = st.GetSession(ctx, sess.ID)
	if getErr != nil {
		t.Fatal(getErr)
	}
	if got.State != "failed" || !strings.Contains(got.FailureReason, "synthetic pre-publication failure") {
		t.Fatalf("session after pre-publication failure = %+v, want visible failed state", got)
	}
}

// Registration replacement errors must propagate without marking the session
// failed or discarding the verified source; retry then completes registration.
func TestConcatFinalizePropagatesSourceRegistrationDeleteFailureAndRetries(t *testing.T) {
	ctx, a, st, sess, root := newFinalizationApp(t)
	doc := append(syntheticWebMHeader("webm"), []byte("registration-retry-payload")...)
	addFinalizationChunk(t, ctx, st, sess, root, 1, doc)
	finishForConcatFinalize(t, ctx, st, sess.ID)

	sourceRel := "sessions/" + sess.ID + "/source/source.webm"
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: sourceRel,
		Bytes: 1, SHA256: "mismatched-registration", Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB().ExecContext(ctx, `
		CREATE TRIGGER synthetic_delete_fail
		BEFORE DELETE ON media_assets
		WHEN OLD.kind='source'
		BEGIN SELECT RAISE(ABORT, 'synthetic delete failure'); END;`); err != nil {
		t.Fatal(err)
	}
	err := a.concatFinalize(ctx, store.Job{
		ID: "job_delete_failure", Kind: "concat_finalize",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	})
	if err == nil || !strings.Contains(err.Error(), "synthetic delete failure") {
		t.Fatalf("delete failure error = %v, want propagated registration error", err)
	}
	got, getErr := st.GetSession(ctx, sess.ID)
	if getErr != nil {
		t.Fatal(getErr)
	}
	if got.State != "finalizing" || got.FailureReason != "" {
		t.Fatalf("session after delete failure = %+v, want recoverable finalizing", got)
	}
	sourcePath := filepath.Join(root, filepath.FromSlash(sourceRel))
	before, statErr := os.Stat(sourcePath)
	if statErr != nil {
		t.Fatalf("verified source missing after registration failure: %v", statErr)
	}
	gotBytes, readErr := os.ReadFile(sourcePath)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if !bytes.Equal(gotBytes, doc) {
		t.Fatal("source bytes changed after registration failure")
	}

	if _, err := st.DB().ExecContext(ctx, `DROP TRIGGER synthetic_delete_fail`); err != nil {
		t.Fatal(err)
	}
	if err := a.concatFinalize(ctx, store.Job{
		ID: "job_delete_retry", Kind: "concat_finalize",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	}); err != nil {
		t.Fatalf("registration retry failed: %v", err)
	}
	after, statErr := os.Stat(sourcePath)
	if statErr != nil {
		t.Fatal(statErr)
	}
	if !os.SameFile(before, after) {
		t.Fatal("registration retry replaced the preserved source instead of reusing it")
	}
	asset, assetErr := st.Asset(ctx, sess.ID, "source", "")
	if assetErr != nil {
		t.Fatal(assetErr)
	}
	wantSum := sha256.Sum256(doc)
	if asset.Bytes != int64(len(doc)) || !strings.EqualFold(asset.SHA256, hex.EncodeToString(wantSum[:])) {
		t.Fatalf("source asset after retry = %+v", asset)
	}
}

// A same-size mutation of a pre-existing source must not be mistaken for the
// registered chunk stream and must stay untouched.
func TestConcatFinalizeRejectsSameSizeMismatchedExistingSourceWithoutMutation(t *testing.T) {
	ctx, a, st, sess, root := newFinalizationApp(t)
	doc := append(syntheticWebMHeader("webm"), []byte("single-document-payload")...)
	addFinalizationChunk(t, ctx, st, sess, root, 1, doc)
	finishForConcatFinalize(t, ctx, st, sess.ID)

	source := filepath.Join(root, "sessions", sess.ID, "source", "source.webm")
	changed := append([]byte(nil), doc...)
	changed[len(changed)-1] ^= 0xff
	writeFile(t, source, changed)
	oldTime := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(source, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(source)
	if err != nil {
		t.Fatal(err)
	}
	err = a.concatFinalize(ctx, store.Job{
		ID: "job_mismatch_same_size", Kind: "concat_finalize",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	})
	if err == nil {
		t.Fatal("finalization accepted mismatched same-size existing source")
	}
	if !strings.Contains(err.Error(), "already exists") {
		t.Fatalf("unexpected mismatch error: %v", err)
	}
	after, err := os.Stat(source)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(before, after) || !after.ModTime().Equal(before.ModTime()) {
		t.Fatal("mismatched existing source was replaced or mutated")
	}
	got, readErr := os.ReadFile(source)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if !bytes.Equal(got, changed) {
		t.Fatal("mismatched existing source bytes changed")
	}
	if _, assetErr := st.Asset(ctx, sess.ID, "source", ""); assetErr == nil {
		t.Fatal("mismatched existing source registered a source asset")
	}
	gotSession, err := st.GetSession(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotSession.State != "failed" || !strings.Contains(gotSession.FailureReason, "already exists") {
		t.Fatalf("session = %+v, want visible mismatch failure", gotSession)
	}
}

// Existing source bytes that match a tampered on-disk chunk stream must not be
// reused: every chunk must still match its registered size and SHA-256.
func TestConcatFinalizeRejectsTamperedChunkEvenWhenExistingSourceMatches(t *testing.T) {
	ctx, a, st, sess, root := newFinalizationApp(t)
	doc := append(syntheticWebMHeader("webm"), []byte("registered-single-document-payload")...)
	addFinalizationChunk(t, ctx, st, sess, root, 1, doc)
	finishForConcatFinalize(t, ctx, st, sess.ID)

	changed := append([]byte(nil), doc...)
	changed[len(changed)-1] ^= 0xff
	chunkRel := fmt.Sprintf("sessions/%s/chunks/%06d.webm", sess.ID, 1)
	writeFile(t, filepath.Join(root, filepath.FromSlash(chunkRel)), changed)
	source := filepath.Join(root, "sessions", sess.ID, "source", "source.webm")
	writeFile(t, source, changed)
	oldTime := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(source, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(source)
	if err != nil {
		t.Fatal(err)
	}
	err = a.concatFinalize(ctx, store.Job{
		ID: "job_tampered_chunk", Kind: "concat_finalize",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	})
	if err == nil {
		t.Fatal("finalization reused a tampered chunk stream")
	}
	if !strings.Contains(err.Error(), "checksum differs from registration") {
		t.Fatalf("unexpected tampered-chunk error: %v", err)
	}
	after, err := os.Stat(source)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(before, after) || !after.ModTime().Equal(before.ModTime()) {
		t.Fatal("tampered-chunk rejection modified the existing source")
	}
	got, readErr := os.ReadFile(source)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if !bytes.Equal(got, changed) {
		t.Fatal("existing source bytes changed after tampered-chunk rejection")
	}
	if _, assetErr := st.Asset(ctx, sess.ID, "source", ""); assetErr == nil {
		t.Fatal("tampered-chunk finalization registered a source asset")
	}
	gotSession, err := st.GetSession(ctx, sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotSession.State != "failed" || !strings.Contains(gotSession.FailureReason, "checksum differs from registration") {
		t.Fatalf("session = %+v, want visible tampered-chunk failure", gotSession)
	}
}

// Exact bytes are not enough to reuse an existing source: it must also remain
// a valid single-document stream.
func TestConcatFinalizeRejectsMatchingButMultiContainerExistingSource(t *testing.T) {
	ctx, a, st, sess, root := newFinalizationApp(t)
	first := append(syntheticWebMHeader("webm"), []byte("first-document-payload")...)
	second := append(syntheticWebMHeader("webm"), []byte("second-document-payload")...)
	combined := append(append([]byte(nil), first...), second...)
	addFinalizationChunk(t, ctx, st, sess, root, 1, first)
	addFinalizationChunk(t, ctx, st, sess, root, 2, second[:10])
	addFinalizationChunk(t, ctx, st, sess, root, 3, second[10:])
	finishForConcatFinalize(t, ctx, st, sess.ID)

	source := filepath.Join(root, "sessions", sess.ID, "source", "source.webm")
	writeFile(t, source, combined)
	before, err := os.Stat(source)
	if err != nil {
		t.Fatal(err)
	}
	err = a.concatFinalize(ctx, store.Job{
		ID: "job_multi_existing", Kind: "concat_finalize",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	})
	if err == nil {
		t.Fatal("finalization reused a multi-container existing source")
	}
	if !strings.Contains(err.Error(), "multiple WebM documents") {
		t.Fatalf("unexpected multi-container existing-source error: %v", err)
	}
	after, err := os.Stat(source)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(before, after) {
		t.Fatal("rejected multi-container source was replaced")
	}
	got, readErr := os.ReadFile(source)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if !bytes.Equal(got, combined) {
		t.Fatal("rejected multi-container source bytes changed")
	}
	if _, assetErr := st.Asset(ctx, sess.ID, "source", ""); assetErr == nil {
		t.Fatal("rejected multi-container existing source registered an asset")
	}
}

// An existing source path may be from a prior attempt or a legacy recording.
// Finalization must fail visibly instead of replacing those bytes.
func TestConcatFinalizeDoesNotOverwriteExistingSource(t *testing.T) {
	ctx, a, st, sess, root := newFinalizationApp(t)
	doc := append(syntheticWebMHeader("webm"), []byte("single-document-payload")...)
	addFinalizationChunk(t, ctx, st, sess, root, 1, doc)
	finishForConcatFinalize(t, ctx, st, sess.ID)

	source := filepath.Join(root, "sessions", sess.ID, "source", "source.webm")
	sentinel := []byte("existing immutable source sentinel")
	writeFile(t, source, sentinel)
	err := a.concatFinalize(ctx, store.Job{
		ID: "job_existing_source", Kind: "concat_finalize",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	})
	if err == nil {
		t.Fatal("finalization overwrote an existing source file")
	}
	if !strings.Contains(err.Error(), "already exists") {
		t.Fatalf("unexpected existing-source error: %v", err)
	}
	gotSession, getErr := st.GetSession(ctx, sess.ID)
	if getErr != nil {
		t.Fatal(getErr)
	}
	if gotSession.State != "failed" || !strings.Contains(gotSession.FailureReason, "already exists") {
		t.Fatalf("session = %+v, want visible existing-source failure", gotSession)
	}
	got, readErr := os.ReadFile(source)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if !bytes.Equal(got, sentinel) {
		t.Fatalf("existing source bytes changed: %q", got)
	}
	if _, statErr := os.Stat(source + ".part"); !os.IsNotExist(statErr) {
		t.Fatalf("temporary source file left behind: %v", statErr)
	}
	if _, assetErr := st.Asset(ctx, sess.ID, "source", ""); assetErr == nil {
		t.Fatal("failed existing-source finalization registered a source asset")
	}
}

// Legacy single-recorder chunks remain valid even when arbitrary chunk
// boundaries split the initial EBML header.
func TestConcatFinalizeAllowsLegacySingleWebMDocument(t *testing.T) {
	ctx, a, st, sess, root := newFinalizationApp(t)
	doc := append(syntheticWebMHeader("webm"), []byte("legacy single-recorder payload")...)
	addFinalizationChunk(t, ctx, st, sess, root, 1, doc[:5])
	addFinalizationChunk(t, ctx, st, sess, root, 2, doc[5:13])
	addFinalizationChunk(t, ctx, st, sess, root, 3, doc[13:])
	finishForConcatFinalize(t, ctx, st, sess.ID)

	err := a.concatFinalize(ctx, store.Job{
		ID: "job_legacy", Kind: "concat_finalize",
		PayloadJSON: fmt.Sprintf(`{"sessionId":%q}`, sess.ID),
	})
	if err != nil {
		t.Fatalf("legacy single-container finalization failed: %v", err)
	}
	sourceRel := "sessions/" + sess.ID + "/source/source.webm"
	source := filepath.Join(root, filepath.FromSlash(sourceRel))
	got, readErr := os.ReadFile(source)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if !bytes.Equal(got, doc) {
		t.Fatal("finalized legacy source bytes differ from chunk concatenation")
	}
	if _, statErr := os.Stat(source + ".part"); !os.IsNotExist(statErr) {
		t.Fatalf("temporary source file left behind: %v", statErr)
	}
	asset, assetErr := st.Asset(ctx, sess.ID, "source", "")
	if assetErr != nil {
		t.Fatal(assetErr)
	}
	wantSum := sha256.Sum256(doc)
	if asset.RelPath != sourceRel || asset.Bytes != int64(len(doc)) || asset.SHA256 != hex.EncodeToString(wantSum[:]) || asset.Format != "webm" {
		t.Fatalf("source asset = %+v, want bytes=%d sha=%s", asset, len(doc), hex.EncodeToString(wantSum[:]))
	}
	gotSession, getErr := st.GetSession(ctx, sess.ID)
	if getErr != nil {
		t.Fatal(getErr)
	}
	if gotSession.State != "finalizing" {
		t.Fatalf("state after concat before probe = %s, want finalizing", gotSession.State)
	}
	jobs, jobErr := st.ListJobs(ctx, "", 50)
	if jobErr != nil {
		t.Fatal(jobErr)
	}
	var probeQueued bool
	for _, job := range jobs {
		if job.Kind == "probe_source" && job.UniqueKey == "probe:"+sess.ID && job.State == "queued" {
			probeQueued = true
		}
	}
	if !probeQueued {
		t.Fatalf("probe_source not queued after legacy finalization: %+v", jobs)
	}
}
