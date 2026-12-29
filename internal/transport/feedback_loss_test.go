// feedback_loss_test.go -- the 10 Hz bitrate loop counts each viewer loss
// report once and ignores stale feedback. Feedback and ticks run on a
// simulated clock, independently of each other.
package transport

import (
	"math"
	"testing"

	"github.com/simnova/open-cloudxr/internal/controller"
)

const flMbps = 24

type flSim struct {
	t   *testing.T
	srv *Server
	st  *aimdState
	now float64
}

func newFLSim(t *testing.T) *flSim {
	t.Helper()
	srv := bcNewServer(t, flMbps, nil)
	bcConnectFakeSession(srv)
	return &flSim{t: t, srv: srv, st: newAimdState(srv)}
}

// feedback delivers one report the way onDatagram does.
func (f *flSim) feedback(rttMs float64, flags uint8) {
	fb := controller.Feedback{RttMsX10: uint16(rttMs * 10), EyesPresented: 2, Version: 1, LossFlags: flags}
	f.srv.mu.Lock()
	f.srv.noteFeedbackLocked(fb, f.now)
	f.srv.ctrl.OnFeedback(fb, f.now)
	f.srv.mu.Unlock()
}

// tick advances 100 ms with live poses and returns the rate and backoff.
func (f *flSim) tick() (uint32, bool) {
	f.t.Helper()
	f.now += 100
	f.srv.mu.Lock()
	f.srv.ctrl.NoteAlive(f.now)
	f.srv.mu.Unlock()
	bps, backoff, ok := f.srv.aimdTick(f.st, f.now)
	if !ok {
		f.t.Fatalf("tick at %.0f ms did not publish", f.now)
	}
	return bps, backoff
}

// warm runs clean feedback long enough to leave WARMUP.
func (f *flSim) warm() {
	f.t.Helper()
	for i := 0; i < 50; i++ {
		f.feedback(10, 0)
		if bps, backoff := f.tick(); bps != flMbps*1_000_000 || backoff {
			f.t.Fatalf("clean tick %d = (%d, %v), want full rate", i, bps, backoff)
		}
	}
}

func TestFeedbackLossReportCountsOnce(t *testing.T) {
	for _, tc := range []struct {
		name  string
		flags []uint8 // reports arriving before the next tick
	}{
		{"then silence", []uint8{controller.LossDecoderError}},
		{"then clean report", []uint8{controller.LossIncompleteAU, 0}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFLSim(t)
			f.warm()
			for _, flags := range tc.flags {
				f.feedback(10, flags)
			}
			low, backoff := f.tick()
			if !backoff || low >= flMbps*1_000_000 {
				t.Fatalf("lossy tick = (%d, %v), want a backoff", low, backoff)
			}
			for i := 0; i < 120; i++ {
				bps, backoff := f.tick()
				if backoff || bps < low {
					t.Fatalf("silent tick %d = (%d, %v), want no further backoff from %d", i, bps, backoff, low)
				}
			}
		})
	}
}

func TestFeedbackContinuousLossBacksOffToFloor(t *testing.T) {
	f := newFLSim(t)
	f.warm()
	prev := uint32(flMbps * 1_000_000)
	for i := 0; i < 150; i++ {
		f.feedback(10, controller.LossDecoderError)
		bps, backoff := f.tick()
		if !backoff || bps > prev {
			t.Fatalf("loss tick %d = (%d, %v), prev %d", i, bps, backoff, prev)
		}
		prev = bps
	}
	if prev != uint32(controller.BFloorCongested) {
		t.Fatalf("continuous loss settled at %d, want %g", prev, controller.BFloorCongested)
	}
}

