// Package recording protects previous recordings before a new capture starts.
package recording

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Keep moves a nonempty regular recording aside without replacing any file.
// Symlinks are resolved so their targets are preserved as well.
func Keep(path string) (string, error) {
	info, err := os.Stat(path)
	if os.IsNotExist(err) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("inspect previous recording: %w", err)
	}
	if !info.Mode().IsRegular() || info.Size() == 0 {
		return "", nil
	}
	target, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	ext := filepath.Ext(target)
	if strings.HasSuffix(strings.ToLower(target), ".jsonl.gz") {
		ext = target[len(target)-9:]
	}
	base := strings.TrimSuffix(target, ext) + "-" + time.Now().Format("20060102-150405")
	for n := 0; ; n++ {
		suffix := ""
		if n > 0 {
			suffix = fmt.Sprintf("-%d", n)
		}
		kept := base + suffix + ext
		// Link is an atomic no-replace reservation, unlike Rename on Unix.
		if err := os.Link(target, kept); os.IsExist(err) {
			continue
		} else if err != nil {
			return "", fmt.Errorf("keep previous recording: %w", err)
		}
		if err := os.Chmod(kept, 0o600); err != nil {
			_ = os.Remove(kept)
			return "", fmt.Errorf("secure previous recording: %w", err)
		}
		if err := os.Remove(target); err != nil {
			_ = os.Remove(kept)
			return "", fmt.Errorf("move previous recording: %w", err)
		}
		return kept, nil
	}
}
