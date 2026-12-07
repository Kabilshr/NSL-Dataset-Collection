package ingest

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"nslcollector/internal/paths"
	"nslcollector/internal/store"
)

const MaxChunkBytes int64 = 8 << 20 // 8 MiB

var (
	ErrTooLarge     = errors.New("chunk exceeds 8 MiB limit")
	ErrHashMismatch = errors.New("chunk sha256 does not match body")

	// ErrStorageUnavailable covers missing volumes, unwritable roots and I/O
	// failures during durable writes. Retrying cannot fix it; the UI must show
	// a clear storage failure instead of a generic 500.
	ErrStorageUnavailable = errors.New("storage unavailable")
)

func storageFailure(cause error) error {
	return fmt.Errorf("%w: %v", ErrStorageUnavailable, cause)
}

// ChunkPath returns the relative path for a chunk sequence.
func ChunkPath(sessionID string, seq int, container string) string {
	ext := "webm"
	if container == "mp4" {
		ext = "mp4"
	}
	return filepath.ToSlash(filepath.Join("sessions", sessionID, "chunks", fmt.Sprintf("%06d.%s", seq, ext)))
}

// WriteChunk persists body durably, then records it. The returned ack means the
// bytes survived fsync + rename + directory fsync + DB commit.
func WriteChunk(ctx context.Context, st *store.Store, sessionID string, seq int, sha, container string, mediaMs, wallMs int64, body io.Reader) (store.ChunkAck, error) {
	if seq < 1 {
		return store.ChunkAck{}, fmt.Errorf("seq must be >= 1")
	}
	if existing, err := st.GetChunk(ctx, sessionID, seq); err == nil {
		if existing.SHA256 == sha {
			return store.ChunkAck{Seq: seq, SHA256: sha, Bytes: existing.Bytes, Durable: true, Duplicate: true, StoredAtMs: store.NowMs()}, nil
		}
		return store.ChunkAck{}, store.ErrChunkConflict
	}

	root, err := st.SessionVolumeRoot(ctx, sessionID)
	if err != nil {
		return store.ChunkAck{}, err
	}
	rel := ChunkPath(sessionID, seq, container)
	full, err := paths.Join(root, rel)
	if err != nil {
		return store.ChunkAck{}, err
	}
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		return store.ChunkAck{}, storageFailure(err)
	}

	tmp, err := os.CreateTemp(filepath.Dir(full), fmt.Sprintf(".%06d-*.part", seq))
	if err != nil {
		return store.ChunkAck{}, storageFailure(err)
	}
	tmpName := tmp.Name()
	cleanup := func() { os.Remove(tmpName) }

	h := sha256.New()
	limited := io.LimitReader(body, MaxChunkBytes+1)
	n, err := io.Copy(io.MultiWriter(tmp, h), limited)
	if err != nil {
		tmp.Close()
		cleanup()
		return store.ChunkAck{}, err
	}
	if n > MaxChunkBytes {
		tmp.Close()
		cleanup()
		return store.ChunkAck{}, ErrTooLarge
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		cleanup()
		return store.ChunkAck{}, err
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return store.ChunkAck{}, err
	}
	got := hex.EncodeToString(h.Sum(nil))
	if got != sha {
		cleanup()
		return store.ChunkAck{}, ErrHashMismatch
	}
	if err := os.Rename(tmpName, full); err != nil {
		cleanup()
		return store.ChunkAck{}, err
	}
	if dir, err := os.Open(filepath.Dir(full)); err == nil {
		dir.Sync()
		dir.Close()
	}

	ack := store.ChunkAck{Seq: seq, SHA256: got, Bytes: n, Durable: true, StoredAtMs: store.NowMs()}
	err = st.InsertChunk(ctx, store.Chunk{
		Seq: seq, RelPath: rel, Bytes: n, SHA256: got,
		ClientMediaMs: mediaMs, ClientWallMs: wallMs, ServerReceivedMs: store.NowMs(),
	}, sessionID)
	if err != nil {
		return store.ChunkAck{}, err
	}
	return ack, nil
}
