package recording

import (
	"os"
	"path/filepath"
	"testing"
)

func TestKeepRepeated(t *testing.T) {
	for _, ext := range []string{".wav", ".pcm", ".jsonl", ".jsonl.gz"} {
		t.Run(ext, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "capture"+ext)
			for i := 0; i < 3; i++ {
				data := []byte{byte(i + 1), 2, 3}
				if err := os.WriteFile(path, data, 0644); err != nil {
					t.Fatal(err)
				}
				kept, err := Keep(path)
				if err != nil {
					t.Fatal(err)
				}
				if filepath.Ext(kept) != filepath.Ext(path) {
					t.Fatal(kept)
				}
				got, err := os.ReadFile(kept)
				if err != nil || string(got) != string(data) {
					t.Fatalf("%q %v", got, err)
				}
				info, _ := os.Stat(kept)
				if info.Mode().Perm() != 0600 {
					t.Fatal(info.Mode())
				}
			}
		})
	}
}
func TestKeepSymlink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target.wav")
	path := filepath.Join(dir, "link.wav")
	if err := os.WriteFile(target, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err != nil {
		t.Skip(err)
	}
	kept, err := Keep(path)
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(kept)
	if err != nil || string(got) != "original" {
		t.Fatal(err)
	}
}

func TestKeepFailureLeavesContents(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "recording.wav")
	if err := os.WriteFile(path, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0500); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(dir, 0700)
	kept, err := Keep(path)
	if err == nil {
		_ = os.Rename(kept, path)
		t.Skip("filesystem permits writes to read-only directory")
	}
	got, readErr := os.ReadFile(path)
	if readErr != nil || string(got) != "original" {
		t.Fatalf("original changed: %q %v", got, readErr)
	}
}
