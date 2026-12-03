package app

import (
	"context"
	"log/slog"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/config"
	"github.com/nicrepository/nchat/services/file-service/internal/converter"
	"github.com/nicrepository/nchat/services/file-service/internal/crypto"
	httpapi "github.com/nicrepository/nchat/services/file-service/internal/http"
	"github.com/nicrepository/nchat/services/file-service/internal/preview"
	"github.com/nicrepository/nchat/services/file-service/internal/service"
	"github.com/nicrepository/nchat/services/file-service/internal/storage"
)

func attachmentObjects(cfg config.Config, writes bool) (*storage.SeaweedFSStore, error) {
	timeout := time.Duration(cfg.SeaweedFSTimeoutSeconds) * time.Second
	if cfg.MalwareScanReceipts || cfg.SeaweedFSFilerAuthDir != "" {
		return storage.NewPinnedSeaweedFSStore(cfg.SeaweedFSFilerURL, timeout, cfg.SeaweedFSFilerAuthDir, writes,
			storage.FilerTLS{ServerName: cfg.SeaweedFSFilerTLSServerName, CAFile: cfg.SeaweedFSFilerCAFile})
	}
	return storage.NewSeaweedFSStore(cfg.SeaweedFSFilerURL, timeout)
}

func (a *App) wireWorker(cfg config.Config, metrics *httpapi.AttachmentMetrics, router *httpapi.RouterDependencies, deps appDependencies) error {
	keys, err := crypto.NewKeyring(cfg.EncryptionMasterKeyID, cfg.EncryptionMasterKey, cfg.EncryptionPreviousKeys)
	if err != nil {
		return err
	}
	objects, err := attachmentObjects(cfg, cfg.BootMode != "scan-worker")
	if err != nil {
		return err
	}
	if a.pool == nil {
		return errDependenciesUnavailable
	}
	fence, err := deps.attachmentFence(a.pool, a.Logger)
	if err != nil {
		return errDependenciesUnavailable
	}
	router.ReadinessPinger = a.pool
	router.StoragePinger = objects
	if cfg.BootMode == "scan-worker" {
		a.startMalwareScanWorker(cfg, a.pool, fence, objects, keys, metrics, a.Logger)
		if a.scanDone == nil {
			return errDependenciesUnavailable
		}
		return nil
	}
	client, err := converter.NewClient(cfg.DocumentConverterURL, time.Duration(cfg.DocumentConverterTimeoutSeconds)*time.Second)
	if err != nil {
		return err
	}
	a.startPreviewWorker(service.NewPreviewService(storage.NewPGXPreviewStore(a.pool), objects, keys,
		preview.NewWithDocumentConverter(client), fence, storage.NewPGXObjectCleanupStore(a.pool), metrics, a.Logger), a.Logger)
	return nil
}

// StopWorkers cancels acquisition at SIGTERM, before the HTTP drain starts.
// Shutdown subsequently waits for completion before releasing pools and the bus.
func (a *App) StopWorkers(context.Context) error {
	for _, cancel := range []context.CancelFunc{a.scanCancel, a.previewCancel, a.cleanupCancel, a.draftExpiryCancel, a.linkScanCancel} {
		if cancel != nil {
			cancel()
		}
	}
	return nil
}

func (a *App) openPool(cfg config.Config, deps appDependencies) error {
	if !needsDatabase(cfg) {
		return nil
	}
	if deps.openDB == nil {
		return errDependenciesUnavailable
	}
	pool, err := deps.openDB(context.Background(), cfg.DatabaseURL, cfg.DBConnectTimeoutSeconds, cfg.DBMaxConnections)
	if err != nil {
		return errDependenciesUnavailable
	}
	if cfg.MalwareScanReceipts && !receiptDatabaseIdentity(pool, cfg) {
		pool.Close()
		return errDependenciesUnavailable
	}
	a.pool = pool
	return nil
}

func (deps appDependencies) attachmentFence(pool storage.Pool, logger *slog.Logger) (storage.AttachmentFencing, error) {
	if deps.openFence == nil {
		return nil, errDependenciesUnavailable
	}
	return deps.openFence(pool, logger)
}

func receiptDatabaseIdentity(pool storage.Pool, cfg config.Config) bool {
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(cfg.DBConnectTimeoutSeconds)*time.Second)
	defer cancel()
	query := `SELECT pg_has_role(current_user,'nchat_file_ingest','USAGE')
	 AND NOT pg_has_role(current_user,'nchat_scan_worker','MEMBER')
  AND NOT pg_has_role(current_user,'nchat_scan_verifier','MEMBER')`
	if cfg.BootMode == "scan-worker" {
		query = `SELECT pg_has_role(current_user,'nchat_scan_worker','USAGE')
		 AND NOT pg_has_role(current_user,'nchat_file_ingest','MEMBER')
		 AND NOT pg_has_role(current_user,'nchat_app','MEMBER')
   AND NOT pg_has_role(current_user,'nchat_scan_verifier','MEMBER')`
	}
	var authorized bool
	return pool.QueryRow(ctx, query).Scan(&authorized) == nil && authorized
}
