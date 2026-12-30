// drop_window.go -- recent-window frame drop rate for stream health.
//
// The dashboard health tier and GET /api/health/stream must describe the
// stream now, for the current headset session, not an average since the
// server started. This file keeps a small fixed-size ring of cumulative
// frame counters sampled by the existing 10 Hz aimdLoop (see
// Server.sampleDropWindow, called from aimdTick) and derives the drop rate
// over roughly the last dropWindowDuration from the oldest sample still in
// that window to the newest:
//
//	rate = (newestDropped - oldestDropped) /
//	       (newestSent - oldestSent + newestDropped - oldestDropped)
//
// Nothing is sampled from the 90 Hz send path, and the result never depends
// on how often /api/status is polled: samples arrive at the fixed AIMD tick
// rate whether or not anyone is looking. The lifetime atomics themselves are
// untouched -- the top-level framesSent/framesDropped fields, the five
// drop-cause counters, and the Prometheus _total counters stay lifetime
// values; only the health tier's drop rate (and the opencloudxr_frame_drop_rate
// gauge, which mirrors it) is windowed.
//
// The window is cleared whenever the headset session generation changes
// (connect, takeover, kick all bump sessGen): a new session inherits neither
// the previous session's drops nor its baseline. Clearing is lazy -- sample
// and rate both reset on generation mismatch -- plus explicit resets at the
// sessGen++ sites. After a reset the first sample only establishes the
// baseline (the lifetime counters at that moment), so deltas afterwards
// count solely frames from the current session.
//
// A window with too few frames (dropWindowMinFramesAttempts, well under a
// second of stereo stream) reports rate 0 rather than a noisy ratio: an
// idle or just-connected server must never read critical off a handful of
// frames.
package transport

import (
	"sync"
	"time"
)

// dropWindowDuration is how far back the health drop rate looks.
const dropWindowDuration = 10 * time.Second

// dropWindowCapacity bounds the ring: at the 10 Hz AIMD tick rate a 10 s
// window holds ~100 samples; 128 leaves slack for tick drift. Entries older
// than dropWindowDuration are ignored by rate even before the ring wraps.
const dropWindowCapacity = 128

// dropWindowMinFrames is the minimum sent+dropped attempts in the window
// before a rate is reported at all. Below it, rate is 0 (healthy idle), so
// startup transients and empty windows can never flap to critical.
const dropWindowMinFrames = 50

// dropSample is one AIMD-tick snapshot of the lifetime frame counters
// (summed across both eyes by the caller).
type dropSample struct {
	at      time.Time
	sent    uint64
	dropped uint64
}

// dropWindow is a mutex-guarded fixed-size ring of dropSamples. Writes come
// from the single 10 Hz AIMD goroutine; reads from /api/status-class
// handlers. The clock is injectable so tests can simulate hours of stream
// in milliseconds of wall time.
type dropWindow struct {
	mu     sync.Mutex
	now    func() time.Time
	gen    uint64
	hasGen bool
	lastAt time.Time
	ring   [dropWindowCapacity]dropSample
	head   int // next slot to overwrite
	count  int // valid entries, capped at dropWindowCapacity
}

func newDropWindow() *dropWindow {
	return &dropWindow{now: time.Now}
}

func (w *dropWindow) clock() func() time.Time {
	if w.now != nil {
		return w.now
	}
	return time.Now
}

// sample records the cumulative sent/dropped totals for session gen at the
// current (possibly injected) time. A generation change or a backwards
// clock clears the ring first, so samples never span sessions.
func (w *dropWindow) sample(gen, sent, dropped uint64) {
	if w == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	now := w.clock()()
	if !w.hasGen || gen != w.gen || (w.count > 0 && now.Before(w.lastAt)) {
		w.resetLocked(gen)
	}
	w.ring[w.head] = dropSample{at: now, sent: sent, dropped: dropped}
	w.head = (w.head + 1) % dropWindowCapacity
	if w.count < dropWindowCapacity {
		w.count++
	}
	w.lastAt = now
}

// rate returns the windowed drop rate for session gen: dropped attempts over
// sent+dropped attempts between the oldest sample still inside
// dropWindowDuration and the newest sample. It returns 0 when the window is
// empty, stale (newest sample older than the window), has too few frames, or
// belongs to a previous session generation (which it clears as a side
// effect, mirroring the per-session LTR counter guard in Status).
func (w *dropWindow) rate(gen uint64) float64 {
	if w == nil {
		return 0
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.hasGen || gen != w.gen {
		w.resetLocked(gen)
		return 0
	}
	now := w.clock()()
	cutoff := now.Add(-dropWindowDuration)
	var oldest, newest dropSample
	have := false
	for i := 0; i < w.count; i++ {
		e := w.ring[i]
		if e.at.Before(cutoff) || e.at.After(now) {
			continue
		}
		total := saturatingAdd(e.sent, e.dropped)
		if !have {
			oldest, newest, have = e, e, true
			continue
		}
		if e.at.Before(oldest.at) ||
			(e.at.Equal(oldest.at) && total < saturatingAdd(oldest.sent, oldest.dropped)) {
			oldest = e
		}
		if e.at.After(newest.at) ||
			(e.at.Equal(newest.at) && total > saturatingAdd(newest.sent, newest.dropped)) {
			newest = e
		}
	}
	if !have {
		return 0
	}
	// Counters only move forward in production; a regression means the
	// baseline is meaningless (e.g. a test re-seeded them), so report 0
	// rather than a wrapped delta.
	if newest.sent < oldest.sent || newest.dropped < oldest.dropped {
		return 0
	}
	deltaSent := newest.sent - oldest.sent
	deltaDropped := newest.dropped - oldest.dropped
	total := saturatingAdd(deltaSent, deltaDropped)
	if total < dropWindowMinFrames {
		return 0
	}
	return counterRate(deltaDropped, total)
}

// reset clears the window and binds it to gen. It is called at sessGen++
// sites (connect, kick) alongside the per-session LTR counter reset.
func (w *dropWindow) reset(gen uint64) {
	if w == nil {
		return
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.resetLocked(gen)
}

func (w *dropWindow) resetLocked(gen uint64) {
	w.ring = [dropWindowCapacity]dropSample{}
	w.head = 0
	w.count = 0
	w.gen = gen
	w.hasGen = true
	w.lastAt = time.Time{}
}
