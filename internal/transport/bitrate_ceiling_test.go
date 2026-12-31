// bitrate_ceiling_test.go -- operator ceiling regression tests for the
// 10 Hz AIMD loop (both the feedback/controller path and the no-feedback
// QUIC-drop path): POST /api/bitrate must move ceiling+current
// immediately, no tick may publish a stale pre-override value, recovery
// caps at the ACTIVE ceiling, and the no-feedback loss floor is capped
// at the ceiling for low (4/6/8 Mbps) ceilings.
package transport

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"

	"github.com/simnova/open-cloudxr/internal/controller"
)

func bcConnectFakeSession(srv *Server) {
	srv.mu.Lock()
	srv.sess = &webtransport.Session{}
	srv.mu.Unlock()
}

func bcNewServer(t *testing.T, mbps int, onBps func(uint32)) *Server {
	t.Helper()
	srv, err := NewServer(ServerConfig{
		HTTPAddr:          "127.0.0.1:0",
		WTAddr:            "127.0.0.1:0",
		BitrateMbpsPerEye: mbps,
		OnBitrateUpdate:   onBps,
	})
	if err != nil {
		t.Fatalf("NewServer(%d Mbps): %v", mbps, err)
	}
	return srv
}

// bcServeHTTP exposes the real HTTP mux (including POST /api/bitrate) on
// a loopback httptest server without starting the production AIMD ticker,
// so deterministic aimdTick calls own the tick cadence.
func bcServeHTTP(t *testing.T, srv *Server) string {
	t.Helper()
	srv.buildHTTPServer()
	ts := httptest.NewServer(srv.httpSrv.Handler)
	t.Cleanup(ts.Close)
	return ts.URL
}

func bcCeilingOf(srv *Server) uint32 {
	srv.mu.RLock()
	defer srv.mu.RUnlock()
	return srv.bitrateCeilBps
}

func bcBEyeOf(srv *Server) float64 {
	srv.mu.Lock()
	defer srv.mu.Unlock()
	return srv.ctrl.BEye()
}

// bcSetFeedback selects the report the simulated viewer sends; bcTicker
// delivers it once per tick.
func bcSetFeedback(srv *Server, loss bool) {
	var flags uint8
	if loss {
		flags = controller.LossDecoderError
	}
	srv.mu.Lock()
	srv.lastFb = controller.Feedback{RttMsX10: 100, EyesPresented: 2, Version: 1, LossFlags: flags}
	srv.hasLastFb = true
	srv.mu.Unlock()
}

// bcTicker drives aimdTick deterministically at 10 Hz simulated time.
type bcTicker struct {
	srv *Server
	st  *aimdState
	now float64
}

func newBCTicker(srv *Server) *bcTicker {
	return &bcTicker{srv: srv, st: newAimdState(srv)}
}

func (tr *bcTicker) mustTick(t *testing.T) uint32 {
	t.Helper()
	tr.now += 100
	tr.srv.mu.Lock()
	if tr.srv.hasLastFb {
		tr.srv.noteFeedbackLocked(tr.srv.lastFb, tr.now)
	}
	tr.srv.mu.Unlock()
	bps, _, ok := tr.srv.aimdTick(tr.st, tr.now)
	if !ok {
		t.Fatalf("aimdTick at %.0f ms: ok=false target=%d", tr.now, tr.srv.targetBitrateBps.Load())
	}
	if got := tr.srv.targetBitrateBps.Load(); got != bps {
		t.Fatalf("aimdTick at %.0f ms published %d but target=%d", tr.now, bps, got)
	}
	return bps
}

// lossTick is a no-feedback loss tick: one fresh QUIC drop.
func (tr *bcTicker) lossTick(t *testing.T) uint32 {
	t.Helper()
	tr.srv.netDrops[0].Add(1)
	return tr.mustTick(t)
}

