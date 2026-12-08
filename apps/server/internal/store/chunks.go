package store

import (
	"context"
	"database/sql"
	"errors"
)

var ErrChunkConflict = errors.New("chunk sequence already stored with different hash")
var ErrChunkGap = errors.New("chunk sequence gap")

func (s *Store) GetChunk(ctx context.Context, sessionID string, seq int) (Chunk, error) {
	var c Chunk
	err := s.db.QueryRowContext(ctx,
		`SELECT seq, relpath, bytes, sha256, client_media_ms, client_wall_ms, server_received_ms FROM chunks WHERE session_id=? AND seq=?`,
		sessionID, seq).Scan(&c.Seq, &c.RelPath, &c.Bytes, &c.SHA256, &c.ClientMediaMs, &c.ClientWallMs, &c.ServerReceivedMs)
	return c, err
}

func (s *Store) ListChunks(ctx context.Context, sessionID string) ([]Chunk, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT seq, relpath, bytes, sha256, client_media_ms, client_wall_ms, server_received_ms FROM chunks WHERE session_id=? ORDER BY seq`, sessionID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Chunk{}
	for rows.Next() {
		var c Chunk
		if err := rows.Scan(&c.Seq, &c.RelPath, &c.Bytes, &c.SHA256, &c.ClientMediaMs, &c.ClientWallMs, &c.ServerReceivedMs); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// InsertChunk records a chunk whose bytes are already durably on disk.
func (s *Store) InsertChunk(ctx context.Context, c Chunk, id string) error {
	return s.tx(ctx, func(tx *sql.Tx) error {
		var lastSeq int
		if err := tx.QueryRowContext(ctx, `SELECT last_seq FROM sessions WHERE id=?`, id).Scan(&lastSeq); err != nil {
			return err
		}
		if c.Seq != lastSeq+1 {
			return ErrChunkGap
		}
		_, err := tx.ExecContext(ctx,
			`INSERT INTO chunks(id, session_id, seq, relpath, bytes, sha256, client_media_ms, client_wall_ms, server_received_ms, durable)
			 VALUES(?,?,?,?,?,?,?,?,?,1)`,
			idsForChunk(id, c.Seq), id, c.Seq, c.RelPath, c.Bytes, c.SHA256, c.ClientMediaMs, c.ClientWallMs, c.ServerReceivedMs)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `UPDATE sessions SET last_seq=? WHERE id=?`, c.Seq, id)
		return err
	})
}

// RecoverChunks removes rows whose files are missing (from the tail inward) and
// resets last_seq accordingly. Missing middle chunks are reported, not hidden.
func (s *Store) RecoverChunks(ctx context.Context, sessionID string, exists func(seq int, rel string) bool) (removed int, gapAt int, err error) {
	chunks, err := s.ListChunks(ctx, sessionID)
	if err != nil {
		return 0, 0, err
	}
	last := 0
	for _, c := range chunks {
		if !exists(c.Seq, c.RelPath) {
			// Sequence must stay contiguous: everything from the first missing
			// chunk onward is truncated, never left as a hole.
			gapAt = c.Seq
			break
		}
		last = c.Seq
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM chunks WHERE session_id=? AND seq>?`, sessionID, last)
	if err != nil {
		return 0, gapAt, err
	}
	n, _ := res.RowsAffected()
	_, err = s.db.ExecContext(ctx, `UPDATE sessions SET last_seq=? WHERE id=?`, last, sessionID)
	s.Audit(ctx, "chunks.recover", "session", sessionID, map[string]any{"removed": n, "lastSeq": last, "gapAt": gapAt})
	return int(n), gapAt, err
}

// MaxChunkMediaMs is the client's monotonic capture clock at the last chunk.
func (s *Store) MaxChunkMediaMs(ctx context.Context, sessionID string) (int64, error) {
	var v sql.NullInt64
	err := s.db.QueryRowContext(ctx, `SELECT MAX(client_media_ms) FROM chunks WHERE session_id=?`, sessionID).Scan(&v)
	return v.Int64, err
}
