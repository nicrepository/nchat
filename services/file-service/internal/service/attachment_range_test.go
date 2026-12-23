package service_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"runtime"
	"testing"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/crypto"
	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/service"
)

// rangeFixture stores one clean, multi-chunk attachment and returns its
// plaintext alongside the fixture, so a test can compare a seek's output against
// the bytes that were actually uploaded.
func rangeFixture(t *testing.T, size int) (*fixture, []byte) {
	t.Helper()
	f := newFixture(t)
	payload := make([]byte, size)
	for i := range payload {
		// A repeating but non-uniform pattern: a wrong offset produces visibly
		// wrong bytes rather than accidentally matching.
		payload[i] = byte('a' + (i*7+i/251)%26)
	}
	f.store.authorized = storedAttachment(t, f, payload, domain.StatusClean)
	return f, payload
}

// A seek followed by a read must produce the plaintext at that offset — the
// property the whole HTTP range contract rests on.
func TestDownloadSeeksToThePlaintextAtAnyOffset(t *testing.T) {
	const size = 3*crypto.ChunkSize + 777
	f, payload := rangeFixture(t, size)

	download, err := f.service.Download(context.Background(), downloadInput(f.store.authorized.ID))
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	defer func() { _ = download.Content.Close() }()

	offsets := []int64{
		0, 1, crypto.ChunkSize - 1, crypto.ChunkSize, crypto.ChunkSize + 1,
		2 * crypto.ChunkSize, 3 * crypto.ChunkSize, size - 1,
	}
	for _, offset := range offsets {
		if got, err := download.Content.Seek(offset, io.SeekStart); err != nil || got != offset {
			t.Fatalf("seek to %d: got %d, %v", offset, got, err)
		}
		window := make([]byte, min(int64(256), size-offset))
		if _, err := io.ReadFull(download.Content, window); err != nil {
			t.Fatalf("read at %d: %v", offset, err)
		}
		if !bytes.Equal(window, payload[offset:offset+int64(len(window))]) {
			t.Fatalf("offset %d returned the wrong plaintext", offset)
		}
	}
}

// The point of the feature: a small range deep in a large file must not pull —
// or decrypt — everything before it. The fake store records the byte offset it
// was asked to read from, so this is checked rather than assumed.
func TestDownloadRangeReadsFromTheOffsetNotTheStart(t *testing.T) {
	const size = 10 * crypto.ChunkSize
	const offset = 9 * crypto.ChunkSize
	f, payload := rangeFixture(t, size)

	download, err := f.service.Download(context.Background(), downloadInput(f.store.authorized.ID))
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	defer func() { _ = download.Content.Close() }()

	if _, err := download.Content.Seek(offset, io.SeekStart); err != nil {
		t.Fatalf("seek: %v", err)
	}
	window := make([]byte, 64)
	if _, err := io.ReadFull(download.Content, window); err != nil {
		t.Fatalf("read: %v", err)
	}
	if !bytes.Equal(window, payload[offset:offset+64]) {
		t.Fatal("wrong plaintext at the offset")
	}

	// One read for the header and one for the chunk. The chunk read has to start
	// at the chunk's own place in the object — reading from zero would mean the
	// ninety chunks before it were fetched and decrypted for nothing.
	_, wantCiphertextOffset, _ := crypto.ChunkLocation(offset)
	offsets := f.objects.rangeReads()
	if len(offsets) != 2 || offsets[0] != 0 || offsets[1] != wantCiphertextOffset {
		t.Fatalf("expected a header read and a read at %d, got %v", wantCiphertextOffset, offsets)
	}
}

// Seeking repeatedly — what a viewer dragging a scrub bar produces — costs one
// storage read per seek. The header is fetched once and reused.
func TestDownloadReusesTheHeaderAcrossSeeks(t *testing.T) {
	const size = 8 * crypto.ChunkSize
	f, payload := rangeFixture(t, size)

	download, err := f.service.Download(context.Background(), downloadInput(f.store.authorized.ID))
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	defer func() { _ = download.Content.Close() }()

	for _, offset := range []int64{7 * crypto.ChunkSize, 2 * crypto.ChunkSize, 5 * crypto.ChunkSize} {
		if _, err := download.Content.Seek(offset, io.SeekStart); err != nil {
			t.Fatalf("seek: %v", err)
		}
		window := make([]byte, 32)
		if _, err := io.ReadFull(download.Content, window); err != nil {
			t.Fatalf("read at %d: %v", offset, err)
		}
		if !bytes.Equal(window, payload[offset:offset+32]) {
			t.Fatalf("offset %d returned the wrong plaintext", offset)
		}
	}

	// One header read plus one chunk read per seek.
	if got := len(f.objects.rangeReads()); got != 4 {
		t.Fatalf("expected 4 ranged reads, got %d: %v", got, f.objects.rangeReads())
	}
}