func TestAIMDLossFloorCappedAtCeiling(t *testing.T) {
	cases := []struct{ ceil, want uint32 }{
		{0, 0},
		{4_000_000, 4_000_000},
		{6_000_000, 6_000_000},
		{8_000_000, 8_000_000},
		{12_000_000, 12_000_000},
		{15_000_000, 12_000_000},
		{24_000_000, 12_000_000},
		{32_000_000, 16_000_000},
		{80_000_000, 40_000_000},
	}
	for _, tc := range cases {
		if got := aimdLossFloorBps(tc.ceil); got != tc.want {
			t.Errorf("aimdLossFloorBps(%d) = %d, want %d", tc.ceil, got, tc.want)
		}
	}
}

// TestBitrateHTTPPostLoweringPersistsAcrossNoFeedbackTicks is the core
// regression: an actual HTTP POST lowering 15 -> 6 Mbps must stick
// across clean ticks, loss ticks, and recovery ticks in the no-feedback
// path (previously the loop's frozen init/cur/floor values overwrote the
// POST within one tick and loss snapped the rate UP to the 12 Mbps floor).
func TestBitrateHTTPPostLoweringPersistsAcrossNoFeedbackTicks(t *testing.T) {
	var lastCB atomic.Uint32
	srv := bcNewServer(t, 15, func(bps uint32) { lastCB.Store(bps) })
	tr := newBCTicker(srv) // state created BEFORE the POST, at 15 Mbps
	base := bcServeHTTP(t, srv)

	// Disconnected ticks never publish (and must not clobber anything).
	if bps, _, ok := srv.aimdTick(tr.st, 100); ok || bps != 0 {
		t.Fatalf("disconnected tick = (%d, ok=%v), want (0, false)", bps, ok)
	}

	if code := postMbps(t, base, 6); code != http.StatusOK {
		t.Fatalf("POST 6 Mbps status = %d, want 200", code)
	}
	// Immediate effect: ceiling, current, controller, callback.
	if got := srv.targetBitrateBps.Load(); got != 6_000_000 {
		t.Fatalf("immediately after POST target=%d, want 6000000", got)
	}
	if got := bcCeilingOf(srv); got != 6_000_000 {
		t.Fatalf("ceiling=%d, want 6000000", got)
	}
	if got := bcBEyeOf(srv); got != 6e6 {
		t.Fatalf("controller BEye=%g, want 6e6 immediately after POST", got)
	}
	if got := lastCB.Load(); got != 6_000_000 {
		t.Fatalf("OnBitrateUpdate=%d, want 6000000", got)
	}
	// A disconnected tick after the POST still must not overwrite it.
	if bps, _, ok := srv.aimdTick(tr.st, 200); ok || bps != 0 {
		t.Fatalf("disconnected post-POST tick = (%d, ok=%v)", bps, ok)
	}
	if got := srv.targetBitrateBps.Load(); got != 6_000_000 {
		t.Fatalf("disconnected tick overwrote POST: target=%d, want 6000000", got)
	}

	bcConnectFakeSession(srv)
	tr.now = 200 // keep simulated time monotonic with the probes above

	// Clean ticks: recovery must cap at the 6 Mbps ceiling, never 15.
	for i := 0; i < 40; i++ {
		if bps := tr.mustTick(t); bps != 6_000_000 {
			t.Fatalf("clean tick %d after POST = %d, want 6000000 (stale 15 Mbps?)", i, bps)
		}
	}
	// Loss ticks: floor is capped at the ceiling, so loss neither
	// raises the rate (old 12 Mbps floor) nor drops below 6 Mbps.
	for i := 0; i < 5; i++ {
		if bps := tr.lossTick(t); bps != 6_000_000 {
			t.Fatalf("loss tick %d after POST 6 = %d, want 6000000 (loss must never raise)", i, bps)
		}
	}
	for i := 0; i < 30; i++ {
		if bps := tr.mustTick(t); bps != 6_000_000 {
			t.Fatalf("recovery tick %d after POST 6 = %d, want 6000000", i, bps)
		}
	}
	if got := lastCB.Load(); got != 6_000_000 {
		t.Fatalf("OnBitrateUpdate after ticks=%d, want 6000000 (no stale delivery)", got)
	}
}

