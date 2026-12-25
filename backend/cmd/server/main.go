package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/compose-manager/compose-manager/backend/internal/api"
	"github.com/compose-manager/compose-manager/backend/internal/app"
	"github.com/compose-manager/compose-manager/backend/internal/auth"
	"github.com/compose-manager/compose-manager/backend/internal/compose"
	"github.com/compose-manager/compose-manager/backend/internal/config"
	dockerapi "github.com/compose-manager/compose-manager/backend/internal/docker"
	"github.com/compose-manager/compose-manager/backend/internal/store"
	webassets "github.com/compose-manager/compose-manager/backend/web"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	cfg := config.Load()
	if err := os.MkdirAll(cfg.BackupDir, 0o750); err != nil {
		logger.Error("create backup directory", "error", err)
		os.Exit(1)
	}
	database, err := store.Open(cfg.DatabasePath())
	if err != nil {
		logger.Error("open database", "error", err)
		os.Exit(1)
	}
	defer database.Close()
	authManager, err := auth.New(context.Background(), database, auth.Config{DataDir: cfg.DataDir, SessionTTL: cfg.SessionTTL, SecureCookie: cfg.SecureCookie, SetupToken: cfg.SetupToken}, logger)
	if err != nil {
		logger.Error("configure authentication", "error", err)
		os.Exit(1)
	}
	if persisted, settingsErr := database.Settings(context.Background()); settingsErr == nil {
		cfg = config.ApplySettings(cfg, persisted)
	} else {
		logger.Warn("load persisted settings", "error", settingsErr)
	}
	guard, err := compose.NewPathGuard(cfg.ComposeRoots)
	if err != nil {
		logger.Error("configure Compose roots", "error", err)
		os.Exit(1)
	}
	engine, err := dockerapi.New(cfg.DockerHost)
	if err != nil {
		logger.Error("configure Docker client", "error", err)
		os.Exit(1)
	}
	runner := compose.NewRunner(cfg.OperationTimeout)
	editor := compose.NewEditor(guard, runner, database, cfg.BackupDir)
	service := app.New(cfg, engine, guard, runner, editor, database)
	// WriteTimeout is intentionally unbounded at the HTTP server level so long
	// Compose operations (pull/apply/create) obey CM_OPERATION_TIMEOUT instead of
	// being terminated prematurely at 3 minutes.
	server := &http.Server{Addr: cfg.ListenAddr, Handler: api.New(service, authManager, logger, webassets.Handler()), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 0, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 1 << 20}

	go func() {
		logger.Info("Compose Manager listening", "address", cfg.ListenAddr, "demo", cfg.DemoMode)
		if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("server stopped", "error", err)
			os.Exit(1)
		}
	}()
	backgroundCtx, cancelBackground := context.WithCancel(context.Background())
	defer cancelBackground()
	go runAutomaticUpdateChecks(backgroundCtx, service, cfg.UpdateCheckTime, cfg.UpdateCheckTimezone, logger)

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	<-stop
	cancelBackground()
	service.CancelAllUpdateTasks()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := server.Shutdown(ctx); err != nil {
		logger.Error("graceful shutdown", "error", err)
	}
}

func runAutomaticUpdateChecks(ctx context.Context, service *app.Service, checkAt, timezone string, logger *slog.Logger) {
	location := loadCheckLocation(timezone)
	check := func() {
		images, err := service.CheckImageUpdates(ctx)
		if err != nil {
			if ctx.Err() == nil {
				logger.Warn("automatic image update check failed", "error", err)
			}
			return
		}
		available, current, unknown := 0, 0, 0
		for _, image := range images {
			switch image.UpdateStatus {
			case "available":
				available++
			case "current":
				current++
			default:
				unknown++
			}
		}
		logger.Info("automatic image update check completed", "available", available, "current", current, "unknown", unknown)
	}

	for {
		next := nextDailyCheck(time.Now(), checkAt, location)
		timer := time.NewTimer(time.Until(next))
		select {
		case <-ctx.Done():
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			return
		case <-timer.C:
			check()
		}
	}
}

func loadCheckLocation(name string) *time.Location {
	if location, err := time.LoadLocation(name); err == nil {
		return location
	}
	// The official image includes tzdata, but keep the schedule deterministic if
	// a minimal local build omits it or receives an invalid setting.
	return time.FixedZone("Asia/Shanghai", 8*60*60)
}

func nextDailyCheck(now time.Time, checkAt string, location *time.Location) time.Time {
	hour, minute := parseCheckTime(checkAt)
	localNow := now.In(location)
	next := time.Date(localNow.Year(), localNow.Month(), localNow.Day(), hour, minute, 0, 0, location)
	if !next.After(localNow) {
		next = next.AddDate(0, 0, 1)
	}
	return next
}

func parseCheckTime(value string) (int, int) {
	parsed, err := time.Parse("15:04", value)
	if err != nil {
		return 3, 0
	}
	return parsed.Hour(), parsed.Minute()
}
