package transport

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var (
	errTraceWriteFailed = errors.New("injected trace write failure")
	errTraceCloseFailed = errors.New("injected trace close failure")
)

// lockedLogBuffer is a concurrency-safe sink for slog output.
type lockedLogBuffer struct {
	mu  sync.Mutex
	buf []byte
}

func (b *lockedLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.buf = append(b.buf, p...)
	return len(p), nil
}

func (b *lockedLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return string(b.buf)
}

func (b *lockedLogBuffer) warnCount() int {
	return strings.Count(b.String(), "level=WARN")
}

// failAfterWriter accepts up to allow bytes, then fails every Write. It
// simulates a disk filling up mid-recording without a real full disk.
type failAfterWriter struct {
	allow   int
	written int
}

func (w *failAfterWriter) Write(p []byte) (int, error) {
	if w.written+len(p) > w.allow {
		return 0, errTraceWriteFailed
	}
	w.written += len(p)
	return len(p), nil
}

func (w *failAfterWriter) Close() error { return nil }

// toggleFailWriter discards writes until fail is set, then fails every Write.
type toggleFailWriter struct {
	fail atomic.Bool
}

func (w *toggleFailWriter) Write(p []byte) (int, error) {
	if w.fail.Load() {
		return 0, errTraceWriteFailed
	}
	return len(p), nil
}

func (w *toggleFailWriter) Close() error { return nil }

// closeFailWriter accepts all writes but fails Close.
type closeFailWriter struct{}

func (w *closeFailWriter) Write(p []byte) (int, error) { return len(p), nil }
func (w *closeFailWriter) Close() error                { return errTraceCloseFailed }

func newTraceRecorderWithWriter(t *testing.T, capacity int, recordPath string, w io.WriteCloser, logger *slog.Logger) *TraceRecorder {
	t.Helper()
	tr, err := newTraceRecorder(capacity, TraceMeta{Version: "test", Width: 1792, Height: 1792, Bitrate: 18}, recordPath,
		func(string) (io.WriteCloser, error) { return w, nil }, logger)
	if err != nil {
		t.Fatalf("newTraceRecorder: %v", err)
	}
	return tr
}

func closeTraceWithTimeout(t *testing.T, tr *TraceRecorder) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		tr.Close()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("TraceRecorder.Close hung")
	}
}

func waitForWarningCount(t *testing.T, logBuf *lockedLogBuffer, want int) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if logBuf.warnCount() >= want {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("warnings = %d, want at least %d; log:\n%s", logBuf.warnCount(), want, logBuf.String())
}

func TestTraceRecorderWriteErrorReportedInStatus(t *testing.T) {
	logBuf := &lockedLogBuffer{}
	logger := slog.New(slog.NewTextHandler(logBuf, nil))
	// The meta line fits in allow; the first periodic flush of samples fails.
	w := &failAfterWriter{allow: 256}
	path := filepath.Join(t.TempDir(), "live.jsonl.gz")
	tr := newTraceRecorderWithWriter(t, 32, path, w, logger)

	// Record in batches until the background writer's failure is reported.
	var seq uint32
	deadline := time.Now().Add(10 * time.Second)
	for tr.Status().RecordingError == "" {
		if time.Now().After(deadline) {
			t.Fatalf("recording error never reported: status=%+v", tr.Status())
		}
		for i := 0; i < 50; i++ {
			seq++
			tr.Record(loadTraceTestSample(seq))
		}
		time.Sleep(time.Millisecond)
	}
	st := tr.Status()
	if !strings.Contains(st.RecordingError, errTraceWriteFailed.Error()) {
		t.Fatalf("RecordingError = %q, want it to contain %q", st.RecordingError, errTraceWriteFailed)
	}
	if st.RecordingPath != path {
		t.Fatalf("RecordingPath = %q, want %q", st.RecordingPath, path)
	}
	waitForWarningCount(t, logBuf, 1)
	if got := logBuf.warnCount(); got != 1 {
		t.Fatalf("warnings = %d, want exactly 1; log:\n%s", got, logBuf.String())
	}
	if !strings.Contains(logBuf.String(), path) {
		t.Fatalf("warning does not mention recording path %q; log:\n%s", path, logBuf.String())
	}

	// Record must stay non-blocking after the failure.
	recorded := make(chan struct{})
	go func() {
		defer close(recorded)
		for i := 0; i < 50; i++ {
			seq++
			tr.Record(loadTraceTestSample(seq))
		}
	}()
	select {
	case <-recorded:
	case <-time.After(5 * time.Second):
		t.Fatal("Record blocked after recording failure")
	}

	// The in-memory ring still returns the newest samples.
	_, snap := tr.Snapshot()
	if len(snap) != 32 {
		t.Fatalf("Snapshot samples = %d, want 32", len(snap))
	}
	if snap[len(snap)-1].Seq != seq {
		t.Fatalf("Snapshot newest Seq = %d, want %d", snap[len(snap)-1].Seq, seq)
	}
	if snap[0].Seq != seq-31 {
		t.Fatalf("Snapshot oldest Seq = %d, want %d", snap[0].Seq, seq-31)
	}

	// SaveSnapshot still works after the streaming failure.
	snapPath := filepath.Join(t.TempDir(), "snap.jsonl.gz")
	n, _, err := tr.SaveSnapshot(snapPath)
	if err != nil {
		t.Fatalf("SaveSnapshot after write failure: %v", err)
	}
	if n != 32 {
		t.Fatalf("SaveSnapshot samples = %d, want 32", n)
	}
	if _, saved, err := LoadTrace(snapPath); err != nil || len(saved) != 32 || saved[len(saved)-1].Seq != seq {
		t.Fatalf("saved snapshot: samples=%d err=%v, want 32 newest=%d", len(saved), err, seq)
	}

	closeTraceWithTimeout(t, tr)

	if st := tr.Status(); !strings.Contains(st.RecordingError, errTraceWriteFailed.Error()) {
		t.Fatalf("RecordingError after Close = %q, want it to contain %q", st.RecordingError, errTraceWriteFailed)
	}
	if got := logBuf.warnCount(); got != 1 {
		t.Fatalf("warnings after Close = %d, want exactly 1; log:\n%s", got, logBuf.String())
	}
}