// TestBitrateHTTPPostLoweringPersistsAcrossFeedbackTicks covers the
// feedback path: SetTargetBitrate lowers BCeilMax to the sanitized
// operator value, and recovery must respect that active ceiling.
func TestBitrateHTTPPostLoweringPersistsAcrossFeedbackTicks(t *testing.T) {
	var lastCB atomic.Uint32
	srv := bcNewServer(t, 15, func(bps uint32) { lastCB.Store(bps) })
	bcConnectFakeSession(srv)
	bcSetFeedback(srv, false)
	tr := newBCTicker(srv)
	base := bcServeHTTP(t, srv)

	for i := 0; i < 5; i++ {
		if bps := tr.mustTick(t); bps != 15_000_000 {
			t.Fatalf("pre-POST clean tick %d = %d, want 15000000", i, bps)
		}
	}
	if code := postMbps(t, base, 6); code != http.StatusOK {
		t.Fatalf("POST 6 Mbps status = %d, want 200", code)
	}
	if got := srv.targetBitrateBps.Load(); got != 6_000_000 {
		t.Fatalf("immediately after POST target=%d, want 6000000", got)
	}
	if got := bcBEyeOf(srv); got != 6e6 {
		t.Fatalf("controller BEye=%g, want 6e6 immediately after POST", got)
	}

	// Clean recovery in the controller respects the new 6 Mbps ceiling;
	// every published value must stay capped at 6 Mbps.
	for i := 0; i < 60; i++ {
		if bps := tr.mustTick(t); bps > 6_000_000 {
			t.Fatalf("feedback clean tick %d after POST 6 = %d, want <=6000000", i, bps)
		}
	}
	// Loss ticks: monotonic non-increasing, never raised toward a floor.
	bcSetFeedback(srv, true)
	prev := uint32(6_000_000)
	for i := 0; i < 10; i++ {
		bps := tr.mustTick(t)
		if bps > prev {
			t.Fatalf("feedback loss tick %d raised %d -> %d", i, prev, bps)
		}
		if bps > 6_000_000 {
			t.Fatalf("feedback loss tick %d = %d above ceiling", i, bps)
		}
		prev = bps
	}
	if prev >= 6_000_000 {
		t.Fatalf("loss ticks never backed off: final=%d, want <6000000", prev)
	}
	// Clean recovery climbs back but caps at exactly the ceiling.
	bcSetFeedback(srv, false)
	var bps uint32
	for i := 0; i < 100; i++ {
		bps = tr.mustTick(t)
		if bps > 6_000_000 {
			t.Fatalf("feedback recovery tick %d = %d above ceiling", i, bps)
		}
	}
	if bps != 6_000_000 {
		t.Fatalf("feedback recovery final=%d, want exactly 6000000 (capped)", bps)
	}
	if got := bcBEyeOf(srv); got > 6e6+1e-9 {
		t.Fatalf("controller BEye=%g after recovery, want <=6e6", got)
	}
}

// TestAIMDNoFeedbackLowInitialCeilingLossNeverRaises: a server STARTED
// at 4/6/8 Mbps must not have loss snap its bitrate up to the historic
// 12 Mbps floor; at 15 Mbps the classic glide to a 12 Mbps floor is kept.
func TestAIMDNoFeedbackLowInitialCeilingLossNeverRaises(t *testing.T) {
	for _, mbps := range []int{4, 6, 8, 15} {
		ceil := uint32(mbps) * 1_000_000
		t.Run(fmt.Sprint(mbps), func(t *testing.T) {
			srv := bcNewServer(t, mbps, nil)
			bcConnectFakeSession(srv)
			tr := newBCTicker(srv)

			prev := ceil
			for i := 0; i < 8; i++ {
				bps := tr.lossTick(t)
				if bps > prev {
					t.Fatalf("loss tick %d raised %d -> %d at %d Mbps ceiling", i, prev, bps, mbps)
				}
				if bps > ceil {
					t.Fatalf("loss tick %d = %d above %d ceiling", i, bps, ceil)
				}
				prev = bps
			}
			if want := aimdLossFloorBps(ceil); prev != want {
				t.Fatalf("after losses = %d, want floor %d", prev, want)
			}
			// Clean recovery returns to exactly the (low) ceiling.
			for i := 0; i < 150; i++ {
				if bps := tr.mustTick(t); bps > ceil {
					t.Fatalf("recovery tick %d = %d above %d ceiling", i, bps, ceil)
				}
			}
			if got := srv.targetBitrateBps.Load(); got != ceil {
				t.Fatalf("recovered to %d, want exactly ceiling %d", got, ceil)
			}
		})
	}
}

