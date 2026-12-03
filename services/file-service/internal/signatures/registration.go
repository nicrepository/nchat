package signatures

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"time"
)

// Registry is the PostgreSQL authority for verified generations. Registration
// never approves a scan; it only lets the verifier accept receipts that name it.
type Registry interface {
	Register(ctx context.Context, m Manifest) error
	// Retire bounds the validity of generations older than the one the Guardian loaded.
	Retire(ctx context.Context, loaded string) error
}

var ErrRegistrationPending = errors.New("signature generation awaiting registration")

// Overridden only by tests; the updater wait itself is RegistrationWait.
var registrationPoll = 5 * time.Second

type pendingRecord struct {
	Generation string `json:"generation"`
}

// An attestation only orders activation after registration. It is availability
// evidence: the database remains the sole authority for receipts.
type attestation struct {
	Generation   string    `json:"generation"`
	RegisteredAt time.Time `json:"registered_at"`
}

func (s Store) registrations() string { return filepath.Join(s.Root, "registrations") }

func (s Store) pendingGeneration() (string, error) {
	var p pendingRecord
	if err := readJSON(filepath.Join(s.Root, "pending.json"), &p); err != nil {
		return "", err
	}
	if !ValidGeneration(p.Generation) {
		return "", ErrUntrusted
	}
	return p.Generation, nil
}

func attested(dir, id string) bool {
	var a attestation
	return ValidGeneration(id) && readJSON(filepath.Join(dir, id), &a) == nil && a.Generation == id
}

// Register verifies a private copy of the active and pending generations, records
// them in the database and only then attests them. Nothing on the shared volume
// is trusted: identity, signatures, engine and age are recomputed from the copy.
func (s Store) Register(ctx context.Context, attestations string, now time.Time, age time.Duration, db Registry) error {
	published, err := s.publishedGenerations()
	if err != nil {
		return err
	}
	var errs []error
	for _, id := range published {
		errs = append(errs, s.registerGeneration(ctx, attestations, id, now, age, db))
	}
	errs = append(errs, s.retireSuperseded(ctx, db))
	if err = errors.Join(errs...); err != nil {
		return err
	}
	return pruneAttestations(attestations, published)
}

// Active first: registering a pending successor first would make the active
// generation look like a downgrade to the database.
func (s Store) publishedGenerations() ([]string, error) {
	var ids []string
	state, err := s.State()
	if err == nil {
		ids = append(ids, state.Active)
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	pending, err := s.pendingGeneration()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if err == nil && (len(ids) == 0 || ids[0] != pending) {
		ids = append(ids, pending)
	}
	if len(ids) == 0 {
		return nil, os.ErrNotExist
	}
	return ids, nil
}

func (s Store) registerGeneration(ctx context.Context, attestations, id string, now time.Time, age time.Duration, db Registry) error {
	if attested(attestations, id) {
		return nil
	}
	private, err := os.MkdirTemp("", "clamav-registration-")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(private) }()
	m, err := s.Snapshot(ctx, id, filepath.Join(private, "generation"), now, age)
	if err != nil {
		return err
	}
	if err = db.Register(ctx, m); err != nil {
		return err
	}
	return atomicJSON(attestations, id, attestation{Generation: id, RegisteredAt: now.UTC()})
}

func (s Store) retireSuperseded(ctx context.Context, db Registry) error {
	loaded, err := s.loadedGeneration()
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return db.Retire(ctx, loaded)
}

func pruneAttestations(dir string, keep []string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !ValidGeneration(entry.Name()) || contains(keep, entry.Name()) {
			continue
		}
		if err = os.Remove(filepath.Join(dir, entry.Name())); err != nil {
			return err
		}
	}
	return syncDir(dir)
}

func contains(values []string, value string) bool {
	for _, v := range values {
		if v == value {
			return true
		}
	}
	return false
}

// publishPending makes a verified generation available to the registrar without
// activating it. Caller holds the publisher lock; the candidate holds manifest.json.
func (s Store) publishPending(candidate string, m Manifest) error {
	state, err := s.State()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err = s.checkAdvance(state.Active, candidate, m); err != nil {
		return err
	}
	if err = s.publishFiles(candidate, m); err != nil {
		return err
	}
	return atomicJSON(s.Root, "pending.json", pendingRecord{Generation: m.ID()})
}

// activateRegistered waits without the lock, so the registrar and Guardian keep
// working, then rechecks the pointer and the published bytes under the lock.
func (s Store) activateRegistered(ctx context.Context, m Manifest, now time.Time) error {
	if err := s.awaitRegistration(ctx, m.ID()); err != nil {
		return err
	}
	return s.WithLock(func() error {
		pending, err := s.pendingGeneration()
		if err != nil {
			return err
		}
		if pending != m.ID() {
			return ErrUntrusted
		}
		if err = s.Promote(filepath.Join(s.Root, pending), m, now); err != nil {
			return err
		}
		if err = os.Remove(filepath.Join(s.Root, "pending.json")); err != nil {
			return err
		}
		return s.prune()
	})
}

func (s Store) awaitRegistration(ctx context.Context, id string) error {
	wait, cancel := context.WithTimeout(ctx, s.RegistrationWait)
	defer cancel()
	tick := time.NewTicker(registrationPoll)
	defer tick.Stop()
	for !attested(s.registrations(), id) {
		select {
		case <-wait.Done():
			return ErrRegistrationPending
		case <-tick.C:
		}
	}
	return nil
}
