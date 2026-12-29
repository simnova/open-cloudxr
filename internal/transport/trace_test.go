package transport

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

func TestTraceRecorderRingSnapshotAndGzipStream(t *testing.T) {
	dir := t.TempDir()
	streamPath := filepath.Join(dir, "live.jsonl.gz")
	snapPath := filepath.Join(dir, "snap.jsonl.gz")

	tr, err := NewTraceRecorder(5, TraceMeta{
		Version: "0.1.0-test",
		Width:   1792,
		Height:  1792,
		Bitrate: 18,
		Scene:   "sponza_chess.cxrscene",
	}, streamPath)
	if err != nil {
		t.Fatalf("NewTraceRecorder: %v", err)
	}

	// Write 8 poses into a capacity-5 ring -> stream file gets all 8, ring keeps last 5.
	for i := uint32(1); i <= 8; i++ {
		tr.Record(TraceSample{
			TMs:      float64(i) * 11.1,
			Seq:      i,
			SampleMs: float64(i) * 11.1,
			C2WL:     IdentityMat4(),
			ProjL:    IdentityMat4(),
			C2WR:     IdentityMat4(),
			ProjR:    IdentityMat4(),
			Vel:      [3]float32{0.5, 0, 0},
		})
	}
	tr.Close()

	n, dur, err := tr.SaveSnapshot(snapPath)
	if err != nil {
		t.Fatalf("SaveSnapshot: %v", err)
	}
	if n != 5 {
		t.Fatalf("snapshot samples = %d, want 5", n)
	}
	if dur <= 0.04 {
		t.Fatalf("snapshot duration = %.4f s, want > 0.04", dur)
	}

	meta, snap, err := LoadTrace(snapPath)
	if err != nil {
		t.Fatalf("LoadTrace(snap): %v", err)
	}
	if meta.Scene != "sponza_chess.cxrscene" || len(snap) != 5 || snap[0].Seq != 4 || snap[4].Seq != 8 {
		t.Fatalf("unexpected snapshot content: meta=%+v len=%d first=%d last=%d", meta, len(snap), snap[0].Seq, snap[len(snap)-1].Seq)
	}

	_, streamed, err := LoadTrace(streamPath)
	if err != nil {
		t.Fatalf("LoadTrace(stream): %v", err)
	}
	if len(streamed) != 8 || streamed[0].Seq != 1 || streamed[7].Seq != 8 {
		t.Fatalf("unexpected streamed trace: len=%d", len(streamed))
	}
}

