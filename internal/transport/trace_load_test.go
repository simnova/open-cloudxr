package transport

import (
	"bufio"
	"compress/gzip"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// loadTraceTestSample builds a deterministic sample whose distinctive fields
// (Seq, TMs, a translated C2WL element, and Vel) survive a JSON round trip
// exactly, so tests can prove valid lines are kept intact and in order.
func loadTraceTestSample(seq uint32) TraceSample {
	c2wl := IdentityMat4()
	c2wl[12] = float32(seq)
	return TraceSample{
		TMs:      float64(seq) * 10,
		Seq:      seq,
		SampleMs: float64(seq) * 10,
		Flags:    seq * 2,
		C2WL:     c2wl,
		ProjL:    IdentityMat4(),
		C2WR:     IdentityMat4(),
		ProjR:    IdentityMat4(),
		Vel:      [3]float32{float32(seq), 0.5, -0.25},
		AngDps:   float32(seq) / 2,
	}
}

func loadTraceTestLine(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal %T: %v", v, err)
	}
	return string(b)
}

// loadTraceTestWrite writes lines to path, gzipping when the name ends in
// .gz (mirroring how TraceRecorder writes .jsonl.gz traces).
func loadTraceTestWrite(t *testing.T, path string, lines []string) {
	t.Helper()
	f, err := os.Create(path)
	if err != nil {
		t.Fatalf("create %s: %v", path, err)
	}
	var w io.Writer = f
	var gz *gzip.Writer
	if strings.HasSuffix(strings.ToLower(path), ".gz") {
		gz = gzip.NewWriter(f)
		w = gz
	}
	bw := bufio.NewWriter(w)
	for _, line := range lines {
		if _, err := bw.WriteString(line + "\n"); err != nil {
			t.Fatalf("write %s: %v", path, err)
		}
	}
	if err := bw.Flush(); err != nil {
		t.Fatalf("flush %s: %v", path, err)
	}
	if gz != nil {
		if err := gz.Close(); err != nil {
			t.Fatalf("close gzip %s: %v", path, err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatalf("close %s: %v", path, err)
	}
}

func loadTraceTestRequireSeqs(t *testing.T, samples []TraceSample, want []uint32) {
	t.Helper()
	if len(samples) != len(want) {
		t.Fatalf("samples len = %d, want %d (seqs %v)", len(samples), len(want), want)
	}
	for i, seq := range want {
		if samples[i].Seq != seq {
			t.Fatalf("samples[%d].Seq = %d, want %d (full want %v)", i, samples[i].Seq, seq, want)
		}
	}
}

func TestLoadTraceRoundTripsJSONLGzSnapshot(t *testing.T) {
	wantMeta := TraceMeta{
		Type:    "meta",
		Version: "loadtrace-test",
		Created: "2026-12-28T00:00:00Z",
		Width:   1792,
		Height:  2048,
		Bitrate: 24,
		Scene:   "loadtrace-scene.cxrscene",
	}
	rec, err := NewTraceRecorder(16, wantMeta, "")
	if err != nil {
		t.Fatalf("NewTraceRecorder: %v", err)
	}
	for _, seq := range []uint32{7, 8, 9} {
		rec.Record(loadTraceTestSample(seq))
	}

	// Both the production .jsonl.gz form and plain .jsonl must round trip.
	for _, name := range []string{"snap.jsonl.gz", "snap.jsonl"} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), name)
			n, _, err := rec.SaveSnapshot(path)
			if err != nil {
				t.Fatalf("SaveSnapshot(%s): %v", name, err)
			}
			if n != 3 {
				t.Fatalf("SaveSnapshot samples = %d, want 3", n)
			}

			meta, samples, err := LoadTrace(path)
			if err != nil {
				t.Fatalf("LoadTrace(%s): %v", name, err)
			}
			if meta != wantMeta {
				t.Fatalf("meta = %+v, want %+v", meta, wantMeta)
			}
			loadTraceTestRequireSeqs(t, samples, []uint32{7, 8, 9})
			// Distinctive fields of the surviving samples are intact.
			if samples[0].TMs != 70 || samples[1].Vel != (loadTraceTestSample(8).Vel) ||
				samples[2].C2WL[12] != 9 || samples[2].AngDps != 4.5 {
				t.Fatalf("unexpected sample contents: %+v %+v %+v", samples[0], samples[1], samples[2])
			}
		})
	}
}