func TestTraceRecorderFinalFlushOrCloseErrorReported(t *testing.T) {
	recordFew := func(t *testing.T, tr *TraceRecorder) {
		t.Helper()
		for s := uint32(1); s <= 5; s++ {
			tr.Record(loadTraceTestSample(s))
		}
		waitForWritten(t, tr, 5)
	}

	t.Run("final flush error", func(t *testing.T) {
		logBuf := &lockedLogBuffer{}
		logger := slog.New(slog.NewTextHandler(logBuf, nil))
		w := &toggleFailWriter{}
		path := filepath.Join(t.TempDir(), "live.jsonl.gz")
		tr := newTraceRecorderWithWriter(t, 16, path, w, logger)
		recordFew(t, tr)
		if got := tr.Status().RecordingError; got != "" {
			t.Fatalf("RecordingError before failure = %q, want empty", got)
		}

		// Only the flush/close at Close time will hit the failing writer.
		w.fail.Store(true)
		closeTraceWithTimeout(t, tr)

		st := tr.Status()
		if !strings.Contains(st.RecordingError, errTraceWriteFailed.Error()) {
			t.Fatalf("RecordingError after Close = %q, want it to contain %q", st.RecordingError, errTraceWriteFailed)
		}
		if got := logBuf.warnCount(); got != 1 {
			t.Fatalf("warnings = %d, want exactly 1; log:\n%s", got, logBuf.String())
		}
	})

	t.Run("close error", func(t *testing.T) {
		logBuf := &lockedLogBuffer{}
		logger := slog.New(slog.NewTextHandler(logBuf, nil))
		path := filepath.Join(t.TempDir(), "live.jsonl.gz")
		tr := newTraceRecorderWithWriter(t, 16, path, &closeFailWriter{}, logger)
		recordFew(t, tr)
		if got := tr.Status().RecordingError; got != "" {
			t.Fatalf("RecordingError before Close = %q, want empty", got)
		}

		closeTraceWithTimeout(t, tr)

		st := tr.Status()
		if !strings.Contains(st.RecordingError, errTraceCloseFailed.Error()) {
			t.Fatalf("RecordingError after Close = %q, want it to contain %q", st.RecordingError, errTraceCloseFailed)
		}
		if got := logBuf.warnCount(); got != 1 {
			t.Fatalf("warnings = %d, want exactly 1; log:\n%s", got, logBuf.String())
		}
	})
}

func TestTraceRecorderHealthyHasNoRecordingError(t *testing.T) {
	path := filepath.Join(t.TempDir(), "live.jsonl.gz")
	tr, err := NewTraceRecorder(16, TraceMeta{Version: "test", Width: 1792, Height: 1792, Bitrate: 18}, path)
	if err != nil {
		t.Fatalf("NewTraceRecorder: %v", err)
	}
	for s := uint32(1); s <= 8; s++ {
		tr.Record(loadTraceTestSample(s))
	}
	closeTraceWithTimeout(t, tr)

	st := tr.Status()
	if st.RecordingError != "" {
		t.Fatalf("RecordingError = %q, want empty for a healthy recording", st.RecordingError)
	}
	b, err := json.Marshal(st)
	if err != nil {
		t.Fatalf("Marshal Status: %v", err)
	}
	if strings.Contains(string(b), "recordingError") {
		t.Fatalf("healthy Status JSON contains recordingError: %s", b)
	}
	if st.Written != 8 {
		t.Fatalf("Written = %d, want 8", st.Written)
	}
	_, samples, err := LoadTrace(path)
	if err != nil {
		t.Fatalf("LoadTrace: %v", err)
	}
	if len(samples) != 8 {
		t.Fatalf("LoadTrace samples = %d, want 8", len(samples))
	}
	for i, s := range samples {
		if want := uint32(i + 1); s.Seq != want {
			t.Fatalf("samples[%d].Seq = %d, want %d", i, s.Seq, want)
		}
	}
}
