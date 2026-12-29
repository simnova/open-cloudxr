//go:build darwin || dragonfly || freebsd || illumos || linux || netbsd || openbsd

package assetcache

import (
	"errors"
	"os"
	"syscall"
)

// tryLockPartFileNB takes an exclusive flock on f without waiting and
// reports whether it got it. Closing f releases the lock. This mirrors the
// lock a live download holds on its .part file, so a would-block answer
// means a download is streaming into f right now.
func tryLockPartFileNB(f *os.File) (bool, error) {
	for {
		err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		switch {
		case err == nil:
			return true, nil
		case errors.Is(err, syscall.EWOULDBLOCK):
			return false, nil
		case !errors.Is(err, syscall.EINTR):
			return false, err
		}
	}
}
