package assetcache

import (
	"errors"
	"os"
	"syscall"
	"unsafe"
)

var procLockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

const (
	lockfileFailImmediately = 0x1
	lockfileExclusiveLock   = 0x2

	errorLockViolation = syscall.Errno(33)
)

// tryLockFile takes an exclusive lock on f without waiting and reports
// whether it got it. Closing f releases the lock.
func tryLockFile(f *os.File) (bool, error) {
	if err := procLockFileEx.Find(); err != nil {
		return false, err
	}
	// Windows locks are mandatory for the locked bytes, so lock one byte far
	// past any real content.
	ol := &syscall.Overlapped{OffsetHigh: 0x7fffffff}
	r, _, err := procLockFileEx.Call(f.Fd(), lockfileExclusiveLock|lockfileFailImmediately,
		0, 1, 0, uintptr(unsafe.Pointer(ol)))
	if r != 0 {
		return true, nil
	}
	if errors.Is(err, errorLockViolation) || errors.Is(err, syscall.ERROR_IO_PENDING) {
		return false, nil
	}
	return false, err
}
