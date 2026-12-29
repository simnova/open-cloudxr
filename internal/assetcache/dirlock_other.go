//go:build !(darwin || dragonfly || freebsd || illumos || linux || netbsd || openbsd || windows)

package assetcache

import (
	"errors"
	"os"
)

// tryLockFile fails: without a lock the cache cannot be shared safely, so
// Open reports an error and serving continues from the network.
func tryLockFile(*os.File) (bool, error) {
	return false, errors.ErrUnsupported
}