// TestAIMDNoFeedbackLowOverrideCeilingLossNeverRaises: lowering a
// running 15 Mbps server to 4/6/8 via the operator path (the same entry
// POST uses) makes subsequent loss a no-op at the ceiling, never a jump
// up to 8/12 Mbps.
func TestAIMDNoFeedbackLowOverrideCeilingLossNeverRaises(t *testing.T) {
	for _, mbps := range []int{4, 6, 8} {
		ceil := uint32(mbps) * 1_000_000
		t.Run(fmt.Sprint(mbps), func(t *testing.T) {
			srv := bcNewServer(t, 15, nil)
			bcConnectFakeSession(srv)
			tr := newBCTicker(srv)
			if bps := tr.mustTick(t); bps != 15_000_000 {
				t.Fatalf("initial tick=%d, want 15000000", bps)
			}
			srv.applyOperatorBitrate(ceil)
			if got := srv.targetBitrateBps.Load(); got != ceil {
				t.Fatalf("override target=%d, want %d immediately", got, ceil)
			}
			for i := 0; i < 5; i++ {
				if bps := tr.lossTick(t); bps != ceil {
					t.Fatalf("loss tick %d after override=%d, want %d (never raises)", i, bps, ceil)
				}
			}
			for i := 0; i < 30; i++ {
				if bps := tr.mustTick(t); bps != ceil {
					t.Fatalf("clean tick %d after override=%d, want %d", i, bps, ceil)
				}
			}
		})
	}
}

// TestAIMDFeedbackLowOverrideCeilingLossNeverRaises mirrors the table on
// the feedback path: loss from a 6/8 Mbps operator ceiling decreases (or
// holds) and can never step up toward the controller's 8 Mbps healthy
// floor or its pre-override ceiling.
func TestAIMDFeedbackLowOverrideCeilingLossNeverRaises(t *testing.T) {
	for _, mbps := range []int{6, 8} {
		ceil := uint32(mbps) * 1_000_000
		t.Run(fmt.Sprint(mbps), func(t *testing.T) {
			srv := bcNewServer(t, 15, nil)
			bcConnectFakeSession(srv)
			bcSetFeedback(srv, false)
			tr := newBCTicker(srv)

			srv.applyOperatorBitrate(ceil)
			bcSetFeedback(srv, true)
			prev := ceil
			for i := 0; i < 8; i++ {
				bps := tr.mustTick(t)
				if bps > prev {
					t.Fatalf("loss tick %d raised %d -> %d at %d ceiling", i, prev, bps, ceil)
				}
				if bps > ceil {
					t.Fatalf("loss tick %d = %d above ceiling %d", i, bps, ceil)
				}
				prev = bps
			}
			if prev >= ceil {
				t.Fatalf("loss ticks never backed off from %d: final=%d", ceil, prev)
			}
			if got := bcBEyeOf(srv); float64(ceil) < got {
				t.Fatalf("controller BEye=%g above ceiling %d after losses", got, ceil)
			}
		})
	}
}

