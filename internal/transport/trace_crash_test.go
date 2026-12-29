package transport

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

// waitForWritten polls Status().Written until it reaches want (or deadline).
// Tests must wait on the writer catching up, not on fixed sleeps.
func waitForWritten(t *testing.T, tr *TraceRecorder, want uint64) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if tr.Status().Written >= want {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("writer did not catch up: Written=%d, want >= %d (dropped=%d)",
		tr.Status().Written, want, tr.Status().Dropped)
}

func TestStreamedTraceFileModes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("file mode checks are Unix-only")
	}
	meta := TraceMeta{Version: "crash-test", Width: 1792, Height: 1792, Bitrate: 18}

	for _, name := range []string{"live.jsonl", "live.jsonl.gz"} {
		t.Run(name+" new nested path", func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "nested", "traces")
			path := filepath.Join(dir, name)
			tr, err := NewTraceRecorder(16, meta, path)
			if err != nil {
				t.Fatalf("NewTraceRecorder: %v", err)
			}
			tr.Record(loadTraceTestSample(1))
			tr.Close()

			fi, err := os.Stat(path)
			if err != nil {
				t.Fatalf("stat %s: %v", path, err)
			}
			if got := fi.Mode().Perm(); got != 0o600 {
				t.Fatalf("mode = %#o, want 0600", got)
			}
			di, err := os.Stat(dir)
			if err != nil {
				t.Fatalf("stat dir %s: %v", dir, err)
			}
			if got := di.Mode().Perm(); got != 0o700 {
				t.Fatalf("created dir mode = %#o, want 0700", got)
			}
		})
	}

	t.Run("existing 0644 file tightened", func(t *testing.T) {
		for _, name := range []string{"live.jsonl", "live.jsonl.gz"} {
			dir := t.TempDir()
			path := filepath.Join(dir, name)
			if err := os.WriteFile(path, []byte("old\n"), 0o644); err != nil {
				t.Fatalf("WriteFile: %v", err)
			}
			if err := os.Chmod(path, 0o644); err != nil {
				t.Fatalf("Chmod 0644: %v", err)
			}
			tr, err := NewTraceRecorder(16, meta, path)
			if err != nil {
				t.Fatalf("NewTraceRecorder(%s): %v", name, err)
			}
			fi, err := os.Stat(path)
			if err != nil {
				t.Fatalf("stat %s: %v", path, err)
			}
			if got := fi.Mode().Perm(); got != 0o600 {
				t.Fatalf("%s: mode over existing 0644 = %#o, want 0600", name, got)
			}
			tr.Close()
		}
	})

	t.Run("existing directory not chmodded", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "preexisting")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		if err := os.Chmod(dir, 0o755); err != nil {
			t.Fatalf("Chmod dir: %v", err)
		}
		path := filepath.Join(dir, "live.jsonl.gz")
		tr, err := NewTraceRecorder(16, meta, path)
		if err != nil {
			t.Fatalf("NewTraceRecorder: %v", err)
		}
		tr.Close()
		di, err := os.Stat(dir)
		if err != nil {
			t.Fatalf("stat dir: %v", err)
		}
		if got := di.Mode().Perm(); got != 0o755 {
			t.Fatalf("pre-existing dir mode = %#o, want unchanged 0755", got)
		}
	})
}

func TestStreamedTraceCopyBeforeCloseRecoversAllButLast90(t *testing.T) {
	// 2000 samples mirrors the original crash evidence. 180 additionally
	// pins the periodic gzip flush: without gz.Flush() the compressor
	// still holds the first flush interval in its internal buffer and
	// the copy recovers nothing, so the >= total-90 bound fails.
	for _, total := range []uint32{180, 2000} {
		t.Run(fmt.Sprintf("total=%d", total), func(t *testing.T) {
			dir := t.TempDir()
			streamPath := filepath.Join(dir, "live.jsonl.gz")
			tr, err := NewTraceRecorder(4096, TraceMeta{Version: "crash-test", Width: 1792, Height: 1792, Bitrate: 18}, streamPath)
			if err != nil {
				t.Fatalf("NewTraceRecorder: %v", err)
			}
			// Record in batches and wait for the writer to catch up so no
			// samples are dropped by the (intentionally non-blocking)
			// channel when the test goroutine outruns the writer.
			for seq := uint32(1); seq <= total; seq++ {
				tr.Record(loadTraceTestSample(seq))
				if seq%100 == 0 {
					waitForWritten(t, tr, uint64(seq))
				}
			}
			waitForWritten(t, tr, uint64(total))
			if dropped := tr.Status().Dropped; dropped != 0 {
				t.Fatalf("dropped = %d, want 0", dropped)
			}

			// Copy the .gz before Close, simulating a server kill: the
			// on-disk stream has periodic flushes but no gzip footer.
			raw, err := os.ReadFile(streamPath)
			if err != nil {
				t.Fatalf("ReadFile(stream): %v", err)
			}
			copyPath := filepath.Join(dir, "copy-before-close.jsonl.gz")
			if werr := os.WriteFile(copyPath, raw, 0o600); werr != nil {
				t.Fatalf("WriteFile(copy): %v", werr)
			}
			tr.Close()

			_, samples, err := LoadTrace(copyPath)
			if err != nil && !errors.Is(err, ErrTraceTruncated) {
				t.Fatalf("LoadTrace(copy before Close) err = %v, want nil or ErrTraceTruncated", err)
			}
			if len(samples) < int(total)-90 {
				t.Fatalf("copy recovered %d samples, want at least %d (all but at most last 90)", len(samples), int(total)-90)
			}
			if len(samples) > int(total) {
				t.Fatalf("copy recovered %d samples, want at most %d", len(samples), total)
			}
			for i, s := range samples {
				if want := uint32(i + 1); s.Seq != want {
					t.Fatalf("samples[%d].Seq = %d, want %d (samples must be in order)", i, s.Seq, want)
				}
			}
		})
	}
}

