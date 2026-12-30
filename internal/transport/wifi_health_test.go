package transport

import (
	"testing"
	"time"
)

func TestWifiHealthImmediateCongestionOnBackoff(t *testing.T) {
	tr := newWiFiHealthTracker()
	base := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	// Backoff signals active congestion immediately, even at high bitrate
	// and on the very first sample.
	got := tr.observe(base, 20_000_000, true, 0)
	if got != wifiHealthCongested {
		t.Fatalf("state after backoff=true: got %q, want %q", got, wifiHealthCongested)
	}
	if tr.get() != wifiHealthCongested {
		t.Fatalf("get() after backoff=true: got %q, want %q", tr.get(), wifiHealthCongested)
	}
}

func TestWifiHealthCongestionAfterTwoConsecutiveLowBitrateSamples(t *testing.T) {
	tr := newWiFiHealthTracker()
	base := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	// First low-bitrate sample (< 8 Mbps), no backoff: should NOT yet flip.
	got1 := tr.observe(base, 7_999_999, false, 0)
	if got1 != wifiHealthHealthy {
		t.Fatalf("after 1st low-bitrate sample: got %q, want %q", got1, wifiHealthHealthy)
	}

	// Second consecutive low-bitrate sample: now it should become congested.
	got2 := tr.observe(base.Add(100*time.Millisecond), 5_000_000, false, 0)
	if got2 != wifiHealthCongested {
		t.Fatalf("after 2nd consecutive low-bitrate sample: got %q, want %q", got2, wifiHealthCongested)
	}
}

func TestWifiHealthSingleLowBitrateDipDoesNotFlap(t *testing.T) {
	tr := newWiFiHealthTracker()
	base := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	// One low-bitrate dip.
	got1 := tr.observe(base, 6_000_000, false, 0)
	if got1 != wifiHealthHealthy {
		t.Fatalf("after single low dip: got %q, want %q", got1, wifiHealthHealthy)
	}

	// A healthy sample clears the streak, so the dip must not accumulate.
	got2 := tr.observe(base.Add(100*time.Millisecond), 8_000_000, false, 0)
	if got2 != wifiHealthHealthy {
		t.Fatalf("after healthy sample following dip: got %q, want %q", got2, wifiHealthHealthy)
	}

	// Another single low dip after recovery of streak: still healthy.
	got3 := tr.observe(base.Add(200*time.Millisecond), 1_000_000, false, 0)
	if got3 != wifiHealthHealthy {
		t.Fatalf("after second isolated low dip: got %q, want %q", got3, wifiHealthHealthy)
	}

	// Confirm it never flapped to congested.
	if tr.get() != wifiHealthHealthy {
		t.Fatalf("final get(): got %q, want %q", tr.get(), wifiHealthHealthy)
	}
}

func TestWifiHealthRecoveryRequires3sHealthyNoBackoff(t *testing.T) {
	tr := newWiFiHealthTracker()
	base := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	// Drive into congested state via backoff.
	if got := tr.observe(base, 10_000_000, true, 0); got != wifiHealthCongested {
		t.Fatalf("setup: expected congested, got %q", got)
	}

	// Healthy samples (< 3s elapsed since first healthy sample) must remain congested.
	t1 := base.Add(1 * time.Second)
	if got := tr.observe(t1, 8_000_000, false, 0); got != wifiHealthCongested {
		t.Fatalf("after 0s healthy window (first healthy sample): got %q, want %q", got, wifiHealthCongested)
	}
	t2 := base.Add(2 * time.Second)
	if got := tr.observe(t2, 12_000_000, false, 0); got != wifiHealthCongested {
		t.Fatalf("after 1s healthy window: got %q, want %q", got, wifiHealthCongested)
	}
	t3 := base.Add(1*time.Second + 2999*time.Millisecond) // 2.999s since t1
	if got := tr.observe(t3, 8_000_000, false, 0); got != wifiHealthCongested {
		t.Fatalf("after 2.999s healthy window: got %q, want %q", got, wifiHealthCongested)
	}

	// Exactly 3s since first healthy sample (t1) => recovered.
	t4 := base.Add(1*time.Second + 3*time.Second) // t1 + 3s
	got := tr.observe(t4, 8_000_000, false, 0)
	if got != wifiHealthHealthy {
		t.Fatalf("after 3s healthy window: got %q, want %q", got, wifiHealthHealthy)
	}
}