// TestAIMDRaisingCeilingRecoveryNoFeedback: after raising the ceiling
// above the startup bitrate, loss dips to the new floor and clean
// recovery climbs all the way to (and caps at) the NEW ceiling.
func TestAIMDRaisingCeilingRecoveryNoFeedback(t *testing.T) {
	srv := bcNewServer(t, 15, nil)
	bcConnectFakeSession(srv)
	tr := newBCTicker(srv)

	srv.applyOperatorBitrate(8_000_000)
	for i := 0; i < 3; i++ {
		if bps := tr.lossTick(t); bps != 8_000_000 {
			t.Fatalf("loss tick at 8 ceiling=%d, want 8000000", bps)
		}
	}
	srv.applyOperatorBitrate(24_000_000)
	if got := srv.targetBitrateBps.Load(); got != 24_000_000 {
		t.Fatalf("raise target=%d, want 24000000 immediately", got)
	}
	if got := bcCeilingOf(srv); got != 24_000_000 {
		t.Fatalf("raise ceiling=%d, want 24000000", got)
	}

	prev := uint32(24_000_000)
	for i := 0; i < 10; i++ {
		bps := tr.lossTick(t)
		if bps > prev {
			t.Fatalf("loss tick %d raised %d -> %d", i, prev, bps)
		}
		prev = bps
	}
	if prev != 12_000_000 {
		t.Fatalf("after losses at 24 ceiling=%d, want 12000000 floor", prev)
	}
	prev = 12_000_000
	for i := 0; i < 300; i++ {
		bps := tr.mustTick(t)
		if bps > 24_000_000 {
			t.Fatalf("recovery tick %d = %d above new ceiling", i, bps)
		}
		if bps < prev {
			t.Fatalf("recovery tick %d decreased %d -> %d on clean ticks", i, prev, bps)
		}
		prev = bps
	}
	if prev != 24_000_000 {
		t.Fatalf("recovery final=%d, want exactly new ceiling 24000000", prev)
	}
}

// TestAIMDRaisingCeilingRecoveryFeedback is the feedback-path twin:
// dip under a raised 32 Mbps ceiling, then recover to exactly 32 Mbps.
func TestAIMDRaisingCeilingRecoveryFeedback(t *testing.T) {
	srv := bcNewServer(t, 15, nil)
	bcConnectFakeSession(srv)
	bcSetFeedback(srv, false)
	tr := newBCTicker(srv)

	for i := 0; i < 3; i++ {
		if bps := tr.mustTick(t); bps != 15_000_000 {
			t.Fatalf("pre-raise tick=%d, want 15000000", bps)
		}
	}
	srv.applyOperatorBitrate(32_000_000)
	if got := srv.targetBitrateBps.Load(); got != 32_000_000 {
		t.Fatalf("raise target=%d, want 32000000 immediately", got)
	}
	if got := bcBEyeOf(srv); got != 32e6 {
		t.Fatalf("raise BEye=%g, want 32e6", got)
	}

	bcSetFeedback(srv, true)
	prev := uint32(32_000_000)
	for i := 0; i < 60; i++ {
		bps := tr.mustTick(t)
		if bps > prev {
			t.Fatalf("loss tick %d raised %d -> %d", i, prev, bps)
		}
		prev = bps
	}
	if prev >= 15_000_000 {
		t.Fatalf("loss ticks did not dip below old ceiling: final=%d", prev)
	}

	bcSetFeedback(srv, false)
	for i := 0; i < 300; i++ {
		bps := tr.mustTick(t)
		if bps > 32_000_000 {
			t.Fatalf("recovery tick %d = %d above raised ceiling", i, bps)
		}
		if bps < prev {
			t.Fatalf("recovery tick %d decreased %d -> %d", i, prev, bps)
		}
		prev = bps
	}
	if prev != 32_000_000 {
		t.Fatalf("recovery final=%d, want exactly raised ceiling 32000000", prev)
	}
	if got := bcBEyeOf(srv); got > 32e6+1e-9 {
		t.Fatalf("controller BEye=%g above raised ceiling", got)
	}
}

