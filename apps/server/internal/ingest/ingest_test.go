package ingest

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"

	"nslcollector/internal/store"
)

type fixture struct {
	st      *store.Store
	dir     string
	session store.Session
}

func newFixture(t *testing.T) fixture {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	ctx := context.Background()
	if _, err := st.EnsureDefaultVolume(ctx, dir); err != nil {
		t.Fatal(err)
	}
	p, err := st.CreateParticipant(ctx, "P-UNIT", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "consent-v1", ScopeTraining: true, ScopeRetention: true}); err != nil {
		t.Fatal(err)
	}
	imp, err := st.SaveVocabularyImport(ctx, "v.csv", "abc", "csv", []store.VocabularyRow{
		{Ordinal: 1, SignID: "S1", LabelNe: "नमस्ते"},
	})
	if err != nil {
		t.Fatal(err)
	}
	detail, _, err := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p.ID, VocabularyImportID: imp.ID, TargetRepetitions: 2})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.StartSession(ctx, detail.ID); err != nil {
		t.Fatal(err)
	}
	return fixture{st: st, dir: dir, session: detail.Session}
}

func sum(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func TestChunkDurableAckAndIdempotency(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	body := []byte("fake-webm-bytes-1")
	ack, err := WriteChunk(ctx, f.st, f.session.ID, 1, sum(body), "webm", 0, 1000, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if !ack.Durable || ack.Bytes != int64(len(body)) {
		t.Fatalf("bad ack: %+v", ack)
	}
	root, _ := f.st.SessionVolumeRoot(ctx, f.session.ID)
	full := filepath.Join(root, filepath.FromSlash(ChunkPath(f.session.ID, 1, "webm")))
	if got, err := os.ReadFile(full); err != nil || !bytes.Equal(got, body) {
		t.Fatalf("chunk bytes not durable: %v", err)
	}
	dup, err := WriteChunk(ctx, f.st, f.session.ID, 1, sum(body), "webm", 0, 1000, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if !dup.Duplicate {
		t.Fatal("expected duplicate ack for identical replay")
	}
}

func TestChunkConflictGapAndHash(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	body := []byte("first")
	if _, err := WriteChunk(ctx, f.st, f.session.ID, 1, sum(body), "webm", 0, 0, bytes.NewReader(body)); err != nil {
		t.Fatal(err)
	}
	other := []byte("different-first")
	if _, err := WriteChunk(ctx, f.st, f.session.ID, 1, sum(other), "webm", 0, 0, bytes.NewReader(other)); err != store.ErrChunkConflict {
		t.Fatalf("want conflict, got %v", err)
	}
	if _, err := WriteChunk(ctx, f.st, f.session.ID, 3, sum([]byte("x")), "webm", 0, 0, bytes.NewReader([]byte("x"))); err != store.ErrChunkGap {
		t.Fatalf("want gap, got %v", err)
	}
	if _, err := WriteChunk(ctx, f.st, f.session.ID, 2, sum([]byte("x")), "webm", 0, 0, bytes.NewReader([]byte("y"))); err != ErrHashMismatch {
		t.Fatalf("want hash mismatch, got %v", err)
	}
}

func TestChunkTooLarge(t *testing.T) {
	f := newFixture(t)
	big := make([]byte, MaxChunkBytes+1)
	_, err := WriteChunk(context.Background(), f.st, f.session.ID, 1, sum(big), "webm", 0, 0, bytes.NewReader(big))
	if err != ErrTooLarge {
		t.Fatalf("want too large, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(f.dir, "volumes", "default", "sessions", f.session.ID, "chunks")); err == nil {
		entries, _ := os.ReadDir(filepath.Join(f.dir, "volumes", "default", "sessions", f.session.ID, "chunks"))
		if len(entries) != 0 {
			t.Fatalf("temp file left behind: %v", entries)
		}
	}
}
