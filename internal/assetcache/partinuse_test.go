package assetcache

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// holdPartLockForTest locks path the way a live download locks its .part
// file (exclusive, via tryLockFile) and returns the release func.
// It skips the test on platforms without advisory file locks.
func holdPartLockForTest(t *testing.T, path string) func() {
	t.Helper()
	f, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // test temp dir
	if err != nil {
		t.Fatal(err)
	}
	locked, err := tryLockFile(f)
	if errors.Is(err, errors.ErrUnsupported) {
		_ = f.Close()
		t.Skip("advisory file locks unsupported on this platform")
	}
	if err != nil || !locked {
		_ = f.Close()
		t.Fatalf("locking test .part file: locked=%v err=%v", locked, err)
	}
	return func() { _ = f.Close() }
}

func TestPartInUseUnlockedFileIsFree(t *testing.T) {
	path := filepath.Join(t.TempDir(), "dl-abandoned.part")
	if err := os.WriteFile(path, []byte("partial body"), 0o600); err != nil {
		t.Fatal(err)
	}
	inUse, err := PartInUse(path)
	if err != nil {
		t.Fatalf("PartInUse(unlocked) error: %v", err)
	}
	if inUse {
		t.Fatal("PartInUse(unlocked) = true, want false (provably free)")
	}
	// The probe is read-only: the file and its contents are untouched.
	body, err := os.ReadFile(path)
	if err != nil || string(body) != "partial body" {
		t.Fatalf("PartInUse disturbed the file: body=%q err=%v", body, err)
	}
}

func TestPartInUseLockedFileIsInUse(t *testing.T) {
	path := filepath.Join(t.TempDir(), "dl-live.part")
	if err := os.WriteFile(path, []byte("streaming body"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Hold the lock exactly as a running download holds it on its .part.
	release := holdPartLockForTest(t, path)

	inUse, err := PartInUse(path)
	if err != nil {
		t.Fatalf("PartInUse(locked) error: %v", err)
	}
	if !inUse {
		t.Fatal("PartInUse(locked) = false, want true (a live download owns it)")
	}
	// Still untouched while locked.
	body, err := os.ReadFile(path)
	if err != nil || string(body) != "streaming body" {
		t.Fatalf("PartInUse disturbed the locked file: body=%q err=%v", body, err)
	}

	// Once the download releases the lock (finished or gone), the same
	// file is provably free and reports not-in-use.
	release()
	inUse, err = PartInUse(path)
	if err != nil {
		t.Fatalf("PartInUse(after release) error: %v", err)
	}
	if inUse {
		t.Fatal("PartInUse(after release) = true, want false")
	}
}

func TestPartInUseMissingFileErrors(t *testing.T) {
	// Unknown must not look like "free": a vanished/replaced file errors so
	// callers can treat it conservatively instead of calling it orphaned.
	inUse, err := PartInUse(filepath.Join(t.TempDir(), "dl-gone.part"))
	if err == nil {
		t.Fatal("PartInUse(missing) error = nil, want an error")
	}
	if inUse {
		t.Fatal("PartInUse(missing) = true, want false with the error")
	}
	if _, statErr := os.Stat(filepath.Join(t.TempDir(), "dl-gone.part")); !os.IsNotExist(statErr) {
		t.Fatalf("PartInUse created the missing file (stat err=%v)", statErr)
	}
}

func TestPartInUseSeesARealDownload(t *testing.T) {
	c := &Cache{dir: t.TempDir()}
	f, err := c.createPart()
	if errors.Is(err, errors.ErrUnsupported) {
		t.Skip("advisory file locks unsupported on this platform")
	}
	if err != nil {
		t.Fatal(err)
	}
	defer discardPart(f)
	if inUse, err := PartInUse(f.Name()); err != nil || !inUse {
		t.Fatalf("PartInUse(live download) = %v, %v; want true", inUse, err)
	}
}
