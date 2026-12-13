package signatures

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

const registrationAge = 24 * time.Hour

// fakeTools replaces clamd, sigtool, clamscan and freshclam through PATH. The
// helper passes a fixed environment to children, so control is via files.
func fakeTools(t *testing.T) string {
	t.Helper()
	// The isolated runner exercises the official ClamAV tools on a noexec /tmp,
	// where fake executables cannot run. These fake-tool cases run (and count
	// towards coverage) in the regular unit suite instead.
	if os.Getenv("NCHAT_CLAMAV_ISOLATED_TEST") == "true" {
		t.Skip("fake signature tools are exercised by the regular unit suite")
	}
	dir := t.TempDir()
	scripts := map[string]string{
		"clamd":    "echo 'ClamAV " + Engine + "/1/fixture'",
		"clamscan": "exit 0",
		"sigtool": `c="$(dirname "$0")"
[ -f "$c/reject" ] && exit 1
if [ -f "$c/swap" ]; then target="$(cat "$c/swap")"; rm -f "$c/swap"; chmod 600 "$target"; printf 'replaced' >> "$target"; fi
exit 0`,
		"freshclam": `c="$(dirname "$0")"
for a in "$@"; do case "$a" in --datadir=*) d="${a#--datadir=}";; esac; done
cp "$(cat "$c/source")"/*.cvd "$d"/`,
	}
	for name, body := range scripts {
		requireSuccess(t, os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+body+"\n"), 0700)) //nolint:gosec // Test-only fake executable.
	}
	t.Setenv("PATH", dir)
	return dir
}

func writeGeneration(t *testing.T, dir string, version int, stamp time.Time) {
	t.Helper()
	requireSuccess(t, os.MkdirAll(dir, 0700))
	for _, name := range databaseNames {
		writeFixture(t, filepath.Join(dir, name), fmt.Sprintf("ClamAV-VDB:date:%d:1:90:hash:sig:builder:%d", version, stamp.Unix()))
	}
}

func publishedStore(t *testing.T) (Store, Manifest) {
	t.Helper()
	store := Store{Root: t.TempDir()}
	candidate := filepath.Join(store.Root, ".candidate-a")
	writeGeneration(t, candidate, 42, time.Now().Add(-time.Hour))
	m, err := Verify(context.Background(), candidate, time.Now().UTC(), registrationAge)
	requireSuccess(t, err)
	requireSuccess(t, store.WithLock(func() error { return store.Promote(candidate, m, time.Now().UTC()) }))
	return store, m
}

func stagedSuccessor(t *testing.T, store Store) Manifest {
	t.Helper()
	candidate := filepath.Join(store.Root, ".candidate-b")
	writeGeneration(t, candidate, 43, time.Now().Add(-30*time.Minute))
	m, err := Verify(context.Background(), candidate, time.Now().UTC(), registrationAge)
	requireSuccess(t, err)
	requireSuccess(t, atomicJSON(candidate, "manifest.json", m))
	requireSuccess(t, store.WithLock(func() error { return store.publishPending(candidate, m) }))
	return m
}

type fakeRegistry struct {
	registered, retired []string
	err                 error
}

func (f *fakeRegistry) Register(_ context.Context, m Manifest) error {
	if f.err != nil {
		return f.err
	}
	f.registered = append(f.registered, m.ID())
	return nil
}

func (f *fakeRegistry) Retire(_ context.Context, loaded string) error {
	f.retired = append(f.retired, loaded)
	return f.err
}

func TestRegisterActiveThenPendingAndRetireLoaded(t *testing.T) {
	fakeTools(t)
	store, active := publishedStore(t)
	pending := stagedSuccessor(t, store)
	requireSuccess(t, store.Acknowledge(Evidence{Generation: active.ID(), LoadedAt: time.Now().UTC()}))
	attestations := t.TempDir()
	db := &fakeRegistry{}
	requireSuccess(t, store.Register(context.Background(), attestations, time.Now().UTC(), registrationAge, db))
	if fmt.Sprint(db.registered) != fmt.Sprint([]string{active.ID(), pending.ID()}) || fmt.Sprint(db.retired) != fmt.Sprint([]string{active.ID()}) {
		t.Fatalf("registered %v retired %v", db.registered, db.retired)
	}
	if !attested(attestations, active.ID()) || !attested(attestations, pending.ID()) {
		t.Fatal("committed registrations were not attested")
	}
	// Attested generations are not re-verified; retirement stays idempotent.
	requireSuccess(t, store.Register(context.Background(), attestations, time.Now().UTC(), registrationAge, db))
	if len(db.registered) != 2 || len(db.retired) != 2 {
		t.Fatal("attested generation registered twice")
	}
}

