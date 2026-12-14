package transport

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// startPhase6Server boots a hermetic loopback server and shuts it down at test
// cleanup. Ports are always :0 so parallel packages never collide.
func startPhase6Server(t *testing.T, cfg ServerConfig) *Server {
	t.Helper()
	if cfg.HTTPAddr == "" {
		cfg.HTTPAddr = "127.0.0.1:0"
	}
	if cfg.WTAddr == "" {
		cfg.WTAddr = "127.0.0.1:0"
	}
	srv, err := NewServer(cfg)
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	if err := srv.Start(ctx); err != nil {
		cancel()
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		cancel()
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer shutCancel()
		_ = srv.Shutdown(shutCtx)
	})
	return srv
}

func phase6Get(t *testing.T, rawURL, token string) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if token != "" {
		req.Header.Set("X-OpenCloudXR-Token", token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", rawURL, err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	return resp, string(body)
}

func TestPhase6_ForeignOriginRejectedBeforeUpgrade(t *testing.T) {
	const secret = "phase6-session-token-0123456789"
	srv, err := NewServer(ServerConfig{
		HTTPAddr: "127.0.0.1:0",
		WTAddr:   "127.0.0.1:0",
		Token:    secret,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srv.mu.Lock()
	srv.sessGen = 7
	srv.mu.Unlock()

	req := httptest.NewRequest(http.MethodConnect, "/q72b?token="+secret, nil)
	req.Header.Set("Origin", "https://evil.example")
	rr := httptest.NewRecorder()
	srv.handleWebTransport(rr, req)

	if rr.Code != http.StatusForbidden {
		t.Fatalf("foreign Origin status = %d, want 403", rr.Code)
	}
	srv.mu.RLock()
	gen := srv.sessGen
	srv.mu.RUnlock()
	if gen != 7 {
		t.Fatalf("foreign Origin bumped sessGen to %d, want 7", gen)
	}
}

func TestPhase6_ViewerOriginAllowlist(t *testing.T) {
	srv, err := NewServer(ServerConfig{
		HTTPAddr: "127.0.0.1:0",
		WTAddr:   "127.0.0.1:0",
		Token:    "phase6-session-token-0123456789",
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	for _, origin := range []string{
		"", // non-browser tests / CLI
		"http://localhost:8080",
		"http://127.0.0.1:8080",
		"http://[::1]:8080",
		"https://localhost:4433",
	} {
		if !srv.originAllowed(origin) {
			t.Fatalf("origin %q should be allowed", origin)
		}
	}
	for _, origin := range []string{
		"https://evil.example",
		"https://evil.example:8080",
		"http://localhost.evil.example:8080",
		"http://localhost", // missing :<httpPort>
		"ftp://localhost:8080",
		"not a url",
	} {
		if srv.originAllowed(origin) {
			t.Fatalf("origin %q should be rejected", origin)
		}
	}

	// Once the viewer port is bound, origins must carry exactly that port.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer func() { _ = ln.Close() }()
	srv.httpLn = ln
	port := portOf(ln.Addr())
	if !srv.originAllowed(fmt.Sprintf("http://localhost:%d", port)) {
		t.Fatalf("origin on bound port %d should be allowed", port)
	}
	if srv.originAllowed(fmt.Sprintf("http://localhost:%d", port+1)) {
		t.Fatalf("origin on wrong port should be rejected")
	}

	// With neither token nor CA TLS, keep the legacy permissive behavior.
	open, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer open: %v", err)
	}
	if !open.originAllowed("https://evil.example") {
		t.Fatal("open local-dev server must keep permissive CheckOrigin")
	}
}

func TestPhase6_MetricsTokenIsolation(t *testing.T) {
	const (
		sessionToken = "phase6-session-token-0123456789"
		metricsToken = "phase6-metrics-token-9876543210"
	)
	srv := startPhase6Server(t, ServerConfig{
		Token:        sessionToken,
		MetricsToken: metricsToken,
	})
	base := "http://" + srv.HTTPAddr()

	if resp, _ := phase6Get(t, base+"/api/metrics", sessionToken); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("/api/metrics with session token = %d, want 401 (metrics token must isolate it)", resp.StatusCode)
	}
	resp, body := phase6Get(t, base+"/api/metrics", metricsToken)
	if resp.StatusCode != http.StatusOK || !strings.Contains(body, "opencloudxr_target_bitrate_bps") {
		t.Fatalf("/api/metrics with metrics token = %d body=%q", resp.StatusCode, body)
	}
	if resp, _ := phase6Get(t, base+"/api/status", metricsToken); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("/api/status with metrics token = %d, want 401", resp.StatusCode)
	}
	if resp, _ := phase6Get(t, base+"/api/status", sessionToken); resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/status with session token = %d, want 200", resp.StatusCode)
	}
}

func TestPhase6_MetricsTokenFallsBackToSessionToken(t *testing.T) {
	const sessionToken = "phase6-session-token-0123456789"
	srv := startPhase6Server(t, ServerConfig{Token: sessionToken})
	base := "http://" + srv.HTTPAddr()
	if resp, _ := phase6Get(t, base+"/api/metrics", sessionToken); resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/metrics without metrics token = %d, want session-token fallback 200", resp.StatusCode)
	}
}