// TestBitrateCeilingStartedLoopDoesNotOverwritePost runs the REAL
// aimdLoop ticker against a started server: after POST 6 Mbps returns,
// several production ticks must leave the published bitrate at 6 Mbps
// (the old loop stored its stale 15 Mbps current within 100 ms).
func TestBitrateCeilingStartedLoopDoesNotOverwritePost(t *testing.T) {
	var lastCB atomic.Uint32
	srv := bcNewServer(t, 15, func(bps uint32) { lastCB.Store(bps) })
	bcConnectFakeSession(srv)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	if err := srv.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		// Nil the fake session first so Shutdown never calls methods on
		// a zero-value webtransport.Session.
		srv.mu.Lock()
		srv.sess = nil
		srv.mu.Unlock()
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer shutCancel()
		_ = srv.Shutdown(shutCtx)
	})

	base := "http://" + srv.HTTPAddr()
	if code := postMbps(t, base, 6); code != http.StatusOK {
		t.Fatalf("POST 6 Mbps status=%d, want 200", code)
	}
	if got := srv.targetBitrateBps.Load(); got != 6_000_000 {
		t.Fatalf("immediately after POST target=%d, want 6000000", got)
	}
	// Let several real 100 ms ticks fire; the stale-store race used to
	// resurrect 15 Mbps here.
	time.Sleep(350 * time.Millisecond)
	if got := srv.targetBitrateBps.Load(); got != 6_000_000 {
		t.Fatalf("after real ticks target=%d, want 6000000 (stale loop store?)", got)
	}
	if got := bcBEyeOf(srv); got > 6e6+1e-9 {
		t.Fatalf("controller BEye=%g after ticks, want <=6e6", got)
	}
	time.Sleep(150 * time.Millisecond)
	if got := srv.targetBitrateBps.Load(); got != 6_000_000 {
		t.Fatalf("later target=%d, want 6000000", got)
	}
}

