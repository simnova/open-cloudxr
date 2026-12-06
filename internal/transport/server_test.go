package transport

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

func TestServerStartsAndServesEmbeddedViewer(t *testing.T) {
	var switchedTo string
	var updatedBps uint32
	srv, err := NewServer(ServerConfig{
		HTTPAddr: "127.0.0.1:0",
		WTAddr:   "127.0.0.1:0",
		OnSwitchURL: func(rawURL string) (string, error) {
			switchedTo = rawURL
			return rawURL, nil
		},
		ActiveURL: func() string { return switchedTo },
		OnBitrateUpdate: func(bps uint32) {
			updatedBps = bps
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err = srv.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer shutCancel()
		_ = srv.Shutdown(shutCtx)
	}()

	base := "http://" + srv.HTTPAddr()

	// 1. /healthz
	resp, err := http.Get(base + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/healthz status = %d, want 200", resp.StatusCode)
	}

	// 2. /api/status returns valid cert hash & pairing URLs
	resp, err = http.Get(base + "/api/status")
	if err != nil {
		t.Fatalf("GET /api/status: %v", err)
	}
	var st StatusSnapshot
	if err = json.NewDecoder(resp.Body).Decode(&st); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("decode /api/status: %v", err)
	}
	_ = resp.Body.Close()
	if len(st.CertHash) != 64 {
		t.Fatalf("certHash len = %d, want 64", len(st.CertHash))
	}
	if len(st.PairingURLs) == 0 {
		t.Fatal("expected at least one pairing URL")
	}

	// 3. Embedded WebXR viewer HTML & JS modules served from memory
	resp, err = http.Get(base + "/")
	if err != nil {
		t.Fatalf("GET /: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if !strings.Contains(string(body), "q72-viewer.mjs") {
		t.Fatal("embedded index.html missing q72-viewer.mjs import")
	}

	// 4. Live Companion Dashboard & runtime /api/switch-url + /api/bitrate
	resp, err = http.Get(base + "/dashboard")
	if err != nil {
		t.Fatalf("GET /dashboard: %v", err)
	}
	dashBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(dashBody), "Companion Dashboard") {
		t.Fatalf("unexpected /dashboard response: status=%d", resp.StatusCode)
	}

	resp, err = http.Post(base+"/api/switch-url", "application/json", strings.NewReader(`{"url":"https://fractalvr.org/"}`))
	if err != nil {
		t.Fatalf("POST /api/switch-url: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || switchedTo != "https://fractalvr.org/" {
		t.Fatalf("switch-url failed: status=%d switchedTo=%q", resp.StatusCode, switchedTo)
	}

	resp, err = http.Post(base+"/api/bitrate", "application/json", strings.NewReader(`{"mbps":32}`))
	if err != nil {
		t.Fatalf("POST /api/bitrate: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || updatedBps != 32_000_000 {
		t.Fatalf("bitrate failed: status=%d updatedBps=%d", resp.StatusCode, updatedBps)
	}

	// 5. Prometheus /api/metrics exposition endpoint
	resp, err = http.Get(base + "/api/metrics")
	if err != nil {
		t.Fatalf("GET /api/metrics: %v", err)
	}
	metricsBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(metricsBody), "opencloudxr_target_bitrate_bps 32000000") || !strings.Contains(string(metricsBody), "opencloudxr_render_scale_pct 100") {
		t.Fatalf("unexpected /api/metrics response: status=%d body=%s", resp.StatusCode, string(metricsBody))
	}
}

func TestServerEyeNeedsIDRHaltsOrphanDeltas(t *testing.T) {
	var idrCalls int
	srv, err := NewServer(ServerConfig{
		HTTPAddr:     "127.0.0.1:0",
		WTAddr:       "127.0.0.1:0",
		OnIDRRequest: func() { idrCalls++ },
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	// Mark eye 0 as requiring a clean IDR after a simulated drop.
	srv.mu.Lock()
	srv.eyeNeedsIDR = [2]bool{true, false}
	srv.mu.Unlock()

	// Without an active session, SendEyeFrame is a safe no-op and never advances prevSeq.
	srv.PrepareStereoPair(1)
	srv.SendEyeFrame(encoder.EncodedFrame{
		Eye:        0,
		PairID:     1,
		IsKey:      false,
		CodecEpoch: 1,
		AU:         []byte{1, 2, 3},
	})
	srv.mu.Lock()
	if srv.prevSeq[0] != 0 {
		t.Fatalf("prevSeq[0] = %d, want 0 while disconnected", srv.prevSeq[0])
	}
	if !srv.eyeNeedsIDR[0] {
		t.Fatal("eyeNeedsIDR[0] cleared unexpectedly on non-key frame")
	}
	srv.mu.Unlock()

	// Verify markEyeNeedsIDR sets the per-eye IDR gate and triggers OnIDRRequest cleanly.
	srv.mu.Lock()
	srv.eyeNeedsIDR = [2]bool{false, false}
	srv.lastIDRTime = time.Time{}
	srv.mu.Unlock()
	srv.markEyeNeedsIDR(0)
	if idrCalls != 1 {
		t.Fatalf("idrCalls = %d, want 1", idrCalls)
	}
	srv.mu.Lock()
	if !srv.eyeNeedsIDR[0] || srv.eyeNeedsIDR[1] {
		t.Fatalf("eyeNeedsIDR = %v, want [true false]", srv.eyeNeedsIDR)
	}
	srv.mu.Unlock()
}