func TestLoadTraceRoundTripsStreamedJSONLGz(t *testing.T) {
	dir := t.TempDir()
	streamPath := filepath.Join(dir, "live.jsonl.gz")
	wantMeta := TraceMeta{
		Type:    "meta",
		Version: "loadtrace-stream-test",
		Created: "2026-12-28T01:02:03Z",
		Width:   1792,
		Height:  1792,
		Bitrate: 18,
		Scene:   "stream-scene.cxrscene",
	}

	// Ring capacity 2, but the stream file must receive every recorded sample.
	rec, err := NewTraceRecorder(2, wantMeta, streamPath)
	if err != nil {
		t.Fatalf("NewTraceRecorder: %v", err)
	}
	for seq := uint32(1); seq <= 5; seq++ {
		rec.Record(loadTraceTestSample(seq))
	}
	rec.Close()

	meta, samples, err := LoadTrace(streamPath)
	if err != nil {
		t.Fatalf("LoadTrace(stream): %v", err)
	}
	if meta != wantMeta {
		t.Fatalf("meta = %+v, want %+v", meta, wantMeta)
	}
	loadTraceTestRequireSeqs(t, samples, []uint32{1, 2, 3, 4, 5})
	if samples[0].Vel[0] != 1 || samples[4].C2WL[12] != 5 {
		t.Fatalf("unexpected streamed samples: %+v ... %+v", samples[0], samples[len(samples)-1])
	}
}

func TestLoadTraceSkipsBlankAndMalformedLines(t *testing.T) {
	metaLine := loadTraceTestLine(t, TraceMeta{
		Type: "meta", Version: "skip-test", Created: "2026-12-28T00:00:00Z",
		Width: 640, Height: 480, Bitrate: 10, Scene: "skip-scene",
	})
	lines := []string{
		metaLine,
		"",
		"   \t  ",
		loadTraceTestLine(t, loadTraceTestSample(10)),
		"{not json",
		`{"t_ms":999,"seq":`,       // truncated JSON
		`{"t_ms":"oops","seq":99}`, // valid JSON, wrong field type
		"[]",                       // valid JSON, wrong shape
		loadTraceTestLine(t, loadTraceTestSample(20)),
		"",
		loadTraceTestLine(t, loadTraceTestSample(30)),
	}

	for _, name := range []string{"mixed.jsonl", "mixed.jsonl.gz"} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), name)
			loadTraceTestWrite(t, path, lines)

			meta, samples, err := LoadTrace(path)
			if err != nil {
				t.Fatalf("LoadTrace(%s): %v", name, err)
			}
			if meta.Type != "meta" || meta.Version != "skip-test" || meta.Width != 640 ||
				meta.Height != 480 || meta.Bitrate != 10 || meta.Scene != "skip-scene" {
				t.Fatalf("unexpected meta: %+v", meta)
			}
			loadTraceTestRequireSeqs(t, samples, []uint32{10, 20, 30})
			if samples[1].Vel != loadTraceTestSample(20).Vel || samples[2].C2WL[12] != 30 {
				t.Fatalf("valid samples not kept intact: %+v %+v", samples[1], samples[2])
			}
		})
	}
}

func TestLoadTraceMissingOrEmptyMeta(t *testing.T) {
	sample := func(seq uint32) string {
		return loadTraceTestLine(t, loadTraceTestSample(seq))
	}
	cases := []struct {
		name     string
		lines    []string
		wantMeta TraceMeta
		wantSeqs []uint32
	}{
		{
			name:     "no meta line",
			lines:    []string{sample(41), sample(42)},
			wantMeta: TraceMeta{},
			wantSeqs: []uint32{41, 42},
		},
		{
			name:     "empty meta object",
			lines:    []string{`{"type":"meta"}`, sample(43)},
			wantMeta: TraceMeta{Type: "meta"},
			wantSeqs: []uint32{43},
		},
		{
			name:     "meta with empty fields",
			lines:    []string{`{"type":"meta","version":"","width":0,"height":0}`, sample(44)},
			wantMeta: TraceMeta{Type: "meta"},
			wantSeqs: []uint32{44},
		},
		{
			name:     "malformed meta line",
			lines:    []string{`{"type":"meta","version":`, sample(45), sample(46)},
			wantMeta: TraceMeta{},
			wantSeqs: []uint32{45, 46},
		},
		{
			name:     "empty file",
			lines:    nil,
			wantMeta: TraceMeta{},
			wantSeqs: nil,
		},
		{
			name:     "only blank lines",
			lines:    []string{"", "   ", ""},
			wantMeta: TraceMeta{},
			wantSeqs: nil,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "no-meta.jsonl.gz")
			loadTraceTestWrite(t, path, tc.lines)

			meta, samples, err := LoadTrace(path)
			if err != nil {
				t.Fatalf("LoadTrace: %v", err)
			}
			if meta != tc.wantMeta {
				t.Fatalf("meta = %+v, want %+v", meta, tc.wantMeta)
			}
			loadTraceTestRequireSeqs(t, samples, tc.wantSeqs)
		})
	}
}

func TestLoadTraceMissingFileReturnsError(t *testing.T) {
	path := filepath.Join(t.TempDir(), "does-not-exist.jsonl.gz")
	meta, samples, err := LoadTrace(path)
	if err == nil {
		t.Fatalf("LoadTrace(missing) succeeded with meta=%+v samples=%v, want error", meta, samples)
	}
	if samples != nil {
		t.Fatalf("LoadTrace(missing) samples = %v, want nil", samples)
	}
}
