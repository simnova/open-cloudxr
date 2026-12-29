//go:build !(darwin || dragonfly || freebsd || illumos || linux || netbsd || openbsd || windows)

package assetcache

import (
	"errors"
	"os"
)

// tryLockPartFileNB fails: without advisory file locks PartInUse cannot
// prove a .part file is free, so it reports an error and callers must
// assume the file may still be in use.
func tryLockPartFileNB(*os.File) (bool, error) {
	return false, errors.ErrUnsupported
}
