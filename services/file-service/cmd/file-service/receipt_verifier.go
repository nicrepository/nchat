package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/nicrepository/nchat/libs/go/platform/httpserver"
	"github.com/nicrepository/nchat/services/file-service/internal/config"
	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/storage"
)

func receiptProbePort() int {
	if raw := os.Getenv("FILE_MALWARE_RECEIPT_PROBE_PORT"); raw != "" {
		port, _ := strconv.Atoi(raw)
		return port
	}
	return 8084
}

func verifierProbe(pool storage.Pool) func(context.Context, string) bool {
	return func(ctx context.Context, path string) bool {
		if path == "/healthz" {
			return true
		}
		var ready bool
		return pool.QueryRow(ctx, "SELECT files.scan_verifier_ready()").Scan(&ready) == nil && ready
	}
}

func runReceiptVerifier(cfg config.Config) error {
	identity, err := cfg.ReceiptVerifierIdentity.Server()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	pool, err := storage.OpenReceiptDB(ctx, cfg.DatabaseURL, 5, 4)
	if err != nil {
		return err
	}
	defer pool.Close()
	if err := checkVerifierIdentity(ctx, pool); err != nil {
		return err
	}
	transactions, ok := storage.TransactionPoolFrom(pool)
	if !ok {
		return domain.ErrDependenciesUnavailable
	}
	fence := storage.NewPGXAttachmentFence(nil, transactions, slog.Default())
	probes, err := httpserver.ListenLocalProbes(receiptProbePort(), verifierProbe(pool))
	if err != nil {
		return err
	}
	defer func() { _ = probes.Close() }()
	return httpserver.RunTLS(&http.Server{
		Addr: ":" + strconv.Itoa(cfg.Port), TLSConfig: identity, Handler: storage.ReceiptHandler(fence),
		ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second, WriteTimeout: 8 * time.Second,
		MaxHeaderBytes: 4096,
	}, slog.Default())
}

func checkVerifierIdentity(ctx context.Context, pool storage.Pool) error {
	var allowed bool
	err := pool.QueryRow(ctx, `SELECT pg_has_role(current_user,'nchat_scan_verifier','USAGE')
  AND NOT pg_has_role(current_user,'nchat_app','MEMBER')
  AND NOT pg_has_role(current_user,'nchat_file_ingest','MEMBER')
  AND NOT pg_has_role(current_user,'nchat_scan_worker','MEMBER')`).Scan(&allowed)
	if err != nil || !allowed {
		return errors.New("receipt verifier requires its dedicated PostgreSQL identity")
	}
	return nil
}
