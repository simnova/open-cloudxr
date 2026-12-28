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
	got := tr.observe(base, 20_000_000, true)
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
	got1 := tr.observe(base, 7_999_999, false)
	if got1 != wifiHealthHealthy {
		t.Fatalf("after 1st low-bitrate sample: got %q, want %q", got1, wifiHealthHealthy)
	}

	// Second consecutive low-bitrate sample: now it should become congested.
	got2 := tr.observe(base.Add(100*time.Millisecond), 5_000_000, false)
	if got2 != wifiHealthCongested {
		t.Fatalf("after 2nd consecutive low-bitrate sample: got %q, want %q", got2, wifiHealthCongested)
	}
}

func TestWifiHealthSingleLowBitrateDipDoesNotFlap(t *testing.T) {
	tr := newWiFiHealthTracker()
	base := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	// One low-bitrate dip.
	got1 := tr.observe(base, 6_000_000, false)
	if got1 != wifiHealthHealthy {
		t.Fatalf("after single low dip: got %q, want %q", got1, wifiHealthHealthy)
	}

	// A healthy sample clears the streak, so the dip must not accumulate.
	got2 := tr.observe(base.Add(100*time.Millisecond), 8_000_000, false)
	if got2 != wifiHealthHealthy {
		t.Fatalf("after healthy sample following dip: got %q, want %q", got2, wifiHealthHealthy)
	}

	// Another single low dip after recovery of streak: still healthy.
	got3 := tr.observe(base.Add(200*time.Millisecond), 1_000_000, false)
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
	if got := tr.observe(base, 10_000_000, true); got != wifiHealthCongested {
		t.Fatalf("setup: expected congested, got %q", got)
	}

	// Healthy samples (< 3s elapsed since first healthy sample) must remain congested.
	t1 := base.Add(1 * time.Second)
	if got := tr.observe(t1, 8_000_000, false); got != wifiHealthCongested {
		t.Fatalf("after 0s healthy window (first healthy sample): got %q, want %q", got, wifiHealthCongested)
	}
	t2 := base.Add(2 * time.Second)
	if got := tr.observe(t2, 12_000_000, false); got != wifiHealthCongested {
		t.Fatalf("after 1s healthy window: got %q, want %q", got, wifiHealthCongested)
	}
	t3 := base.Add(1*time.Second + 2999*time.Millisecond) // 2.999s since t1
	if got := tr.observe(t3, 8_000_000, false); got != wifiHealthCongested {
		t.Fatalf("after 2.999s healthy window: got %q, want %q", got, wifiHealthCongested)
	}

	// Exactly 3s since first healthy sample (t1) => recovered.
	t4 := base.Add(1*time.Second + 3*time.Second) // t1 + 3s
	got := tr.observe(t4, 8_000_000, false)
	if got != wifiHealthHealthy {
		t.Fatalf("after 3s healthy window: got %q, want %q", got, wifiHealthHealthy)
	}
}

func TestWifiHealthRecoveryBlockedByBackoff(t *testing.T) {
	tr := newWiFiHealthTracker()
	base := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	// Congest via backoff.
	tr.observe(base, 10_000_000, true)

	// Two seconds of healthy, then backoff reappears - should reset hysteresis.
	tr.observe(base.Add(1*time.Second), 8_000_000, false)
	tr.observe(base.Add(2*time.Second), 8_000_000, false)
	if got := tr.observe(base.Add(2500*time.Millisecond), 8_000_000, true); got != wifiHealthCongested {
		t.Fatalf("backoff during recovery should keep congested: got %q", got)
	}

	// Even after what would have been 3s from original healthy start, we must
	// not be healthy because backoff reset the window.
	if got := tr.observe(base.Add(4*time.Second), 8_000_000, false); got != wifiHealthCongested {
		t.Fatalf("after backoff reset, first healthy sample should not recover: got %q", got)
	}
	// Needs a full 3s from the new healthy start (base+4s).
	if got := tr.observe(base.Add(7*time.Second), 8_000_000, false); got != wifiHealthHealthy {
		t.Fatalf("after full 3s from new healthy start: got %q, want %q", got, wifiHealthHealthy)
	}
}

func TestWifiHealthResetClearsState(t *testing.T) {
	tr := newWiFiHealthTracker()
	base := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	// Build up congested state and a low streak.
	tr.observe(base, 10_000_000, true)
	if tr.get() != wifiHealthCongested {
		t.Fatalf("setup: expected congested")
	}

	tr.reset()

	if got := tr.get(); got != wifiHealthHealthy {
		t.Fatalf("get() after reset: got %q, want %q", got, wifiHealthHealthy)
	}

	// After reset, hysteresis state is cleared: a single low-bitrate sample
	// must NOT be enough to congest (streak was cleared, so this is sample 1).
	got := tr.observe(base.Add(10*time.Second), 5_000_000, false)
	if got != wifiHealthHealthy {
		t.Fatalf("first low sample after reset should not congest: got %q, want %q", got, wifiHealthHealthy)
	}
	// But two consecutive low samples after reset should congest again.
	got2 := tr.observe(base.Add(11*time.Second), 5_000_000, false)
	if got2 != wifiHealthCongested {
		t.Fatalf("second low sample after reset should congest: got %q, want %q", got2, wifiHealthCongested)
	}
}
