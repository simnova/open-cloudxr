// phase12_kick_health_test.go -- Phase 12 (Wave 3): clinician dashboard kick
// endpoint, read-only session/auth/Wi-Fi health telemetry, and the hysteresis
// behind the Wi-Fi badge. The E2E cases use real QUIC/WebTransport sessions;
// none of this touches the 90 Hz stereo media path.
package transport

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"
)

// phase12Post sends a JSON POST to a viewer API with optional session token
// and Origin header.
func phase12Post(t *testing.T, rawURL, token, origin, body string) (*http.Response, string) {
	t.Helper()
	if body == "" {
		body = "{}"
	}
	req, err := http.NewRequest(http.MethodPost, rawURL, strings.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("X-OpenCloudXR-Token", token)
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST %s: %v", rawURL, err)
	}
	b, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	return resp, string(b)
}

func phase12Dialer() *webtransport.Transport {
	return &webtransport.Transport{
		TLSClientConfig: &tls.Config{
			InsecureSkipVerify: true, //nolint:gosec // hermetic loopback test cert
			NextProtos:         []string{"h3"},
		},
	}
}

// TestPhase12E2EKickDisconnectsAndNextClientConnects proves an active headset is
// disconnected in <1 s by POST /api/session/kick with the fatal close code 1
// (so the viewer watchdog does not auto-reconnect), and that a second client
// can then connect and stream poses cleanly.
func TestPhase12E2EKickDisconnectsAndNextClientConnects(t *testing.T) {
	srv := startPhase9Server(t, ServerConfig{
		Token:        phase9SessionToken,
		DisableTrace: true,
		AuthSource:   "flag",
	})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	tr := phase12Dialer()
	defer func() { _ = tr.Close() }()

	origin := "http://" + srv.HTTPAddr()
	wtURL := "https://" + srv.WTAddr() + "/q72b?token=" + phase9SessionToken

	client1, resp1, err := phase9Dial(ctx, tr, wtURL, origin)
	if err != nil {
		t.Fatalf("client 1 Dial: %v", err)
	}
	defer func() { _ = client1.CloseWithError(0, "done") }()
	if resp1 == nil || resp1.StatusCode < 200 || resp1.StatusCode >= 300 {
		t.Fatalf("client 1 handshake status = %v, want 2xx", resp1)
	}
	phase9WaitSessGen(t, srv, 1)
	gen1 := srv.currentSessGen()
	if err = client1.SendDatagram(phase9PoseDatagram(1, 100)); err != nil {
		t.Fatalf("client 1 SendDatagram: %v", err)
	}
	phase9WaitPoses(t, srv, 1)

	start := time.Now()
	resp, body := phase12Post(t, "http://"+srv.HTTPAddr()+"/api/session/kick", phase9SessionToken, origin, "{}")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/session/kick = %d (%s), want 200", resp.StatusCode, body)
	}
	var ack struct {
		Kicked  bool   `json:"kicked"`
		SessGen uint64 `json:"sessGen"`
	}
	if err = json.Unmarshal([]byte(body), &ack); err != nil {
		t.Fatalf("kick response %q: %v", body, err)
	}
	if !ack.Kicked || ack.SessGen != gen1+1 {
		t.Fatalf("kick response = %+v, want kicked gen %d", ack, gen1+1)
	}
	if srv.Connected() {
		t.Fatal("server still reports a connected session after kick")
	}

	select {
	case <-client1.Context().Done():
		if elapsed := time.Since(start); elapsed >= time.Second {
			t.Fatalf("kick disconnect took %v, want < 1s", elapsed)
		}
	case <-time.After(time.Second):
		t.Fatal("client 1 was not disconnected within 1 s of the kick")
	}

	// Close code 1 is the fatal takeover code: the viewer watchdog disables
	// auto-reconnect and offers "Resume VR" instead.
	_, closeErr := client1.OpenUniStream()
	var sessErr *webtransport.SessionError
	if !errors.As(closeErr, &sessErr) {
		t.Fatalf("client 1 close error = %v (%T), want *webtransport.SessionError", closeErr, closeErr)
	}
	if sessErr.ErrorCode != 1 || !sessErr.Remote || !strings.Contains(sessErr.Message, "kicked") {
		t.Fatalf("client 1 close error = %+v, want remote code 1 'kicked'", sessErr)
	}

	// A second client connects cleanly to the post-kick generation.
	client2, resp2, err := phase9Dial(ctx, tr, wtURL, origin)
	if err != nil {
		t.Fatalf("client 2 Dial after kick: %v", err)
	}
	defer func() { _ = client2.CloseWithError(0, "done") }()
	if resp2 == nil || resp2.StatusCode < 200 || resp2.StatusCode >= 300 {
		t.Fatalf("client 2 handshake status = %v, want 2xx", resp2)
	}
	phase9WaitSessGen(t, srv, ack.SessGen+1)
	if err := client2.SendDatagram(phase9PoseDatagram(2, 200)); err != nil {
		t.Fatalf("client 2 SendDatagram: %v", err)
	}
	phase9WaitPoses(t, srv, 2)
}

