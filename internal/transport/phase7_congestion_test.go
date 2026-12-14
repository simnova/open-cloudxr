// phase7_congestion_test.go -- Phase 7 (Wave 2) congested hospital Wi-Fi:
// 4 Mbps/eye bitrate API floor and the pose-flag IDR cooldown split
// (600 ms healthy vs 2 s below 8 Mbps/eye).
package transport

import (
	"context"
	"io"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

func startPhase7HTTPServer(t *testing.T, onBps func(uint32)) *Server {
	t.Helper()
	srv, err := NewServer(ServerConfig{
		HTTPAddr:        "127.0.0.1:0",
		WTAddr:          "127.0.0.1:0",
		OnBitrateUpdate: onBps,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	if err := srv.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer shutCancel()
		_ = srv.Shutdown(shutCtx)
	})
	return srv
}

func postMbps(t *testing.T, base string, mbps int) int {
	t.Helper()
	resp, err := http.Post(base+"/api/bitrate", "application/json",
		strings.NewReader(`{"mbps":`+strconv.Itoa(mbps)+`}`))
	if err != nil {
		t.Fatalf("POST /api/bitrate %d: %v", mbps, err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return resp.StatusCode
}

// TestPhase7BitrateAPIAccepts4MbpsRejects3 verifies POST /api/bitrate with the
// lowered 4 Mbps minimum: 4 is accepted and sticks on the controller, 3 is
// rejected, and the 80 Mbps upper bound is unchanged.
func TestPhase7BitrateAPIAccepts4MbpsRejects3(t *testing.T) {
	var got uint32
	srv := startPhase7HTTPServer(t, func(bps uint32) { got = bps })
	base := "http://" + srv.HTTPAddr()

	if code := postMbps(t, base, 4); code != http.StatusOK {
		t.Fatalf("POST 4 Mbps status = %d, want 200", code)
	}
	if got != 4_000_000 {
		t.Fatalf("OnBitrateUpdate = %d, want 4000000", got)
	}
	if v := srv.targetBitrateBps.Load(); v != 4_000_000 {
		t.Fatalf("targetBitrateBps = %d, want 4000000", v)
	}
	srv.mu.Lock()
	b := srv.ctrl.BEye()
	srv.mu.Unlock()
	if b != 4e6 {
		t.Fatalf("controller BEye = %g, want 4e6 (operator 4 Mbps must stick)", b)
	}

	if code := postMbps(t, base, 3); code != http.StatusBadRequest {
		t.Fatalf("POST 3 Mbps status = %d, want 400", code)
	}
	if code := postMbps(t, base, 80); code != http.StatusOK {
		t.Fatalf("POST 80 Mbps status = %d, want 200", code)
	}
}

// TestPhase7PoseIDRCooldown600msHealthyVs2000msCongested pins the handlePose
// pose-flag IDR cooldown: exactly 600 ms at >= 8 Mbps/eye (healthy, unchanged)
// and 2000 ms below it (congested hospital Wi-Fi).
func TestPhase7PoseIDRCooldown600msHealthyVs2000msCongested(t *testing.T) {
	var idrCalls int
	srv, err := NewServer(ServerConfig{
		HTTPAddr:     "127.0.0.1:0",
		WTAddr:       "127.0.0.1:0",
		OnIDRRequest: func() { idrCalls++ },
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	gen := srv.currentSessGen()
	// First live pose consumes the one-shot connect-time IDR.
	srv.handlePose(gen, makePoseAtX(1, 0))
	if idrCalls != 1 {
		t.Fatalf("first pose idrCalls = %d, want 1", idrCalls)
	}

	sendFlag := func(seq uint32, ago time.Duration) {
		t.Helper()
		srv.mu.Lock()
		srv.lastIDRTime = time.Now().Add(-ago)
		srv.mu.Unlock()
		p := makePoseAtX(seq, 0)
		p.Flags = PoseFlagIDRRequest
		srv.handlePose(gen, p)
	}

	// Healthy link (default 15 Mbps/eye): the exact 600 ms cooldown is untouched.
	srv.targetBitrateBps.Store(15_000_000)
	sendFlag(2, 650*time.Millisecond)
	if idrCalls != 2 {
		t.Fatalf("healthy 650 ms: idrCalls = %d, want 2", idrCalls)
	}
	sendFlag(3, 550*time.Millisecond)
	if idrCalls != 2 {
		t.Fatalf("healthy 550 ms: idrCalls = %d, want 2 (600 ms cooldown)", idrCalls)
	}

	// Congested hospital Wi-Fi (< 8 Mbps/eye): throttle pose-flag IDRs to 1/2 s.
	srv.targetBitrateBps.Store(4_000_000)
	sendFlag(4, 650*time.Millisecond)
	if idrCalls != 2 {
		t.Fatalf("congested 650 ms: idrCalls = %d, want 2 (2 s throttle)", idrCalls)
	}
	sendFlag(5, 1500*time.Millisecond)
	if idrCalls != 2 {
		t.Fatalf("congested 1500 ms: idrCalls = %d, want 2 (2 s throttle)", idrCalls)
	}
	sendFlag(6, 2050*time.Millisecond)
	if idrCalls != 3 {
		t.Fatalf("congested 2050 ms: idrCalls = %d, want 3", idrCalls)
	}

	// Exactly 8 Mbps/eye is the healthy side of the boundary: 600 ms again.
	srv.targetBitrateBps.Store(8_000_000)
	sendFlag(7, 650*time.Millisecond)
	if idrCalls != 4 {
		t.Fatalf("boundary 8 Mbps 650 ms: idrCalls = %d, want 4", idrCalls)
	}
}