func TestLoadTraceTruncatedGzip(t *testing.T) {
	dir := t.TempDir()
	lines := make([]string, 0, 202)
	lines = append(lines, loadTraceTestLine(t, TraceMeta{
		Type: "meta", Version: "trunc-test", Created: "2026-12-28T00:00:00Z",
		Width: 640, Height: 480, Bitrate: 10, Scene: "trunc-scene",
	}))
	for seq := uint32(1); seq <= 200; seq++ {
		lines = append(lines, loadTraceTestLine(t, loadTraceTestSample(seq)))
	}
	cleanPath := filepath.Join(dir, "clean.jsonl.gz")
	loadTraceTestWrite(t, cleanPath, lines)

	// A clean file loads with a nil error.
	if _, samples, err := LoadTrace(cleanPath); err != nil {
		t.Fatalf("LoadTrace(clean) err = %v, want nil", err)
	} else if len(samples) != 200 {
		t.Fatalf("LoadTrace(clean) samples = %d, want 200", len(samples))
	}

	raw, err := os.ReadFile(cleanPath)
	if err != nil {
		t.Fatalf("ReadFile(clean): %v", err)
	}

	writeTruncated := func(name string, data []byte) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, data, 0o600); err != nil {
			t.Fatalf("WriteFile(%s): %v", name, err)
		}
		return p
	}

	// Cut the stream mid-way: at least one valid sample survives and the
	// error must wrap ErrTraceTruncated.
	t.Run("cut mid-stream", func(t *testing.T) {
		p := writeTruncated("mid.jsonl.gz", raw[:len(raw)/2])
		_, samples, err := LoadTrace(p)
		if !errors.Is(err, ErrTraceTruncated) {
			t.Fatalf("LoadTrace(mid-cut) err = %v, want errors.Is ErrTraceTruncated", err)
		}
		if len(samples) == 0 {
			t.Fatalf("LoadTrace(mid-cut) recovered 0 samples, want > 0")
		}
		if len(samples) >= 200 {
			t.Fatalf("LoadTrace(mid-cut) recovered %d samples, want < 200", len(samples))
		}
		for i, s := range samples {
			if want := uint32(i + 1); s.Seq != want {
				t.Fatalf("samples[%d].Seq = %d, want %d", i, s.Seq, want)
			}
		}
	})

	// Cut only the gzip footer: every sample is recoverable, still truncated.
	t.Run("cut footer only", func(t *testing.T) {
		p := writeTruncated("footer.jsonl.gz", raw[:len(raw)-4])
		_, samples, err := LoadTrace(p)
		if !errors.Is(err, ErrTraceTruncated) {
			t.Fatalf("LoadTrace(footer-cut) err = %v, want errors.Is ErrTraceTruncated", err)
		}
		if len(samples) != 200 {
			t.Fatalf("LoadTrace(footer-cut) samples = %d, want 200", len(samples))
		}
	})

	// A truncated file with no samples keeps its original error form:
	// it must NOT wrap ErrTraceTruncated.
	t.Run("truncated with no samples", func(t *testing.T) {
		p := writeTruncated("empty.jsonl.gz", raw[:10])
		_, samples, err := LoadTrace(p)
		if err == nil {
			t.Fatalf("LoadTrace(truncated-empty) err = nil, want error (samples=%d)", len(samples))
		}
		if errors.Is(err, ErrTraceTruncated) {
			t.Fatalf("LoadTrace(truncated-empty) err = %v, must not be ErrTraceTruncated with no samples", err)
		}
		if len(samples) != 0 {
			t.Fatalf("LoadTrace(truncated-empty) samples = %d, want 0", len(samples))
		}
	})

	// A corrupt gzip header likewise stays a plain error.
	t.Run("corrupt gzip header", func(t *testing.T) {
		p := writeTruncated("corrupt.jsonl.gz", []byte("this is not gzip at all\n"))
		_, samples, err := LoadTrace(p)
		if err == nil {
			t.Fatalf("LoadTrace(corrupt) err = nil, want gzip header error")
		}
		if errors.Is(err, ErrTraceTruncated) {
			t.Fatalf("LoadTrace(corrupt) err = %v, must not be ErrTraceTruncated", err)
		}
		if len(samples) != 0 {
			t.Fatalf("LoadTrace(corrupt) samples = %d, want 0", len(samples))
		}
	})
}
