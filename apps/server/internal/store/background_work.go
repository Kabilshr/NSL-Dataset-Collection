package store

import (
	"context"
	"errors"
)

var ErrBackgroundBusy = errors.New("recording or background media work is active")

// BeginBackgroundMedia shares admission with recording transitions. Recording
// cancels admitted work and does not wait for the subprocess to exit. The slot
// stays occupied until that work releases it, preventing overlapping renders.
func (s *Store) BeginBackgroundMedia(ctx context.Context) (context.Context, func(), error) {
	s.mediaMu.Lock()
	defer s.mediaMu.Unlock()
	var active bool
	err := s.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sessions WHERE state IN ('recording','paused'))`).Scan(&active)
	if err != nil {
		return nil, nil, err
	}
	if active || s.cancelMedia != nil {
		return nil, nil, ErrBackgroundBusy
	}
	work, cancel := context.WithCancel(ctx)
	s.cancelMedia = cancel
	return work, func() {
		s.mediaMu.Lock()
		defer s.mediaMu.Unlock()
		cancel()
		s.cancelMedia = nil
	}, nil
}