func TestPhase6_URLBridgeRequiresBridgeTokenAndLoopback(t *testing.T) {
	const (
		sessionToken = "phase6-session-token-0123456789"
		bridgeToken  = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	)
	var reached atomic.Int32
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		reached.Add(1)
		w.WriteHeader(http.StatusNoContent)
	})
	srv, err := NewServer(ServerConfig{
		HTTPAddr:         "127.0.0.1:0",
		WTAddr:           "127.0.0.1:0",
		Token:            sessionToken,
		BridgeToken:      bridgeToken,
		URLBridgeHandler: next,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	if srv.BridgeToken() != bridgeToken {
		t.Fatalf("BridgeToken() = %q, want configured nonce", srv.BridgeToken())
	}
	if srv.BridgeToken() == sessionToken {
		t.Fatal("BridgeToken must never equal the session Token")
	}
	h := srv.requireBridgeToken(next)

	cases := []struct {
		name   string
		remote string
		token  string
		want   int
	}{
		{"loopback_bridge", "127.0.0.1:5555", bridgeToken, http.StatusNoContent},
		{"ipv6_loopback_bridge", "[::1]:5555", bridgeToken, http.StatusNoContent},
		{"loopback_session_token", "127.0.0.1:5555", sessionToken, http.StatusUnauthorized},
		{"nonloopback_bridge", "10.1.2.3:5555", bridgeToken, http.StatusForbidden},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(http.MethodGet, "/api/url-bridge?token="+tc.token, nil)
		req.RemoteAddr = tc.remote
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		if rr.Code != tc.want {
			t.Fatalf("%s: status = %d, want %d", tc.name, rr.Code, tc.want)
		}
	}
	if got := reached.Load(); got != 2 {
		t.Fatalf("bridge handler reached %d times, want 2 (only authorized loopback)", got)
	}

	// A generated nonce is 32 random bytes as 64 hex chars, not the session token.
	gen, err := NewServer(ServerConfig{
		HTTPAddr: "127.0.0.1:0",
		WTAddr:   "127.0.0.1:0",
		Token:    sessionToken,
	})
	if err != nil {
		t.Fatalf("NewServer generated: %v", err)
	}
	if len(gen.BridgeToken()) != 64 || gen.BridgeToken() == sessionToken {
		t.Fatalf("generated BridgeToken = %q, want 64 hex chars distinct from session token", gen.BridgeToken())
	}
}

func TestPhase6_PerIPAuthRateLimit(t *testing.T) {
	const secret = "phase6-session-token-0123456789"
	srv := startPhase6Server(t, ServerConfig{Token: secret})
	base := "http://" + srv.HTTPAddr()

	for i := 0; i < authFailLimit; i++ {
		if resp, _ := phase6Get(t, base+"/api/status", ""); resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("attempt %d = %d, want 401", i+1, resp.StatusCode)
		}
	}
	// Even the correct token is refused once the IP is over budget.
	resp, _ := phase6Get(t, base+"/api/status", secret)
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("post-limit request = %d, want 429", resp.StatusCode)
	}
}