// TestPhase12E2EDoubleKickConflict proves the kick is 409 with no active
// session, 200 for the first kick, and 409 again for the immediate second.
func TestPhase12E2EDoubleKickConflict(t *testing.T) {
	srv := startPhase9Server(t, ServerConfig{Token: phase9SessionToken, DisableTrace: true})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	tr := phase12Dialer()
	defer func() { _ = tr.Close() }()

	kickURL := "http://" + srv.HTTPAddr() + "/api/session/kick"
	wtURL := "https://" + srv.WTAddr() + "/q72b?token=" + phase9SessionToken

	// No headset connected: nothing to kick.
	resp, body := phase12Post(t, kickURL, phase9SessionToken, "", "{}")
	if resp.StatusCode != http.StatusConflict || !strings.Contains(body, `"kicked":false`) {
		t.Fatalf("kick with no session = %d (%s), want 409 kicked:false", resp.StatusCode, body)
	}

	client, _, err := phase9Dial(ctx, tr, wtURL, "")
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	defer func() { _ = client.CloseWithError(0, "done") }()
	phase9WaitSessGen(t, srv, 1)

	if resp, body = phase12Post(t, kickURL, phase9SessionToken, "", "{}"); resp.StatusCode != http.StatusOK {
		t.Fatalf("first kick = %d (%s), want 200", resp.StatusCode, body)
	}
	// The exported method is directly callable and reports nothing to kick.
	if gen, ok := srv.KickSession(); ok {
		t.Fatalf("KickSession() after kick = (%d, true), want (0, false)", gen)
	}
	resp, body = phase12Post(t, kickURL, phase9SessionToken, "", "{}")
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("double kick = %d (%s), want 409 Conflict", resp.StatusCode, body)
	}
	if !strings.Contains(body, "no active session") {
		t.Fatalf("double kick body = %q, want no active session", body)
	}
}

// TestPhase12E2EKickRejectsMetricsTokenAndForeignOrigin pins the kick auth:
// the read-only metrics token is 401 (never accepted), a foreign Origin is
// 403, non-POST is 405, and a valid session token + Origin reaches the handler.
func TestPhase12E2EKickRejectsMetricsTokenAndForeignOrigin(t *testing.T) {
	srv := startPhase9Server(t, ServerConfig{
		Token:        phase9SessionToken,
		MetricsToken: phase9MetricsToken,
		DisableTrace: true,
	})
	kickURL := "http://" + srv.HTTPAddr() + "/api/session/kick"

	// The metrics token is read-only: it must never authorize a kick.
	if resp, body := phase12Post(t, kickURL, phase9MetricsToken, "", "{}"); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("kick with metrics token = %d (%s), want 401", resp.StatusCode, body)
	}
	// No credential at all.
	if resp, _ := phase12Post(t, kickURL, "", "", "{}"); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated kick = %d, want 401", resp.StatusCode)
	}
	// Valid session token but a foreign browser Origin.
	if resp, body := phase12Post(t, kickURL, phase9SessionToken, "https://evil.example", "{}"); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("kick with foreign Origin = %d (%s), want 403", resp.StatusCode, body)
	}
	// Method gate: GET is 405 even with a valid token.
	req, err := http.NewRequest(http.MethodGet, kickURL, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("X-OpenCloudXR-Token", phase9SessionToken)
	getResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET kick: %v", err)
	}
	_, _ = io.Copy(io.Discard, getResp.Body)
	_ = getResp.Body.Close()
	if getResp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("GET /api/session/kick = %d, want 405", getResp.StatusCode)
	}
	// Valid token + viewer Origin: authorized, and with no session it is 409.
	resp, body := phase12Post(t, kickURL, phase9SessionToken, "http://"+srv.HTTPAddr(), "{}")
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("authorized kick with no session = %d (%s), want 409", resp.StatusCode, body)
	}
}