func TestSaveSnapshotOwnerOnlyFileAndDirMode(t *testing.T) {
	tr, err := NewTraceRecorder(4, TraceMeta{Version: "test", Width: 1792, Height: 1792, Bitrate: 18}, "")
	if err != nil {
		t.Fatalf("NewTraceRecorder: %v", err)
	}
	tr.Record(TraceSample{
		TMs: 0, Seq: 1, C2WL: IdentityMat4(), ProjL: IdentityMat4(),
		C2WR: IdentityMat4(), ProjR: IdentityMat4(),
	})
	tr.Record(TraceSample{
		TMs: 11, Seq: 2, C2WL: IdentityMat4(), ProjL: IdentityMat4(),
		C2WR: IdentityMat4(), ProjR: IdentityMat4(),
	})

	outDir := filepath.Join(t.TempDir(), "nested", "traces")
	outPath := filepath.Join(outDir, "snap.jsonl.gz")
	n, dur, err := tr.SaveSnapshot(outPath)
	if err != nil {
		t.Fatalf("SaveSnapshot: %v", err)
	}
	if n != 2 {
		t.Fatalf("snapshot samples = %d, want 2", n)
	}
	if dur <= 0 {
		t.Fatalf("snapshot duration = %.4f, want > 0", dur)
	}

	fileInfo, err := os.Stat(outPath)
	if err != nil {
		t.Fatalf("stat snapshot: %v", err)
	}
	if got := fileInfo.Mode().Perm(); got != 0o600 {
		t.Fatalf("snapshot mode = %#o, want 0600", got)
	}
	dirInfo, err := os.Stat(outDir)
	if err != nil {
		t.Fatalf("stat snapshot dir: %v", err)
	}
	if got := dirInfo.Mode().Perm(); got != 0o700 {
		t.Fatalf("snapshot dir mode = %#o, want 0700", got)
	}
	entries, err := os.ReadDir(outDir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != "snap.jsonl.gz" {
		t.Fatalf("unexpected leftover temp files: %v", entries)
	}
}

func newTraceTestServer(t *testing.T, snapshotDir string) (*Server, *TraceRecorder) {
	t.Helper()
	tr, err := NewTraceRecorder(4, TraceMeta{Version: "test", Width: 1792, Height: 1792, Bitrate: 18}, "")
	if err != nil {
		t.Fatalf("NewTraceRecorder: %v", err)
	}
	tr.Record(TraceSample{
		TMs: 0, Seq: 1, C2WL: IdentityMat4(), ProjL: IdentityMat4(),
		C2WR: IdentityMat4(), ProjR: IdentityMat4(),
	})
	return &Server{cfg: ServerConfig{TraceSnapshotDir: snapshotDir}, trace: tr}, tr
}

func TestHandleTraceSaveDefaultTempDir(t *testing.T) {
	srv, _ := newTraceTestServer(t, "")
	rr := httptest.NewRecorder()
	srv.handleTraceSave(rr, httptest.NewRequest(http.MethodPost, "/api/trace/save", strings.NewReader("{}")))
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rr.Code, rr.Body.String())
	}
	var resp struct {
		OK          bool    `json:"ok"`
		Path        string  `json:"path"`
		Samples     int     `json:"samples"`
		DurationSec float64 `json:"durationSec"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !resp.OK || resp.Samples != 1 || resp.Path == "" {
		t.Fatalf("unexpected response: %+v", resp)
	}
	dir := filepath.Dir(resp.Path)
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	if !strings.HasPrefix(filepath.Base(dir), "opencloudxr-traces-") {
		t.Fatalf("default snapshot dir = %q, want opencloudxr-traces-* prefix", dir)
	}
	if !strings.HasPrefix(filepath.Base(resp.Path), "motion-trace-") || !strings.HasSuffix(resp.Path, ".jsonl.gz") {
		t.Fatalf("unexpected snapshot filename: %q", resp.Path)
	}
	fileInfo, err := os.Stat(resp.Path)
	if err != nil {
		t.Fatalf("stat snapshot: %v", err)
	}
	if got := fileInfo.Mode().Perm(); got != 0o600 {
		t.Fatalf("snapshot mode = %#o, want 0600", got)
	}
	dirInfo, err := os.Stat(dir)
	if err != nil {
		t.Fatalf("stat snapshot dir: %v", err)
	}
	if got := dirInfo.Mode().Perm(); got != 0o700 {
		t.Fatalf("snapshot dir mode = %#o, want 0700", got)
	}
	_, samples, err := LoadTrace(resp.Path)
	if err != nil {
		t.Fatalf("LoadTrace: %v", err)
	}
	if len(samples) != 1 || samples[0].Seq != 1 {
		t.Fatalf("unexpected saved samples: %+v", samples)
	}
}

func TestHandleTraceSaveConfiguredDirAndExplicitPath(t *testing.T) {
	base := t.TempDir()
	cfgDir := filepath.Join(base, "configured", "nested")
	srv, _ := newTraceTestServer(t, cfgDir)

	rr := httptest.NewRecorder()
	srv.handleTraceSave(rr, httptest.NewRequest(http.MethodPost, "/api/trace/save", strings.NewReader("{}")))
	if rr.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", rr.Code, rr.Body.String())
	}
	var resp struct {
		OK      bool   `json:"ok"`
		Path    string `json:"path"`
		Samples int    `json:"samples"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !resp.OK || resp.Samples != 1 || filepath.Dir(resp.Path) != cfgDir {
		t.Fatalf("unexpected response: %+v (want dir %s)", resp, cfgDir)
	}
	dirInfo, err := os.Stat(cfgDir)
	if err != nil {
		t.Fatalf("stat configured dir: %v", err)
	}
	if got := dirInfo.Mode().Perm(); got != 0o700 {
		t.Fatalf("configured dir mode = %#o, want 0700", got)
	}

	explicit := filepath.Join(cfgDir, "custom.jsonl.gz")
	body := strings.NewReader(`{"path":` + string(mustJSONString(t, "custom.jsonl.gz")) + `}`)
	rr2 := httptest.NewRecorder()
	srv.handleTraceSave(rr2, httptest.NewRequest(http.MethodPost, "/api/trace/save", body))
	if rr2.Code != http.StatusOK {
		t.Fatalf("explicit status = %d, body = %s", rr2.Code, rr2.Body.String())
	}
	var resp2 struct {
		OK   bool   `json:"ok"`
		Path string `json:"path"`
	}
	if err := json.Unmarshal(rr2.Body.Bytes(), &resp2); err != nil {
		t.Fatalf("decode explicit response: %v", err)
	}
	if !resp2.OK || resp2.Path != explicit {
		t.Fatalf("unexpected explicit response: %+v", resp2)
	}
	if _, err := os.Stat(explicit); err != nil {
		t.Fatalf("explicit snapshot missing: %v", err)
	}

	rr3 := httptest.NewRecorder()
	srv.handleTraceSave(rr3, httptest.NewRequest(http.MethodGet, "/api/trace/save", nil))
	if rr3.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET status = %d, want 405", rr3.Code)
	}
}