// Measuring the object is what net/http does before serving anything. It must
// cost nothing: no seek performs I/O, and returning to a position the open
// stream already holds must not reopen it.
func TestSeekingDoesNotTouchStorage(t *testing.T) {
	f, payload := rangeFixture(t, 4096)

	download, err := f.service.Download(context.Background(), downloadInput(f.store.authorized.ID))
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	defer func() { _ = download.Content.Close() }()

	end, err := download.Content.Seek(0, io.SeekEnd)
	if err != nil || end != int64(len(payload)) {
		t.Fatalf("seek to end: got %d, %v", end, err)
	}
	if _, err := download.Content.Seek(0, io.SeekStart); err != nil {
		t.Fatalf("seek to start: %v", err)
	}
	if got := f.objects.rangeReads(); len(got) != 0 {
		t.Fatalf("measuring the object must not read it, got %v", got)
	}

	// And the stream that was opened when the download was created is still the
	// one used, so the ordinary whole-file transfer costs no extra round trip.
	got, err := io.ReadAll(download.Content)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatal("the whole file did not come back intact")
	}
	if reads := f.objects.rangeReads(); len(reads) != 0 {
		t.Fatalf("a read from the start must not use a ranged read, got %v", reads)
	}
}

// The cursor is bounded by the authenticated length, so nothing can move it
// outside the object.
func TestSeekRefusesPositionsOutsideTheObject(t *testing.T) {
	f, payload := rangeFixture(t, 1024)

	download, err := f.service.Download(context.Background(), downloadInput(f.store.authorized.ID))
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	defer func() { _ = download.Content.Close() }()

	tests := []struct {
		name   string
		offset int64
		whence int
	}{
		{"before the start", -1, io.SeekStart},
		{"past the end", int64(len(payload)) + 1, io.SeekStart},
		{"past the end from the end", 1, io.SeekEnd},
		{"before the start from the end", -int64(len(payload)) - 1, io.SeekEnd},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if _, err := download.Content.Seek(tt.offset, tt.whence); !errors.Is(err, domain.ErrInvalidInput) {
				t.Fatalf("expected ErrInvalidInput, got %v", err)
			}
		})
	}

	t.Run("unknown whence", func(t *testing.T) {
		if _, err := download.Content.Seek(0, 99); !errors.Is(err, domain.ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput, got %v", err)
		}
	})

	// Exactly at the end is where a size measurement leaves the cursor, so it is
	// allowed — it simply has nothing to yield.
	if _, err := download.Content.Seek(int64(len(payload)), io.SeekStart); err != nil {
		t.Fatalf("seeking to the end must be allowed: %v", err)
	}
}

// A storage failure on a ranged read is reported as a failure, never as a short
// or empty range that a client would accept as content.
func TestRangedReadReportsStorageFailures(t *testing.T) {
	f, _ := rangeFixture(t, 4*crypto.ChunkSize)

	download, err := f.service.Download(context.Background(), downloadInput(f.store.authorized.ID))
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	defer func() { _ = download.Content.Close() }()

	f.objects.openErr = domain.ErrUnavailable
	if _, err := download.Content.Seek(3*crypto.ChunkSize, io.SeekStart); err != nil {
		t.Fatalf("seek: %v", err)
	}
	if _, err := download.Content.Read(make([]byte, 16)); !errors.Is(err, domain.ErrUnavailable) {
		t.Fatalf("expected ErrUnavailable, got %v", err)
	}
}

// An object that metadata says exists but storage cannot produce is an
// operational failure, not a client-visible "not found": reporting otherwise
// would describe storage to the caller.
func TestRangedReadHidesAMissingObject(t *testing.T) {
	f, _ := rangeFixture(t, 4*crypto.ChunkSize)

	download, err := f.service.Download(context.Background(), downloadInput(f.store.authorized.ID))
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	defer func() { _ = download.Content.Close() }()

	if err := f.objects.Delete(context.Background(), f.store.authorized.StorageObjectKey); err != nil {
		t.Fatalf("remove object: %v", err)
	}
	if _, err := download.Content.Seek(3*crypto.ChunkSize, io.SeekStart); err != nil {
		t.Fatalf("seek: %v", err)
	}
	_, err = download.Content.Read(make([]byte, 16))
	if !errors.Is(err, domain.ErrUnavailable) {
		t.Fatalf("expected ErrUnavailable, got %v", err)
	}
	if errors.Is(err, domain.ErrNotFound) {
		t.Fatal("storage state must not reach the caller")
	}
}

