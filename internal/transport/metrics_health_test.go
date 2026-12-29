package transport

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// Helpers for the Prometheus HealthSummary exposition tests. All names carry
// the metricsHealthSummary prefix so they cannot collide with the other
// transport test helpers (phase6/phase9/...).

// newMetricsHealthSummaryServer builds a server without binding any port;
// the direct-handler tests drive handleMetrics through httptest only.
func newMetricsHealthSummaryServer(t *testing.T, cfg ServerConfig) *Server {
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
	return srv
}

// startMetricsHealthSummaryServer boots a real loopback HTTP+WebTransport
// server on ephemeral ports and shuts it down at test cleanup.
func startMetricsHealthSummaryServer(t *testing.T, cfg ServerConfig) *Server {
	t.Helper()
	srv := newMetricsHealthSummaryServer(t, cfg)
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

// setMetricsHealthSummaryState programs the live frame/LTR counters and,
// optionally, the congested Wi-Fi badge exactly as the production paths do.
func setMetricsHealthSummaryState(t *testing.T, srv *Server, sent, dropped [2]uint64, recovery, ack, fallback uint64, congested bool) {
	t.Helper()
	for eye := 0; eye < 2; eye++ {
		srv.framesSent[eye].Store(sent[eye])
		srv.framesDropped[eye].Store(dropped[eye])
	}
	srv.ltrRecovery.Store(recovery)
	srv.ltrAck.Store(ack)
	srv.ltrFallback.Store(fallback)
	srv.ltrSessionRecovery.Store(recovery)
	srv.ltrSessionAck.Store(ack)
	srv.ltrSessionFallback.Store(fallback)
	// Status/metrics grade the recent-window drop rate, not the lifetime
	// counters seeded above; put the window in the state where the two
	// agree (baseline 0, then the seeded totals).
	seedServerDropWindow(srv)
	if congested {
		srv.wifiHealth.observe(time.Now(), 1_000_000, true, 0)
		if got := srv.wifiHealth.get(); got != wifiHealthCongested {
			t.Fatalf("precondition: WiFiHealth = %q, want congested", got)
		}
	}
}

// fetchMetricsHealthSummaryDirect invokes handleMetrics directly (unit-level
// HTTP handler test, bypassing the auth wrapper) and returns the body.
func fetchMetricsHealthSummaryDirect(t *testing.T, srv *Server) string {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/metrics", nil)
	srv.handleMetrics(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("handleMetrics status = %d, want 200 (body=%q)", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/plain") {
		t.Fatalf("handleMetrics Content-Type = %q, want text/plain exposition", ct)
	}
	return rec.Body.String()
}

// metricsHealthSummaryGet performs a real GET against a started server.
// headerName/headerValue may be empty for an unauthenticated request.
func metricsHealthSummaryGet(t *testing.T, rawURL, headerName, headerValue string) (int, string, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if headerName != "" {
		req.Header.Set(headerName, headerValue)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", rawURL, err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	return resp.StatusCode, string(body), resp.Header.Get("Content-Type")
}

// metricsHealthSummaryValueLine returns the single sample line for name
// (these five metrics carry no labels) and fails when it is not present
// exactly once.
func metricsHealthSummaryValueLine(t *testing.T, body, name string) string {
	t.Helper()
	var found []string
	for _, line := range strings.Split(body, "\n") {
		if line == name || strings.HasPrefix(line, name+" ") {
			found = append(found, line)
		}
	}
	if len(found) != 1 {
		t.Fatalf("metric %s sample lines = %v, want exactly one (body:\n%s)", name, found, body)
	}
	return found[0]
}

func assertMetricsHealthSummaryLine(t *testing.T, body, name, wantValue string) {
	t.Helper()
	want := name + " " + wantValue
	if got := metricsHealthSummaryValueLine(t, body, name); got != want {
		t.Errorf("metric line = %q, want %q (body:\n%s)", got, want, body)
	}
}

func assertMetricsHealthSummaryHelpType(t *testing.T, body, name, typ string) {
	t.Helper()
	if !strings.Contains(body, "# HELP "+name+" ") {
		t.Errorf("body missing non-empty '# HELP %s ...' line (body:\n%s)", name, body)
	}
	if want := "# TYPE " + name + " " + typ + "\n"; !strings.Contains(body, want) {
		t.Errorf("body missing %q (body:\n%s)", want, body)
	}
}

// assertMetricsHealthSummaryCredentialFree proves the exposition carries no
// credential material: neither configured secret, the generated bridge
// nonce, the cert fingerprint, nor any URL/token/IP-shaped substring.
func assertMetricsHealthSummaryCredentialFree(t *testing.T, srv *Server, body string, secrets ...string) {
	t.Helper()
	for _, secret := range secrets {
		if secret != "" && strings.Contains(body, secret) {
			t.Errorf("/api/metrics body leaked a configured secret (body:\n%s)", body)
		}
	}
	for _, forbidden := range []string{"://", "?token=", "token=", "127.0.0.1", "localhost"} {
		if strings.Contains(body, forbidden) {
			t.Errorf("/api/metrics body contains forbidden substring %q (body:\n%s)", forbidden, body)
		}
	}
	if bt := srv.BridgeToken(); bt != "" && strings.Contains(body, bt) {
		t.Errorf("/api/metrics body leaked the bridge token (body:\n%s)", body)
	}
	if fp := srv.CertFingerprint(); fp != "" && strings.Contains(body, fp) {
		t.Errorf("/api/metrics body leaked the cert fingerprint (body:\n%s)", body)
	}
}

// TestMetricsHealthSummaryPrometheusExpositionShape verifies all five new
// HealthSummary metrics are present with valid HELP/TYPE lines, that the
// HELP text is consistent with the metric semantics, and that the
// pre-existing exposition survives untouched. Zero state reads 0/0.000000/0.
func TestMetricsHealthSummaryPrometheusExpositionShape(t *testing.T) {
	srv := newMetricsHealthSummaryServer(t, ServerConfig{})
	body := fetchMetricsHealthSummaryDirect(t, srv)

	want := []struct {
		name  string
		typ   string
		value string
	}{
		{"opencloudxr_ltr_recoveries_total", "counter", "0"},
		{"opencloudxr_ltr_acks_total", "counter", "0"},
		{"opencloudxr_ltr_fallbacks_total", "counter", "0"},
		{"opencloudxr_frame_drop_rate", "gauge", "0.000000"},
		{"opencloudxr_health_tier", "gauge", "0"},
	}
	for _, w := range want {
		assertMetricsHealthSummaryHelpType(t, body, w.name, w.typ)
		assertMetricsHealthSummaryLine(t, body, w.name, w.value)
	}

	// The tier HELP must document the numeric mapping operators alert on.
	tierHelp := ""
	for _, l := range strings.Split(body, "\n") {
		if strings.HasPrefix(l, "# HELP opencloudxr_health_tier ") {
			tierHelp = l
		}
	}
	for _, sub := range []string{"0 healthy", "1 degraded", "2 critical"} {
		if !strings.Contains(tierHelp, sub) {
			t.Errorf("health_tier HELP %q missing %q", tierHelp, sub)
		}
	}

	// Pre-existing metrics are preserved. (The frames_* metrics carry an
	// eye label, so presence is checked via their HELP/TYPE lines rather
	// than the single-sample helper used for the five new metrics.)
	for _, name := range []string{
		"opencloudxr_connected", "opencloudxr_poses_received_total",
		"opencloudxr_inputs_received_total", "opencloudxr_feedback_packets_total",
		"opencloudxr_frames_sent_total", "opencloudxr_frames_dropped_total",
		"opencloudxr_audio_downlink_packets_total", "opencloudxr_audio_mic_packets_total",
		"opencloudxr_haptics_sent_total", "opencloudxr_target_bitrate_bps",
		"opencloudxr_render_scale_pct", "opencloudxr_host_fps", "opencloudxr_foveation_k",
	} {
		if !strings.Contains(body, "# HELP "+name+" ") || !strings.Contains(body, "# TYPE "+name+" ") {
			t.Errorf("pre-existing metric %s HELP/TYPE missing (body:\n%s)", name, body)
		}
	}
	for _, labelled := range []string{
		"opencloudxr_frames_sent_total{eye=\"0\"}",
		"opencloudxr_frames_sent_total{eye=\"1\"}",
		"opencloudxr_frames_dropped_total{eye=\"0\"}",
		"opencloudxr_frames_dropped_total{eye=\"1\"}",
	} {
		if !strings.Contains(body, labelled+" ") {
			t.Errorf("pre-existing labelled sample %s missing (body:\n%s)", labelled, body)
		}
	}

	assertMetricsHealthSummaryCredentialFree(t, srv, body)
}

// TestMetricsHealthSummaryPrometheusCountersTrackAtomics verifies the LTR
// counters reflect the live atomics, including after further increments on
// the real recovery/ack/fallback increments.
func TestMetricsHealthSummaryPrometheusCountersTrackAtomics(t *testing.T) {
	srv := newMetricsHealthSummaryServer(t, ServerConfig{})
	setMetricsHealthSummaryState(t, srv, [2]uint64{500, 500}, [2]uint64{0, 0}, 3, 2, 1, false)

	body := fetchMetricsHealthSummaryDirect(t, srv)
	assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_recoveries_total", "3")
	assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_acks_total", "2")
	assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_fallbacks_total", "1")

	// Live increments (the same Add calls the video/Q72L paths make) must
	// be visible on the very next scrape.
	srv.ltrRecovery.Add(2)
	srv.ltrAck.Add(1)
	srv.ltrFallback.Add(4)

	body = fetchMetricsHealthSummaryDirect(t, srv)
	assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_recoveries_total", "5")
	assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_acks_total", "3")
	assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_fallbacks_total", "5")
}

// TestMetricsHealthSummaryPrometheusTierMapping verifies the numeric tier
// code maps healthy->0, degraded->1, critical->2 across the distinct
// signals that raise each tier, and agrees with /api/status's HealthSummary.
func TestMetricsHealthSummaryPrometheusTierMapping(t *testing.T) {
	tests := []struct {
		name      string
		sent      [2]uint64
		dropped   [2]uint64
		recovery  uint64
		ack       uint64
		fallback  uint64
		congested bool
		wantTier  HealthTier
		wantCode  string
	}{
		{
			name:     "healthy clean stream with acknowledged LTR",
			sent:     [2]uint64{600, 400},
			dropped:  [2]uint64{0, 0},
			recovery: 2, ack: 2,
			wantTier: HealthTierHealthy, wantCode: "0",
		},
		{
			name:     "degraded at 1 percent frame drop boundary",
			sent:     [2]uint64{50, 49}, // 99 sent
			dropped:  [2]uint64{1, 0},   // 1/100 = 0.01
			recovery: 3, ack: 3, fallback: 1,
			wantTier: HealthTierDegraded, wantCode: "1",
		},
		{
			name:      "degraded by congested wifi alone",
			sent:      [2]uint64{100, 100},
			dropped:   [2]uint64{0, 0},
			congested: true,
			wantTier:  HealthTierDegraded, wantCode: "1",
		},
		{
			name:     "critical at 5 percent frame drop and 50 percent LTR fallback",
			sent:     [2]uint64{60, 35}, // 95 sent
			dropped:  [2]uint64{3, 2},   // 5/100 = 0.05
			recovery: 1, ack: 1, fallback: 1,
			wantTier: HealthTierCritical, wantCode: "2",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			srv := newMetricsHealthSummaryServer(t, ServerConfig{})
			setMetricsHealthSummaryState(t, srv, tc.sent, tc.dropped, tc.recovery, tc.ack, tc.fallback, tc.congested)

			// The status snapshot tier is the ground truth the code maps.
			if got := srv.Status().HealthSummary.Tier; got != tc.wantTier {
				t.Fatalf("precondition: Status().HealthSummary.Tier = %q, want %q", got, tc.wantTier)
			}
			body := fetchMetricsHealthSummaryDirect(t, srv)
			assertMetricsHealthSummaryLine(t, body, "opencloudxr_health_tier", tc.wantCode)
		})
	}
}

// TestHealthTierMetricCodePrometheusMapping unit-tests the tier->code map
// directly, including the defensive normalization shared with
// FormatHealthSummary (empty healthy, unrecognized degraded, case/space
// insensitivity).
func TestHealthTierMetricCodePrometheusMapping(t *testing.T) {
	tests := []struct {
		tier HealthTier
		want int
	}{
		{HealthTierHealthy, 0},
		{HealthTierDegraded, 1},
		{HealthTierCritical, 2},
		{"", 0},
		{"bogus-tier", 1},
		{" Healthy ", 0},
		{"DEGRADED", 1},
		{"Critical", 2},
	}
	for _, tc := range tests {
		if got := healthTierMetricCode(tc.tier); got != tc.want {
			t.Errorf("healthTierMetricCode(%q) = %d, want %d", tc.tier, got, tc.want)
		}
	}
}

// TestMetricsHealthSummaryPrometheusDropRateFormatting verifies
// opencloudxr_frame_drop_rate is the recent-window dropped/(sent+dropped)
// across both eyes (seeded into the window by the helper, where it equals
// the seeded lifetime ratio), formatted cleanly to six decimals, including
// the empty and all-dropped edges. Non-empty cases hold at least
// dropWindowMinFrames attempts so the windowed rate is reported rather
// than gated to 0.
func TestMetricsHealthSummaryPrometheusDropRateFormatting(t *testing.T) {
	tests := []struct {
		name    string
		sent    [2]uint64
		dropped [2]uint64
	}{
		{"no frames observed", [2]uint64{0, 0}, [2]uint64{0, 0}},
		{"one percent across eyes", [2]uint64{50, 49}, [2]uint64{1, 0}},
		{"five percent across eyes", [2]uint64{60, 35}, [2]uint64{3, 2}},
		{"one third rounds at six decimals", [2]uint64{100, 100}, [2]uint64{100, 0}},
		{"all dropped", [2]uint64{0, 0}, [2]uint64{700, 300}},
		{"clean stream", [2]uint64{1234, 876}, [2]uint64{0, 0}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			srv := newMetricsHealthSummaryServer(t, ServerConfig{})
			setMetricsHealthSummaryState(t, srv, tc.sent, tc.dropped, 0, 0, 0, false)

			sent := tc.sent[0] + tc.sent[1]
			dropped := tc.dropped[0] + tc.dropped[1]
			wantRate := 0.0
			if sent+dropped > 0 {
				wantRate = float64(dropped) / float64(sent+dropped)
			}
			body := fetchMetricsHealthSummaryDirect(t, srv)
			assertMetricsHealthSummaryLine(t, body, "opencloudxr_frame_drop_rate", fmt.Sprintf("%.6f", wantRate))
		})
	}
}

// TestMetricsHealthSummaryPrometheusMatchesStatusSnapshot verifies the
// exposition agrees field-for-field with the HealthSummary embedded in
// the same server's /api/status snapshot for a degraded stream.
func TestMetricsHealthSummaryPrometheusMatchesStatusSnapshot(t *testing.T) {
	srv := newMetricsHealthSummaryServer(t, ServerConfig{})
	setMetricsHealthSummaryState(t, srv, [2]uint64{50, 49}, [2]uint64{1, 0}, 3, 3, 1, false)

	st := srv.Status()
	hs := st.HealthSummary
	if hs.Tier != HealthTierDegraded {
		t.Fatalf("precondition: tier = %q, want degraded", hs.Tier)
	}
	body := fetchMetricsHealthSummaryDirect(t, srv)
	assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_recoveries_total", fmt.Sprintf("%d", hs.LTRRecovery))
	assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_acks_total", fmt.Sprintf("%d", hs.LTRAck))
	assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_fallbacks_total", fmt.Sprintf("%d", hs.LTRFallback))
	assertMetricsHealthSummaryLine(t, body, "opencloudxr_frame_drop_rate", fmt.Sprintf("%.6f", hs.FrameDropRate))
	assertMetricsHealthSummaryLine(t, body, "opencloudxr_health_tier", fmt.Sprintf("%d", healthTierMetricCode(hs.Tier)))
}

// TestMetricsHealthSummaryPrometheusHTTPAuthNoTrace exercises the real HTTP
// endpoint end to end: --metrics-token isolation, session-token fallback,
// Bearer and ?token= carriers, --no-trace operation, open backward
// compatibility, and credential-free output in every case (including 401s,
// where the handler must not run at all).
func TestMetricsHealthSummaryPrometheusHTTPAuthNoTrace(t *testing.T) {
	const (
		sessionSecret = "metrics-health-summary-session-secret-0123456789"
		metricsSecret = "metrics-health-summary-metrics-secret-9876543210"
		wrongSecret   = "metrics-health-summary-wrong-token"
	)

	assertHealthyFive := func(t *testing.T, body string) {
		t.Helper()
		for _, tc := range []struct{ name, typ string }{
			{"opencloudxr_ltr_recoveries_total", "counter"},
			{"opencloudxr_ltr_acks_total", "counter"},
			{"opencloudxr_ltr_fallbacks_total", "counter"},
			{"opencloudxr_frame_drop_rate", "gauge"},
			{"opencloudxr_health_tier", "gauge"},
		} {
			assertMetricsHealthSummaryHelpType(t, body, tc.name, tc.typ)
			metricsHealthSummaryValueLine(t, body, tc.name)
		}
	}
	assertUnauthorizedClean := func(t *testing.T, srv *Server, status int, body string) {
		t.Helper()
		if status != http.StatusUnauthorized {
			t.Fatalf("status = %d, want 401 (body=%q)", status, body)
		}
		if strings.Contains(body, "opencloudxr_") {
			t.Fatalf("401 body must not contain metrics (handler ran pre-auth): %q", body)
		}
		assertMetricsHealthSummaryCredentialFree(t, srv, body, sessionSecret, metricsSecret, wrongSecret)
	}

	t.Run("session token fallback via header, no leakage", func(t *testing.T) {
		srv := startMetricsHealthSummaryServer(t, ServerConfig{Token: sessionSecret})
		// 99 sent / 1 dropped = 0.010000 (degraded); LTR 4/3/1.
		setMetricsHealthSummaryState(t, srv, [2]uint64{50, 49}, [2]uint64{1, 0}, 4, 3, 1, false)
		base := "http://" + srv.HTTPAddr() + "/api/metrics"

		status, body, _ := metricsHealthSummaryGet(t, base, "", "")
		assertUnauthorizedClean(t, srv, status, body)
		status, body, _ = metricsHealthSummaryGet(t, base, "X-OpenCloudXR-Token", wrongSecret)
		assertUnauthorizedClean(t, srv, status, body)

		status, body, ct := metricsHealthSummaryGet(t, base, "X-OpenCloudXR-Token", sessionSecret)
		if status != http.StatusOK {
			t.Fatalf("status = %d, want 200 (body=%q)", status, body)
		}
		if !strings.HasPrefix(ct, "text/plain") {
			t.Errorf("Content-Type = %q, want text/plain", ct)
		}
		assertHealthyFive(t, body)
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_recoveries_total", "4")
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_acks_total", "3")
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_fallbacks_total", "1")
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_frame_drop_rate", "0.010000")
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_health_tier", "1")
		assertMetricsHealthSummaryCredentialFree(t, srv, body, sessionSecret, metricsSecret)
	})

	t.Run("metrics token isolated via query, session token rejected", func(t *testing.T) {
		srv := startMetricsHealthSummaryServer(t, ServerConfig{Token: sessionSecret, MetricsToken: metricsSecret})
		setMetricsHealthSummaryState(t, srv, [2]uint64{100, 100}, [2]uint64{0, 0}, 9, 9, 0, false)
		base := "http://" + srv.HTTPAddr() + "/api/metrics"

		status, body, _ := metricsHealthSummaryGet(t, base, "X-OpenCloudXR-Token", sessionSecret)
		assertUnauthorizedClean(t, srv, status, body)
		status, body, _ = metricsHealthSummaryGet(t, base, "", "")
		assertUnauthorizedClean(t, srv, status, body)

		// ?token= carrier (the client URL holds the secret; the body must not).
		status, body, _ = metricsHealthSummaryGet(t, base+"?token="+metricsSecret, "", "")
		if status != http.StatusOK {
			t.Fatalf("status = %d, want 200 (body=%q)", status, body)
		}
		assertHealthyFive(t, body)
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_recoveries_total", "9")
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_acks_total", "9")
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_fallbacks_total", "0")
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_frame_drop_rate", "0.000000")
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_health_tier", "0")
		assertMetricsHealthSummaryCredentialFree(t, srv, body, sessionSecret, metricsSecret)

		// Isolation is bidirectional: the metrics token must not open status.
		status, _, _ = metricsHealthSummaryGet(t, "http://"+srv.HTTPAddr()+"/api/status", "X-OpenCloudXR-Token", metricsSecret)
		if status != http.StatusUnauthorized {
			t.Fatalf("/api/status with metrics token = %d, want 401", status)
		}
	})

	t.Run("works under no-trace with metrics token via Bearer", func(t *testing.T) {
		srv := startMetricsHealthSummaryServer(t, ServerConfig{
			Token: sessionSecret, MetricsToken: metricsSecret, DisableTrace: true,
		})
		if srv.trace != nil {
			t.Fatalf("precondition: srv.trace non-nil under DisableTrace")
		}
		// 200 sent / 100 dropped = 0.333333 windowed; fallback 2/(2+2) = 0.5 critical.
		setMetricsHealthSummaryState(t, srv, [2]uint64{100, 100}, [2]uint64{50, 50}, 2, 0, 2, false)
		base := "http://" + srv.HTTPAddr() + "/api/metrics"

		status, body, _ := metricsHealthSummaryGet(t, base, "X-OpenCloudXR-Token", sessionSecret)
		assertUnauthorizedClean(t, srv, status, body)

		status, body, _ = metricsHealthSummaryGet(t, base, "Authorization", "Bearer "+metricsSecret)
		if status != http.StatusOK {
			t.Fatalf("status = %d, want 200 under --no-trace (body=%q)", status, body)
		}
		assertHealthyFive(t, body)
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_recoveries_total", "2")
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_acks_total", "0")
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_fallbacks_total", "2")
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_frame_drop_rate", "0.333333")
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_health_tier", "2")
		assertMetricsHealthSummaryCredentialFree(t, srv, body, sessionSecret, metricsSecret)
	})

	t.Run("open server without any token stays backward compatible", func(t *testing.T) {
		srv := startMetricsHealthSummaryServer(t, ServerConfig{})
		setMetricsHealthSummaryState(t, srv, [2]uint64{600, 400}, [2]uint64{0, 0}, 2, 2, 0, false)
		base := "http://" + srv.HTTPAddr() + "/api/metrics"

		status, body, _ := metricsHealthSummaryGet(t, base, "", "")
		if status != http.StatusOK {
			t.Fatalf("status = %d, want 200 (body=%q)", status, body)
		}
		assertHealthyFive(t, body)
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_recoveries_total", "2")
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_ltr_acks_total", "2")
		assertMetricsHealthSummaryLine(t, body, "opencloudxr_health_tier", "0")
		assertMetricsHealthSummaryCredentialFree(t, srv, body, sessionSecret, metricsSecret)
	})
}
