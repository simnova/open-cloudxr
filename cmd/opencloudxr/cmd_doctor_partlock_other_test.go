//go:build !(darwin || dragonfly || freebsd || illumos || linux || netbsd || openbsd || windows)

package main

import "testing"

// holdLockedPartForDoctorTest cannot simulate a live download's .part
// lock on this platform (no advisory file locks), so the caller skips.
func holdLockedPartForDoctorTest(t *testing.T, path string) func() {
	t.Helper()
	t.Skip("advisory file locks unsupported on this platform")
	return nil
}