func TestRegisterFailuresLeaveNoAttestation(t *testing.T) {
	for name, tamper := range map[string]func(t *testing.T, tools string, store Store, m Manifest){
		"tampered bytes": func(t *testing.T, _ string, store Store, m Manifest) {
			path := filepath.Join(store.Root, m.ID(), "daily.cvd")
			requireSuccess(t, os.Chmod(path, 0600))
			requireSuccess(t, os.WriteFile(path, []byte(fmt.Sprintf("ClamAV-VDB:date:42:1:90:hash:sig:builder:%d%0500d", time.Now().Unix(), 1)), 0600))
		},
		"invalid signature": func(t *testing.T, tools string, _ Store, _ Manifest) {
			requireSuccess(t, os.WriteFile(filepath.Join(tools, "reject"), nil, 0600))
		},
		"symlinked database": func(t *testing.T, _ string, store Store, m Manifest) {
			path := filepath.Join(store.Root, m.ID(), "daily.cvd")
			requireSuccess(t, os.Remove(path))
			requireSuccess(t, os.Symlink(filepath.Join(store.Root, m.ID(), "main.cvd"), path))
		},
		"special file": func(t *testing.T, _ string, store Store, m Manifest) {
			path := filepath.Join(store.Root, m.ID(), "daily.cvd")
			requireSuccess(t, os.Remove(path))
			requireSuccess(t, syscall.Mkfifo(path, 0600))
		},
		"divergent identity": func(t *testing.T, _ string, store Store, m Manifest) {
			other := Manifest{Engine: Engine, Hashes: m.Hashes, DailyVersion: m.DailyVersion + 1, DatabaseTime: m.DatabaseTime}
			requireSuccess(t, os.Rename(filepath.Join(store.Root, m.ID()), filepath.Join(store.Root, other.ID())))
			requireSuccess(t, atomicJSON(store.Root, "state.json", State{Active: other.ID()}))
		},
		"expired": func(t *testing.T, _ string, store Store, m Manifest) {
			requireSuccess(t, os.RemoveAll(filepath.Join(store.Root, m.ID())))
			writeGeneration(t, filepath.Join(store.Root, m.ID()), 42, time.Now().Add(-48*time.Hour))
		},
	} {
		t.Run(name, func(t *testing.T) {
			tools := fakeTools(t)
			store, m := publishedStore(t)
			tamper(t, tools, store, m)
			attestations := t.TempDir()
			db := &fakeRegistry{}
			if err := store.Register(context.Background(), attestations, time.Now().UTC(), registrationAge, db); err == nil {
				t.Fatal("unverifiable generation registered")
			}
			entries, _ := os.ReadDir(attestations)
			if len(db.registered) != 0 || len(entries) != 0 {
				t.Fatal("rejected generation reached the database or was attested")
			}
		})
	}
}

func TestRegisterDatabaseFailureLeavesNoAttestation(t *testing.T) {
	fakeTools(t)
	store, m := publishedStore(t)
	attestations := t.TempDir()
	err := store.Register(context.Background(), attestations, time.Now().UTC(), registrationAge, &fakeRegistry{err: errors.New("unavailable")})
	if err == nil || attested(attestations, m.ID()) {
		t.Fatal("database failure produced an attestation")
	}
}

// The registered identity is recomputed from the private copy: a swap after the
// copy cannot change what was registered, and the Guardian rejects the new bytes.
func TestRegisterSnapshotIsImmuneToSourceReplacement(t *testing.T) {
	tools := fakeTools(t)
	store, m := publishedStore(t)
	requireSuccess(t, os.WriteFile(filepath.Join(tools, "swap"), []byte(filepath.Join(store.Root, m.ID(), "daily.cvd")), 0600))
	attestations := t.TempDir()
	db := &fakeRegistry{}
	requireSuccess(t, store.Register(context.Background(), attestations, time.Now().UTC(), registrationAge, db))
	if len(db.registered) != 1 || db.registered[0] != m.ID() {
		t.Fatal("registration did not bind the copied bytes")
	}
	if _, err := store.Snapshot(context.Background(), m.ID(), filepath.Join(t.TempDir(), "s"), time.Now().UTC(), registrationAge); err == nil {
		t.Fatal("replaced source served under the registered identity")
	}
}

