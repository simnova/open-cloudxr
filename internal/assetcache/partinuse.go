package assetcache

import (
	"errors"
	"os"
)

// PartInUse reports whether the partial-download file at path is locked by
// a live download. A download holds an exclusive advisory lock on its own
// .part file for as long as it streams into it, so a locked file is active
// work, not an abandoned leftover: deleting it would break the download.
//
// The check is read-only and never waits. It opens the file (without
// creating it), tries to take the same exclusive lock a download holds with
// LOCK_NB / fail-immediately semantics, and closes the file again at once,
// releasing any lock it just took. A lock it cannot take means somebody
// else holds it, so the file is in use. It returns (false, nil) only when
// it actually acquired the lock on the file now at path, i.e. nobody else
// holds it. Any other outcome (missing file, unsupported platform, lock
// error, the file being replaced under the check) is an error: callers that
// act on the answer should treat "unknown" as "in use" rather than disturb
// a possible live download.
func PartInUse(path string) (bool, error) {
	for range 4 {
		f, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // own cache dir, no create
		if err != nil {
			return false, err
		}
		locked, err := tryLockPartFileNB(f)
		if err != nil {
			_ = f.Close()
			return false, err
		}
		if !locked {
			_ = f.Close()
			return true, nil
		}
		// We hold the lock, so no download owns this file — unless path
		// was replaced while we worked and now names a different file
		// than the one we locked. Only trust the answer when the locked
		// file is still the file at path; otherwise look again.
		same := partFileIsAt(f, path)
		_ = f.Close()
		if same {
			return false, nil
		}
	}
	return false, errors.New("assetcache: partial file kept being replaced while checking its lock")
}

// partFileIsAt reports whether path still names the open file f.
func partFileIsAt(f *os.File, path string) bool {
	opened, err := f.Stat()
	if err != nil {
		return false
	}
	current, err := os.Lstat(path)
	return err == nil && os.SameFile(opened, current)
}
