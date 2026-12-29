package encoder

// Regression tests for ffmpeg output still in the stdout pipe when the process
// exits. The test binary itself plays ffmpeg, so no ffmpeg install is needed.

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"sync"
	"testing"
	"time"
)

const (
	fakeFFmpegEnv   = "OPENCLOUDXR_TEST_FAKE_FFMPEG"
	fakeFFmpegAULen = 120
	// More than one 32 KiB reader buffer, so some is still in the pipe at exit.
	fakeFFmpegEOFAUs = 400
	// Fits in the smallest pipe (4 KiB on Windows), so the process can exit
	// while nothing is being read.
	fakeFFmpegPendingAUs = 20
)

// init turns the test binary into the fake ffmpeg when startEye runs it. It
// must act before the testing package parses the ffmpeg arguments.
func init() {
	aus := fakeFFmpegEOFAUs
	switch os.Getenv(fakeFFmpegEnv) {
	case "":
		return
	case "at-eof": // like an encoder flushing its delayed frames
		_, _ = io.Copy(io.Discard, os.Stdin)
	case "at-first-frame": // like an encoder that dies mid-session
		_, _ = io.ReadFull(os.Stdin, make([]byte, 1))
		aus = fakeFFmpegPendingAUs
	}
	var out bytes.Buffer
	for i := 0; i < aus; i++ {
		out.Write(fakeFFmpegAU(i))
	}
	_, _ = os.Stdout.Write(out.Bytes())
	os.Exit(0)
}

// fakeFFmpegAU is one single-slice Annex-B access unit carrying its index.
func fakeFFmpegAU(i int) []byte {
	au := []byte{0, 0, 0, 1, 0x02, 0x01, 0x80} // TRAIL_R, first_slice_segment_in_pic_flag
	au = fmt.Appendf(au, "%06d", i)
	return append(au, bytes.Repeat([]byte{0xAA}, fakeFFmpegAULen-len(au))...)
}

func newFakeFFmpegEncoder(t *testing.T, mode string, onFrame FrameHandler) *ffmpegEncoder {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(fakeFFmpegEnv, mode)
	// A -race binary otherwise sleeps 1 s at exit, which hides lost output.
	t.Setenv("GORACE", "atexit_sleep_ms=0")
	enc, err := newFFmpegEncoder(DefaultConfig(), BackendInfo{Backend: BackendLibX265, FFmpegPath: exe}, onFrame)
	if err != nil {
		t.Fatalf("newFFmpegEncoder: %v", err)
	}
	t.Cleanup(func() { _ = enc.close() })
	return enc
}

func checkAllFakeAUs(t *testing.T, frames []EncodedFrame, perEye int) {
	t.Helper()
	var next [2]int
	for _, f := range frames {
		if want := lengthPrefixedAU(fakeFFmpegAU(next[f.Eye]), nil); !bytes.Equal(f.AU, want) {
			t.Fatalf("eye %d access unit %d is lost or cut short: got %d bytes, want %d", f.Eye, next[f.Eye], len(f.AU), len(want))
		}
		next[f.Eye]++
	}
	if next != [2]int{perEye, perEye} {
		t.Fatalf("delivered %v access units per eye, want %d each", next, perEye)
	}
}

// TestFFmpegCloseDeliversOutputWrittenAtExit: everything ffmpeg flushes at stdin
// EOF is delivered before close returns, even though it exits straight away.
func TestFFmpegCloseDeliversOutputWrittenAtExit(t *testing.T) {
	for i := 0; i < 10; i++ {
		col := &frameCollector{}
		var stall [2]sync.Once
		enc := newFakeFFmpegEncoder(t, "at-eof", func(f EncodedFrame) {
			// Let the process exit while the reader is still behind.
			stall[f.Eye].Do(func() { time.Sleep(50 * time.Millisecond) })
			col.handler(f)
		})
		if err := enc.submitPair(1, 1); err != nil {
			t.Fatalf("submitPair: %v", err)
		}
		if err := enc.close(); err != nil {
			t.Fatalf("close: %v", err)
		}
		checkAllFakeAUs(t, col.snapshot(), fakeFFmpegEOFAUs)
	}
}

// TestFFmpegExitNoticedWhileOutputPending: a slow frame handler does not
// delay noticing that ffmpeg exited, and none of the output it left is lost.
func TestFFmpegExitNoticedWhileOutputPending(t *testing.T) {
	col := &frameCollector{}
	gate := make(chan struct{})
	release := sync.OnceFunc(func() { close(gate) })
	enc := newFakeFFmpegEncoder(t, "at-first-frame", func(f EncodedFrame) {
		<-gate
		col.handler(f)
	})
	t.Cleanup(release) // runs before close, so a failure does not stall it
	if err := enc.submitPair(1, 1); err != nil {
		t.Fatalf("submitPair: %v", err)
	}
	for eye, fe := range enc.eyes {
		select {
		case <-fe.procDone:
		case <-time.After(5 * time.Second):
			t.Fatalf("eye %d: exit not noticed while its output was pending", eye)
		}
	}
	if err := enc.submitPair(2, 2); err == nil {
		t.Fatal("submitPair succeeded after ffmpeg exited")
	}
	release()
	if err := enc.close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	checkAllFakeAUs(t, col.snapshot(), fakeFFmpegPendingAUs)
}
