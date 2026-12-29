package assetcache

import (
	"errors"
	"os"
	"syscall"
	"unsafe"
)

// tryLockPartFileNB takes an exclusive lock on f without waiting and
// reports whether it got it. Closing f releases the lock. This mirrors the
// lock a live download holds on its .part file, so a lock violation means
// a download is streaming into f right now.
func tryLockPartFileNB(f *os.File) (bool, error) {
	const (
		lockFileFailImmediately = 0x1
		lockFileExclusiveLock   = 0x2
		errorLockViolation      = syscall.Errno(33)
	)
	procLockFileEx := syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")
	if err := procLockFileEx.Find(); err != nil {
		return false, err
	}
	// Windows locks are mandatory for the locked bytes, so lock one byte
	// far past any real content, exactly as a download locks its .part.
	ol := &syscall.Overlapped{OffsetHigh: 0x7fffffff}
	r, _, err := procLockFileEx.Call(f.Fd(), lockFileExclusiveLock|lockFileFailImmediately,
		0, 1, 0, uintptr(unsafe.Pointer(ol)))
	if r != 0 {
		return true, nil
	}
	if errors.Is(err, errorLockViolation) || errors.Is(err, syscall.ERROR_IO_PENDING) {
		return false, nil
	}
	return false, err
}
