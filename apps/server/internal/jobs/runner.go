package jobs

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"nslcollector/internal/store"
)

// PermanentError marks failures that retrying will not fix.
type PermanentError struct{ Err error }

func (p PermanentError) Error() string { return p.Err.Error() }
func (p PermanentError) Unwrap() error { return p.Err }

func Permanent(err error) error { return PermanentError{Err: err} }

type Handler func(ctx context.Context, j store.Job) error

// Runner leases jobs from SQLite and executes them one at a time.
type Runner struct {
	Store    *store.Store
	Handler  Handler
	Log      *slog.Logger
	WorkerID string
	OnDone   func(store.Job, error)

	stop chan struct{}
	done chan struct{}
}

func NewRunner(st *store.Store, h Handler, log *slog.Logger, workerID string) *Runner {
	return &Runner{Store: st, Handler: h, Log: log, WorkerID: workerID, stop: make(chan struct{}), done: make(chan struct{})}
}

func (r *Runner) Start(ctx context.Context) {
	go func() {
		defer close(r.done)
		ticker := time.NewTicker(400 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-r.stop:
				return
			case <-ticker.C:
				r.drain(ctx)
			}
		}
	}()
}

func (r *Runner) Stop() {
	select {
	case <-r.stop:
	default:
		close(r.stop)
	}
	select {
	case <-r.done:
	case <-time.After(5 * time.Second):
	}
}

func (r *Runner) drain(ctx context.Context) {
	for {
		j, err := r.Store.ClaimJob(ctx, r.WorkerID)
		if err != nil {
			return
		}
		err = r.runOne(ctx, j)
		if r.OnDone != nil {
			r.OnDone(j, err)
		}
		if ctx.Err() != nil {
			return
		}
	}
}

func (r *Runner) runOne(ctx context.Context, j store.Job) error {
	var err error
	func() {
		defer func() {
			if rec := recover(); rec != nil {
				err = Permanent(errors.New("job panic"))
				r.Log.Error("job panic", "kind", j.Kind, "id", j.ID)
			}
		}()
		err = r.Handler(ctx, j)
	}()
	if errors.Is(err, store.ErrBackgroundBusy) {
		return r.Store.DeferJob(ctx, j.ID)
	}
	if err != nil {
		retryable := true
		var p PermanentError
		if errors.As(err, &p) {
			retryable = false
		}
		r.Log.Warn("job failed", "kind", j.Kind, "id", j.ID, "err", err, "retryable", retryable)
		_ = r.Store.FailJob(ctx, j.ID, err, retryable)
		return err
	}
	return r.Store.CompleteJob(ctx, j.ID)
}
