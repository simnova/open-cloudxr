package transport

import (
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
)

const phase10Secret = "phase10-secret-0123456789abcdef"

func phase10Get(t *testing.T, rawURL, token string) (*http.Response, string) {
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

// TestPhase10_RedactedPairingURLsOmitToken proves the stdout banner / QR URLs
// carry ZERO token bytes when RedactTokenInBanner is set (token-file, env, or
// --no-trace), while keeping the wt=/hash= pairing parameters intact.
func TestPhase10_RedactedPairingURLsOmitToken(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{
		Token:               phase10Secret,
		RedactTokenInBanner: true,
	})
	urls := srv.PairingURLs()
	if len(urls) == 0 {
		t.Fatal("expected at least one pairing URL")
	}
	for _, raw := range urls {
		if strings.Contains(raw, phase10Secret) {
			t.Fatalf("redacted pairing URL leaked the token: %q", raw)
		}
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("parse %q: %v", raw, err)
		}
		if got := u.Query().Get("token"); got != "" {
			t.Fatalf("redacted pairing URL still carries token=%q: %q", got, raw)
		}
		if u.Query().Get("wt") == "" {
			t.Fatalf("redacted pairing URL lost its wt= endpoint: %q", raw)
		}
	}
}

// TestPhase10_NonRedactedPairingURLsStillAuthenticate proves the default
// (RedactTokenInBanner=false) behavior is unchanged: ?token= is present and
// still authorizes /api/status.
func TestPhase10_NonRedactedPairingURLsStillAuthenticate(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: phase10Secret})

	carried := false
	for _, raw := range srv.PairingURLs() {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("parse %q: %v", raw, err)
		}
		if u.Query().Get("token") == phase10Secret {
			carried = true
		}
	}
	if !carried {
		t.Fatalf("no pairing URL carried ?token= with RedactTokenInBanner=false: %v", srv.PairingURLs())
	}

	resp, body := phase10Get(t, "http://"+srv.HTTPAddr()+"/api/status?token="+url.QueryEscape(phase10Secret), "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/status with ?token= = %d, want 200 (body=%q)", resp.StatusCode, body)
	}
}

// TestPhase10_NoTraceRedactsRemoteForLogs proves --no-trace hides client IPs
// in connect/disconnect/takeover log lines via the formatting helper.
func TestPhase10_NoTraceRedactsRemoteForLogs(t *testing.T) {
	const remote = "192.0.2.44:51820"

	private := startPhase6Server(t, ServerConfig{DisableTrace: true})
	if got := private.remoteForLog(remote); got != "[redacted]" {
		t.Fatalf("no-trace remoteForLog(%q) = %q, want [redacted]", remote, got)
	}

	normal, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	if got := normal.remoteForLog(remote); got != remote {
		t.Fatalf("remoteForLog(%q) = %q, want unchanged when trace is enabled", remote, got)
	}
}

// TestPhase10_MetricsAndSessionTokensStayIsolated re-checks the Phase 6
// contract from the secret-hygiene angle: the read-only metrics token never
// opens a session endpoint, and the session token never opens /api/metrics
// once a dedicated metrics token is configured.
func TestPhase10_MetricsAndSessionTokensStayIsolated(t *testing.T) {
	const (
		sessionToken = "phase10-session-0123456789abcdef"
		metricsToken = "phase10-metrics-fedcba9876543210"
	)
	srv := startPhase6Server(t, ServerConfig{Token: sessionToken, MetricsToken: metricsToken})
	base := "http://" + srv.HTTPAddr()

	if resp, _ := phase10Get(t, base+"/api/status", metricsToken); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("/api/status with metrics token = %d, want 401", resp.StatusCode)
	}
	if resp, _ := phase10Get(t, base+"/api/metrics", sessionToken); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("/api/metrics with session token = %d, want 401", resp.StatusCode)
	}
	if resp, body := phase10Get(t, base+"/api/status", sessionToken); resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/status with session token = %d, want 200 (body=%q)", resp.StatusCode, body)
	}
	if resp, body := phase10Get(t, base+"/api/metrics", metricsToken); resp.StatusCode != http.StatusOK || !strings.Contains(body, "opencloudxr_") {
		t.Fatalf("/api/metrics with metrics token = %d, want 200 (body=%q)", resp.StatusCode, body)
	}
}