func TestPhase6_AuthLimiterWindowExpiresAndStaysBounded(t *testing.T) {
	l := newAuthFailureLimiter()
	now := time.Unix(1_700_000_000, 0)
	l.now = func() time.Time { return now }

	for i := 0; i < authFailLimit; i++ {
		l.fail("192.0.2.10")
	}
	if !l.blocked("192.0.2.10") {
		t.Fatal("IP should be blocked after the failure limit")
	}
	now = now.Add(authFailWindow + time.Second)
	if l.blocked("192.0.2.10") {
		t.Fatal("IP should unblock once the 60 s window expires")
	}

	// A flood of distinct addresses must never grow the map past the cap.
	for i := 0; i < authFailMaxIPs*2; i++ {
		l.fail(fmt.Sprintf("198.51.%d.%d", i/250, i%250))
	}
	l.mu.Lock()
	n := len(l.entries)
	l.mu.Unlock()
	if n > authFailMaxIPs {
		t.Fatalf("limiter map grew to %d entries, cap is %d", n, authFailMaxIPs)
	}
}

func TestPhase6_SecurityHeadersTokenMode(t *testing.T) {
	const secret = "phase6-session-token-0123456789"
	srv := startPhase6Server(t, ServerConfig{Token: secret})
	resp, _ := phase6Get(t, "http://"+srv.HTTPAddr()+"/api/status", secret)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/status = %d, want 200", resp.StatusCode)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	if got := resp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
	}
	if got := resp.Header.Get("Content-Security-Policy"); !strings.Contains(got, "frame-ancestors 'none'") {
		t.Fatalf("Content-Security-Policy = %q, want frame-ancestors 'none'", got)
	}
	if got := resp.Header.Get("Strict-Transport-Security"); got != "" {
		t.Fatalf("HSTS = %q, want empty outside CA HTTPS", got)
	}
}

func TestPhase6_SecurityHeadersHSTSInCAMode(t *testing.T) {
	certPath, keyPath := writeTempPEMCertKey(t)
	srv := startPhase6Server(t, ServerConfig{CertFile: certPath, KeyFile: keyPath})
	client := &http.Client{Transport: &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // self-signed hermetic test cert
	}}
	resp, err := client.Get("https://" + srv.HTTPAddr() + "/api/status")
	if err != nil {
		t.Fatalf("HTTPS GET /api/status: %v", err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/status = %d, want 200", resp.StatusCode)
	}
	if got := resp.Header.Get("Strict-Transport-Security"); got != "max-age=31536000" {
		t.Fatalf("HSTS = %q, want max-age=31536000 in CA HTTPS mode", got)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
}

func TestPhase6_StaleSessGenQ72MNeverInvokesOnMicAudio(t *testing.T) {
	var calls atomic.Int32
	srv, err := NewServer(ServerConfig{
		HTTPAddr: "127.0.0.1:0",
		WTAddr:   "127.0.0.1:0",
		OnMicAudio: func(AudioHeader, []byte) {
			calls.Add(1)
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srv.mu.Lock()
	srv.sessGen = 5
	srv.mu.Unlock()

	var buf [1200]byte
	n, err := EncodeQ72M(&buf, AudioHeader{
		Seq:          1,
		Codec:        AudioCodecMuLaw,
		SamplesPerCh: 480,
	}, make([]byte, 480))
	if err != nil {
		t.Fatalf("EncodeQ72M: %v", err)
	}

	// Datagram from the replaced headset (gen 4 != 5) must never reach the mic
	// callback (--mic-out / bridge mic injection).
	srv.onDatagram(nil, 4, buf[:n])
	if got := calls.Load(); got != 0 {
		t.Fatalf("stale Q72M invoked OnMicAudio %d times, want 0", got)
	}
	// Current session (gen 5) is dispatched normally.
	srv.onDatagram(nil, 5, buf[:n])
	if got := calls.Load(); got != 1 {
		t.Fatalf("current Q72M invoked OnMicAudio %d times, want 1", got)
	}
}
