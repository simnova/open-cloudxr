package transport

import (
	"path/filepath"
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
