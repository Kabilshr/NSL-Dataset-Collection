package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"nslcollector/internal/api"
	"nslcollector/internal/app"
	"nslcollector/internal/events"
	"nslcollector/internal/jobs"
	"nslcollector/internal/media"
	"nslcollector/internal/store"
	"nslcollector/internal/vision"
)

var (
	version = "0.1.0-dev"
	commit  = ""
	branch  = ""
	builtAt = ""
)

func main() {
	var (
		addr      = flag.String("addr", envOr("NSL_ADDR", "127.0.0.1:8787"), "loopback listen address")
		dataDir   = flag.String("data", envOr("NSL_DATA", "./data"), "data directory (SQLite and default volume)")
		webDist   = flag.String("web", envOr("NSL_WEB_DIST", "./apps/web/dist"), "compiled UI directory")
		ffmpeg    = flag.String("ffmpeg", envOr("NSL_FFMPEG", ""), "ffmpeg binary path")
		ffprobe   = flag.String("ffprobe", envOr("NSL_FFPROBE", ""), "ffprobe binary path")
		devOrigin = flag.String("dev-origin", envOr("NSL_DEV_ORIGIN", "http://localhost:5173"), "allowed dev origin")
		dbPath    = flag.String("db", "", "override SQLite path")
	)
	flag.Parse()

	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	log.Info("starting nsl-collector", "version", version)

	absData, err := filepath.Abs(*dataDir)
	if err != nil {
		log.Error("data dir", "err", err)
		os.Exit(1)
	}
	if *dbPath == "" {
		*dbPath = filepath.Join(absData, "nsl.db")
	}
	if err := os.MkdirAll(filepath.Dir(*dbPath), 0o755); err != nil {
		log.Error("prepare database directory", "err", err)
		os.Exit(1)
	}
	owner, err := os.OpenFile(*dbPath+".server.lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		log.Error("open database ownership lock", "err", err)
		os.Exit(1)
	}
	defer owner.Close()
	if err := lockDatabaseOwner(owner); err != nil {
		log.Error("another server owns this database", "err", err)
		os.Exit(1)
	}
	st, err := store.Open(*dbPath)
	if err != nil {
		log.Error("open database", "err", err)
		os.Exit(1)
	}
	defer st.Close()
	if _, err := st.EnsureDefaultVolume(context.Background(), absData); err != nil {
		log.Error("default volume", "err", err)
		os.Exit(1)
	}

	tools := media.Locate(*ffmpeg, *ffprobe)
	if tools.Available() {
		log.Info("ffmpeg ready", "version", tools.Version(context.Background()))
	} else {
		log.Warn("ffmpeg/ffprobe not found; finalization will fail until installed")
	}

	writeDir := filepath.Dir(*dataDir)
	_ = writeDir
	visionClient := vision.Client{
		Python:    mustAbs(resolveUp(envOr("NSL_WORKER_PYTHON", filepath.Join("workers", "vision", ".venv", "bin", "python")))),
		Script:    mustAbs(resolveUp(envOr("NSL_WORKER_SCRIPT", filepath.Join("workers", "vision", "worker.py")))),
		ModelsDir: mustAbs(resolveUp(envOr("NSL_WORKER_MODELS", filepath.Join("workers", "vision", "models")))),
	}
	if !visionClient.Available() {
		log.Warn("vision worker not installed; boundary proposals will be anchor-only until setup")
	}

	bus := events.NewBus()
	a := &app.App{
		Store: st, Tools: tools, Vision: visionClient, Bus: bus,
		DataDir: absData, Version: version, Commit: commit, Branch: branch, BuiltAt: builtAt,
		WebDist: *webDist, Log: log,
	}

	recoverInterrupted(context.Background(), st, log)

	runner := jobs.NewRunner(st, a.HandleJob, log, "worker-1")
	runner.OnDone = func(j store.Job, err error) {
		status := "succeeded"
		if err != nil {
			status = "failed"
		}
		bus.Publish("job", map[string]any{"jobId": j.ID, "kind": j.Kind, "status": status})
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	n, err := st.RecoverAbandonedJobs(ctx)
	if err != nil {
		log.Error("recover abandoned jobs", "err", err)
		os.Exit(1)
	}
	if n > 0 {
		log.Info("requeued stale jobs", "count", n)
	}
	runner.Start(ctx)

	srv, err := api.New(a, version, *devOrigin, absData, log)
	if err != nil {
		log.Error("api init", "err", err)
		os.Exit(1)
	}
	httpServer := &http.Server{
		Addr:              *addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	ln, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Error("listen", "addr", *addr, "err", err)
		os.Exit(1)
	}
	log.Info("listening", "url", "http://"+ln.Addr().String(), "data", absData)
	go func() {
		if err := httpServer.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Error("serve", "err", err)
			cancel()
		}
	}()

	<-ctx.Done()
	log.Info("shutting down")
	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer shutdownCancel()
	_ = httpServer.Shutdown(shutdownCtx)
	runner.Stop()
	log.Info("stopped cleanly")
}

func recoverInterrupted(ctx context.Context, st *store.Store, log *slog.Logger) {
	sessions, err := st.SessionsNeedingRecovery(ctx)
	if err != nil {
		log.Warn("recovery scan failed", "err", err)
		return
	}
	for _, sess := range sessions {
		root, err := st.SessionVolumeRoot(ctx, sess.ID)
		if err != nil {
			continue
		}
		removed, gapAt, err := st.RecoverChunks(ctx, sess.ID, func(seq int, rel string) bool {
			full, err := filepath.Abs(filepath.Join(root, filepath.FromSlash(rel)))
			if err != nil {
				return false
			}
			fi, err := os.Stat(full)
			return err == nil && !fi.IsDir()
		})
		if err != nil {
			log.Warn("recover failed", "session", sess.ID, "err", err)
			continue
		}
		if sess.State == "finalizing" {
			if _, err := st.EnqueueJob(ctx, "concat_finalize", "concat:"+sess.ID, map[string]any{"sessionId": sess.ID}); err != nil {
				log.Warn("requeue finalize failed", "session", sess.ID, "err", err)
			}
		} else {
			_ = st.MarkInterrupted(ctx, sess.ID)
		}
		log.Info("recovered session", "session", sess.ID, "removedChunks", removed, "gapAt", gapAt, "state", sess.State)
	}
}

// mustAbs guarantees absolute worker paths; the worker runs with cmd.Dir set to
// its script directory, so relative paths would resolve against the wrong base.
func mustAbs(path string) string {
	if a, err := filepath.Abs(path); err == nil {
		return a
	}
	return path
}

// resolveUp makes a relative project path work from apps/server as well as the
// repository root (dev script runs the server from apps/server).
func resolveUp(path string) string {
	if filepath.IsAbs(path) {
		return path
	}
	if _, err := os.Stat(path); err == nil {
		return path
	}
	cwd, err := os.Getwd()
	if err != nil {
		return path
	}
	dir := cwd
	for i := 0; i < 5; i++ {
		candidate := filepath.Join(dir, path)
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	return path
}

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

var _ = fmt.Sprintf