func TestWifiHealthRecoveryBlockedByBackoff(t *testing.T) {
	tr := newWiFiHealthTracker()
	base := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	// Congest via backoff.
	tr.observe(base, 10_000_000, true, 0)

	// Two seconds of healthy, then backoff reappears - should reset hysteresis.
	tr.observe(base.Add(1*time.Second), 8_000_000, false, 0)
	tr.observe(base.Add(2*time.Second), 8_000_000, false, 0)
	if got := tr.observe(base.Add(2500*time.Millisecond), 8_000_000, true, 0); got != wifiHealthCongested {
		t.Fatalf("backoff during recovery should keep congested: got %q", got)
	}

	// Even after what would have been 3s from original healthy start, we must
	// not be healthy because backoff reset the window.
	if got := tr.observe(base.Add(4*time.Second), 8_000_000, false, 0); got != wifiHealthCongested {
		t.Fatalf("after backoff reset, first healthy sample should not recover: got %q", got)
	}
	// Needs a full 3s from the new healthy start (base+4s).
	if got := tr.observe(base.Add(7*time.Second), 8_000_000, false, 0); got != wifiHealthHealthy {
		t.Fatalf("after full 3s from new healthy start: got %q, want %q", got, wifiHealthHealthy)
	}
}

func TestWifiHealthResetClearsState(t *testing.T) {
	tr := newWiFiHealthTracker()
	base := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	// Build up congested state and a low streak.
	tr.observe(base, 10_000_000, true, 0)
	if tr.get() != wifiHealthCongested {
		t.Fatalf("setup: expected congested")
	}

	tr.reset()

	if got := tr.get(); got != wifiHealthHealthy {
		t.Fatalf("get() after reset: got %q, want %q", got, wifiHealthHealthy)
	}

	// After reset, hysteresis state is cleared: a single low-bitrate sample
	// must NOT be enough to congest (streak was cleared, so this is sample 1).
	got := tr.observe(base.Add(10*time.Second), 5_000_000, false, 0)
	if got != wifiHealthHealthy {
		t.Fatalf("first low sample after reset should not congest: got %q, want %q", got, wifiHealthHealthy)
	}
	// But two consecutive low samples after reset should congest again.
	got2 := tr.observe(base.Add(11*time.Second), 5_000_000, false, 0)
	if got2 != wifiHealthCongested {
		t.Fatalf("second low sample after reset should congest: got %q, want %q", got2, wifiHealthCongested)
	}
}

// TestWifiHealthAtLowOperatorCeilingStaysHealthy: with a 6 Mbps operator
// ceiling, a clean target at that ceiling never reaches 8 Mbps, yet must
// not be reported congested.
func TestWifiHealthAtLowOperatorCeilingStaysHealthy(t *testing.T) {
	tr := newWiFiHealthTracker()
	base := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	const ceiling = 6_000_000

	// 60 s at the 10 Hz AIMD cadence, target at the ceiling, no backoff.
	for i := 0; i < 600; i++ {
		now := base.Add(time.Duration(i) * 100 * time.Millisecond)
		if got := tr.observe(now, ceiling, false, ceiling); got != wifiHealthHealthy {
			t.Fatalf("check %d at ceiling: got %q, want %q", i, got, wifiHealthHealthy)
		}
	}
	if got := tr.get(); got != wifiHealthHealthy {
		t.Fatalf("final get(): got %q, want %q", got, wifiHealthHealthy)
	}
}

// TestWifiHealthLowCeilingBackoffCongestsAndRecoversAtCeiling: backoff
// still congests immediately under a low ceiling, and recovery needs the
// existing 3 s at the ceiling with no backoff.
func TestWifiHealthLowCeilingBackoffCongestsAndRecoversAtCeiling(t *testing.T) {
	tr := newWiFiHealthTracker()
	base := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	const ceiling = 6_000_000

	if got := tr.observe(base, ceiling, true, ceiling); got != wifiHealthCongested {
		t.Fatalf("backoff at ceiling: got %q, want %q", got, wifiHealthCongested)
	}

	// Recovery window starts at the first clean sample at the ceiling.
	t1 := base.Add(time.Second)
	if got := tr.observe(t1, ceiling, false, ceiling); got != wifiHealthCongested {
		t.Fatalf("first clean sample at ceiling: got %q, want %q", got, wifiHealthCongested)
	}
	if got := tr.observe(t1.Add(2999*time.Millisecond), ceiling, false, ceiling); got != wifiHealthCongested {
		t.Fatalf("2.999s at ceiling: got %q, want %q", got, wifiHealthCongested)
	}
	if got := tr.observe(t1.Add(3*time.Second), ceiling, false, ceiling); got != wifiHealthHealthy {
		t.Fatalf("3s at ceiling: got %q, want %q", got, wifiHealthHealthy)
	}
}

