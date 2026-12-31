//go:build !windows

package main

import (
	"context"
	"log/slog"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/simnova/open-cloudxr/internal/encoder"
	"github.com/simnova/open-cloudxr/internal/transport"
)

// TestServeStopsFrameLoopBeforeClosingEncoder runs the real serve command with
// a frame loop that is slow to stop, as one inside a GPU wait is, and checks
// that the encoder is still open until the loop has returned.
func TestServeStopsFrameLoopBeforeClosingEncoder(t *testing.T) {
	probe, err := encoder.Open(encoder.DefaultConfig(), func(encoder.EncodedFrame) {})
	if err != nil {
		t.Skipf("no encoder: %v", err)
	}
	_ = probe.Close()

	for _, tc := range []struct {
		name    string
		args    []string
		signal  bool
		wantErr string
	}{
		{name: "interrupt", signal: true},
		{name: "startup error", args: []string{"--replay-trace", filepath.Join(t.TempDir(), "missing.jsonl")}, wantErr: "load --replay-trace"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			started := make(chan struct{})
			submitted := make(chan error, 1)
			orig := frameLoop
			t.Cleanup(func() { frameLoop = orig })
			frameLoop = func(ctx context.Context, _ *transport.Server, enc *encoder.Live, _ bool, _ *slog.Logger) {
				close(started)
				<-ctx.Done()
				time.Sleep(300 * time.Millisecond)
				eye := [16]float32{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}
				submitted <- enc.SubmitDemoPair(1, 11111, encoder.DemoSceneParams{}, eye, eye, eye, eye)
			}

			served := make(chan error, 1)
			go func() {
				served <- runServe(append([]string{
					"--test-pattern", "--audio=false", "--no-trace",
					"--http", "127.0.0.1:0", "--wt", "127.0.0.1:0",
				}, tc.args...))
			}()
			if tc.signal {
				interruptServe(t, started, served)
			}
			assertServeResult(t, served, tc.wantErr)
			select {
			case err := <-submitted:
				if err != nil {
					t.Fatalf("submit from the stopping frame loop: %v; the encoder was closed first", err)
				}
			default:
				t.Fatal("serve returned while the frame loop was still running")
			}
		})
	}
}

// interruptServe sends SIGINT once the frame loop runs. serve owns the signal
// from before the loop starts until it returns.
func interruptServe(t *testing.T, started <-chan struct{}, served <-chan error) {
	t.Helper()
	select {
	case <-started:
	case err := <-served:
		t.Fatalf("serve returned before the frame loop started: %v", err)
	case <-time.After(20 * time.Second):
		t.Fatal("frame loop did not start")
	}
	if err := syscall.Kill(syscall.Getpid(), syscall.SIGINT); err != nil {
		t.Fatal(err)
	}
}

func assertServeResult(t *testing.T, served <-chan error, wantErr string) {
	t.Helper()
	select {
	case err := <-served:
		if wantErr == "" && err != nil {
			t.Fatalf("serve: %v", err)
		}
		if wantErr != "" && (err == nil || !strings.Contains(err.Error(), wantErr)) {
			t.Fatalf("serve error = %v, want %q", err, wantErr)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("serve did not shut down")
	}
}
