package assetcache

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// Cross-process locking.
//
// `serve` and `prefetch` normally share one origin directory, so every change
// to it happens under an exclusive advisory lock on lockFileName. The lock
// belongs to an open file: the OS drops it when the holder exits or is killed.
//
// A download also holds a lock on its own .part file while it streams, which
// is how Open tells a live download from an abandoned one. The directory lock
// is therefore never held during a network transfer, nor while hashing a blob.
//
// Lock order: Cache.lockSem, then the directory lock, then Cache.mu. Never
// wait for the directory lock while holding Cache.mu: another process may
// hold it, and in-memory lookups must not wait for that process. A .part lock
// is only ever tried, never waited for, so it cannot deadlock.

// lockFileName is the per-origin lock file. It is never deleted.
const lockFileName = "cache.lock"

const (
	// lockWait bounds the wait for the directory lock when storing,
	// deleting or opening. The holder needs only milliseconds, so a longer
	// wait means it is stuck and the caller should use the network.
	lockWait = 5 * time.Second
	// touchLockWait bounds the wait when only recording a cache hit, which
	// can stay in memory until the next change.
	touchLockWait = 100 * time.Millisecond

	lockPoll = 2 * time.Millisecond
	// lockYield is how long this handle leaves the lock free between two
	// uses, so a burst of changes cannot starve another process's polling.
	lockYield = 2 * lockPoll
)

var errLockTimeout = errors.New("assetcache: timed out waiting for the cache directory lock")

// lockDir takes the directory lock, waiting at most wait, and returns the
// function that releases it. The caller must not hold c.mu.
func (c *Cache) lockDir(wait time.Duration) (unlock func(), err error) {
	timeout := time.NewTimer(wait)
	defer timeout.Stop()
	select {
	case c.lockSem <- struct{}{}:
	case <-timeout.C:
		return nil, errLockTimeout
	}
	time.Sleep(lockYield - time.Since(c.lastUnlock))
	for {
		f, err := tryLockPath(filepath.Join(c.dir, lockFileName))
		if err != nil {
			<-c.lockSem
			return nil, fmt.Errorf("assetcache: lock cache directory: %w", err)
		}
		if f != nil {
			return func() {
				_ = f.Close()
				c.lastUnlock = time.Now()
				<-c.lockSem
			}, nil
		}
		select {
		case <-timeout.C:
			<-c.lockSem
			return nil, errLockTimeout
		case <-time.After(lockPoll):
		}
	}
}

// tryLockPath opens (creating if needed) and locks path. It returns nil
// without an error when someone else holds the lock. Closing the file
// releases it.
func tryLockPath(path string) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600) //nolint:gosec // own cache dir
	if err != nil {
		return nil, err
	}
	locked, err := tryLockFile(f)
	// A file deleted or replaced since it was opened protects nothing.
	if err != nil || !locked || !isFileAt(f, path) {
		_ = f.Close()
		return nil, err
	}
	return f, nil
}

// isFileAt reports whether path still names the open file f.
func isFileAt(f *os.File, path string) bool {
	opened, err := f.Stat()
	if err != nil {
		return false
	}
	current, err := os.Lstat(path)
	return err == nil && os.SameFile(opened, current)
}

// createPart creates a .part file locked by this download. An Open in another
// process may grab the file between its creation and its locking and remove it
// as abandoned; then a new one is created.
func (c *Cache) createPart() (*os.File, error) {
	for range 100 {
		f, err := os.CreateTemp(c.dir, "dl-*.part")
		if err != nil {
			return nil, err
		}
		locked, err := tryLockFile(f)
		if err == nil && locked && isFileAt(f, f.Name()) {
			return f, nil
		}
		discardPart(f)
		if err != nil {
			return nil, fmt.Errorf("assetcache: lock partial download: %w", err)
		}
	}
	return nil, errors.New("assetcache: cannot create a partial download file")
}

// discardPart closes and deletes a .part file.
func discardPart(f *os.File) {
	_ = f.Close() // first: Windows cannot delete an open file
	_ = os.Remove(f.Name())
}

// removeAbandonedPart deletes a .part file unless a live download owns it.
func removeAbandonedPart(path string) {
	f, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // own cache dir
	if err != nil {
		return
	}
	defer func() { _ = f.Close() }()
	if locked, err := tryLockFile(f); err != nil || !locked {
		return
	}
	// Delete while still holding the lock, so a download that has created
	// but not yet locked this file notices.
	if os.Remove(path) != nil {
		// Windows cannot delete an open file. After the close this still
		// fails if a download has the file open.
		discardPart(f)
	}
}