// TestBitrateCeilingConcurrentOverridesRegression hammers POST
// /api/bitrate from concurrent goroutines while a tick goroutine runs
// aimdTick (with periodic loss). After the dust settles, one final
// authoritative POST must win permanently: subsequent ticks (clean and
// loss) stay exactly at its ceiling.
func TestBitrateCeilingConcurrentOverridesRegression(t *testing.T) {
	var lastCB atomic.Uint32
	srv := bcNewServer(t, 15, func(bps uint32) { lastCB.Store(bps) })
	bcConnectFakeSession(srv)
	st := newAimdState(srv)
	base := bcServeHTTP(t, srv)

	var nowMs atomic.Int64
	done := make(chan struct{})
	var tickWG sync.WaitGroup
	tickWG.Add(1)
	go func() {
		defer tickWG.Done()
		for i := 0; ; i++ {
			select {
			case <-done:
				return
			default:
			}
			if i%17 == 16 {
				srv.netDrops[0].Add(1)
			}
			now := nowMs.Add(100)
			srv.aimdTick(st, float64(now))
		}
	}()

	choices := []int{6, 8, 15, 24, 32, 4}
	errCh := make(chan error, 4)
	var workers sync.WaitGroup
	for w := 0; w < 4; w++ {
		workers.Add(1)
		go func(w int) {
			defer workers.Done()
			for i := 0; i < 40; i++ {
				mbps := choices[(w+i)%len(choices)]
				resp, err := http.Post(base+"/api/bitrate", "application/json",
					strings.NewReader(fmt.Sprintf(`{"mbps":%d}`, mbps)))
				if err != nil {
					errCh <- fmt.Errorf("worker %d POST %d: %w", w, mbps, err)
					return
				}
				_, _ = io.Copy(io.Discard, resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusOK {
					errCh <- fmt.Errorf("worker %d POST %d status=%d", w, mbps, resp.StatusCode)
					return
				}
			}
		}(w)
	}
	workers.Wait()
	close(done)
	tickWG.Wait()
	select {
	case err := <-errCh:
		t.Fatalf("concurrent POST: %v", err)
	default:
	}

	// Final authoritative override, applied after the tick goroutine has
	// fully stopped: it must stick across every subsequent tick.
	if code := postMbps(t, base, 6); code != http.StatusOK {
		t.Fatalf("final POST 6 status=%d, want 200", code)
	}
	if got := srv.targetBitrateBps.Load(); got != 6_000_000 {
		t.Fatalf("final POST target=%d, want 6000000", got)
	}
	if got := bcCeilingOf(srv); got != 6_000_000 {
		t.Fatalf("final ceiling=%d, want 6000000", got)
	}

	tr := &bcTicker{srv: srv, st: st, now: float64(nowMs.Load())}
	for i := 0; i < 40; i++ {
		if bps := tr.mustTick(t); bps != 6_000_000 {
			t.Fatalf("post-concurrency clean tick %d=%d, want 6000000", i, bps)
		}
	}
	for i := 0; i < 3; i++ {
		if bps := tr.lossTick(t); bps != 6_000_000 {
			t.Fatalf("post-concurrency loss tick %d=%d, want 6000000", i, bps)
		}
	}
	for i := 0; i < 10; i++ {
		if bps := tr.mustTick(t); bps != 6_000_000 {
			t.Fatalf("post-concurrency recovery tick %d=%d, want 6000000", i, bps)
		}
	}
	if got := lastCB.Load(); got != 6_000_000 {
		t.Fatalf("final OnBitrateUpdate=%d, want 6000000", got)
	}
	if got := bcBEyeOf(srv); got != 6e6 {
		t.Fatalf("final BEye=%g, want 6e6", got)
	}
}

// TestBitrateConcurrentPostCallbackOrdering is the deterministic
// regression for the applyOperatorBitrate lock-ordering bug: the notify
// lock must be held across BOTH the state update and the callback, so a
// concurrent second POST cannot update state (and go on to deliver its
// callback) while the first POST's callback is still in flight — the
// reordering that previously let a stale first callback land after the
// second. Ordering is pinned without sleeps on the setup side: POST A
// is launched first and the test waits until its callback has actually
// entered (and blocks there, holding the notify lock) before launching
// POST B. A bounded observation window then gives B's handler ample
// opportunity to expose the old order (update under mu before blocking
// on the notify lock); on the fixed order B blocks before touching
// state, so the mid-flight assertions hold regardless of scheduling.
func TestBitrateConcurrentPostCallbackOrdering(t *testing.T) {
	const aBps = 8_000_000
	const bBps = 24_000_000

	var recMu sync.Mutex
	var delivered []uint32
	snapshot := func() []uint32 {
		recMu.Lock()
		defer recMu.Unlock()
		return append([]uint32(nil), delivered...)
	}

	aEntered := make(chan struct{})
	releaseA := make(chan struct{})
	var signalOnce, releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseA) }) }
	defer release() // never leave a blocked callback (and its HTTP handler) behind

	srv := bcNewServer(t, 15, func(bps uint32) {
		recMu.Lock()
		delivered = append(delivered, bps)
		recMu.Unlock()
		if bps == aBps {
			signalOnce.Do(func() { close(aEntered) })
			<-releaseA // hold the notify lock mid-callback until released
		}
	})
	base := bcServeHTTP(t, srv)

	type postResult struct {
		code int
		err  error
	}
	postAsync := func(mbps int) <-chan postResult {
		ch := make(chan postResult, 1)
		go func() {
			resp, err := http.Post(base+"/api/bitrate", "application/json",
				strings.NewReader(fmt.Sprintf(`{"mbps":%d}`, mbps)))
			if err != nil {
				ch <- postResult{err: err}
				return
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			ch <- postResult{code: resp.StatusCode}
		}()
		return ch
	}

	// POST A first; wait until its callback is definitively in flight.
	aRes := postAsync(8)
	select {
	case <-aEntered:
	case <-time.After(5 * time.Second):
		t.Fatalf("POST A callback never entered; delivered=%v", snapshot())
	}
	// A's update is already visible and its callback is in flight.
	if got := bcCeilingOf(srv); got != aBps {
		t.Fatalf("while A callback in flight ceiling=%d, want %d", got, aBps)
	}

	// POST B concurrently (its handler is still awaiting any response).
	bRes := postAsync(24)

	// Observation window: under the old lock order B would move
	// ceiling/target to bBps immediately, then block on the notify lock
	// and deliver its callback only after A's stale one. Under the fixed
	// order B cannot touch state at all until A's callback returns.
	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) {
		if got := bcCeilingOf(srv); got == bBps {
			t.Fatalf("POST B updated ceiling to %d while A callback still in flight (delivered=%v): stale-ordering bug", got, snapshot())
		}
		if got := srv.targetBitrateBps.Load(); got == bBps {
			t.Fatalf("POST B updated target to %d while A callback still in flight (delivered=%v): stale-ordering bug", got, snapshot())
		}
		if got := snapshot(); len(got) != 1 || got[0] != aBps {
			t.Fatalf("delivered=%v while A callback blocked, want [%d]", got, aBps)
		}
		time.Sleep(2 * time.Millisecond)
	}
	if got := bcCeilingOf(srv); got != aBps {
		t.Fatalf("ceiling=%d before releasing A, want %d (B must not update early)", got, aBps)
	}
	if got := srv.targetBitrateBps.Load(); got != aBps {
		t.Fatalf("target=%d before releasing A, want %d (B must not update early)", got, aBps)
	}

	release()

	for name, ch := range map[string]<-chan postResult{"A": aRes, "B": bRes} {
		select {
		case res := <-ch:
			if res.err != nil {
				t.Fatalf("POST %s: %v", name, res.err)
			}
			if res.code != http.StatusOK {
				t.Fatalf("POST %s status=%d, want 200", name, res.code)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("POST %s never completed; delivered=%v", name, snapshot())
		}
	}

	// Callbacks land in POST order and the final state is B's — no stale
	// A callback after B.
	if got := snapshot(); len(got) != 2 || got[0] != aBps || got[1] != bBps {
		t.Fatalf("delivered=%v, want [%d %d] in order", got, aBps, bBps)
	}
	if got := bcCeilingOf(srv); got != bBps {
		t.Fatalf("final ceiling=%d, want %d", got, bBps)
	}
	if got := srv.targetBitrateBps.Load(); got != bBps {
		t.Fatalf("final target=%d, want %d", got, bBps)
	}
	if got := bcBEyeOf(srv); got != float64(bBps) {
		t.Fatalf("final BEye=%g, want %g", got, float64(bBps))
	}
}