// A tampered chunk fails when it is read at an offset, exactly as it does when
// the file is read whole. Nothing about seeking relaxes integrity.
func TestRangedReadStillFailsOnTamperedContent(t *testing.T) {
	const size = 4 * crypto.ChunkSize
	f, _ := rangeFixture(t, size)

	download, err := f.service.Download(context.Background(), downloadInput(f.store.authorized.ID))
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	defer func() { _ = download.Content.Close() }()

	key, stored := f.objects.only(t)
	_, ciphertextOffset, _ := crypto.ChunkLocation(3 * crypto.ChunkSize)
	tampered := append([]byte(nil), stored...)
	tampered[ciphertextOffset+64] ^= 0xff
	f.objects.replace(key, tampered)

	if _, err := download.Content.Seek(3*crypto.ChunkSize, io.SeekStart); err != nil {
		t.Fatalf("seek: %v", err)
	}
	if _, err := io.ReadAll(download.Content); !errors.Is(err, crypto.ErrCiphertext) {
		t.Fatalf("expected a ciphertext failure, got %v", err)
	}
}

// Seeking into the middle of a chunk decrypts the bytes before the offset and
// discards them. A corrupt chunk therefore has to fail during that discard,
// before anything is handed out — not silently yield whatever the offset landed
// on.
func TestRangedReadFailsWhenSeekingIntoACorruptChunk(t *testing.T) {
	const size = 4 * crypto.ChunkSize
	const offset = 3*crypto.ChunkSize + 4096 // inside chunk 3, not on its boundary
	f, _ := rangeFixture(t, size)

	download, err := f.service.Download(context.Background(), downloadInput(f.store.authorized.ID))
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	defer func() { _ = download.Content.Close() }()

	key, stored := f.objects.only(t)
	_, ciphertextOffset, _ := crypto.ChunkLocation(offset)
	tampered := append([]byte(nil), stored...)
	tampered[ciphertextOffset+32] ^= 0xff
	f.objects.replace(key, tampered)

	if _, err := download.Content.Seek(offset, io.SeekStart); err != nil {
		t.Fatalf("seek: %v", err)
	}
	if _, err := download.Content.Read(make([]byte, 16)); !errors.Is(err, crypto.ErrCiphertext) {
		t.Fatalf("expected a ciphertext failure, got %v", err)
	}
}

func TestVerifiedRangeUsesTheCapturedOriginalAfterStorageChanges(t *testing.T) {
	f, payload := rangeFixture(t, crypto.ChunkSize*2+500)
	digest := sha256.Sum256(payload)
	f.store.authorized.ContentDigest = digest[:]
	f.store.authorized.IntegrityRequired = true
	object, ciphertext := f.objects.only(t)
	ctx := t.Context()
	input := downloadInput(f.store.authorized.ID)
	download, err := f.service.Download(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = download.Content.Close() }()

	f.objects.replace(object, ciphertext[:len(ciphertext)-1])
	const offset = crypto.ChunkSize + 11
	if _, err := download.Content.Seek(offset, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(download.Content)
	if err != nil || !bytes.Equal(got, payload[offset:]) {
		t.Fatal("range was not served from the verified snapshot")
	}
	if _, err := f.service.Download(ctx, input); !errors.Is(err, domain.ErrUnavailable) {
		t.Fatalf("new download did not reject truncation before delivery: %v", err)
	}
}

func TestVerifiedDeliveryRequiresAScanSeal(t *testing.T) {
	f, _ := rangeFixture(t, 32)
	f.store.authorized.IntegrityRequired = true
	if _, err := f.service.Download(t.Context(), downloadInput(f.store.authorized.ID)); !errors.Is(err, domain.ErrUnavailable) {
		t.Fatalf("missing seal did not withhold delivery: %v", err)
	}
}

// sealedRangeFixture is a clean original with its scan seal, delivered through
// the verified snapshot.
func sealedRangeFixture(t *testing.T, size int) (*fixture, []byte, service.AttachmentAuthInput) {
	t.Helper()
	f, payload := rangeFixture(t, size)
	digest := sha256.Sum256(payload)
	f.store.authorized.ContentDigest = digest[:]
	f.store.authorized.IntegrityRequired = true
	return f, payload, downloadInput(f.store.authorized.ID)
}

// Issue #1305: the spool is bounded by bytes, not by a count of four. Small
// originals delivered at the same time — a screen of GIFs, the lightbox, a
// download — no longer exhaust it after the fourth and answer 503.
func TestManySmallVerifiedDeliveriesShareTheSpool(t *testing.T) {
	f, payload, input := sealedRangeFixture(t, 2048)
	opened := make([]io.ReadCloser, 0, 12)
	t.Cleanup(func() {
		for _, content := range opened {
			_ = content.Close()
		}
	})
	for i := range 12 {
		download, err := f.service.Download(t.Context(), input)
		if err != nil {
			t.Fatalf("delivery %d while %d are open: %v", i+1, i, err)
		}
		opened = append(opened, download.Content)
	}
	got, err := io.ReadAll(opened[11])
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("twelfth delivery bytes: %v", err)
	}
}