// TestPhase12E2EMuteThenKickDropsStaleMic mutes a live mic, kicks the headset,
// and proves the meter is zeroed while Q72M datagrams from the old sessGen can
// no longer reach the mic sink (the generation is bumped before CloseWithError).
func TestPhase12E2EMuteThenKickDropsStaleMic(t *testing.T) {
	var calls atomic.Int32
	var sinkBytes atomic.Int64
	srv := startPhase9Server(t, ServerConfig{
		Token:        phase9SessionToken,
		DisableTrace: true,
		OnMicAudio: func(_ AudioHeader, payload []byte) {
			calls.Add(1)
			sinkBytes.Add(int64(len(payload)))
		},
	})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	tr := phase12Dialer()
	defer func() { _ = tr.Close() }()

	client, _, err := phase9Dial(ctx, tr, "https://"+srv.WTAddr()+"/q72b?token="+phase9SessionToken, "")
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	defer func() { _ = client.CloseWithError(0, "done") }()
	phase9WaitSessGen(t, srv, 1)
	oldGen := srv.currentSessGen()

	// Clinician mutes, then a stale meter level is published.
	srv.SetMicMuted(true)
	srv.SetMicRMS(0.8)

	var buf [1200]byte
	n, err := EncodeQ72M(&buf, AudioHeader{
		Seq:          1,
		Codec:        AudioCodecMuLaw,
		SamplesPerCh: 480,
	}, make([]byte, 480))
	if err != nil {
		t.Fatalf("EncodeQ72M: %v", err)
	}
	if err := client.SendDatagram(buf[:n]); err != nil {
		t.Fatalf("SendDatagram Q72M: %v", err)
	}
	// Muted packets are still counted on the wire, but never reach the sink.
	deadline := time.Now().Add(5 * time.Second)
	for srv.audioMicPackets.Load() < 1 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if srv.audioMicPackets.Load() < 1 {
		t.Fatal("server never processed the Q72M datagram")
	}
	if calls.Load() != 0 || sinkBytes.Load() != 0 {
		t.Fatalf("muted Q72M reached sink: calls=%d bytes=%d, want 0/0", calls.Load(), sinkBytes.Load())
	}

	resp, body := phase12Post(t, "http://"+srv.HTTPAddr()+"/api/session/kick", phase9SessionToken, "", "{}")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("kick = %d (%s), want 200", resp.StatusCode, body)
	}
	if got := srv.MicRMS(); got != 0 {
		t.Fatalf("MicRMS after kick = %v, want 0", got)
	}

	// The old generation is stale: its Q72M packet is dropped before the sink.
	srv.onDatagram(nil, oldGen, buf[:n])
	if calls.Load() != 0 || sinkBytes.Load() != 0 {
		t.Fatalf("stale Q72M after kick reached sink: calls=%d bytes=%d, want 0/0", calls.Load(), sinkBytes.Load())
	}
	if oldGen == srv.currentSessGen() {
		t.Fatal("kick did not bump sessGen")
	}

	// The same packet is valid on the new generation once unmuted, proving the
	// drop above came from the generation bump, not a malformed datagram.
	srv.SetMicMuted(false)
	srv.onDatagram(nil, srv.currentSessGen(), buf[:n])
	if calls.Load() != 1 || sinkBytes.Load() == 0 {
		t.Fatalf("current-generation Q72M: calls=%d bytes=%d, want 1/>0", calls.Load(), sinkBytes.Load())
	}
}