func TestSaveSnapshotAndHandleTraceSaveErrors(t *testing.T) {
	base := t.TempDir()
	blocker := filepath.Join(base, "not-a-dir")
	if err := os.WriteFile(blocker, []byte("x"), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	tr, err := NewTraceRecorder(2, TraceMeta{Version: "test"}, "")
	if err != nil {
		t.Fatalf("NewTraceRecorder: %v", err)
	}
	if _, _, err := tr.SaveSnapshot(filepath.Join(blocker, "snap.jsonl.gz")); err == nil {
		t.Fatal("SaveSnapshot under a file path succeeded, want mkdir error")
	}

	// Read-only existing directory causes os.CreateTemp to fail (unless running as root).
	if os.Geteuid() != 0 {
		roDir := filepath.Join(base, "readonly-dir")
		if err := os.Mkdir(roDir, 0o500); err != nil {
			t.Fatalf("Mkdir roDir: %v", err)
		}
		t.Cleanup(func() { _ = os.Chmod(roDir, 0o700) })
		if _, _, err := tr.SaveSnapshot(filepath.Join(roDir, "snap.jsonl.gz")); err == nil {
			t.Fatal("SaveSnapshot in read-only dir succeeded, want CreateTemp error")
		}
	}

	// Rename onto an existing directory fails after the temp file is written.
	targetDir := filepath.Join(base, "target-dir")
	if err := os.Mkdir(targetDir, 0o700); err != nil {
		t.Fatalf("Mkdir targetDir: %v", err)
	}
	if _, _, err := tr.SaveSnapshot(targetDir); err == nil {
		t.Fatal("SaveSnapshot over an existing directory succeeded, want rename error")
	}

	// Creating the temp file in a read-only directory fails (skip as root).
	if os.Geteuid() != 0 {
		roDir := filepath.Join(base, "readonly")
		if err := os.Mkdir(roDir, 0o500); err != nil {
			t.Fatalf("Mkdir readonly: %v", err)
		}
		t.Cleanup(func() { _ = os.Chmod(roDir, 0o700) })
		if _, _, err := tr.SaveSnapshot(filepath.Join(roDir, "snap.jsonl.gz")); err == nil {
			t.Fatal("SaveSnapshot in a read-only directory succeeded, want create-temp error")
		}
	}

	// Configured snapshot dir under a regular file -> MkdirAll fails -> 500.
	srv := &Server{
		cfg:   ServerConfig{TraceSnapshotDir: filepath.Join(blocker, "configured")},
		trace: tr,
	}
	rr := httptest.NewRecorder()
	srv.handleTraceSave(rr, httptest.NewRequest(http.MethodPost, "/api/trace/save", strings.NewReader("{}")))
	if rr.Code != http.StatusInternalServerError {
		t.Fatalf("configured invalid dir status = %d, want 500", rr.Code)
	}

	// Explicit plain name with the configured snapshot dir under a regular
	// file -> MkdirAll fails -> 500.
	body := strings.NewReader(`{"path":` + string(mustJSONString(t, "explicit.jsonl.gz")) + `}`)
	rr2 := httptest.NewRecorder()
	srv.handleTraceSave(rr2, httptest.NewRequest(http.MethodPost, "/api/trace/save", body))
	if rr2.Code != http.StatusInternalServerError {
		t.Fatalf("explicit invalid path status = %d, want 500", rr2.Code)
	}

	// Default temp dir creation fails when TMPDIR points under a regular file.
	t.Setenv("TMPDIR", blocker)
	srv2 := &Server{cfg: ServerConfig{}, trace: tr}
	rr3 := httptest.NewRecorder()
	srv2.handleTraceSave(rr3, httptest.NewRequest(http.MethodPost, "/api/trace/save", strings.NewReader("{}")))
	if rr3.Code != http.StatusInternalServerError {
		t.Fatalf("default temp dir failure status = %d, want 500", rr3.Code)
	}
}

func TestTraceRecorderConcurrentRecordAndClose(t *testing.T) {
	for iter := 0; iter < 30; iter++ {
		path := filepath.Join(t.TempDir(), "live.jsonl.gz")
		tr, err := NewTraceRecorder(1024, TraceMeta{Version: "test", Width: 1792, Height: 1792, Bitrate: 18}, path)
		if err != nil {
			t.Fatalf("iter %d: NewTraceRecorder: %v", iter, err)
		}
		start := make(chan struct{})
		stop := make(chan struct{})
		var wg sync.WaitGroup
		for g := 0; g < 4; g++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				id := IdentityMat4()
				for seq := uint32(1); ; seq++ {
					select {
					case <-stop:
						return
					default:
					}
					tr.Record(TraceSample{
						TMs: float64(seq), Seq: seq, SampleMs: float64(seq),
						C2WL: id, ProjL: id, C2WR: id, ProjR: id,
					})
				}
			}()
		}
		close(start)
		// Let recorders get in flight, then close while they are still
		// recording: this is the window where the old code raced/panicked.
		for i := 0; i < 200; i++ {
			runtime.Gosched()
		}
		tr.Close()
		close(stop)
		wg.Wait()

		// Recording after Close must not panic, and Close is idempotent.
		tr.Record(TraceSample{Seq: 9999, C2WL: IdentityMat4(), ProjL: IdentityMat4(), C2WR: IdentityMat4(), ProjR: IdentityMat4()})
		tr.Close()
	}
}