func TestApplyOperatorBitrateLockedSanitizesCeiling(t *testing.T) {
	for _, input := range []uint32{0, 1, uint32(controller.BFloorCongested), 6_000_000, uint32(controller.BCeilOperatorMax), ^uint32(0)} {
		t.Run(fmt.Sprint(input), func(t *testing.T) {
			for _, withController := range []bool{false, true} {
				srv := bcNewServer(t, 15, nil)
				if !withController {
					srv.ctrl = nil
				}
				want := input
				if want < uint32(controller.BFloorCongested) {
					want = uint32(controller.BFloorCongested)
				}
				if want > uint32(controller.BCeilOperatorMax) {
					want = uint32(controller.BCeilOperatorMax)
				}
				srv.mu.Lock()
				srv.applyOperatorBitrateLocked(input)
				ceiling := srv.operatorCeilingLocked()
				srv.mu.Unlock()
				if ceiling != want || srv.targetBitrateBps.Load() != want {
					t.Fatalf("controller=%v: ceiling=%d target=%d, want %d", withController, ceiling, srv.targetBitrateBps.Load(), want)
				}
				if withController && bcBEyeOf(srv) != float64(want) {
					t.Fatalf("controller target=%g, want %d", bcBEyeOf(srv), want)
				}
			}
		})
	}
}

func TestOperatorBitrateHook(t *testing.T) {
	automatic, operator := 0, 0
	s := &Server{cfg: ServerConfig{
		OnBitrateUpdate:         func(uint32) { automatic++ },
		OnOperatorBitrateUpdate: func(uint32) { operator++ },
	}}
	s.applyOperatorBitrate(13_000_000)
	if operator != 1 || automatic != 0 {
		t.Fatalf("operator=%d automatic=%d", operator, automatic)
	}
	s.cfg.OnOperatorBitrateUpdate = nil
	s.applyOperatorBitrate(17_000_000)
	if automatic != 1 {
		t.Fatal("fallback callback missing")
	}
}
