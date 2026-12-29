package transport

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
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

	// Verify markEyeNeedsIDR in paired-epoch mode (OnEyeIDR == nil) gates BOTH eyes
	// so neither eye leaks a stale-epoch delta while the paired IDR encodes.
	srv.mu.Lock()
	srv.eyeNeedsIDR = [2]bool{false, false}
	srv.lastIDRTime = time.Time{}
	srv.mu.Unlock()
	srv.markEyeNeedsIDR(0)
	if idrCalls != 1 {
		t.Fatalf("idrCalls = %d, want 1", idrCalls)
	}
	srv.mu.Lock()
	if !srv.eyeNeedsIDR[0] || !srv.eyeNeedsIDR[1] {
		t.Fatalf("paired eyeNeedsIDR = %v, want [true true]", srv.eyeNeedsIDR)
	}
	srv.mu.Unlock()

	// Verify per-eye IDR mode (OnEyeIDR != nil) gates ONLY the affected eye.
	var eyeCalls []int
	srv2, err := NewServer(ServerConfig{
		HTTPAddr: "127.0.0.1:0",
		WTAddr:   "127.0.0.1:0",
		OnEyeIDR: func(eye int) { eyeCalls = append(eyeCalls, eye) },
	})
	if err != nil {
		t.Fatalf("NewServer(OnEyeIDR): %v", err)
	}
	srv2.markEyeNeedsIDR(0)
	if len(eyeCalls) != 1 || eyeCalls[0] != 0 {
		t.Fatalf("eyeCalls = %v, want [0]", eyeCalls)
	}
	srv2.mu.Lock()
	if !srv2.eyeNeedsIDR[0] || srv2.eyeNeedsIDR[1] {
		t.Fatalf("per-eye eyeNeedsIDR = %v, want [true false]", srv2.eyeNeedsIDR)
	}
	srv2.mu.Unlock()
}

func makePoseAtX(seq uint32, x float32) PoseDatagram {
	lC2W, lProj := defaultEyeMatrices(0)
	rC2W, rProj := defaultEyeMatrices(1)
	lC2W[12] += x
	rC2W[12] += x
	var mats [64]float32
	copy(mats[0:16], lC2W[:])
	copy(mats[16:32], lProj[:])
	copy(mats[32:48], rC2W[:])
	copy(mats[48:64], rProj[:])
	return PoseDatagram{Seq: seq, SampleMs: float64(seq) * 11.1, Mats: mats}
}

func TestServerLinearPosePredictionAndClamps(t *testing.T) {
	srv, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	// Simulate steady 1.0 m/s lateral sway to +X at ~90 Hz (11 ms per step = 0.011 m).
	var lastX float32
	for i := uint32(1); i <= 8; i++ {
		lastX = float32(i-1) * 0.011
		srv.handlePose(srv.currentSessGen(), makePoseAtX(i, lastX))
		time.Sleep(11 * time.Millisecond)
	}
	lC2W, _, rC2W, _ := srv.PrepareStereoPair(10)
	baseLX := -0.032 + lastX
	baseRX := 0.032 + lastX
	shiftL := float64(lC2W[12] - baseLX)
	shiftR := float64(rC2W[12] - baseRX)
	if shiftL < 0.012 || shiftL > 0.0605 {
		t.Fatalf("predicted lateral shift = %.4f m, want in [0.012, 0.06]", shiftL)
	}
	if math.Abs(shiftL-shiftR) > 1e-5 {
		t.Fatalf("IPD shift mismatch: L=%.6f R=%.6f", shiftL, shiftR)
	}
	// pairMeta must carry the exact same predicted c2w so Quest 3 homography stays exact.
	srv.mu.RLock()
	snap := srv.pairMeta[10%256]
	srv.mu.RUnlock()
	if snap.c2w[0][12] != lC2W[12] || snap.c2w[1][12] != rC2W[12] {
		t.Fatalf("pairMeta c2w mismatch with PrepareStereoPair return")
	}

	// Teleport / sitting-to-standing jump (>0.35 m) must zero velocity immediately.
	srv.handlePose(srv.currentSessGen(), makePoseAtX(20, lastX+1.50))
	lTele, _, _, _ := srv.PrepareStereoPair(11)
	if diff := math.Abs(float64(lTele[12] - (-0.032 + lastX + 1.50))); diff > 1e-5 {
		t.Fatalf("teleport jump should not extrapolate, got diff=%.6f m", diff)
	}

	// Stale pose (>55 ms old) must fade prediction completely to zero.
	srv.mu.Lock()
	srv.captureLaw.SetTestState([3]float64{2.0, 0, 0}, time.Now().Add(-60*time.Millisecond))
	srv.mu.Unlock()
	lStale, _, _, _ := srv.PrepareStereoPair(12)
	if diff := math.Abs(float64(lStale[12] - (-0.032 + lastX + 1.50))); diff > 1e-5 {
		t.Fatalf("stale pose should not extrapolate, got diff=%.6f m", diff)
	}
}

