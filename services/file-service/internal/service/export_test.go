package service

import (
	"context"
	"io"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/crypto"
	"github.com/nicrepository/nchat/services/file-service/internal/domain"
)

// PreviewTuning is the worker's timing and budget configuration, exposed so a
// test can assert the relationship between the constants rather than restate
// their values.
//
// The relationship is what matters: a lease shorter than the work it protects
// hands a row that is still being rendered to a second worker. The constants
// themselves are free to change; the inequality between them is not.
type PreviewTuning struct {
	BatchSize           int
	MaxRenderAttempts   int
	JobTimeout          time.Duration
	CompensationTimeout time.Duration
	LeaseMargin         time.Duration
	Lease               time.Duration
}

// ScanTuning is the antimalware worker's timing configuration, exposed for the
// same reason PreviewTuning is: the relationship between the values is the
// safety property, not the values themselves. A lease that does not outlive a
// scan and its verdict write hands a row that is still being streamed to the
// daemon to a second worker.
//
// Unlike PreviewTuning it is read from a *built service* rather than from the
// package's constants, because the budget is the operator's now: asserting the
// constants would prove nothing about what the running worker actually uses.
type ScanTuning struct {
	BatchSize     int
	JobTimeout    time.Duration
	ResultTimeout time.Duration
	LeaseMargin   time.Duration
	Lease         time.Duration
}

// TuningForTest reports the timing this service instance actually runs with.
func (s *MalwareScanService) TuningForTest() ScanTuning {
	return ScanTuning{
		BatchSize:     scanBatchSize,
		JobTimeout:    s.jobTimeout,
		ResultTimeout: scanResultTimeout,
		LeaseMargin:   scanLeaseMargin,
		Lease:         s.lease,
	}
}

// PreviewTuningForTest reports the constants the preview job runs with.
func PreviewTuningForTest() PreviewTuning {
	return PreviewTuning{
		BatchSize:           previewBatchSize,
		MaxRenderAttempts:   previewMaxRenderAttempts,
		JobTimeout:          previewJobTimeout,
		CompensationTimeout: previewCompensationTimeout,
		LeaseMargin:         previewLeaseMargin,
		Lease:               previewLease,
	}
}

func (s *MalwareScanService) ResetScanCooldownForTest() { s.cooldownUntil.Store(0) }

func (s *MalwareScanService) ResetScanQueueRefreshForTest() { s.nextDepthRefresh.Store(0) }

// HoldSpoolSlotsForTest takes the whole spool budget, as deliveries of four
// of the largest originals in flight would, and returns the function that
// gives it back.
func HoldSpoolSlotsForTest() func() {
	large, small := laneSizes()
	if !spoolLargeLane.TryAcquire(large) || !spoolSmallLane.TryAcquire(small) {
		panic("spool budget already in use")
	}
	return func() {
		spoolLargeLane.Release(large)
		spoolSmallLane.Release(small)
	}
}

func laneSizes() (large, small int64) {
	large = 3 * crypto.CiphertextSize(domain.MaxMaxUploadBytes)
	return large, spoolBudgetBytes - large
}

// SpoolBudgetIsFreeForTest reports whether every byte of the spool budget has
// been given back.
func SpoolBudgetIsFreeForTest() bool {
	large, small := laneSizes()
	if !spoolLargeLane.TryAcquire(large) {
		return false
	}
	spoolLargeLane.Release(large)
	if !spoolSmallLane.TryAcquire(small) {
		return false
	}
	spoolSmallLane.Release(small)
	return true
}

// HoldPreviewVerificationSlotsForTest takes every slot that bounds original
// verifications for previews and returns one release per slot.
func HoldPreviewVerificationSlotsForTest() []func() {
	releases := make([]func(), 0, cap(previewVerificationSlots))
	for range cap(previewVerificationSlots) {
		previewVerificationSlots <- struct{}{}
		releases = append(releases, func() { <-previewVerificationSlots })
	}
	return releases
}

// SpoolBudgetBytesForTest is the spool budget in bytes.
func SpoolBudgetBytesForTest() int64 { return spoolBudgetBytes }

// AcquireSpoolForTest reserves spool room for an original of the given
// ciphertext size, exactly as a delivery does.
func AcquireSpoolForTest(ctx context.Context, ciphertextBytes int64) (func(), error) {
	return acquireSpool(ctx, ciphertextBytes)
}

// LargestSpooledObjectForTest is the ciphertext size of the largest original.
func LargestSpooledObjectForTest() int64 { return crypto.CiphertextSize(domain.MaxMaxUploadBytes) }

// HoldSmallSpoolLaneForTest fills the small lane and returns its release.
func HoldSmallSpoolLaneForTest() func() {
	_, small := laneSizes()
	if !spoolSmallLane.TryAcquire(small) {
		panic("small spool lane already in use")
	}
	return func() { spoolSmallLane.Release(small) }
}

// LargeSpoolLaneHasWaitersForTest reports whether an original is queued in the
// large lane: with room left, only a queue makes TryAcquire refuse.
func LargeSpoolLaneHasWaitersForTest() bool {
	if spoolLargeLane.TryAcquire(1) {
		spoolLargeLane.Release(1)
		return false
	}
	return true
}

// SequentialInspectionForTest marks a stored-object reader the way format
// inspection does (#1358).
func SequentialInspectionForTest(r io.ReadSeekCloser) io.ReadSeekCloser {
	return sequentialInspection(r)
}
