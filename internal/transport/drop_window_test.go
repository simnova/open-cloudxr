package transport

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// dropWindowFakeClock is a manually advanced clock for dropWindow tests:
// simulated hours of stream run in milliseconds of wall time.
type dropWindowFakeClock struct{ t time.Time }

func (c *dropWindowFakeClock) Now() time.Time          { return c.t }
func (c *dropWindowFakeClock) Advance(d time.Duration) { c.t = c.t.Add(d) }

// dropWindowTierForRate grades a windowed rate through the real
// ComputeHealthSummary, exactly as Server.Status does.
func dropWindowTierForRate(rate float64) HealthTier {
	return ComputeHealthSummary(HealthSummaryInput{FrameDropRate: &rate}).Tier
}

// TestComputeHealthSummaryWindowedRateOverride pins the input contract:
// an explicit windowed rate wins over the lifetime counter ratio for the
// tier, while the lifetime counters are still echoed verbatim.
func TestComputeHealthSummaryWindowedRateOverride(t *testing.T) {
	rate := 0.0
	got := ComputeHealthSummary(HealthSummaryInput{
		WiFiHealth:    "healthy",
		FramesSent:    95, // lifetime ratio would be 5% critical...
		FramesDropped: 5,
		FrameDropRate: &rate, // ...but the current window is clean
	})
	if got.Tier != HealthTierHealthy || got.FrameDropRate != 0 {
		t.Fatalf("clean-window summary = %+v, want healthy/0", got)
	}
	if got.FramesSent != 95 || got.FramesDropped != 5 {
		t.Fatalf("lifetime echo = %d/%d, want 95/5", got.FramesSent, got.FramesDropped)
	}

	rate = 1.0
	got = ComputeHealthSummary(HealthSummaryInput{
		FramesSent:    1_000_000, // lifetime ratio would be ~0 healthy...
		FramesDropped: 0,
		FrameDropRate: &rate, // ...but the current window is total loss
	})
	if got.Tier != HealthTierCritical || got.FrameDropRate != 1.0 ||
		!slicesContainsString(got.Reasons, HealthReasonFrameDropCritical) {
		t.Fatalf("loss-window summary = %+v, want critical/1.0", got)
	}
}

// seedServerDropWindow establishes a drop-window baseline of (0,0) followed
// by the server's current lifetime counters, so the windowed rate equals
// the seeded lifetime ratio. Tests that seed the raw framesSent/
// framesDropped atomics directly (instead of driving the send path) call
// this to put the window in the state the 10 Hz AIMD sampler would have
// reached. Both samples share a timestamp when the real clock is used;
// rate() tie-breaks on counter totals, and an AIMD sample interleaved by a
// started server's loop only ever inserts monotonic totals between them.
func seedServerDropWindow(srv *Server) {
	if srv == nil || srv.dropWindow == nil {
		return
	}
	sent := saturatingAdd(srv.framesSent[0].Load(), srv.framesSent[1].Load())
	dropped := saturatingAdd(srv.framesDropped[0].Load(), srv.framesDropped[1].Load())
	gen := srv.currentSessGen()
	srv.dropWindow.sample(gen, 0, 0)
	srv.dropWindow.sample(gen, sent, dropped)
}

func TestDropWindowTooFewFramesAndIdleReportZero(t *testing.T) {
	clock := &dropWindowFakeClock{t: time.Unix(1_700_000_000, 0)}
	w := newDropWindow()
	w.now = clock.Now

	// No samples at all (idle server): rate 0, never critical.
	if got := w.rate(1); got != 0 {
		t.Fatalf("idle rate = %v, want 0", got)
	}

	// Ten dropped frames and nothing else: a 100% ratio over too few
	// frames must still report 0.
	w.sample(1, 0, 0)
	clock.Advance(100 * time.Millisecond)
	w.sample(1, 0, 10)
	if got := w.rate(1); got != 0 {
		t.Fatalf("too-few-frames rate = %v, want 0", got)
	}
	if tier := dropWindowTierForRate(w.rate(1)); tier != HealthTierHealthy {
		t.Fatalf("too-few-frames tier = %q, want healthy", tier)
	}

	// Once the window holds enough frames the real ratio appears:
	// 10 dropped of 200 attempts = 5% = critical boundary.
	clock.Advance(100 * time.Millisecond)
	w.sample(1, 190, 10)
	if got := w.rate(1); !approxRate(got, 0.05) {
		t.Fatalf("rate after enough frames = %v, want 0.05", got)
	}
}