// A delivery that does not fit the spool waits for room, and gives up only with
// its request; it never answers 503 just because others are in flight.
func TestVerifiedDeliveryWaitsForSpoolRoomWithinItsRequest(t *testing.T) {
	f, payload, input := sealedRangeFixture(t, 2048)
	release := service.HoldSpoolSlotsForTest()
	released := false
	t.Cleanup(func() {
		if !released {
			release()
		}
	})

	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if _, err := f.service.Download(ctx, input); !errors.Is(err, domain.ErrUnavailable) {
		t.Fatalf("a cancelled request did not give up: %v", err)
	}

	done := make(chan []byte, 1)
	go func() {
		download, err := f.service.Download(t.Context(), input)
		if err != nil {
			done <- nil
			return
		}
		defer func() { _ = download.Content.Close() }()
		got, _ := io.ReadAll(download.Content)
		done <- got
	}()
	select {
	case <-done:
		t.Fatal("delivery did not wait for spool room")
	case <-time.After(20 * time.Millisecond):
	}
	release()
	released = true
	if got := <-done; !bytes.Equal(got, payload) {
		t.Fatal("delivery after room freed returned the wrong bytes")
	}
}

// Every byte taken from the budget comes back: on close (twice is harmless),
// and when the original fails verification before delivery.
func TestVerifiedDeliveryReturnsItsSpoolBudget(t *testing.T) {
	f, _, input := sealedRangeFixture(t, 2048)
	download, err := f.service.Download(t.Context(), input)
	if err != nil {
		t.Fatal(err)
	}
	if service.SpoolBudgetIsFreeForTest() {
		t.Fatal("an open delivery holds no budget")
	}
	if err := download.Content.Close(); err != nil {
		t.Fatal(err)
	}
	_ = download.Content.Close()
	if !service.SpoolBudgetIsFreeForTest() {
		t.Fatal("a closed delivery kept its budget")
	}

	object, ciphertext := f.objects.only(t)
	f.objects.replace(object, ciphertext[:len(ciphertext)-1])
	if _, err := f.service.Download(t.Context(), input); !errors.Is(err, domain.ErrUnavailable) {
		t.Fatalf("a truncated original was delivered: %v", err)
	}
	if !service.SpoolBudgetIsFreeForTest() {
		t.Fatal("a refused delivery kept its budget")
	}
}

// The /tmp sizing in the deploy (scripts/ci/test_clamav_guardian_contract.py,
// SNAPSHOT_MIN_BYTES) is four of the largest NCF1 objects. The byte budget must
// stay exactly that number, or the volume and the code disagree.
func TestSpoolBudgetMatchesTheDeploySizing(t *testing.T) {
	if got := service.SpoolBudgetBytesForTest(); got != 2_148_008_048 {
		t.Fatalf("spool budget = %d, the deploy is sized for 2148008048", got)
	}
}

