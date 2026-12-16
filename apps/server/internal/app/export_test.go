package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"nslcollector/internal/media"
	"nslcollector/internal/store"
)

// A registered clip whose bytes no longer match its checksum must fail the
// export loudly, leave no published directory behind and record the reason.
func TestBuildExportRejectsTamperedClip(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	vol, err := st.EnsureDefaultVolume(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	p, err := st.CreateParticipant(ctx, "", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true, ScopeRetention: true}); err != nil {
		t.Fatal(err)
	}
	imp, err := st.SaveVocabularyImport(ctx, "v.csv", "s", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "क"},
	})
	if err != nil {
		t.Fatal(err)
	}
	sess, _, err := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p.ID, VocabularyImportID: imp.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.StartSession(ctx, sess.ID); err != nil {
		t.Fatal(err)
	}

	sampleID := "smp_tampered_clip"
	now := store.NowMs()
	if _, err := st.DB().ExecContext(ctx,
		`INSERT INTO samples(id, session_id, label_ordinal, repetition_index, state, start_ms, end_ms,
		   start_source, end_source, attempt_start_ms, attempt_end_ms, version, created_at_ms, updated_at_ms)
		 VALUES(?,?,1,1,'reviewed',0,1000,'manual','manual',0,1000,1,?,?)`,
		sampleID, sess.ID, now, now); err != nil {
		t.Fatal(err)
	}
	sourceDur := int64(5000)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, Kind: "source", RelPath: "sessions/" + sess.ID + "/source/source.webm",
		DurationMs: &sourceDur, Format: "webm",
	}); err != nil {
		t.Fatal(err)
	}

	clipRel := filepath.ToSlash(filepath.Join("sessions", sess.ID, "clips", sampleID+"-v1.mp4"))
	clipAbs := filepath.Join(vol.RootPath, filepath.FromSlash(clipRel))
	body := []byte("synthetic clip body")
	writeFile(t, clipAbs, body)
	wrong := sha256.Sum256([]byte("different registered body"))
	dur := int64(1000)
	if err := st.InsertAsset(ctx, store.MediaAsset{
		SessionID: sess.ID, SampleID: sampleID, Kind: "clip", RelPath: clipRel,
		Bytes: int64(len(body)), SHA256: hex.EncodeToString(wrong[:]), DurationMs: &dur, Format: "mp4",
	}); err != nil {
		t.Fatal(err)
	}

	exp, err := st.CreateExport(ctx, "Tampered", "", store.ExportFilters{Format: "videos"})
	if err != nil {
		t.Fatal(err)
	}
	a := &App{Store: st, Tools: media.Locate("", ""), DataDir: dir,
		Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	err = a.buildExport(ctx, store.Job{
		ID: "job_synthetic", Kind: "build_export",
		PayloadJSON: fmt.Sprintf(`{"exportId":%q}`, exp.ID),
	})
	if err == nil {
		t.Fatal("tampered clip must fail the export")
	}
	got, err := st.GetExport(ctx, exp.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.State != "failed" || got.LastError == "" || !strings.Contains(got.LastError, "checksum differs from registration") {
		t.Fatalf("failed export not recorded with checksum reason: %+v", got)
	}
	if _, err := os.Stat(filepath.Join(dir, "exports", ".pending-"+exp.ID)); !os.IsNotExist(err) {
		t.Fatalf("staging directory left behind: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "exports", slugify(exp.Name)+"-"+exp.ID)); !os.IsNotExist(err) {
		t.Fatalf("published export directory exists after failure: %v", err)
	}
}
