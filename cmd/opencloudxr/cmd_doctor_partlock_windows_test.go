package main

import (
	"os"
	"syscall"
	"testing"
	"unsafe"
)

// holdLockedPartForDoctorTest locks path the way a live download locks its
// .part file (LockFileEx, one byte far past any real content) and returns
// the release func.
func holdLockedPartForDoctorTest(t *testing.T, path string) func() {
	t.Helper()
	const (
		lockFileExclusiveLock   = 0x2
		lockFileFailImmediately = 0x1
	)
	procLock := syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")
	procUnlock := syscall.NewLazyDLL("kernel32.dll").NewProc("UnlockFileEx")
	if err := procLock.Find(); err != nil {
		t.Skipf("LockFileEx unavailable: %v", err)
	}
	f, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // test temp dir
	if err != nil {
		t.Fatal(err)
	}
	ol := &syscall.Overlapped{OffsetHigh: 0x7fffffff}
	r, _, callErr := procLock.Call(f.Fd(), lockFileExclusiveLock|lockFileFailImmediately,
		0, 1, 0, uintptr(unsafe.Pointer(ol)))
	if r == 0 {
		_ = f.Close()
		t.Fatalf("LockFileEx on test .part file: %v", callErr)
	}
	return func() {
		_, _, _ = procUnlock.Call(f.Fd(), 0, 1, 0, uintptr(unsafe.Pointer(ol)))
		_ = f.Close()
	}
}