func TestRegisterRejectsUntrustedPointers(t *testing.T) {
	fakeTools(t)
	empty := Store{Root: t.TempDir()}
	if err := empty.Register(context.Background(), t.TempDir(), time.Now(), registrationAge, &fakeRegistry{}); err == nil {
		t.Fatal("empty store reported success")
	}
	store, _ := publishedStore(t)
	requireSuccess(t, os.WriteFile(filepath.Join(store.Root, "pending.json"), []byte(`{"generation":"../registrations"}`), 0600))
	if err := store.Register(context.Background(), t.TempDir(), time.Now(), registrationAge, &fakeRegistry{}); err == nil {
		t.Fatal("traversal pointer accepted")
	}
}

func TestRegisterPrunesStaleAttestations(t *testing.T) {
	fakeTools(t)
	store, m := publishedStore(t)
	attestations := t.TempDir()
	stale := fixtureManifest("stale").ID()
	requireSuccess(t, atomicJSON(attestations, stale, attestation{Generation: stale}))
	requireSuccess(t, store.Register(context.Background(), attestations, time.Now().UTC(), registrationAge, &fakeRegistry{}))
	if attested(attestations, stale) || !attested(attestations, m.ID()) {
		t.Fatal("attestations not reduced to published generations")
	}
}

func gatedUpdate(t *testing.T) (Store, Manifest, string) {
	t.Helper()
	tools := fakeTools(t)
	store, active := publishedStore(t)
	source := t.TempDir()
	writeGeneration(t, source, 43, time.Now().Add(-30*time.Minute))
	requireSuccess(t, os.WriteFile(filepath.Join(tools, "source"), []byte(source), 0600))
	previous := registrationPoll
	registrationPoll = 5 * time.Millisecond
	t.Cleanup(func() { registrationPoll = previous })
	store.RegistrationWait = 100 * time.Millisecond
	return store, active, filepath.Join(t.TempDir(), "freshclam.conf")
}

func TestUpdateKeepsCurrentGenerationUntilRegistered(t *testing.T) {
	store, active, config := gatedUpdate(t)
	if err := store.Update(context.Background(), config, time.Now().UTC(), registrationAge); !errors.Is(err, ErrRegistrationPending) {
		t.Fatalf("unregistered generation activated: %v", err)
	}
	state, err := store.State()
	requireSuccess(t, err)
	pending, err := store.pendingGeneration()
	requireSuccess(t, err)
	if state.Active != active.ID() || pending == active.ID() {
		t.Fatal("current generation not kept while successor awaits registration")
	}
	requireSuccess(t, os.MkdirAll(store.registrations(), 0700))
	requireSuccess(t, atomicJSON(store.registrations(), pending, attestation{Generation: pending}))
	requireSuccess(t, store.Update(context.Background(), config, time.Now().UTC(), registrationAge))
	state, err = store.State()
	requireSuccess(t, err)
	if state.Active != pending || state.Previous != active.ID() {
		t.Fatal("registered successor not activated")
	}
	if _, err = os.Stat(filepath.Join(store.Root, "pending.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("pending pointer survived activation")
	}
}

func TestUpdateActivatesWhenRegistrationArrivesDuringWait(t *testing.T) {
	store, active, config := gatedUpdate(t)
	store.RegistrationWait = 5 * time.Second
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			if pending, err := store.pendingGeneration(); err == nil {
				_ = os.MkdirAll(store.registrations(), 0700)
				_ = atomicJSON(store.registrations(), pending, attestation{Generation: pending})
				return
			}
			time.Sleep(time.Millisecond)
		}
	}()
	requireSuccess(t, store.Update(context.Background(), config, time.Now().UTC(), registrationAge))
	<-done
	state, err := store.State()
	requireSuccess(t, err)
	if state.Active == active.ID() {
		t.Fatal("registered successor not activated within the wait")
	}
}

func TestPruneKeepsPendingGeneration(t *testing.T) {
	fakeTools(t)
	store, _ := publishedStore(t)
	pending := stagedSuccessor(t, store)
	requireSuccess(t, store.prune())
	if _, err := store.generation(pending.ID()); err != nil {
		t.Fatal("pending generation reclaimed before activation")
	}
}

