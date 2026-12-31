package main

import (
	"context"
	"github.com/simnova/open-cloudxr/internal/transport"
	"math"
	"testing"
	"time"
)

func TestLiveReplayRates(t *testing.T) {
	for _, hz := range []float64{72, 90, 120} {
		var total time.Duration
		for i := 0; i < 999; i++ {
			total += liveReplayDelay(transport.TraceSample{SampleMs: 1 + float64(i)*1000/hz, TMs: float64(i) * 20}, transport.TraceSample{SampleMs: 1 + float64(i+1)*1000/hz, TMs: float64(i+1) * 20})
		}
		expected := 999 / hz
		if math.Abs(total.Seconds()-expected)/expected > .01 {
			t.Fatalf("%v Hz: %v", hz, total)
		}
	}
}
func TestLiveReplayFallbacks(t *testing.T) {
	if got := liveReplayDelay(transport.TraceSample{TMs: 10}, transport.TraceSample{TMs: 30}); got != 20*time.Millisecond {
		t.Fatal(got)
	}
	for _, value := range []float64{0, -1, math.NaN(), math.Inf(1), 1e100} {
		got := liveReplayDelay(transport.TraceSample{}, transport.TraceSample{TMs: value})
		if got != liveReplayDefaultDelay {
			t.Fatal(value, got)
		}
	}
}
func TestLiveReplayStall(t *testing.T) {
	start := time.Unix(0, 0)
	now := start.Add(5 * time.Second)
	next := liveReplayNextTick(start, now, liveReplayDefaultDelay)
	if next.Sub(now) != liveReplayDefaultDelay {
		t.Fatal(next)
	}
	if liveReplayNextTick(next, next, liveReplayDefaultDelay).Sub(next) != liveReplayDefaultDelay {
		t.Fatal("spacing")
	}
}
func TestLiveReplayCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	done := make(chan struct{})
	go func() { runLiveTraceReplayLoop(ctx, nil, []transport.TraceSample{{}}); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("cancellation blocked")
	}
}

// Exercise real injection and cancellation while the loop waits for its next pose.
func TestLiveReplayRunningCancellation(t *testing.T) {
	srv, err := transport.NewServer(transport.ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	runLiveTraceReplayLoop(ctx, srv, []transport.TraceSample{{TMs: 1}, {TMs: 201}})
	if ctx.Err() == nil {
		t.Fatal("loop exited before cancellation")
	}
}
