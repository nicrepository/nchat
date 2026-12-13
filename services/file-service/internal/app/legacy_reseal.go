package app

import (
	"context"
	"errors"
	"os"
	"strconv"
	"time"

	platformlog "github.com/nicrepository/nchat/libs/go/platform/log"
	"github.com/nicrepository/nchat/services/file-service/internal/config"
	"github.com/nicrepository/nchat/services/file-service/internal/crypto"
	"github.com/nicrepository/nchat/services/file-service/internal/filepolicy"
	"github.com/nicrepository/nchat/services/file-service/internal/service"
	"github.com/nicrepository/nchat/services/file-service/internal/storage"
)

// RunLegacyReseal is FILE_BOOT_MODE=legacy-reseal: a one-shot Job that puts the
// unsealed legacy backlog back through the scan pipeline (migration 000026).
//
//	FILE_LEGACY_RESEAL_DRY_RUN=true    decrypt, hash and inspect only; no writes
//	FILE_LEGACY_RESEAL_LIMIT=N         stop after N candidates (0 = all)
//	FILE_LEGACY_RESEAL_MAX_PENDING=N   requeue only while fewer than N scans wait (default 10)
func RunLegacyReseal(ctx context.Context, cfg config.Config) (service.LegacyResealReport, error) {
	logger := platformlog.New(cfg.ServiceName, cfg.Env)
	keys, err := crypto.NewKeyring(cfg.EncryptionMasterKeyID, cfg.EncryptionMasterKey, cfg.EncryptionPreviousKeys)
	if err != nil {
		return service.LegacyResealReport{}, err
	}
	objects, err := attachmentObjects(cfg, false)
	if err != nil {
		return service.LegacyResealReport{}, err
	}
	openDB := storage.OpenDBWithMaxConns
	if cfg.MalwareScanReceipts {
		openDB = storage.OpenReceiptDB
	}
	pool, err := openDB(ctx, cfg.DatabaseURL, cfg.DBConnectTimeoutSeconds, 2)
	if err != nil {
		return service.LegacyResealReport{}, err
	}
	defer pool.Close()
	if err := checkResealIdentity(ctx, pool); err != nil {
		return service.LegacyResealReport{}, err
	}
	resealer := service.NewLegacyResealer(objects, keys, storage.NewPGXLegacyResealStore(pool),
		filepolicy.Profiles{Data: cfg.EnterpriseDataEnabled, Office: cfg.EnterpriseOfficeEnabled, Archives: cfg.EnterpriseArchivesEnabled},
		logger)
	resealer.DryRun = envBool("FILE_LEGACY_RESEAL_DRY_RUN")
	resealer.Limit = envInt("FILE_LEGACY_RESEAL_LIMIT", 0)
	resealer.MaxPending = int64(envInt("FILE_LEGACY_RESEAL_MAX_PENDING", 10))
	started := time.Now()
	report, err := resealer.Run(ctx)
	logger.Info("legacy reseal finished", "dry_run", resealer.DryRun, "seen", report.Seen,
		"resealed", report.Resealed, "already_sealed", report.AlreadySealed, "skipped", report.Skipped,
		"missing", report.Missing, "refused", report.Refused, "failed", report.Failed,
		"duration_seconds", int(time.Since(started).Seconds()))
	return report, err
}

// The reseal runs as the ingest identity only: never as the runtime app, the
// scanner or the verifier, which must stay unable to touch the content seal.
func checkResealIdentity(ctx context.Context, pool storage.Pool) error {
	var allowed bool
	err := pool.QueryRow(ctx, `SELECT pg_has_role(current_user,'nchat_file_ingest','USAGE')
  AND NOT pg_has_role(current_user,'nchat_scan_worker','MEMBER')
  AND NOT pg_has_role(current_user,'nchat_scan_verifier','MEMBER')`).Scan(&allowed)
	if err != nil || !allowed {
		return errors.New("legacy reseal requires the dedicated ingest PostgreSQL identity")
	}
	return nil
}

func envBool(name string) bool {
	v, err := strconv.ParseBool(os.Getenv(name))
	return err == nil && v
}

func envInt(name string, fallback int) int {
	v, err := strconv.Atoi(os.Getenv(name))
	if err != nil || v < 0 {
		return fallback
	}
	return v
}