func TestOpenDatabaseRejectsSpecialFiles(t *testing.T) {
	path := filepath.Join(t.TempDir(), "daily.cvd")
	requireSuccess(t, syscall.Mkfifo(path, 0600))
	if f, err := openDatabase(path); err == nil {
		_ = f.Close()
		t.Fatal("special file opened as a database")
	}
}

func TestPublishPendingRefusesDowngrade(t *testing.T) {
	fakeTools(t)
	store, _ := publishedStore(t)
	candidate := filepath.Join(store.Root, ".candidate-old")
	writeGeneration(t, candidate, 41, time.Now().Add(-2*time.Hour))
	m, err := Verify(context.Background(), candidate, time.Now().UTC(), registrationAge)
	requireSuccess(t, err)
	if err = store.WithLock(func() error { return store.publishPending(candidate, m) }); err == nil {
		t.Fatal("older generation published for registration")
	}
	if _, err = store.pendingGeneration(); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("downgrade left a pending pointer")
	}
}

func TestActivationRefusesReplacedPendingPointer(t *testing.T) {
	fakeTools(t)
	store, active := publishedStore(t)
	pending := stagedSuccessor(t, store)
	requireSuccess(t, os.MkdirAll(store.registrations(), 0700))
	requireSuccess(t, atomicJSON(store.registrations(), pending.ID(), attestation{Generation: pending.ID()}))
	requireSuccess(t, atomicJSON(store.Root, "pending.json", pendingRecord{Generation: active.ID()}))
	store.RegistrationWait = time.Second
	if err := store.activateRegistered(context.Background(), pending, time.Now().UTC()); !errors.Is(err, ErrUntrusted) {
		t.Fatalf("superseded pending generation activated: %v", err)
	}
	requireSuccess(t, os.Remove(filepath.Join(store.Root, "pending.json")))
	if err := store.activateRegistered(context.Background(), pending, time.Now().UTC()); err == nil {
		t.Fatal("activation without a pending pointer")
	}
}

func TestGatedUpdateFailuresKeepCurrentGeneration(t *testing.T) {
	store, active, config := gatedUpdate(t)
	tools := filepath.Dir(must(exec.LookPath("freshclam")))
	requireSuccess(t, os.WriteFile(filepath.Join(tools, "source"), []byte(t.TempDir()), 0600))
	if err := store.Update(context.Background(), config, time.Now().UTC(), registrationAge); err == nil {
		t.Fatal("failed download reported success")
	}
	// An unchanged download refreshes the timestamp without waiting for registration.
	source := t.TempDir()
	requireSuccess(t, CopyDatabases(filepath.Join(store.Root, active.ID()), filepath.Join(source, "db")))
	requireSuccess(t, os.WriteFile(filepath.Join(tools, "source"), []byte(filepath.Join(source, "db")), 0600))
	requireSuccess(t, store.Update(context.Background(), config, time.Now().UTC(), registrationAge))
	state, err := store.State()
	requireSuccess(t, err)
	if state.Active != active.ID() {
		t.Fatal("current generation replaced")
	}
}

func TestRegisterReportsCorruptPointers(t *testing.T) {
	fakeTools(t)
	store, _ := publishedStore(t)
	requireSuccess(t, os.MkdirAll(store.ackRoot(), 0700))
	requireSuccess(t, os.WriteFile(filepath.Join(store.ackRoot(), "loaded.json"), []byte("{"), 0600))
	if err := store.Register(context.Background(), t.TempDir(), time.Now().UTC(), registrationAge, &fakeRegistry{}); err == nil {
		t.Fatal("corrupt acknowledgement ignored")
	}
	requireSuccess(t, os.WriteFile(filepath.Join(store.Root, "state.json"), []byte("{"), 0600))
	if err := store.Register(context.Background(), t.TempDir(), time.Now().UTC(), registrationAge, &fakeRegistry{}); err == nil {
		t.Fatal("corrupt state ignored")
	}
	if err := store.prune(); err == nil {
		t.Fatal("prune ignored corrupt state")
	}
	if err := pruneAttestations(filepath.Join(t.TempDir(), "missing"), nil); err == nil {
		t.Fatal("missing attestation directory ignored")
	}
}

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}