func TestFeedbackStaleRTTStopsBackingOff(t *testing.T) {
	f := newFLSim(t)
	f.warm()
	f.feedback(300, 0)
	if _, backoff := f.tick(); !backoff {
		t.Fatal("fresh inflated RTT did not back off")
	}
	for f.now-f.srv.lastFbMs < feedbackStaleMs {
		f.tick()
	}
	low := f.srv.targetBitrateBps.Load()
	for i := 0; i < 100; i++ {
		if bps, backoff := f.tick(); backoff || bps < low {
			t.Fatalf("stale tick %d = (%d, %v), want no backoff from %d", i, bps, backoff, low)
		}
	}
}

func TestFeedbackSilenceBacksOffOnNetDropsAndResumesSmoothly(t *testing.T) {
	f := newFLSim(t)
	f.warm()
	for i := 0; i < 10; i++ {
		if bps, backoff := f.tick(); bps != flMbps*1_000_000 || backoff {
			t.Fatalf("silent tick %d = (%d, %v), want full rate", i, bps, backoff)
		}
	}
	prev := uint32(flMbps * 1_000_000)
	for i := 0; i < 20; i++ {
		f.srv.netDrops[0].Add(1)
		bps, backoff := f.tick()
		if !backoff || bps >= prev {
			t.Fatalf("drop tick %d = (%d, %v), want below %d", i, bps, backoff, prev)
		}
		prev = bps
	}
	for i := 0; i < 100; i++ {
		if i >= 10 {
			f.feedback(10, 0)
		}
		bps, _ := f.tick()
		flAssertSlope(t, i, prev, bps)
		prev = bps
	}
}

// Drops before the first feedback lower only the no-feedback rate; the
// controller must pick up from there, not from its own untouched target.
func TestFirstFeedbackContinuesFromNoFeedbackRate(t *testing.T) {
	f := newFLSim(t)
	var prev uint32
	for i := 0; i < 10; i++ {
		f.srv.netDrops[0].Add(1)
		prev, _ = f.tick()
	}
	if prev >= flMbps*1_000_000 {
		t.Fatalf("no-feedback drops left the rate at %d", prev)
	}
	for i := 0; i < 400; i++ {
		f.feedback(10, 0)
		bps, _ := f.tick()
		flAssertSlope(t, i, prev, bps)
		prev = bps
	}
	if prev != flMbps*1_000_000 {
		t.Fatalf("recovered to %d, want the operator ceiling", prev)
	}
}

func TestNewSessionInheritsNoPendingLoss(t *testing.T) {
	f := newFLSim(t)
	f.warm()
	f.feedback(10, controller.LossDecoderError)
	f.srv.mu.Lock()
	f.srv.sessGen++
	f.srv.resetFeedbackLocked()
	f.srv.mu.Unlock()
	f.feedback(10, 0)
	if bps, backoff := f.tick(); backoff || bps != flMbps*1_000_000 {
		t.Fatalf("new session's first tick = (%d, %v), want full rate", bps, backoff)
	}
}

// The datagram path itself must accumulate, not just the helper.
func TestOnDatagramAccumulatesFeedbackLoss(t *testing.T) {
	f := newFLSim(t)
	for _, flags := range []uint8{controller.LossDecoderError, 0} {
		dg, err := controller.MarshalFeedbackAlloc(controller.Feedback{RttMsX10: 100, EyesPresented: 2, Version: 1, LossFlags: flags})
		if err != nil {
			t.Fatal(err)
		}
		f.srv.onDatagram(nil, f.srv.currentSessGen(), dg[:])
	}
	f.srv.mu.RLock()
	f.now = f.srv.lastFbMs
	f.srv.mu.RUnlock()
	if _, backoff := f.tick(); !backoff {
		t.Fatal("loss overwritten by a clean datagram before the tick")
	}
	if _, backoff := f.tick(); backoff {
		t.Fatal("one lossy datagram counted twice")
	}
}