func TestTraceRecorderCloseDrainsQueuedSamples(t *testing.T) {
	path := filepath.Join(t.TempDir(), "drained.jsonl.gz")
	tr, err := NewTraceRecorder(1024, TraceMeta{Version: "test", Width: 1792, Height: 1792, Bitrate: 18}, path)
	if err != nil {
		t.Fatalf("NewTraceRecorder: %v", err)
	}
	const n = 100
	for i := uint32(1); i <= n; i++ {
		tr.Record(TraceSample{
			TMs: float64(i) * 11.1, Seq: i, SampleMs: float64(i) * 11.1,
			C2WL: IdentityMat4(), ProjL: IdentityMat4(), C2WR: IdentityMat4(), ProjR: IdentityMat4(),
		})
	}
	tr.Close()
	tr.Close() // idempotent

	if st := tr.Status(); st.Written != n {
		t.Fatalf("written = %d, want %d (dropped=%d)", st.Written, n, st.Dropped)
	}
	_, samples, err := LoadTrace(path)
	if err != nil {
		t.Fatalf("LoadTrace after Close: %v", err)
	}
	if len(samples) != n {
		t.Fatalf("LoadTrace samples = %d, want %d", len(samples), n)
	}
	for i, s := range samples {
		if s.Seq != uint32(i+1) {
			t.Fatalf("samples[%d].Seq = %d, want %d", i, s.Seq, i+1)
		}
	}

	// A sample recorded after Close must not panic nor appear in the file.
	tr.Record(TraceSample{Seq: 9999, C2WL: IdentityMat4(), ProjL: IdentityMat4(), C2WR: IdentityMat4(), ProjR: IdentityMat4()})
	_, samples, err = LoadTrace(path)
	if err != nil {
		t.Fatalf("LoadTrace after post-Close Record: %v", err)
	}
	if len(samples) != n {
		t.Fatalf("LoadTrace samples after post-Close Record = %d, want %d", len(samples), n)
	}
}

func mustJSONString(t *testing.T, s string) []byte {
	t.Helper()
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	return b
}