func TestDropWindowCriticalDuringLossAfterLongCleanStream(t *testing.T) {
	clock := &dropWindowFakeClock{t: time.Unix(1_700_000_000, 0)}
	w := newDropWindow()
	w.now = clock.Now

	// Simulate the AIMD sampler: one sample per 100 ms tick, 18 frames
	// per tick (90 Hz x 2 eyes). One hour of clean streaming first.
	var sent, dropped uint64
	w.sample(1, sent, dropped)
	for i := 0; i < 36000; i++ {
		clock.Advance(100 * time.Millisecond)
		sent += 18
		w.sample(1, sent, dropped)
	}
	if got := w.rate(1); got != 0 || dropWindowTierForRate(got) != HealthTierHealthy {
		t.Fatalf("after 1h clean: rate=%v tier=%q, want 0/healthy", got, dropWindowTierForRate(got))
	}

	// Then total loss: every attempted frame drops.
	for i := 1; i <= 100; i++ {
		clock.Advance(100 * time.Millisecond)
		dropped += 18
		w.sample(1, sent, dropped)
		if i == 10 {
			// 1 s into the loss the ~10 s window is ~10% drops: already
			// critical, even though the lifetime rate is still ~0.0003.
			rate := w.rate(1)
			if tier := dropWindowTierForRate(rate); tier != HealthTierCritical {
				t.Fatalf("1s into loss: rate=%v tier=%q, want critical", rate, tier)
			}
		}
	}

	rate := w.rate(1)
	if !approxRate(rate, 1.0) {
		t.Fatalf("after 10s total loss: rate=%v, want 1.0", rate)
	}
	if tier := dropWindowTierForRate(rate); tier != HealthTierCritical {
		t.Fatalf("after 10s total loss: tier=%q, want critical", tier)
	}
	// The lifetime average hides the outage entirely (0.0028) -- the bug
	// this window fixes.
	lifetimeRate := float64(dropped) / float64(sent+dropped)
	if lifetimeRate >= float64(HealthFrameDropRateDegraded) {
		t.Fatalf("precondition: lifetime rate %v should be below degraded", lifetimeRate)
	}
}

func TestDropWindowHealthyOnceWindowIsClean(t *testing.T) {
	clock := &dropWindowFakeClock{t: time.Unix(1_700_000_000, 0)}
	w := newDropWindow()
	w.now = clock.Now

	var sent, dropped uint64
	w.sample(1, sent, dropped)
	// 60 s of total loss.
	for i := 0; i < 600; i++ {
		clock.Advance(100 * time.Millisecond)
		dropped += 18
		w.sample(1, sent, dropped)
	}
	if got := w.rate(1); !approxRate(got, 1.0) {
		t.Fatalf("during loss: rate=%v, want 1.0", got)
	}

	// Then 5 minutes clean. The window is already clean 10 s in; the
	// rest of the five minutes must keep it healthy even though the
	// lifetime rate stays above the degraded threshold.
	for i := 1; i <= 3000; i++ {
		clock.Advance(100 * time.Millisecond)
		sent += 18
		w.sample(1, sent, dropped)
		if i == 110 { // 11 s clean: every loss sample has aged out
			if got := w.rate(1); got != 0 {
				t.Fatalf("11s after loss ended: rate=%v, want 0", got)
			}
		}
	}
	rate := w.rate(1)
	if rate != 0 || dropWindowTierForRate(rate) != HealthTierHealthy {
		t.Fatalf("after 5m clean: rate=%v tier=%q, want 0/healthy", rate, dropWindowTierForRate(rate))
	}
	lifetimeRate := float64(dropped) / float64(sent+dropped)
	if lifetimeRate < float64(HealthFrameDropRateDegraded) {
		t.Fatalf("precondition: lifetime rate %v should still be degraded", lifetimeRate)
	}
}

func TestDropWindowSessionChangeClears(t *testing.T) {
	clock := &dropWindowFakeClock{t: time.Unix(1_700_000_000, 0)}
	w := newDropWindow()
	w.now = clock.Now

	var sent, dropped uint64
	w.sample(7, sent, dropped)
	for i := 0; i < 100; i++ {
		clock.Advance(100 * time.Millisecond)
		dropped += 18
		w.sample(7, sent, dropped)
	}
	if got := w.rate(7); !approxRate(got, 1.0) {
		t.Fatalf("session 7 loss: rate=%v, want 1.0", got)
	}

	// A new session generation (connect / takeover / kick) must not
	// inherit the previous session's window, even before any new sample.
	if got := w.rate(8); got != 0 {
		t.Fatalf("rate(new gen) = %v, want 0", got)
	}
	// Clean streaming in the new session, with the lifetime dropped
	// total still carrying session 7's losses as its baseline.
	w.sample(8, sent, dropped)
	for i := 0; i < 100; i++ {
		clock.Advance(100 * time.Millisecond)
		sent += 18
		w.sample(8, sent, dropped)
	}
	if got := w.rate(8); got != 0 {
		t.Fatalf("new session clean rate = %v, want 0", got)
	}

	// Explicit reset (the sessGen++ sites) behaves the same way.
	for i := 0; i < 100; i++ {
		clock.Advance(100 * time.Millisecond)
		dropped += 18
		w.sample(8, sent, dropped)
	}
	if got := w.rate(8); !approxRate(got, 1.0) {
		t.Fatalf("session 8 loss: rate=%v, want 1.0", got)
	}
	w.reset(9)
	if got := w.rate(9); got != 0 {
		t.Fatalf("rate after reset = %v, want 0", got)
	}
}

