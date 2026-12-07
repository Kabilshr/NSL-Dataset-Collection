package ingest

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"path/filepath"
	"testing"

	"nslcollector/internal/store"
)

// BenchmarkWriteChunk reports per-chunk allocations. Streaming ingest must stay
// proportional to one chunk, never to the whole session.
func BenchmarkWriteChunk(b *testing.B) {
	dir := b.TempDir()
	st, err := store.Open(filepath.Join(dir, "nsl.db"))
	if err != nil {
		b.Fatal(err)
	}
	defer st.Close()
	ctx := context.Background()
	st.EnsureDefaultVolume(ctx, dir)
	p, _ := st.CreateParticipant(ctx, "P-BENCH", "")
	st.CreateConsent(ctx, p.ID, store.ConsentInput{Version: "v1", ScopeTraining: true, ScopeRetention: true})
	imp, _ := st.SaveVocabularyImport(ctx, "v.csv", "s", "csv", []store.VocabularyRow{{Ordinal: 1, SignID: "S1", LabelNe: "क"}})
	d, _, _ := st.CreateSession(ctx, store.SessionCreateInput{ParticipantID: p.ID, VocabularyImportID: imp.ID})
	st.StartSession(ctx, d.ID)

	body := bytes.Repeat([]byte{0xAB}, 256<<10)
	h := sha256.Sum256(body)
	sum := hex.EncodeToString(h[:])
	b.SetBytes(int64(len(body)))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := WriteChunk(ctx, st, d.ID, i+1, sum, "webm", int64(i)*1000, 0, bytes.NewReader(body)); err != nil {
			b.Fatal(err)
		}
	}
}
