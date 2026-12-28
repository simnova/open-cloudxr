// phase8_mic_control_test.go -- Phase 8 (Wave 2): clinician host microphone
// mute latch + live 0..1 RMS meter exposed on /api/status and POST /api/mic,
// plus the Q72M drop-before-sink guarantee. Nothing here touches the 90 Hz
// stereo video path.
package transport

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func startPhase8Server(t *testing.T, cfg ServerConfig) *Server {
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

func phase8PostMic(t *testing.T, base, token, body string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, base+"/api/mic", strings.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("X-OpenCloudXR-Token", token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /api/mic: %v", err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func phase8GetStatus(t *testing.T, base, token string) string {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, base+"/api/status", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if token != "" {
		req.Header.Set("X-OpenCloudXR-Token", token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /api/status: %v", err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return string(b)
}

// TestPhase8MicAPIAuthMuteUnmuteAndStatus pins POST /api/mic auth (401 without
// the session token, 200 with it), the mute/unmute latch round-trip, and the
// audioMicMuted/audioMicRms fields in both StatusSnapshot and /api/status JSON.
func TestPhase8MicAPIAuthMuteUnmuteAndStatus(t *testing.T) {
	const secret = "phase8-mic-token-0123456789"
	srv := startPhase8Server(t, ServerConfig{Token: secret})
	base := "http://" + srv.HTTPAddr()

	// Without a token: rejected before the handler can flip the latch.
	if code, _ := phase8PostMic(t, base, "", `{"muted":true}`); code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated POST /api/mic = %d, want 401", code)
	}
	if srv.MicMuted() {
		t.Fatal("unauthenticated request flipped the mute latch")
	}

	// Mute with the session token.
	code, body := phase8PostMic(t, base, secret, `{"muted":true}`)
	if code != http.StatusOK {
		t.Fatalf("POST /api/mic mute = %d (%s), want 200", code, body)
	}
	var ack struct {
		OK    bool `json:"ok"`
		Muted bool `json:"muted"`
	}
	if err := json.Unmarshal([]byte(body), &ack); err != nil {
		t.Fatalf("mute response %q: %v", body, err)
	}
	if !ack.OK || !ack.Muted {
		t.Fatalf("mute response = %+v, want ok+muted", ack)
	}
	if !srv.MicMuted() {
		t.Fatal("MicMuted() = false after mute")
	}
	st := srv.Status()
	if !st.AudioMicMuted || st.AudioMicRMS != 0 {
		t.Fatalf("Status after mute = muted:%v rms:%v, want true/0", st.AudioMicMuted, st.AudioMicRMS)
	}
	if status := phase8GetStatus(t, base, secret); !strings.Contains(status, `"audioMicMuted":true`) {
		t.Fatalf("/api/status missing audioMicMuted:true: %s", status)
	}

	// While muted a stale non-zero RMS publish must not override the muted
	// zero (callback may race mute). RMS round-trip is verified after unmute.
	srv.SetMicRMS(0.5)
	if got := srv.MicRMS(); got != 0 {
		t.Fatalf("MicRMS() while muted = %v, want 0", got)
	}

	// Unmute with the session token.
	if code, body := phase8PostMic(t, base, secret, `{"muted":false}`); code != http.StatusOK {
		t.Fatalf("POST /api/mic unmute = %d (%s), want 200", code, body)
	}
	if srv.MicMuted() {
		t.Fatal("MicMuted() = true after unmute")
	}
	if srv.Status().AudioMicMuted {
		t.Fatal("Status().AudioMicMuted = true after unmute")
	}

	// RMS round-trips through the atomic word and the status snapshot.
	srv.SetMicRMS(0.5)
	if got := srv.MicRMS(); got != 0.5 {
		t.Fatalf("MicRMS() = %v, want 0.5", got)
	}
	if got := srv.Status().AudioMicRMS; got != 0.5 {
		t.Fatalf("Status().AudioMicRMS = %v, want 0.5", got)
	}
	if status := phase8GetStatus(t, base, secret); !strings.Contains(status, `"audioMicRms":0.5`) {
		t.Fatalf("/api/status missing audioMicRms:0.5: %s", status)
	}

	// The published level is always a normalized 0..1 value.
	for _, tc := range []struct{ in, want float32 }{
		{1.5, 1}, {-0.2, 0}, {float32(math.NaN()), 0},
	} {
		srv.SetMicRMS(tc.in)
		if got := srv.MicRMS(); got != tc.want {
			t.Fatalf("SetMicRMS(%v) -> %v, want %v", tc.in, got, tc.want)
		}
	}
}

// TestPhase8MutedDropsMicAudioBeforeSinkWrite feeds a live Q72M datagram
// through the real receive path: unmuted it reaches the host callback (the
// stand-in for --mic-out / bridge / spatial), muted it is dropped before that
// callback and the meter is forced to zero.
func TestPhase8MutedDropsMicAudioBeforeSinkWrite(t *testing.T) {
	var calls atomic.Int32
	var sinkBytes atomic.Int64
	srv, err := NewServer(ServerConfig{
		HTTPAddr: "127.0.0.1:0",
		WTAddr:   "127.0.0.1:0",
		OnMicAudio: func(_ AudioHeader, payload []byte) {
			calls.Add(1)
			sinkBytes.Add(int64(len(payload)))
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srv.mu.Lock()
	srv.sessGen = 3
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

	// Unmuted: the live packet reaches the host sink exactly once.
	srv.onDatagram(nil, 3, buf[:n])
	if calls.Load() != 1 || sinkBytes.Load() == 0 {
		t.Fatalf("unmuted Q72M: calls=%d sinkBytes=%d, want 1/>0", calls.Load(), sinkBytes.Load())
	}

	// Muted: the same packet is still counted on the wire but never reaches
	// the sink, and the stale meter level is cleared.
	srv.SetMicMuted(true)
	srv.SetMicRMS(0.8)
	wantBytes := sinkBytes.Load()
	srv.onDatagram(nil, 3, buf[:n])
	if calls.Load() != 1 {
		t.Fatalf("muted Q72M invoked the sink callback %d times, want 1 total", calls.Load())
	}
	if got := sinkBytes.Load(); got != wantBytes {
		t.Fatalf("muted Q72M wrote %d sink bytes, want %d", got, wantBytes)
	}
	if got := srv.MicRMS(); got != 0 {
		t.Fatalf("MicRMS() after muted packet = %v, want 0", got)
	}
	if got := srv.audioMicPackets.Load(); got != 2 {
		t.Fatalf("audioMicPackets = %d, want 2 (muted packets still counted)", got)
	}

	// Unmute resumes delivery.
	srv.SetMicMuted(false)
	srv.onDatagram(nil, 3, buf[:n])
	if calls.Load() != 2 {
		t.Fatalf("unmuted again: calls=%d, want 2", calls.Load())
	}
}

// TestPhase8PCM16RMS pins the allocation-free normalized RMS used for the
// dashboard meter.
func TestPhase8PCM16RMS(t *testing.T) {
	if got := PCM16RMS(nil); got != 0 {
		t.Fatalf("PCM16RMS(nil) = %v, want 0", got)
	}
	if got := PCM16RMS([]int16{0, 0, 0, 0}); got != 0 {
		t.Fatalf("PCM16RMS(silence) = %v, want 0", got)
	}
	if got := PCM16RMS([]int16{16384, 16384, 16384, 16384}); math.Abs(float64(got)-0.5) > 1e-6 {
		t.Fatalf("PCM16RMS(half scale) = %v, want 0.5", got)
	}
	if got := PCM16RMS([]int16{32767, -32768, 32767, -32768}); got < 0.99 || got > 1 {
		t.Fatalf("PCM16RMS(full scale) = %v, want ~1", got)
	}
}

// TestPhase8MuteRaceDuringCallbackDoesNotLeakToMicStream reproduces the
// clinician-mute race: the Q72M receive path snapshots muted=false, the
// OnMicAudio callback observes mute and drops (as cmd_serve.go does), but the
// /api/mic/stream fan-out must NOT publish live PCM with the stale unmuted
// snapshot. Deterministic: the callback flips mute during the window between
// the snapshot and the fan-out publish.
func TestPhase8MuteRaceDuringCallbackDoesNotLeakToMicStream(t *testing.T) {
	var sinkCalls atomic.Int32
	var srv *Server
	var err error
	srv, err = NewServer(ServerConfig{
		HTTPAddr: "127.0.0.1:0",
		WTAddr:   "127.0.0.1:0",
		OnMicAudio: func(_ AudioHeader, _ []byte) {
			// Simulate cmd_serve.go: mute turned on between the receive-path
			// snapshot and this callback. The real callback drops the local
			// sink and zeros RMS when it observes mute.
			srv.SetMicMuted(true)
			srv.SetMicRMS(0)
			sinkCalls.Add(1)
		},
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srv.mu.Lock()
	srv.sessGen = 7
	srv.mu.Unlock()

	sub, err := srv.micStreamHub.Subscribe(48000)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	defer srv.micStreamHub.Unsubscribe(sub)

	// A loud PCM16 frame so silence is unambiguous.
	pcm := make([]int16, 240)
	for i := range pcm {
		pcm[i] = 12000
	}
	payload := make([]byte, 240*2)
	for i, v := range pcm {
		binary.LittleEndian.PutUint16(payload[i*2:], uint16(v))
	}
	var buf [1200]byte
	n, err := EncodeQ72M(&buf, AudioHeader{Seq: 1, Codec: AudioCodecPCM16, SamplesPerCh: 240}, payload)
	if err != nil {
		t.Fatalf("EncodeQ72M: %v", err)
	}

	// Frame arrives with muted=false at snapshot time; the callback flips
	// mute before publishQ72MToMicStream runs.
	srv.onDatagram(nil, 7, buf[:n])

	if sinkCalls.Load() != 1 {
		t.Fatalf("OnMicAudio calls = %d, want 1", sinkCalls.Load())
	}
	if got := srv.MicRMS(); got != 0 {
		t.Fatalf("MicRMS() after mute-race callback = %v, want 0", got)
	}

	select {
	case chunk := <-sub.Chan():
		got := make([]int16, len(chunk)/2)
		for i := range got {
			got[i] = int16(binary.LittleEndian.Uint16(chunk[i*2:]))
		}
		for i, v := range got {
			if v != 0 {
				t.Fatalf("mic stream leaked live PCM at sample %d: got %d, want 0 (mute-race must publish silence)", i, v)
			}
		}
		if len(got) != len(pcm) {
			t.Fatalf("silence chunk samples = %d, want %d", len(got), len(pcm))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timeout waiting for mic stream chunk")
	}
}

// TestPhase8SetMicRMSIgnoredWhileMuted ensures a stale/non-zero RMS publish
// cannot overwrite the clinician-muted zero level (the callback may compute
// RMS before observing mute, then store it after mute zeroed the meter).
func TestPhase8SetMicRMSIgnoredWhileMuted(t *testing.T) {
	srv := startPhase8Server(t, ServerConfig{})
	srv.SetMicMuted(true)
	srv.SetMicRMS(0)
	// Simulate a racing callback publishing a non-zero level after mute.
	srv.SetMicRMS(0.8)
	if got := srv.MicRMS(); got != 0 {
		t.Fatalf("MicRMS() = %v while muted, want 0", got)
	}
	// Negative/NaN still clamp to 0 while muted.
	srv.SetMicRMS(float32(math.NaN()))
	if got := srv.MicRMS(); got != 0 {
		t.Fatalf("MicRMS() = %v after NaN while muted, want 0", got)
	}
	// After unmute, normal RMS publishes work again.
	srv.SetMicMuted(false)
	srv.SetMicRMS(0.5)
	if got := srv.MicRMS(); got != 0.5 {
		t.Fatalf("MicRMS() after unmute = %v, want 0.5", got)
	}
}