// flAssertSlope fails if one 100 ms tick rose faster than the 5%/s recovery.
func flAssertSlope(t *testing.T, i int, prev, bps uint32) {
	t.Helper()
	if limit := math.Ceil(float64(prev)*(1+controller.MaxIncreasePerSec*0.1)) + 1; float64(bps) > limit {
		t.Fatalf("tick %d jumped %d -> %d, want at most %.0f", i, prev, bps, limit)
	}
}

// The controller does not tick while a new session is paced without feedback.
// Its first tick back must not apply that whole gap's recovery at once.
func TestFirstFeedbackAfterReconnectKeepsRecoverySlope(t *testing.T) {
	f := newFLSim(t)
	f.warm()
	f.srv.mu.Lock()
	f.srv.sessGen++
	f.srv.resetFeedbackLocked()
	f.srv.mu.Unlock()
	var prev uint32
	for i := 0; i < 10; i++ {
		f.srv.netDrops[0].Add(1)
		prev, _ = f.tick()
	}
	for i := 0; i < 50; i++ {
		f.feedback(10, 0)
		bps, _ := f.tick()
		flAssertSlope(t, i, prev, bps)
		prev = bps
	}
}

// reconnect installs a new session the way handleWebTransport does.
func (f *flSim) reconnect() {
	f.srv.mu.Lock()
	f.srv.sessGen++
	f.srv.resetFeedbackLocked()
	f.srv.mu.Unlock()
}

// congest backs the current session off to the congested floor.
func (f *flSim) congest() {
	f.t.Helper()
	f.warm()
	var bps uint32
	for i := 0; i < 150; i++ {
		f.feedback(10, controller.LossDecoderError)
		bps, _ = f.tick()
	}
	if bps != uint32(controller.BFloorCongested) {
		f.t.Fatalf("congested session settled at %d, want %g", bps, controller.BFloorCongested)
	}
}

// A new session starts at the operator ceiling and stays there when its first
// feedback arrives, whatever the previous session had backed off to.
func TestNewSessionStartsAtCeilingWithoutSpike(t *testing.T) {
	linkDown := func(f *flSim) {
		f.t.Helper()
		// Poses and feedback both stop, so tick without NoteAlive.
		for i := 0; i < 5; i++ {
			f.now += 100
			f.srv.aimdTick(f.st, f.now)
		}
		if got := f.srv.ctrl.State(); got != controller.StateLinkDown {
			f.t.Fatalf("state = %s, want LINK_DOWN", got)
		}
	}
	for _, tc := range []struct {
		name    string
		before  func(*flSim)
		ceiling uint32 // operator override before the reconnect; 0 keeps the default
		noFb    int    // ticks before the first feedback
	}{
		{"quick takeover", (*flSim).congest, 0, 5},
		{"feedback before first tick", (*flSim).congest, 0, 0},
		{"after LINK_DOWN", func(f *flSim) { f.congest(); linkDown(f) }, 0, 5},
		{"after LINK_DOWN, feedback before first tick", func(f *flSim) { f.congest(); linkDown(f) }, 0, 0},
		{"lowered operator ceiling", (*flSim).congest, 10_000_000, 5},
		{"previous session only had QUIC drops", func(f *flSim) {
			for i := 0; i < 10; i++ {
				f.srv.netDrops[0].Add(1)
				f.tick()
			}
		}, 0, 5},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFLSim(t)
			tc.before(f)
			want := uint32(flMbps * 1_000_000)
			if tc.ceiling != 0 {
				want = tc.ceiling
				f.srv.applyOperatorBitrate(tc.ceiling)
				// Back off again below the new ceiling.
				for i := 0; i < 50; i++ {
					f.feedback(10, controller.LossDecoderError)
					f.tick()
				}
			}
			if low := f.srv.targetBitrateBps.Load(); low >= want {
				t.Fatalf("previous session at %d, want it below %d", low, want)
			}
			f.reconnect()
			for i := 0; i < 50; i++ {
				if i >= tc.noFb {
					f.feedback(10, 0)
				}
				if bps, backoff := f.tick(); bps != want || backoff {
					t.Fatalf("new session tick %d = (%d, %v), want %d", i, bps, backoff, want)
				}
			}
		})
	}
}