func TestDropWindowStaleSamplesAndCounterRegressionReportZero(t *testing.T) {
	clock := &dropWindowFakeClock{t: time.Unix(1_700_000_000, 0)}
	w := newDropWindow()
	w.now = clock.Now

	w.sample(1, 0, 0)
	for i := 1; i <= 100; i++ {
		clock.Advance(100 * time.Millisecond)
		w.sample(1, 0, uint64(18*i))
	}
	if got := w.rate(1); !approxRate(got, 1.0) {
		t.Fatalf("loss rate=%v, want 1.0", got)
	}
	// No new samples for longer than the window (sampler stalled / idle):
	// the loss burst is history, not current health.
	clock.Advance(11 * time.Second)
	if got := w.rate(1); got != 0 {
		t.Fatalf("stale window rate = %v, want 0", got)
	}

	// Counters moving backwards (re-seeded atomics) must not wrap into a
	// bogus ratio.
	w2 := newDropWindow()
	w2.now = clock.Now
	w2.sample(1, 10_000, 1_000)
	clock.Advance(100 * time.Millisecond)
	w2.sample(1, 10, 0)
	if got := w2.rate(1); got != 0 {
		t.Fatalf("regressed counters rate = %v, want 0", got)
	}
}

func TestDropWindowConcurrentSampleAndRate(t *testing.T) {
	clock := &dropWindowFakeClock{t: time.Unix(1_700_000_000, 0)}
	w := newDropWindow()
	w.now = clock.Now

	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 200; i++ {
				w.sample(1, uint64(i), uint64(i/10))
				_ = w.rate(1)
			}
		}()
	}
	wg.Wait()
}

// TestAimTickSamplesDropWindow verifies the production sampling point: the
// 10 Hz AIMD tick records the lifetime counters into the window even on a
// tick that early-returns for having no session.
func TestAimTickSamplesDropWindow(t *testing.T) {
	srv, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	clock := &dropWindowFakeClock{t: time.Unix(1_700_000_000, 0)}
	srv.dropWindow.now = clock.Now

	st := newAimdState(srv)
	srv.framesSent[0].Store(1000)
	srv.framesSent[1].Store(1000)
	srv.aimdTick(st, 0) // baseline sample (no session: still sampled)

	srv.framesSent[0].Add(820)
	srv.framesSent[1].Add(820)
	srv.framesDropped[0].Add(180)
	srv.framesDropped[1].Add(180)
	clock.Advance(time.Second)
	srv.aimdTick(st, 1000)

	// Since the baseline: 1640 sent + 360 dropped = 2000 attempts, 18% dropped.
	if got := srv.recentFrameDropRate(srv.currentSessGen()); !approxRate(got, 0.18) {
		t.Fatalf("windowed rate via aimdTick = %v, want 0.18", got)
	}
}