// TestWifiHealthBelowLowCeilingCongests: under a 6 Mbps ceiling, a target
// genuinely reduced below the ceiling (4.5 Mbps) for 2 checks is congested.
func TestWifiHealthBelowLowCeilingCongests(t *testing.T) {
	tr := newWiFiHealthTracker()
	base := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	const ceiling = 6_000_000

	if got := tr.observe(base, 4_500_000, false, ceiling); got != wifiHealthHealthy {
		t.Fatalf("after 1st below-ceiling sample: got %q, want %q", got, wifiHealthHealthy)
	}
	if got := tr.observe(base.Add(100*time.Millisecond), 4_500_000, false, ceiling); got != wifiHealthCongested {
		t.Fatalf("after 2nd below-ceiling sample: got %q, want %q", got, wifiHealthCongested)
	}
}

// TestWifiHealthHighOrUnknownCeilingKeeps8MbpsRule: a ceiling above
// 8 Mbps, and an unknown (0) ceiling, behave exactly as before, including
// the 8 Mbps boundary.
func TestWifiHealthHighOrUnknownCeilingKeeps8MbpsRule(t *testing.T) {
	base := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	for _, ceiling := range []uint32{15_000_000, 0} {
		tr := newWiFiHealthTracker()

		// Exactly 8 Mbps/eye is the healthy side of the boundary.
		if got := tr.observe(base, 8_000_000, false, ceiling); got != wifiHealthHealthy {
			t.Fatalf("ceiling %d: at 8 Mbps: got %q, want %q", ceiling, got, wifiHealthHealthy)
		}
		if got := tr.observe(base.Add(100*time.Millisecond), 8_000_000, false, ceiling); got != wifiHealthHealthy {
			t.Fatalf("ceiling %d: second sample at 8 Mbps: got %q, want %q", ceiling, got, wifiHealthHealthy)
		}

		// Just below 8 Mbps for 2 consecutive checks is congested (so a
		// 6 Mbps target under a 15 Mbps/unknown ceiling still congests).
		if got := tr.observe(base.Add(200*time.Millisecond), 7_999_999, false, ceiling); got != wifiHealthHealthy {
			t.Fatalf("ceiling %d: after 1st below-boundary sample: got %q, want %q", ceiling, got, wifiHealthHealthy)
		}
		if got := tr.observe(base.Add(300*time.Millisecond), 7_999_999, false, ceiling); got != wifiHealthCongested {
			t.Fatalf("ceiling %d: after 2nd below-boundary sample: got %q, want %q", ceiling, got, wifiHealthCongested)
		}
	}
}

// TestWifiHealthServerStatusHealthyAtLowOperatorCeiling is the
// server-level regression: after an operator override to 6 Mbps, clean
// AIMD ticks on a connected session must leave wifiHealth healthy in the
// status snapshot (before the fix, the second tick flipped it congested).
func TestWifiHealthServerStatusHealthyAtLowOperatorCeiling(t *testing.T) {
	srv := bcNewServer(t, 15, nil)
	tr := newBCTicker(srv)
	bcConnectFakeSession(srv)

	srv.applyOperatorBitrate(6_000_000)
	if got := bcCeilingOf(srv); got != 6_000_000 {
		t.Fatalf("ceiling=%d, want 6000000", got)
	}

	for i := 0; i < 10; i++ {
		if bps := tr.mustTick(t); bps != 6_000_000 {
			t.Fatalf("clean tick %d after override = %d, want 6000000", i, bps)
		}
	}

	if got := srv.wifiHealth.get(); got != wifiHealthHealthy {
		t.Fatalf("wifiHealth tracker = %q, want %q", got, wifiHealthHealthy)
	}
	if got := srv.Status().WiFiHealth; got != wifiHealthHealthy {
		t.Fatalf("Status().WiFiHealth = %q, want %q", got, wifiHealthHealthy)
	}
}