// A short stall inside one session is not a new session: after backing
// off to the congested floor, a LINK_DOWN resume in the same session
// keeps the backed-off rate (publishing only the usual 5%/s recovery)
// instead of jumping back to the operator ceiling. Contrast
// TestNewSessionStartsAtCeilingWithoutSpike, where a reconnect does
// restart at the ceiling via StartSession.
func TestSameSessionLinkDownResumePreservesBackedOffRate(t *testing.T) {
	f := newFLSim(t)
	f.congest() // same session now published at the congested floor
	// Poses and feedback both stop, so tick without NoteAlive until the
	// controller enters LINK_DOWN.
	for i := 0; i < 10; i++ {
		f.now += 100
		f.srv.aimdTick(f.st, f.now)
	}
	f.srv.mu.Lock()
	state := f.srv.ctrl.State()
	f.srv.mu.Unlock()
	if state != controller.StateLinkDown {
		t.Fatalf("state = %s, want LINK_DOWN", state)
	}
	// Resume in the same session (no sessGen bump / reconnect): the
	// first published rate stays at the backed-off floor, and the
	// recovery afterwards obeys the 5%/s slope.
	prev := uint32(controller.BFloorCongested)
	for i := 0; i < 100; i++ {
		f.feedback(10, 0)
		bps, backoff := f.tick()
		if backoff {
			t.Fatalf("resume tick %d: unexpected backoff", i)
		}
		if i == 0 && bps != prev {
			t.Fatalf("resume tick = %d, want backed-off %d, not the ceiling", bps, prev)
		}
		flAssertSlope(t, i, prev, bps)
		if bps > flMbps*1_000_000 {
			t.Fatalf("resume tick %d = %d exceeds the operator ceiling", i, bps)
		}
		prev = bps
	}
	if prev <= uint32(controller.BFloorCongested) {
		t.Error("rate never rose after the same-session resume")
	}
	if prev >= flMbps*1_000_000 {
		t.Fatalf("rate recovered to %d within 10 s of a stall at the floor, want a 5%%/s climb", prev)
	}
}

// The new session must still back off on its own loss, from its own rate.
func TestNewSessionBacksOffOnItsOwnLoss(t *testing.T) {
	f := newFLSim(t)
	f.congest()
	f.reconnect()
	prev, _ := f.tick()
	for i := 0; i < 20; i++ {
		f.feedback(10, controller.LossDecoderError)
		bps, backoff := f.tick()
		if !backoff || bps >= prev {
			t.Fatalf("loss tick %d = (%d, %v), want below %d", i, bps, backoff, prev)
		}
		prev = bps
	}
}

// QUIC drops on the previous link, whether or not a tick has seen them yet,
// must not back off the new session or make it more sensitive to RTT.
func TestNewSessionInheritsNoNetDrops(t *testing.T) {
	for _, tc := range []struct {
		name   string
		sample bool // a tick sees the drop before the takeover
		noFb   int  // ticks before the first feedback
	}{
		{"unseen drop, no feedback yet", false, 5},
		{"unseen drop, feedback first", false, 0},
		{"recent drop", true, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFLSim(t)
			f.warm()
			f.srv.netDrops[0].Add(1)
			if tc.sample {
				f.tick()
			}
			f.reconnect()
			for i := 0; i < 20; i++ {
				if i >= tc.noFb {
					// 80 ms above the session minimum backs off only
					// within 3 s of a drop.
					rtt := 10.0
					if i > tc.noFb {
						rtt = 90
					}
					f.feedback(rtt, 0)
				}
				if bps, backoff := f.tick(); bps != flMbps*1_000_000 || backoff {
					t.Fatalf("new session tick %d = (%d, %v), want full rate", i, bps, backoff)
				}
			}
		})
	}
}