// TestServerStatusWindowedDropRateLifecycle drives the full server path
// with an injected clock: an hour of clean streaming, a 10 s total-loss
// burst, then a session change. /api/status, /api/health/stream, and the
// Prometheus gauge must all agree on the windowed rate, while the
// top-level counters stay lifetime values.
func TestServerStatusWindowedDropRateLifecycle(t *testing.T) {
	srv, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	clock := &dropWindowFakeClock{t: time.Unix(1_700_000_000, 0)}
	srv.dropWindow.now = clock.Now

	// Idle server first: no samples, healthy tier, zero rate.
	{
		st := srv.Status()
		if st.HealthSummary.Tier != HealthTierHealthy || st.HealthSummary.FrameDropRate != 0 {
			t.Fatalf("idle Status health = %+v, want healthy/0", st.HealthSummary)
		}
	}

	step := func(sentPerEye, droppedPerEye uint64) {
		clock.Advance(100 * time.Millisecond)
		srv.framesSent[0].Add(sentPerEye)
		srv.framesSent[1].Add(sentPerEye)
		srv.framesDropped[0].Add(droppedPerEye)
		srv.framesDropped[1].Add(droppedPerEye)
		srv.sampleDropWindow()
	}
	srv.sampleDropWindow()       // baseline at counters (0,0)
	for i := 0; i < 36000; i++ { // 1 hour clean at 180 frames/s
		step(9, 0)
	}
	for i := 0; i < 100; i++ { // 10 s total loss
		step(0, 9)
	}

	st := srv.Status()
	hs := st.HealthSummary
	if hs.Tier != HealthTierCritical {
		t.Fatalf("10s into loss tier = %q, want critical (%+v)", hs.Tier, hs)
	}
	if !approxRate(hs.FrameDropRate, 1.0) {
		t.Fatalf("windowed FrameDropRate = %v, want 1.0", hs.FrameDropRate)
	}
	// Lifetime counters are preserved at top level and inside the summary.
	wantSent := [2]uint64{36000 * 9, 36000 * 9}
	wantDropped := [2]uint64{900, 900}
	if st.FramesSent != wantSent || st.FramesDropped != wantDropped {
		t.Fatalf("top-level lifetime frames = sent %v dropped %v, want %v/%v",
			st.FramesSent, st.FramesDropped, wantSent, wantDropped)
	}
	if hs.FramesSent != wantSent[0]+wantSent[1] || hs.FramesDropped != wantDropped[0]+wantDropped[1] {
		t.Fatalf("summary lifetime echo = %d/%d, want %d/%d",
			hs.FramesSent, hs.FramesDropped, wantSent[0]+wantSent[1], wantDropped[0]+wantDropped[1])
	}

	// /api/health/stream (via the pure adapter and via the handler) agrees.
	report := ComputeStreamHealthReportFromStatus(st, 20, clock.t)
	if report.Grade != StreamQualityCritical ||
		!approxRate(report.DropRatePct, hs.FrameDropRate*100) {
		t.Fatalf("stream report = %+v, want CRITICAL at %v%%", report, hs.FrameDropRate*100)
	}
	rec := httptest.NewRecorder()
	srv.handleStreamHealth(rec, httptest.NewRequest(http.MethodGet, "/api/health/stream", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("handleStreamHealth status = %d (body %q)", rec.Code, rec.Body.String())
	}
	var httpReport StreamHealthReport
	if err := json.Unmarshal(rec.Body.Bytes(), &httpReport); err != nil {
		t.Fatalf("decode stream report: %v", err)
	}
	if httpReport.Grade != StreamQualityCritical ||
		!approxRate(httpReport.DropRatePct, hs.FrameDropRate*100) {
		t.Fatalf("HTTP stream report = %+v, want CRITICAL at %v%%", httpReport, hs.FrameDropRate*100)
	}

	// Prometheus gauge matches healthSummary.frameDropRate exactly.
	rec = httptest.NewRecorder()
	srv.handleMetrics(rec, httptest.NewRequest(http.MethodGet, "/api/metrics", nil))
	wantLine := fmt.Sprintf("opencloudxr_frame_drop_rate %.6f\n", hs.FrameDropRate)
	if !strings.Contains(rec.Body.String(), wantLine) {
		t.Fatalf("metrics missing %q (body:\n%s)", wantLine, rec.Body.String())
	}

	// Session change: a bare sessGen bump (as at connect/kick) clears the
	// window in Status even before the next AIMD sample; lifetime totals
	// above are untouched.
	srv.mu.Lock()
	srv.sessGen++
	srv.mu.Unlock()
	st = srv.Status()
	if st.HealthSummary.Tier != HealthTierHealthy || st.HealthSummary.FrameDropRate != 0 {
		t.Fatalf("after sessGen bump health = %+v, want healthy/0", st.HealthSummary)
	}
	if st.FramesDropped != wantDropped {
		t.Fatalf("top-level dropped after bump = %v, want lifetime %v", st.FramesDropped, wantDropped)
	}
	// Clean streaming in the new session stays healthy.
	for i := 0; i < 100; i++ {
		step(9, 0)
	}
	st = srv.Status()
	if st.HealthSummary.Tier != HealthTierHealthy || st.HealthSummary.FrameDropRate != 0 {
		t.Fatalf("new session clean health = %+v, want healthy/0", st.HealthSummary)
	}
	report = ComputeStreamHealthReportFromStatus(st, 20, clock.t)
	if report.DropRatePct != 0 {
		t.Fatalf("new session stream report drop = %v%%, want 0", report.DropRatePct)
	}
}