// Issue #1305, the queue: a large original waiting for room must not hold back
// small ones that fit. With the spool's large room taken and one more large
// original queued, a small delivery is still served at once — and it does not
// jump ahead of the large one either: the large one is first in line for the
// room it waits for.
func TestALargeOriginalWaitingDoesNotHoldBackSmallOnes(t *testing.T) {
	largest := service.LargestSpooledObjectForTest()
	var held []func()
	t.Cleanup(func() {
		for _, release := range held {
			release()
		}
	})
	// Three large originals and one small one in flight: a fourth large one
	// no longer fits, while another small one still does.
	for _, size := range []int64{largest, largest, largest, 1 << 20} {
		release, err := service.AcquireSpoolForTest(t.Context(), size)
		if err != nil {
			t.Fatalf("original of %d bytes: %v", size, err)
		}
		held = append(held, release)
	}

	waiting := make(chan func(), 1)
	go func() {
		release, err := service.AcquireSpoolForTest(t.Context(), largest)
		if err != nil {
			waiting <- nil
			return
		}
		waiting <- release
	}()
	select {
	case <-waiting:
		t.Fatal("a fourth large original found room it should wait for")
	case <-time.After(20 * time.Millisecond):
	}

	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	small, err := service.AcquireSpoolForTest(ctx, 400<<10)
	if err != nil {
		t.Fatalf("a small original waited behind a large one: %v", err)
	}
	small()

	held[0]()
	held = held[1:]
	release := <-waiting
	if release == nil {
		t.Fatal("the queued large original never got its room")
	}
	held = append(held, release)
}

// A small original may borrow free room in the large lane when its own lane is
// full — but never ahead of a large original already waiting there.
func TestASmallOriginalBorrowsOnlyRoomNobodyIsWaitingFor(t *testing.T) {
	largest := service.LargestSpooledObjectForTest()
	var held []func()
	t.Cleanup(func() {
		for _, release := range held {
			release()
		}
	})
	held = append(held, service.HoldSmallSpoolLaneForTest())
	for range 2 {
		release, err := service.AcquireSpoolForTest(t.Context(), largest)
		if err != nil {
			t.Fatal(err)
		}
		held = append(held, release)
	}

	borrowed, err := service.AcquireSpoolForTest(t.Context(), 1<<20)
	if err != nil {
		t.Fatalf("a small original could not borrow free room: %v", err)
	}

	waiting := make(chan func(), 1)
	go func() {
		release, err := service.AcquireSpoolForTest(t.Context(), largest)
		if err != nil {
			waiting <- nil
			return
		}
		waiting <- release
	}()
	deadline := time.Now().Add(5 * time.Second)
	for !service.LargeSpoolLaneHasWaitersForTest() {
		if time.Now().After(deadline) {
			t.Fatal("the large original never queued")
		}
		runtime.Gosched()
	}

	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Millisecond)
	defer cancel()
	if _, err := service.AcquireSpoolForTest(ctx, 1<<20); err == nil {
		t.Fatal("a small original overtook a large one waiting for the same room")
	}

	borrowed()
	release := <-waiting
	if release == nil {
		t.Fatal("the waiting large original never got its room")
	}
	held = append(held, release)
}

// Format inspection walks a ZIP member by member, each a short seek forward
// (#1358). A reader marked for it keeps the open stream across those seeks
// instead of paying a storage range per member; a download does not (above).
func TestInspectionReaderSkipsShortForwardSeeksOnTheOpenStream(t *testing.T) {
	const size = 8 * crypto.ChunkSize
	f, payload := rangeFixture(t, size)

	download, err := f.service.Download(context.Background(), downloadInput(f.store.authorized.ID))
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	content := service.SequentialInspectionForTest(download.Content)
	defer func() { _ = content.Close() }()

	for _, offset := range []int64{100, crypto.ChunkSize + 7, 3 * crypto.ChunkSize, 6*crypto.ChunkSize + 1} {
		if _, err := content.Seek(offset, io.SeekStart); err != nil {
			t.Fatalf("seek: %v", err)
		}
		window := make([]byte, 32)
		if _, err := io.ReadFull(content, window); err != nil {
			t.Fatalf("read at %d: %v", offset, err)
		}
		if !bytes.Equal(window, payload[offset:offset+32]) {
			t.Fatalf("offset %d returned the wrong plaintext", offset)
		}
	}
	if got := f.objects.rangeReads(); len(got) != 0 {
		t.Fatalf("forward seeks opened storage ranges: %v", got)
	}

	// Backwards still reopens at the cursor.
	if _, err := content.Seek(crypto.ChunkSize, io.SeekStart); err != nil {
		t.Fatalf("seek back: %v", err)
	}
	window := make([]byte, 32)
	if _, err := io.ReadFull(content, window); err != nil || !bytes.Equal(window, payload[crypto.ChunkSize:crypto.ChunkSize+32]) {
		t.Fatalf("read after seeking back: %v", err)
	}
	if got := f.objects.rangeReads(); len(got) == 0 {
		t.Fatal("seeking back did not open a range")
	}
}
