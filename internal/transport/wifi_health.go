// wifi_health.go -- read-only clinical Wi-Fi health badge.
//
// The state is derived from signals the 10 Hz AIMD rate loop already
// computes (target bitrate per eye + its backoff predicate). Nothing here
// runs on, or adds work to, the 90 Hz pose/encode/send hot path.
package transport

import (
	"sync"
	"time"
)

const (
	wifiHealthHealthy   = "healthy"
	wifiHealthCongested = "congested"

	// wifiCongestedBelowBps is the per-eye target under which the link is
	// considered congested (the same 8 Mbps/eye boundary as the Phase 7 IDR
	// cooldown split).
	wifiCongestedBelowBps = 8_000_000
	// wifiCongestedChecks is how many consecutive low-bitrate checks are
	// required before declaring congestion (a single transient dip is not
	// enough to make the badge flap).
	wifiCongestedChecks = 2
	// wifiRecoverHysteresis is how long the bitrate must stay >= 8 Mbps/eye
	// with no backoff before returning to "healthy".
	wifiRecoverHysteresis = 3 * time.Second
)

// wifiHealthTracker is a tiny mutex-guarded hysteresis filter. Writes come
// from the 10 Hz AIMD loop; reads from /api/status at <= 1 Hz.
type wifiHealthTracker struct {
	mu           sync.Mutex
	state        string
	lowStreak    int
	healthySince time.Time
}

func newWiFiHealthTracker() *wifiHealthTracker {
	return &wifiHealthTracker{state: wifiHealthHealthy}
}

// observe feeds one AIMD sample and returns the resulting state.
//
//   - backoff is active (loss / queuing age) -> congested immediately;
//   - otherwise < 8 Mbps/eye for >= 2 consecutive checks -> congested;
//   - >= 8 Mbps/eye with no backoff for >= 3 s -> healthy (hysteresis).
func (t *wifiHealthTracker) observe(now time.Time, bitrateBps uint32, backoff bool) string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.state == "" {
		t.state = wifiHealthHealthy
	}
	if backoff || bitrateBps < wifiCongestedBelowBps {
		t.lowStreak++
		t.healthySince = time.Time{}
		if t.state != wifiHealthCongested && (backoff || t.lowStreak >= wifiCongestedChecks) {
			t.state = wifiHealthCongested
		}
		return t.state
	}
	t.lowStreak = 0
	if t.state == wifiHealthCongested {
		if t.healthySince.IsZero() {
			t.healthySince = now
		} else if now.Sub(t.healthySince) >= wifiRecoverHysteresis {
			t.state = wifiHealthHealthy
			t.healthySince = time.Time{}
		}
	} else {
		t.healthySince = time.Time{}
	}
	return t.state
}

// get returns the current badge state ("healthy" | "congested").
func (t *wifiHealthTracker) get() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.state == "" {
		return wifiHealthHealthy
	}
	return t.state
}

// reset clears the hysteresis window, e.g. on connect, kick, or disconnect.
func (t *wifiHealthTracker) reset() {
	t.mu.Lock()
	t.state = wifiHealthHealthy
	t.lowStreak = 0
	t.healthySince = time.Time{}
	t.mu.Unlock()
}
