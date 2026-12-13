package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/nicrepository/nchat/libs/go/platform/httpserver"
	"github.com/nicrepository/nchat/services/file-service/internal/app"
	"github.com/nicrepository/nchat/services/file-service/internal/config"
)

// shutdownWithBudget gives cleanup the remainder of the process's termination
// budget instead of an unbounded context.
//
// The HTTP drain can consume most of terminationGracePeriodSeconds; whatever it
// leaves is all the time this has, and a context.Background() here meant the
// kubelet could SIGKILL the process mid-cleanup. Its own function because main
// ends in log.Fatalf, which exits without running deferred calls.
func shutdownWithBudget(application *app.App) {
	ctx, cancel := httpserver.CleanupContext()
	defer cancel()
	_ = application.Shutdown(ctx)
}

func runProbeCommand(args []string) bool {
	if len(args) != 1 {
		return false
	}
	path, probe := strings.CutPrefix(args[0], "--receipt-probe=")
	if !probe {
		return false
	}
	if httpserver.CheckLocalProbe(receiptProbePort(), path) != nil {
		log.Fatal("receipt verifier probe failed")
	}
	return true
}

func main() {
	if runProbeCommand(os.Args[1:]) {
		return
	}
	cfg := config.Load()
	if cfg.BootMode == "receipt-verifier" {
		if err := runReceiptVerifier(cfg); err != nil {
			log.Fatal("receipt verifier unavailable")
		}
		return
	}
	if cfg.BootMode == "legacy-reseal" {
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		report, err := app.RunLegacyReseal(ctx, cfg)
		stop()
		if err != nil || report.Failed > 0 {
			log.Fatalf("legacy reseal incomplete: failed=%d error=%v", report.Failed, err)
		}
		return
	}
	if err := cfg.Validate(); err != nil {
		log.Fatalf("%s configuration invalid: %v", cfg.ServiceName, err)
	}
	application, err := app.New(cfg)
	if err != nil {
		log.Fatalf("%s initialization failed: %v", cfg.ServiceName, err)
	}
	addr := ":" + strconv.Itoa(cfg.Port)
	httpServer := &http.Server{
		Addr:              addr,
		Handler:           application.Handler,
		ReadHeaderTimeout: time.Duration(cfg.ReadHeaderTimeoutSeconds) * time.Second,
		ReadTimeout:       time.Duration(cfg.ReadTimeoutSeconds) * time.Second,
		WriteTimeout:      time.Duration(cfg.WriteTimeoutSeconds) * time.Second,
	}

	application.Logger.Info("service starting", "port", cfg.Port)
	serveErr := httpserver.RunWithOptions(httpServer, application.Logger, httpserver.Options{
		OnShutdown: application.StopWorkers,
	})
	shutdownWithBudget(application)
	if serveErr != nil && serveErr != http.ErrServerClosed {
		log.Fatalf("%s failed: %v", cfg.ServiceName, serveErr)
	}
}
