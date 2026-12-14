package main

import (
	"fmt"
	"os"
	"runtime"
	"strings"
)

// Secret-input environment variables. Prefer these (or --token-file) over
// --token so the credential never shows up in `ps`/shell history.
const (
	envSessionToken = "OPENCLOUDXR_TOKEN"
	envMetricsToken = "OPENCLOUDXR_METRICS_TOKEN"

	// minSessionTokenBytes is the shortest session token doctor accepts
	// without warning: 16 bytes of entropy is the practical lower bound.
	minSessionTokenBytes = 16
)

// tokenOrigin records where a session token came from (for doctor warnings).
type tokenOrigin int

const (
	tokenOriginNone tokenOrigin = iota
	tokenOriginFile
	tokenOriginFlag
	tokenOriginEnv
)

// readTokenFile reads and trims a token file, also returning its permission
// bits so callers can enforce (serve) or warn about (doctor) 0o077 exposure.
func readTokenFile(path string) (string, os.FileMode, error) {
	info, err := os.Stat(path)
	if err != nil {
		return "", 0, fmt.Errorf("stat token file: %w", err)
	}
	if info.IsDir() {
		return "", 0, fmt.Errorf("token file %s is a directory", path)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", 0, fmt.Errorf("read token file: %w", err)
	}
	tok := strings.TrimSpace(string(raw))
	if tok == "" {
		return "", 0, fmt.Errorf("token file %s is empty", path)
	}
	return tok, info.Mode().Perm(), nil
}

// tokenFileTooPermissive reports group/world readable or writable modes.
// Windows has no POSIX permission bits, so it is always considered safe there.
func tokenFileTooPermissive(mode os.FileMode) bool {
	if runtime.GOOS == "windows" {
		return false
	}
	return mode&0o077 != 0
}

// resolveSessionToken applies the documented precedence
// --token-file > --token > OPENCLOUDXR_TOKEN. A token file must be private
// (chmod 600/400): group/world access is rejected rather than silently used.
func resolveSessionToken(cliToken, tokenFile string) (string, tokenOrigin, error) {
	if tokenFile != "" {
		tok, mode, err := readTokenFile(tokenFile)
		if err != nil {
			return "", tokenOriginNone, err
		}
		if tokenFileTooPermissive(mode) {
			return "", tokenOriginNone, fmt.Errorf("token file %s is group/world accessible (mode %04o); chmod 600 %s", tokenFile, mode, tokenFile)
		}
		return tok, tokenOriginFile, nil
	}
	if tok := strings.TrimSpace(cliToken); tok != "" {
		return tok, tokenOriginFlag, nil
	}
	if tok := strings.TrimSpace(os.Getenv(envSessionToken)); tok != "" {
		return tok, tokenOriginEnv, nil
	}
	return "", tokenOriginNone, nil
}

// inspectSessionToken is the lenient doctor variant of resolveSessionToken: a
// permissive token-file mode is reported instead of failing the whole run.
func inspectSessionToken(cliToken, tokenFile string) (token string, origin tokenOrigin, mode os.FileMode, modeKnown bool, err error) {
	if tokenFile != "" {
		tok, m, readErr := readTokenFile(tokenFile)
		if readErr != nil {
			return "", tokenOriginFile, 0, false, readErr
		}
		return tok, tokenOriginFile, m, true, nil
	}
	if tok := strings.TrimSpace(cliToken); tok != "" {
		return tok, tokenOriginFlag, 0, false, nil
	}
	if tok := strings.TrimSpace(os.Getenv(envSessionToken)); tok != "" {
		return tok, tokenOriginEnv, 0, false, nil
	}
	return "", tokenOriginNone, 0, false, nil
}

// resolveMetricsToken applies --metrics-token > OPENCLOUDXR_METRICS_TOKEN.
func resolveMetricsToken(cliToken string) string {
	if tok := strings.TrimSpace(cliToken); tok != "" {
		return tok
	}
	return strings.TrimSpace(os.Getenv(envMetricsToken))
}