func TestServerKeyframesFlushStaleDeltasAndPreventEpochChurn(t *testing.T) {
	var idrCalls int
	srv, err := NewServer(ServerConfig{
		HTTPAddr:     "127.0.0.1:0",
		WTAddr:       "127.0.0.1:0",
		OnIDRRequest: func() { idrCalls++ },
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	// Fill eye 0 channel with 4 stale deltas, then enqueue a keyframe.
	for i := uint64(1); i <= 4; i++ {
		srv.SendEyeFrame(encoder.EncodedFrame{Eye: 0, PairID: i, IsKey: false, CodecEpoch: 1, AU: []byte{1, 2}})
	}
	srv.SendEyeFrame(encoder.EncodedFrame{Eye: 0, PairID: 5, IsKey: true, CodecEpoch: 2, AU: []byte{9, 9}})

	if got := len(srv.sendCh[0]); got != 1 {
		t.Fatalf("sendCh[0] len = %d after keyframe flush, want 1", got)
	}
	f := <-srv.sendCh[0]
	if !f.IsKey || f.PairID != 5 || f.CodecEpoch != 2 {
		t.Fatalf("expected keyframe PairID=5 epoch=2 at front of queue, got %+v", f)
	}

	// Repeated IDR flag bursts within 600 ms must NOT re-bump CodecEpoch mid-flight.
	p1 := makePoseAtX(1, 0)
	p1.Flags = PoseFlagIDRRequest
	srv.handlePose(srv.currentSessGen(), p1) // first live pose triggers 1 IDR
	p2 := makePoseAtX(2, 0)
	p2.Flags = PoseFlagIDRRequest
	srv.handlePose(srv.currentSessGen(), p2) // immediate follow-up must be suppressed by 600 ms cooldown
	if idrCalls != 1 {
		t.Fatalf("idrCalls = %d, want 1 (cooldown must prevent mid-flight epoch churn)", idrCalls)
	}
	// Once 600 ms has elapsed, a genuine follow-up IDR request must be honored promptly
	// so back-to-back losses never stall the viewer for seconds.
	srv.mu.Lock()
	srv.lastIDRTime = time.Now().Add(-650 * time.Millisecond)
	srv.mu.Unlock()
	p3 := makePoseAtX(3, 0)
	p3.Flags = PoseFlagIDRRequest
	srv.handlePose(srv.currentSessGen(), p3)
	if idrCalls != 2 {
		t.Fatalf("idrCalls = %d after 650 ms, want 2", idrCalls)
	}

	// Dirty-eye P-frame discard (realLoss=false) must NOT bump lossGen while an IDR is in flight.
	srv.mu.Lock()
	srv.eyeNeedsIDR[0] = true
	srv.lastIDRTime = time.Now()
	gen0 := srv.lossGen[0]
	srv.mu.Unlock()
	srv.markEyeNeedsIDRMode(0, false)
	srv.mu.Lock()
	genAfter := srv.lossGen[0]
	srv.mu.Unlock()
	if genAfter != gen0 {
		t.Fatalf("dirty-eye P discard bumped lossGen %d -> %d; must stay unchanged during in-flight IDR", gen0, genAfter)
	}
}

func TestServerHandlePoseDropsNonFinitePose(t *testing.T) {
	srv, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	gen := srv.currentSessGen()
	if srv.trace == nil {
		t.Fatal("expected trace recorder enabled by default")
	}

	// Seed one clean pose so state is non-trivial, then snapshot everything
	// a dropped pose must not change.
	clean := makePoseAtX(1, 0)
	srv.handlePose(gen, clean)
	srv.mu.RLock()
	beforeLaw := srv.captureLaw
	beforePose := srv.latestPose
	beforeHasPose := srv.hasPose
	beforeFirst := srv.sessFirstPose
	srv.mu.RUnlock()
	beforeReceived := srv.posesReceived.Load()
	beforeTrace := srv.trace.Status().Samples
	if !beforeHasPose || beforePose != clean {
		t.Fatalf("seed pose not installed: hasPose=%v latest=%+v clean=%+v", beforeHasPose, beforePose, clean)
	}

	badVals := []struct {
		name string
		v    float32
	}{
		{"NaN", float32(math.NaN())},
		{"+Inf", float32(math.Inf(1))},
		{"-Inf", float32(math.Inf(-1))},
	}
	// Indexes span all four 16-float matrices: L c2w, L proj, R c2w, R proj.
	indexes := []int{0, 5, 8, 12, 16, 21, 24, 32, 37, 48, 53, 63}
	assertUnchanged := func(what string) {
		t.Helper()
		srv.mu.RLock()
		law, pose, hasPose, first := srv.captureLaw, srv.latestPose, srv.hasPose, srv.sessFirstPose
		srv.mu.RUnlock()
		if law != beforeLaw {
			t.Fatalf("%s mutated CaptureLaw", what)
		}
		if pose != beforePose || hasPose != beforeHasPose {
			t.Fatalf("%s mutated latestPose/hasPose: hasPose=%v latestSeq=%d", what, hasPose, pose.Seq)
		}
		if first != beforeFirst {
			t.Fatalf("%s mutated sessFirstPose", what)
		}
		if got := srv.posesReceived.Load(); got != beforeReceived {
			t.Fatalf("%s incremented posesReceived %d -> %d", what, beforeReceived, got)
		}
		if got := srv.trace.Status().Samples; got != beforeTrace {
			t.Fatalf("%s recorded a trace sample: %d -> %d", what, beforeTrace, got)
		}
	}

	for _, bad := range badVals {
		for _, idx := range indexes {
			p := makePoseAtX(999, 0.1)
			p.Mats[idx] = bad.v
			srv.handlePose(gen, p)
			assertUnchanged(fmt.Sprintf("%s at Mats index %d", bad.name, idx))
		}
	}
	// Non-finite SampleMs with clean matrices must also be dropped.
	for _, ms := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
		p := makePoseAtX(998, 0.1)
		p.SampleMs = ms
		srv.handlePose(gen, p)
		assertUnchanged("non-finite SampleMs")
	}

	// A bad pose as the very first pose must not install any pose state.
	srv2, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer (fresh): %v", err)
	}
	p2 := makePoseAtX(1, 0)
	p2.Mats[12] = float32(math.NaN())
	srv2.handlePose(srv2.currentSessGen(), p2)
	srv2.mu.RLock()
	has2, pose2, law2 := srv2.hasPose, srv2.latestPose, srv2.captureLaw
	srv2.mu.RUnlock()
	if has2 || pose2 != (PoseDatagram{}) || law2 != (CaptureLaw{}) {
		t.Fatalf("non-finite first pose installed state: hasPose=%v pose=%+v law=%+v", has2, pose2, law2)
	}
	if got := srv2.trace.Status().Samples; got != 0 {
		t.Fatalf("non-finite first pose recorded trace samples = %d, want 0", got)
	}

	// Recovery: clean poses after the bad ones are accepted and PrepareStereoPair
	// output (incl. overscan/pred-shift side state) is finite.
	for i := uint32(2); i <= 21; i++ {
		srv.handlePose(gen, makePoseAtX(i, float32(i)*0.011))
	}
	lC2W, lProj, rC2W, rProj := srv.PrepareStereoPair(42)
	for name, m := range map[string][16]float32{"lC2W": lC2W, "lProj": lProj, "rC2W": rC2W, "rProj": rProj} {
		for i, v := range m {
			if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
				t.Fatalf("recovery %s[%d] = %v, want finite", name, i, v)
			}
		}
	}
	srv.mu.RLock()
	os_, shift := srv.lastOverscan, srv.lastPredShift
	srv.mu.RUnlock()
	for _, v := range []float32{os_[0], os_[1], shift[0], shift[1], shift[2]} {
		if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
			t.Fatalf("recovery overscan/predShift non-finite: overscan=%v shift=%v", os_, shift)
		}
	}
}
