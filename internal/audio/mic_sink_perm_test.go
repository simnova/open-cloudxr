//go:build !windows

package audio

import (
	"bytes"
	"encoding/binary"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// TestMicSinkOwnerOnlyPermissions covers the owner-only (0600) policy for
// --mic-out recordings. POSIX modes and syscall.Umask do not exist on
// Windows, so this file is excluded there. These subtests must not run in
// parallel: one of them changes the process umask.
func TestMicSinkOwnerOnlyPermissions(t *testing.T) {
	permOf := func(t *testing.T, path string) os.FileMode {
		t.Helper()
		info, err := os.Stat(path)
		if err != nil {
			t.Fatalf("Stat(%s): %v", path, err)
		}
		return info.Mode().Perm()
	}
	wantPCM := func(samples []int16) []byte {
		b := make([]byte, len(samples)*2)
		for i, s := range samples {
			binary.LittleEndian.PutUint16(b[i*2:i*2+2], uint16(s))
		}
		return b
	}

	t.Run("newfile0600despitepermissiveumask", func(t *testing.T) {
		oldUmask := syscall.Umask(0o022)
		defer syscall.Umask(oldUmask)

		for _, name := range []string{"mic.wav", "mic.pcm"} {
			path := filepath.Join(t.TempDir(), name)
			sink, err := OpenMicSink(path)
			if err != nil {
				t.Fatalf("OpenMicSink(%s): %v", name, err)
			}
			if got := permOf(t, path); got != 0o600 {
				t.Fatalf("%s mode right after open = %04o, want 0600", name, got)
			}
			if _, err := sink.WritePCM16([]int16{1, -1, 100}); err != nil {
				t.Fatalf("WritePCM16(%s): %v", name, err)
			}
			if err := sink.Close(); err != nil {
				t.Fatalf("Close(%s): %v", name, err)
			}
			if got := permOf(t, path); got != 0o600 {
				t.Fatalf("%s mode after close = %04o, want 0600", name, got)
			}
		}
	})

	t.Run("existing0644filetightenedbeforeaudio", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "existing.wav")
		if err := os.WriteFile(path, []byte("previous recording"), 0o644); err != nil {
			t.Fatalf("WriteFile: %v", err)
		}
		if err := os.Chmod(path, 0o644); err != nil {
			t.Fatalf("Chmod(0644): %v", err)
		}

		sink, err := OpenMicSink(path)
		if err != nil {
			t.Fatalf("OpenMicSink: %v", err)
		}
		if got := permOf(t, path); got != 0o600 {
			t.Fatalf("mode right after open = %04o, want 0600 before any audio is written", got)
		}
		samples := []int16{7, -7}
		if _, werr := sink.WritePCM16(samples); werr != nil {
			t.Fatalf("WritePCM16: %v", werr)
		}
		if cerr := sink.Close(); cerr != nil {
			t.Fatalf("Close: %v", cerr)
		}
		if got := permOf(t, path); got != 0o600 {
			t.Fatalf("mode after close = %04o, want 0600", got)
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("ReadFile: %v", err)
		}
		if len(raw) != micSinkWAVHeaderSize+len(samples)*2 {
			t.Fatalf("file len = %d, want %d (truncated WAV with payload)", len(raw), micSinkWAVHeaderSize+len(samples)*2)
		}
		if !bytes.Equal(raw[micSinkWAVHeaderSize:], wantPCM(samples)) {
			t.Fatalf("PCM payload mismatch: got %v want %v", raw[micSinkWAVHeaderSize:], wantPCM(samples))
		}
	})

	t.Run("fifo mode unchanged and still streams", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "mic.fifo")
		if err := syscall.Mkfifo(path, 0o644); err != nil {
			t.Skipf("Mkfifo unavailable: %v", err)
		}
		if err := os.Chmod(path, 0o644); err != nil {
			t.Fatalf("Chmod FIFO: %v", err)
		}

		type readResult struct {
			data []byte
			err  error
		}
		readCh := make(chan readResult, 1)
		go func() {
			f, err := os.OpenFile(path, os.O_RDONLY, 0)
			if err != nil {
				readCh <- readResult{err: err}
				return
			}
			defer func() { _ = f.Close() }()
			data, err := io.ReadAll(f)
			readCh <- readResult{data: data, err: err}
		}()

		sink, err := OpenMicSink(path)
		if err != nil {
			t.Fatalf("OpenMicSink(FIFO): %v", err)
		}
		samples := []int16{42, -42, 0}
		if _, err := sink.WritePCM16(samples); err != nil {
			t.Fatalf("WritePCM16(FIFO): %v", err)
		}
		if err := sink.Close(); err != nil {
			t.Fatalf("Close(FIFO): %v", err)
		}

		select {
		case res := <-readCh:
			if res.err != nil {
				t.Fatalf("read FIFO: %v", res.err)
			}
			if !bytes.Equal(res.data, wantPCM(samples)) {
				t.Fatalf("FIFO payload = %v, want %v", res.data, wantPCM(samples))
			}
		case <-time.After(10 * time.Second):
			t.Fatal("timed out reading FIFO")
		}
		if got := permOf(t, path); got != 0o644 {
			t.Fatalf("FIFO mode = %04o, want unchanged 0644", got)
		}
	})

	t.Run("devnull mode unchanged", func(t *testing.T) {
		const path = "/dev/null"
		info, err := os.Stat(path)
		if err != nil {
			t.Skipf("/dev/null unavailable: %v", err)
		}
		before := info.Mode().Perm()
		sink, err := OpenMicSink(path)
		if err != nil {
			t.Fatalf("OpenMicSink(/dev/null): %v", err)
		}
		if _, err := sink.WritePCM16([]int16{1}); err != nil {
			t.Fatalf("WritePCM16(/dev/null): %v", err)
		}
		if err := sink.Close(); err != nil {
			t.Fatalf("Close(/dev/null): %v", err)
		}
		if got := permOf(t, path); got != before {
			t.Fatalf("/dev/null mode = %04o, want unchanged %04o", got, before)
		}
	})
}
