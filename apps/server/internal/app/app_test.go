package app

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"nslcollector/internal/store"
)

func writeFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func sha(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// Export depends on copyRegisteredAsset accepting only bytes that still match
// the registered size and checksum. A tampered or truncated clip must fail the
// export instead of being published.
func TestCopyRegisteredAssetVerifiesRegistration(t *testing.T) {
	payload := []byte("synthetic clip bytes")
	rel := "sessions/smp_synthetic/clips/clip-v1.mp4"
	tests := []struct {
		name     string
		content  []byte
		checksum string
		bytes    int64
		wantErr  bool
	}{
		{
			name:     "matching size and checksum",
			content:  payload,
			checksum: sha(payload),
			bytes:    int64(len(payload)),
		},
		{
			name:     "tampered content with same size",
			content:  []byte("synthetic clap bytes"),
			checksum: sha(payload),
			bytes:    int64(len(payload)),
			wantErr:  true,
		},
		{
			name:     "size differs from registration",
			content:  payload,
			checksum: sha(payload),
			bytes:    int64(len(payload) + 1),
			wantErr:  true,
		},
		{
			name:     "missing checksum",
			content:  payload,
			checksum: "",
			bytes:    int64(len(payload)),
			wantErr:  true,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			writeFile(t, filepath.Join(root, filepath.FromSlash(rel)), tt.content)
			dst := filepath.Join(t.TempDir(), "export", "clip.mp4")
			asset := store.MediaAsset{RelPath: rel, Bytes: tt.bytes, SHA256: tt.checksum}
			err := copyRegisteredAsset(root, asset, dst)
			if tt.wantErr {
				if err == nil {
					t.Fatal("expected registration mismatch to fail the copy")
				}
				if _, statErr := os.Stat(dst); statErr == nil {
					t.Fatal("failed copy left a published destination")
				}
				return
			}
			if err != nil {
				t.Fatalf("copy: %v", err)
			}
			got, err := os.ReadFile(dst)
			if err != nil || string(got) != string(payload) {
				t.Fatalf("copied bytes differ: %v", err)
			}
		})
	}
}

// clipLandmarks keeps startMs <= tMs < endMs, rebases tMs and preserves the
// original source timestamps for provenance.
func TestClipLandmarksHalfOpenAndRebased(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "features.jsonl")
	out := filepath.Join(dir, "clip.jsonl")
	var feats []byte
	for _, tms := range []int{0, 500, 999, 1000, 1500, 1999, 2000} {
		line, _ := json.Marshal(map[string]any{
			"tMs":   tms,
			"hands": map[string]any{"left": []any{}},
		})
		feats = append(feats, append(line, '\n')...)
	}
	feats = append(feats, []byte("not-json\n")...)
	writeFile(t, src, feats)

	n, err := clipLandmarks(src, out, 1000, 2000)
	if err != nil {
		t.Fatal(err)
	}
	if n != 3 {
		t.Fatalf("kept %d frames, want 3", n)
	}
	f, err := os.Open(out)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var got []struct {
		TMs       int64 `json:"tMs"`
		SourceTMs int64 `json:"sourceTMs"`
		ClipStart int64 `json:"clipStartMs"`
	}
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		var row struct {
			TMs       int64 `json:"tMs"`
			SourceTMs int64 `json:"sourceTMs"`
			ClipStart int64 `json:"clipStartMs"`
		}
		if err := json.Unmarshal(sc.Bytes(), &row); err != nil {
			t.Fatal(err)
		}
		got = append(got, struct {
			TMs       int64 `json:"tMs"`
			SourceTMs int64 `json:"sourceTMs"`
			ClipStart int64 `json:"clipStartMs"`
		}{row.TMs, row.SourceTMs, row.ClipStart})
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
	want := []struct{ tMs, sourceTMs, clipStart int64 }{{0, 1000, 1000}, {500, 1500, 1000}, {999, 1999, 1000}}
	if len(got) != len(want) {
		t.Fatalf("rows = %d, want %d", len(got), len(want))
	}
	for i := range want {
		row := got[i]
		if row.TMs != want[i].tMs || row.SourceTMs != want[i].sourceTMs || row.ClipStart != want[i].clipStart {
			t.Fatalf("row %d = %+v, want tMs=%d sourceTMs=%d clipStart=%d", i, row,
				want[i].tMs, want[i].sourceTMs, want[i].clipStart)
		}
	}
}