// TestPhase12WiFiHealthHysteresis pins the badge filter: a single transient dip
// does not flap it, real AIMD backoff enters congested immediately, and recovery
// needs >= 8 Mbps/eye with no backoff for the full 3 s window.
func TestPhase12WiFiHealthHysteresis(t *testing.T) {
	const (
		high = 15_000_000
		low  = 7_000_000
	)
	t0 := time.Unix(1_700_000_000, 0)

	h := newWiFiHealthTracker()
	if got := h.observe(t0, high, false, 0); got != wifiHealthHealthy {
		t.Fatalf("initial = %q, want healthy", got)
	}
	// One transient dip (< 2 consecutive checks) must not flap the badge.
	h.observe(t0.Add(100*time.Millisecond), low, false, 0)
	if got := h.get(); got != wifiHealthHealthy {
		t.Fatalf("after one dip = %q, want healthy", got)
	}
	h.observe(t0.Add(200*time.Millisecond), high, false, 0)
	if got := h.get(); got != wifiHealthHealthy {
		t.Fatalf("after dip recovery = %q, want healthy", got)
	}
	// Two consecutive low checks are a real congestion signal.
	h.observe(t0.Add(300*time.Millisecond), low, false, 0)
	h.observe(t0.Add(400*time.Millisecond), low, false, 0)
	if got := h.get(); got != wifiHealthCongested {
		t.Fatalf("after 2 low checks = %q, want congested", got)
	}

	// Recovery hysteresis: high bitrate alone is not enough before 3 s.
	rec := t0.Add(time.Second)
	h.observe(rec, high, false, 0)
	h.observe(rec.Add(2900*time.Millisecond), high, false, 0)
	if got := h.get(); got != wifiHealthCongested {
		t.Fatalf("2.9 s after recovery = %q, want still congested", got)
	}
	h.observe(rec.Add(3*time.Second), high, false, 0)
	if got := h.get(); got != wifiHealthHealthy {
		t.Fatalf("3 s after recovery = %q, want healthy", got)
	}

	// AIMD backoff enters congested immediately (no 2-check streak needed),
	// and a fresh dip during recovery restarts the 3 s window.
	b := newWiFiHealthTracker()
	b.observe(t0, high, false, 0)
	b.observe(t0.Add(100*time.Millisecond), high, true, 0)
	if got := b.get(); got != wifiHealthCongested {
		t.Fatalf("after backoff = %q, want congested", got)
	}
	b.observe(t0.Add(200*time.Millisecond), high, false, 0) // recovery window starts
	b.observe(t0.Add(2*time.Second), high, false, 0)        // 1.8 s, still congested
	b.observe(t0.Add(2100*time.Millisecond), low, false, 0) // dip restarts the window
	b.observe(t0.Add(2200*time.Millisecond), high, false, 0)
	b.observe(t0.Add(5100*time.Millisecond), high, false, 0) // 2.9 s: not yet
	if got := b.get(); got != wifiHealthCongested {
		t.Fatalf("2.9 s after restarted window = %q, want congested", got)
	}
	b.observe(t0.Add(5200*time.Millisecond), high, false, 0) // 3.0 s
	if got := b.get(); got != wifiHealthHealthy {
		t.Fatalf("3 s after restarted window = %q, want healthy", got)
	}

	// Exactly 8 Mbps/eye is the healthy side of the boundary.
	edge := newWiFiHealthTracker()
	edge.observe(t0, 8_000_000, false, 0)
	edge.observe(t0.Add(100*time.Millisecond), 8_000_000, false, 0)
	if got := edge.get(); got != wifiHealthHealthy {
		t.Fatalf("8 Mbps boundary = %q, want healthy", got)
	}
}

// TestPhase12StatusExposesClinicalHealth pins the read-only /api/status fields:
// sessionUptimeSec (0 offline, live while connected), authMode from
// ServerConfig.AuthSource, and the hysteresis-backed wifiHealth badge.
func TestPhase12StatusExposesClinicalHealth(t *testing.T) {
	srv := startPhase9Server(t, ServerConfig{
		Token:        phase9SessionToken,
		DisableTrace: true,
		AuthSource:   "token-file",
	})
	base := "http://" + srv.HTTPAddr()

	// Drive the badge congested before any headset exists.
	srv.wifiHealth.observe(time.Now(), 4_000_000, true, 0)

	decode := func() map[string]any {
		t.Helper()
		resp, body := phase9Get(t, base+"/api/status", phase9SessionToken)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("/api/status = %d (%s), want 200", resp.StatusCode, body)
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(body), &m); err != nil {
			t.Fatalf("/api/status %q: %v", body, err)
		}
		return m
	}

	st := decode()
	if got := st["sessionUptimeSec"]; got != float64(0) {
		t.Fatalf("offline sessionUptimeSec = %v, want 0", got)
	}
	if got := st["authMode"]; got != "token-file" {
		t.Fatalf("authMode = %v, want token-file", got)
	}
	if got := st["wifiHealth"]; got != wifiHealthCongested {
		t.Fatalf("wifiHealth = %v, want congested", got)
	}

	// A real client connection starts the uptime clock (connect resets the
	// congestion badge to healthy).
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	tr := phase12Dialer()
	defer func() { _ = tr.Close() }()
	client, _, err := phase9Dial(ctx, tr, "https://"+srv.WTAddr()+"/q72b?token="+phase9SessionToken, "")
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	defer func() { _ = client.CloseWithError(0, "done") }()
	phase9WaitSessGen(t, srv, 1)
	time.Sleep(1100 * time.Millisecond)

	st = decode()
	if st["connected"] != true {
		t.Fatalf("connected = %v, want true", st["connected"])
	}
	if got := st["sessionUptimeSec"].(float64); got < 1 {
		t.Fatalf("connected sessionUptimeSec = %v, want >= 1", got)
	}
	if got := st["authMode"]; got != "token-file" {
		t.Fatalf("authMode while connected = %v, want token-file", got)
	}
	if got := st["wifiHealth"]; got != wifiHealthHealthy {
		t.Fatalf("wifiHealth after connect = %v, want healthy", got)
	}
}
