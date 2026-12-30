//go:build !windows

package audio

import (
	"encoding/binary"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// Acceptance: a FIFO (or pipe) gets no silence fill. The timeline still
// drops duplicates, but a lost packet's gap is not backfilled, so a live
// reader is never delayed by a burst of silence. syscall.Mkfifo does not
// exist on Windows, so this file is excluded there.
func TestMicTimelineFIFOGetsNoFill(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mic.fifo")
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Skipf("Mkfifo unavailable: %v", err)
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
	if sink.IsRegularFile() {
		t.Fatal("FIFO sink must report IsRegularFile() = false")
	}
	tl := NewMicTimeline(sink)

	// seq 2 lost: on a regular file this fills 480 zeros; on a FIFO the
	// next packet follows immediately.
	writePacket(t, tl, 1, 0, 111, 480)
	writePacket(t, tl, 3, 960, 333, 480)
	// Duplicate still dropped, no fill either.
	writePacket(t, tl, 3, 960, 333, 480)
	writePacket(t, tl, 4, 1440, 444, 480)

	if err := sink.Close(); err != nil {
		t.Fatalf("Close(FIFO): %v", err)
	}

	select {
	case res := <-readCh:
		if res.err != nil {
			t.Fatalf("read FIFO: %v", res.err)
		}
		if len(res.data) != 1440*2 {
			t.Fatalf("FIFO payload = %d bytes, want %d (3 packets, no fill)", len(res.data), 1440*2)
		}
		samples := make([]int16, len(res.data)/2)
		for i := range samples {
			samples[i] = int16(binary.LittleEndian.Uint16(res.data[i*2 : i*2+2]))
		}
		assertRegion(t, samples, 0, 480, 111)
		assertRegion(t, samples, 480, 480, 333) // seq 3 directly after seq 1
		assertRegion(t, samples, 960, 480, 444)
	case <-time.After(10 * time.Second):
		t.Fatal("timed out reading FIFO")
	}
}
