package transport

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"
)

const (
	phase9SessionToken = "clinical-secret-token-2026"
	phase9MetricsToken = "prom-readonly-token-2026"
)

// startPhase9Server boots a real loopback HTTP + WebTransport server and shuts
// it down at test cleanup. Ports are always :0 so packages never collide.
func startPhase9Server(t *testing.T, cfg ServerConfig) *Server {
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

// phase9PoseDatagram builds a valid 280-byte Q72P stereo pose datagram: a
// standing head at 1.6 m with a 64 mm IPD and the default OpenGL projection.
func phase9PoseDatagram(seq uint32, sampleMs float64) []byte {
	dg := make([]byte, PoseLen)
	copy(dg[0:4], "Q72P")
	binary.LittleEndian.PutUint32(dg[4:8], seq)
	binary.LittleEndian.PutUint64(dg[8:16], math.Float64bits(sampleMs))
	binary.LittleEndian.PutUint32(dg[16:20], 0)
	// Bytes [20:24] are reserved and must stay zero for DecodePose.

	var mats [64]float32
	for m := 0; m < 4; m++ { // four column-major 4x4 blocks
		base := m * 16
		mats[base+0] = 1
		mats[base+5] = 1
		mats[base+10] = 1
		mats[base+15] = 1
	}
	mats[12], mats[13] = -0.032, 1.60 // left eye camToWorld
	mats[32+12], mats[32+13] = 0.032, 1.60
	mats[16+0], mats[16+5] = 1.0, 1.0 // left projection
	mats[16+10], mats[16+11] = -1.001, -1.0
	mats[16+14] = -0.10005
	mats[48+0], mats[48+5] = 1.0, 1.0 // right projection
	mats[48+10], mats[48+11] = -1.001, -1.0
	mats[48+14] = -0.10005
	for i, v := range mats {
		binary.LittleEndian.PutUint32(dg[24+i*4:28+i*4], math.Float32bits(v))
	}
	return dg
}

// phase9Dial performs a real WebTransport handshake with an optional Origin.
func phase9Dial(ctx context.Context, tr *webtransport.Transport, rawURL, origin string) (*webtransport.Session, *http.Response, error) {
	hdr := http.Header{}
	if origin != "" {
		hdr.Set("Origin", origin)
	}
	resp, sess, err := tr.Dial(ctx, rawURL, hdr)
	return sess, resp, err
}

func phase9WaitSessGen(t *testing.T, srv *Server, want uint64) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if srv.currentSessGen() >= want {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for sessGen >= %d, got %d", want, srv.currentSessGen())
}

func phase9WaitPoses(t *testing.T, srv *Server, want uint64) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if srv.PosesReceived() >= want {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %d accepted poses, got %d", want, srv.PosesReceived())
}

func phase9CaptureLaw(srv *Server) CaptureLaw {
	srv.mu.RLock()
	defer srv.mu.RUnlock()
	return srv.captureLaw
}

func phase9Get(t *testing.T, rawURL, token string) (*http.Response, string) {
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

// TestPhase9_E2E_TwoClientTakeoverAndAuth exercises the full takeover path over
// real QUIC/WebTransport: a valid client streams, bad-token and foreign-Origin
// handshakes are rejected without touching the live session, /api/metrics is
// isolated to the read-only metrics token, and a second valid client replaces
// the first with WebTransport application error code 1 while resetting
// CaptureLaw and accepting fresh poses.
func TestPhase9_E2E_TwoClientTakeoverAndAuth(t *testing.T) {
	srv := startPhase9Server(t, ServerConfig{
		Token:        phase9SessionToken,
		MetricsToken: phase9MetricsToken,
		DisableTrace: true,
	})

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	// Exact dialer setup mirrored from TestPersistentQ72SStreamsLoopback.
	tr := &webtransport.Transport{
		TLSClientConfig: &tls.Config{
			InsecureSkipVerify: true,
			NextProtos:         []string{"h3"},
		},
	}
	defer func() { _ = tr.Close() }()

	validOrigin := "http://" + srv.HTTPAddr()
	wtURL := func(token string) string {
		return "https://" + srv.WTAddr() + "/q72b?token=" + token
	}

	// --- Client 1: valid token + valid Origin, then a real pose datagram.
	client1, resp1, err := phase9Dial(ctx, tr, wtURL(phase9SessionToken), validOrigin)
	if err != nil {
		t.Fatalf("client 1 Dial: %v", err)
	}
	defer func() { _ = client1.CloseWithError(0, "done") }()
	if resp1 == nil || resp1.StatusCode < 200 || resp1.StatusCode >= 300 {
		t.Fatalf("client 1 handshake status = %v, want 2xx", resp1)
	}
	phase9WaitSessGen(t, srv, 1)
	gen1 := srv.currentSessGen()

	if err := client1.SendDatagram(phase9PoseDatagram(1, 100)); err != nil {
		t.Fatalf("client 1 SendDatagram: %v", err)
	}
	phase9WaitPoses(t, srv, 1)
	if law := phase9CaptureLaw(srv); !law.hasPose {
		t.Fatal("CaptureLaw never observed client 1's pose")
	}

	// --- Rejected handshakes must never kick client 1 or bump sessGen.
	wrongSess, wrongResp, wrongErr := phase9Dial(ctx, tr, wtURL("wrong-token"), validOrigin)
	if wrongSess != nil {
		_ = wrongSess.CloseWithError(0, "cleanup")
	}
	if wrongErr == nil {
		t.Fatal("wrong-token WebTransport handshake unexpectedly succeeded")
	}
	if wrongResp == nil || wrongResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("wrong-token handshake status = %v, want 401", wrongResp)
	}

	evilSess, evilResp, evilErr := phase9Dial(ctx, tr, wtURL(phase9SessionToken), "https://evil.example")
	if evilSess != nil {
		_ = evilSess.CloseWithError(0, "cleanup")
	}
	if evilErr == nil {
		t.Fatal("foreign-Origin WebTransport handshake unexpectedly succeeded")
	}
	if evilResp == nil || evilResp.StatusCode != http.StatusForbidden {
		t.Fatalf("foreign-Origin handshake status = %v, want 403", evilResp)
	}

	if got := srv.currentSessGen(); got != gen1 {
		t.Fatalf("rejected handshakes bumped sessGen %d -> %d", gen1, got)
	}
	if !srv.Connected() {
		t.Fatal("client 1 was disconnected by a rejected handshake")
	}
	if err := client1.Context().Err(); err != nil {
		t.Fatalf("client 1 session closed by a rejected handshake: %v", err)
	}
	// Prove the live session still accepts datagrams.
	if err := client1.SendDatagram(phase9PoseDatagram(2, 200)); err != nil {
		t.Fatalf("client 1 SendDatagram after rejected handshakes: %v", err)
	}
	phase9WaitPoses(t, srv, 2)

	// --- Metrics isolation: session token is rejected, metrics token is not.
	metricsURL := "http://" + srv.HTTPAddr() + "/api/metrics"
	if resp, _ := phase9Get(t, metricsURL, phase9SessionToken); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("/api/metrics with session token = %d, want 401", resp.StatusCode)
	}
	if resp, body := phase9Get(t, metricsURL, phase9MetricsToken); resp.StatusCode != http.StatusOK || !strings.Contains(body, "opencloudxr_target_bitrate_bps") {
		t.Fatalf("/api/metrics with metrics token = %d body=%q, want 200 + exposition", resp.StatusCode, body)
	}

	// --- Client 2 takeover: sessGen bumps, client 1 is replaced with code 1.
	genBeforeTakeover := srv.currentSessGen()
	client2, resp2, err := phase9Dial(ctx, tr, wtURL(phase9SessionToken), validOrigin)
	if err != nil {
		t.Fatalf("client 2 Dial: %v", err)
	}
	defer func() { _ = client2.CloseWithError(0, "done") }()
	if resp2 == nil || resp2.StatusCode < 200 || resp2.StatusCode >= 300 {
		t.Fatalf("client 2 handshake status = %v, want 2xx", resp2)
	}
	phase9WaitSessGen(t, srv, genBeforeTakeover+1)
	if got := srv.currentSessGen(); got <= genBeforeTakeover {
		t.Fatalf("takeover did not bump sessGen (still %d)", got)
	}

	select {
	case <-client1.Context().Done():
	case <-time.After(5 * time.Second):
		t.Fatal("client 1 session was not closed by the takeover")
	}

	// The close reason is surfaced as the session error on the next stream open.
	_, closeErr := client1.OpenUniStream()
	if closeErr == nil {
		t.Fatal("client 1 still opens streams after takeover")
	}
	var sessErr *webtransport.SessionError
	if !errors.As(closeErr, &sessErr) {
		t.Fatalf("client 1 close error = %v (%T), want *webtransport.SessionError", closeErr, closeErr)
	}
	if sessErr.ErrorCode != 1 || !sessErr.Remote || !strings.Contains(sessErr.Message, "replaced") {
		t.Fatalf("client 1 close error = %+v, want remote code 1 'replaced'", sessErr)
	}

	// The takeover resets CaptureLaw for the new client.
	if law := phase9CaptureLaw(srv); law.hasPose || !law.prevPoseTime.IsZero() {
		t.Fatalf("CaptureLaw not reset on takeover: hasPose=%v prevPoseTime=%v", law.hasPose, law.prevPoseTime)
	}

	// Client 2's pose is accepted cleanly by the new session generation.
	if err := client2.SendDatagram(phase9PoseDatagram(3, 300)); err != nil {
		t.Fatalf("client 2 SendDatagram: %v", err)
	}
	phase9WaitPoses(t, srv, 3)
}
