// track2_mic_stream_test.go -- Track 2: GET /api/mic/stream auth-gated
// real-time Quest 3 microphone PCM stream (hub fan-out, 48k->16k FIR
// downsampling, clinician-mute silence, slow-consumer drops, races).
// Deterministic PCM is fed via Server.PublishMicPCM / Q72M datagrams, so
// no live headset is needed. Nothing here touches the 90 Hz video path.
package transport

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	ocxTrack2MicToken        = "track2-mic-session-token-0123456789abcdef"
	ocxTrack2MicMetricsToken = "track2-mic-metrics-token-fedcba9876543210"
)

type ocxTrack2MicStream struct {
	resp   *http.Response
	cancel context.CancelFunc
}

func (s *ocxTrack2MicStream) closeStream() {
	if s.cancel != nil {
		s.cancel()
	}
	if s.resp != nil && s.resp.Body != nil {
		_ = s.resp.Body.Close()
	}
}

// readExact reads exactly n PCM bytes with a deadline so a wedged stream
// fails the test instead of hanging it.
func (s *ocxTrack2MicStream) readExact(t *testing.T, n int) []byte {
	t.Helper()
	type result struct {
		buf []byte
		err error
	}
	done := make(chan result, 1)
	go func() {
		buf := make([]byte, n)
		_, err := io.ReadFull(s.resp.Body, buf)
		done <- result{buf: buf, err: err}
	}()
	select {
	case r := <-done:
		if r.err != nil {
			t.Fatalf("stream read %d bytes: %v", n, r.err)
		}
		return r.buf
	case <-time.After(5 * time.Second):
		s.cancel()
		t.Fatalf("timed out reading %d stream bytes", n)
		return nil
	}
}

func ocxTrack2MicOpen(t *testing.T, base, query string, hdrs http.Header) *ocxTrack2MicStream {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/mic/stream"+query, nil)
	if err != nil {
		cancel()
		t.Fatalf("NewRequest: %v", err)
	}
	for k, vs := range hdrs {
		for _, v := range vs {
			req.Header.Set(k, v)
		}
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		cancel()
		t.Fatalf("GET /api/mic/stream: %v", err)
	}
	s := &ocxTrack2MicStream{resp: resp, cancel: cancel}
	t.Cleanup(s.closeStream)
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		s.closeStream()
		t.Fatalf("GET /api/mic/stream%s = %d (%q), want 200", query, resp.StatusCode, b)
	}
	return s
}

func ocxTrack2MicBearer(token string) http.Header {
	h := http.Header{}
	h.Set("Authorization", "Bearer "+token)
	return h
}

func ocxTrack2MicWaitSubscribers(t *testing.T, srv *Server, want int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		if got := srv.MicStreamSubscribers(); got == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("mic subscribers = %d, want %d", srv.MicStreamSubscribers(), want)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func ocxTrack2MicDecode(t *testing.T, b []byte) []int16 {
	t.Helper()
	if len(b)%2 != 0 {
		t.Fatalf("PCM16LE chunk has odd byte length %d", len(b))
	}
	out := make([]int16, len(b)/2)
	for i := range out {
		out[i] = int16(binary.LittleEndian.Uint16(b[i*2:]))
	}
	return out
}

func ocxTrack2MicEncode(samples []int16) []byte {
	out := make([]byte, len(samples)*2)
	for i, s := range samples {
		binary.LittleEndian.PutUint16(out[i*2:], uint16(s))
	}
	return out
}

func ocxTrack2MicRequireSamples(t *testing.T, got, want []int16, what string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s: got %d samples %v, want %d %v", what, len(got), got, len(want), want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("%s: sample[%d] = %d, want %d (got %v, want %v)", what, i, got[i], want[i], got, want)
		}
	}
}

// ocxTrack2MicDoNoStream performs a request that must terminate (any
// non-streaming status) and returns status, body, and headers.
func ocxTrack2MicDoNoStream(t *testing.T, method, url string, hdrs http.Header) (int, []byte, http.Header) {
	t.Helper()
	req, err := http.NewRequest(method, url, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	for k, vs := range hdrs {
		for _, v := range vs {
			req.Header.Set(k, v)
		}
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, b, resp.Header
}

func ocxTrack2MicPostMute(t *testing.T, base, token string, muted bool) {
	t.Helper()
	body := fmt.Sprintf(`{"muted":%t}`, muted)
	req, err := http.NewRequest(http.MethodPost, base+"/api/mic", strings.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /api/mic: %v", err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/mic muted=%v = %d (%s), want 200", muted, resp.StatusCode, b)
	}
}

// Test (a): unauthenticated / metrics-token requests get a bare 401 with an
// EMPTY body before any PCM byte; bad rates are 400; non-GET is 405; a
// foreign Origin is 403; a full subscriber registry is 503.
func TestOpenCloudXRTrack2MicStreamAuthRatesAndLimits(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{
		Token:        ocxTrack2MicToken,
		MetricsToken: ocxTrack2MicMetricsToken,
	})
	base := "http://" + srv.HTTPAddr()
	streamURL := base + "/api/mic/stream"

	metricsX := http.Header{}
	metricsX.Set("X-OpenCloudXR-Token", ocxTrack2MicMetricsToken)
	for _, tc := range []struct {
		name string
		hdrs http.Header
	}{
		{"no credentials", nil},
		{"metrics token (Bearer)", ocxTrack2MicBearer(ocxTrack2MicMetricsToken)},
		{"metrics token (X-OpenCloudXR-Token)", metricsX},
		{"bad bearer token", ocxTrack2MicBearer("not-the-session-token")},
	} {
		code, body, _ := ocxTrack2MicDoNoStream(t, http.MethodGet, streamURL, tc.hdrs)
		if code != http.StatusUnauthorized {
			t.Fatalf("%s: GET /api/mic/stream = %d, want 401", tc.name, code)
		}
		if len(body) != 0 {
			t.Fatalf("%s: 401 body = %q (%d bytes), want EMPTY", tc.name, body, len(body))
		}
	}

	// Only GET is allowed (with valid auth, so the 405 is not masked by 401).
	if code, _, _ := ocxTrack2MicDoNoStream(t, http.MethodPost, streamURL, ocxTrack2MicBearer(ocxTrack2MicToken)); code != http.StatusMethodNotAllowed {
		t.Fatalf("authenticated POST /api/mic/stream = %d, want 405", code)
	}

	// Only 16000 / 48000 rates are allowed.
	for _, q := range []string{"?rate=22050", "?rate=44100", "?rate=abc"} {
		if code, _, _ := ocxTrack2MicDoNoStream(t, http.MethodGet, streamURL+q, ocxTrack2MicBearer(ocxTrack2MicToken)); code != http.StatusBadRequest {
			t.Fatalf("GET /api/mic/stream%s = %d, want 400", q, code)
		}
	}

	// A foreign Origin is rejected (403) even with a valid token; the
	// viewer's own origin (loopback host + viewer port) is accepted and
	// authenticates here via X-OpenCloudXR-Token.
	evil := ocxTrack2MicBearer(ocxTrack2MicToken)
	evil.Set("Origin", "https://evil.example")
	if code, _, _ := ocxTrack2MicDoNoStream(t, http.MethodGet, streamURL, evil); code != http.StatusForbidden {
		t.Fatalf("foreign-origin GET /api/mic/stream = %d, want 403", code)
	}
	goodOrigin := http.Header{}
	goodOrigin.Set("X-OpenCloudXR-Token", ocxTrack2MicToken)
	goodOrigin.Set("Origin", "http://"+srv.HTTPAddr())
	stream := ocxTrack2MicOpen(t, base, "", goodOrigin)
	if ct := stream.resp.Header.Get("Content-Type"); ct != "audio/L16; rate=48000; channels=1" {
		t.Fatalf("Content-Type = %q, want audio/L16 48000 default", ct)
	}
	stream.closeStream()
	ocxTrack2MicWaitSubscribers(t, srv, 0)

	// Registry bound: 16 direct subscribers fill the hub; the 17th (direct
	// or HTTP) is refused with 503 before any headers/PCM.
	var filled []*micSubscriber
	for i := 0; i < maxMicStreamSubscribers; i++ {
		sub, err := srv.micStreamHub.Subscribe(48000)
		if err != nil {
			t.Fatalf("Subscribe %d: %v", i, err)
		}
		filled = append(filled, sub)
	}
	if _, err := srv.micStreamHub.Subscribe(48000); !errors.Is(err, errMicStreamFull) {
		t.Fatalf("17th Subscribe err = %v, want errMicStreamFull", err)
	}
	if code, _, _ := ocxTrack2MicDoNoStream(t, http.MethodGet, streamURL, ocxTrack2MicBearer(ocxTrack2MicToken)); code != http.StatusServiceUnavailable {
		t.Fatalf("GET /api/mic/stream with full hub = %d, want 503", code)
	}
	for _, sub := range filled {
		srv.micStreamHub.Unsubscribe(sub)
	}
	ocxTrack2MicWaitSubscribers(t, srv, 0)
}

// Test (b): authenticated streams at 48000 and 16000 carry the exact
// Content-Type, even-length PCM16LE chunks, sample-accurate bytes, and
// 3:1 FIR downsampling (incl. leftover carry across chunks). The
// ocx_session cookie carrier authenticates too.
func TestOpenCloudXRTrack2MicStreamPCMAndDownsampling(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: ocxTrack2MicToken})
	base := "http://" + srv.HTTPAddr()

	// --- 48 kHz default ---
	s48 := ocxTrack2MicOpen(t, base, "", ocxTrack2MicBearer(ocxTrack2MicToken))
	h := s48.resp.Header
	if got := h.Get("Content-Type"); got != "audio/L16; rate=48000; channels=1" {
		t.Fatalf("48k Content-Type = %q", got)
	}
	if got := h.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	if got := h.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
	}
	ocxTrack2MicWaitSubscribers(t, srv, 1)
	in48 := []int16{0, 1000, -1000, 32767, -32768, 12345, -12345}
	srv.PublishMicPCM(in48)
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, s48.readExact(t, len(in48)*2)), in48, "48k frame")
	in48b := []int16{42, -42}
	srv.PublishMicPCM(in48b)
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, s48.readExact(t, len(in48b)*2)), in48b, "48k frame 2")
	s48.closeStream()
	ocxTrack2MicWaitSubscribers(t, srv, 0)

	// --- 16 kHz via ?rate=16000: FIR decimation (mic_resample.go) ---
	s16 := ocxTrack2MicOpen(t, base, "?rate=16000", ocxTrack2MicBearer(ocxTrack2MicToken))
	if got := s16.resp.Header.Get("Content-Type"); got != "audio/L16; rate=16000; channels=1" {
		t.Fatalf("16k Content-Type = %q", got)
	}
	ocxTrack2MicWaitSubscribers(t, srv, 1)
	// From a fresh subscriber the FIR history starts at zero, so these
	// exact outputs are its startup transient for this input sequence
	// (3-sample groups no longer map to per-group averages).
	inGroups := []int16{
		3000, 3000, 3000,
		-3000, -3000, -3000,
		0, 3, 6,
		1, 2, 2,
		-1, -2, -2,
		32767, 32767, 32767,
		-32768, -32768, -32768,
	}
	want16 := []int16{-1, 2, -4, 7, -10, 7, 2}
	srv.PublishMicPCM(inGroups)
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, s16.readExact(t, len(want16)*2)), want16, "16k FIR")

	// Leftover carry across chunks: [100,200] emits nothing yet; the
	// next samples make the following two outputs due, with values from
	// the continuing FIR history.
	srv.PublishMicPCM([]int16{100, 200})
	srv.PublishMicPCM([]int16{300, 600, 900, 1200})
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, s16.readExact(t, 4)), []int16{-6, -3}, "16k carry")
	s16.closeStream()
	ocxTrack2MicWaitSubscribers(t, srv, 0)

	// --- ocx_session cookie carrier (minted via /api/auth/unlock) ---
	unlockReq, err := http.NewRequest(http.MethodPost, base+"/api/auth/unlock",
		strings.NewReader(fmt.Sprintf(`{"token":%q}`, ocxTrack2MicToken)))
	if err != nil {
		t.Fatalf("unlock NewRequest: %v", err)
	}
	unlockReq.Header.Set("Content-Type", "application/json")
	unlockResp, err := http.DefaultClient.Do(unlockReq)
	if err != nil {
		t.Fatalf("POST /api/auth/unlock: %v", err)
	}
	_ = unlockResp.Body.Close()
	if unlockResp.StatusCode != http.StatusOK {
		t.Fatalf("unlock = %d, want 200", unlockResp.StatusCode)
	}
	var cookie *http.Cookie
	for _, c := range unlockResp.Cookies() {
		if c.Name == sessionCookieName {
			cookie = c
		}
	}
	if cookie == nil || cookie.Value == "" {
		t.Fatalf("unlock set no %s cookie", sessionCookieName)
	}
	cookieHdr := http.Header{}
	cookieHdr.Set("Cookie", sessionCookieName+"="+cookie.Value)
	sCookie := ocxTrack2MicOpen(t, base, "?rate=48000", cookieHdr)
	ocxTrack2MicWaitSubscribers(t, srv, 1)
	srv.PublishMicPCM([]int16{777, -777})
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, sCookie.readExact(t, 4)), []int16{777, -777}, "cookie-auth stream")
	sCookie.closeStream()
	ocxTrack2MicWaitSubscribers(t, srv, 0)
}

// Test (c): clinician mute via POST /api/mic makes the stream emit
// all-zero silence within one chunk (socket stays open, live samples never
// leak -- including downsample leftover-carry), unmute restores live PCM
// within one chunk, and muted Q72M still never reaches OnMicAudio while
// still publishing sized silence to stream readers.
func TestOpenCloudXRTrack2MicStreamMuteSilenceAndQ72M(t *testing.T) {
	var sinkCalls atomic.Int32
	srv := startPhase6Server(t, ServerConfig{
		Token: ocxTrack2MicToken,
		OnMicAudio: func(_ AudioHeader, _ []byte) {
			sinkCalls.Add(1)
		},
	})
	base := "http://" + srv.HTTPAddr()

	stream := ocxTrack2MicOpen(t, base, "", ocxTrack2MicBearer(ocxTrack2MicToken))
	ocxTrack2MicWaitSubscribers(t, srv, 1)

	live := []int16{2000, -2000, 3000, -3000, 4000, -4000}
	srv.PublishMicPCM(live)
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, len(live)*2)), live, "pre-mute live")

	// Mute: the same live input now reads back as pure silence, twice --
	// the socket demonstrably stays open and silent.
	ocxTrack2MicPostMute(t, base, ocxTrack2MicToken, true)
	if !srv.MicMuted() {
		t.Fatal("MicMuted() = false after POST mute")
	}
	zeros := make([]int16, len(live))
	srv.PublishMicPCM(live)
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, len(live)*2)), zeros, "muted silence 1")
	srv.PublishMicPCM(live)
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, len(live)*2)), zeros, "muted silence 2")

	// Unmute: live PCM resumes on the very next chunk.
	ocxTrack2MicPostMute(t, base, ocxTrack2MicToken, false)
	srv.PublishMicPCM(live)
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, len(live)*2)), live, "post-unmute live")

	// Q72M PCM16 ingress: unmuted reaches both sink and stream; muted
	// reaches only the stream (as silence), never the sink.
	srv.mu.Lock()
	srv.sessGen = 42
	srv.mu.Unlock()
	pcm := make([]int16, 240)
	for i := range pcm {
		pcm[i] = 7777
	}
	var buf [1200]byte
	n, err := EncodeQ72M(&buf, AudioHeader{Seq: 1, Codec: AudioCodecPCM16, SamplesPerCh: 240}, ocxTrack2MicEncode(pcm))
	if err != nil {
		t.Fatalf("EncodeQ72M PCM16: %v", err)
	}
	srv.onDatagram(nil, 42, buf[:n])
	if got := sinkCalls.Load(); got != 1 {
		t.Fatalf("unmuted Q72M sink calls = %d, want 1", got)
	}
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, len(pcm)*2)), pcm, "Q72M PCM16 -> stream")

	ocxTrack2MicPostMute(t, base, ocxTrack2MicToken, true)
	srv.onDatagram(nil, 42, buf[:n])
	if got := sinkCalls.Load(); got != 1 {
		t.Fatalf("muted Q72M invoked sink (calls=%d), want still 1", got)
	}
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, len(pcm)*2)), make([]int16, len(pcm)), "muted Q72M -> silence")

	// Q72M mu-law ingress decodes through the shared tables; muted mu-law
	// likewise silences the stream without touching the sink.
	ocxTrack2MicPostMute(t, base, ocxTrack2MicToken, false)
	muPayload := make([]byte, 240)
	for i := range muPayload {
		muPayload[i] = 0x2A
	}
	muWant := make([]int16, 240)
	for i := range muWant {
		muWant[i] = MuLawToLinear(0x2A)
	}
	mn, err := EncodeQ72M(&buf, AudioHeader{Seq: 2, Codec: AudioCodecMuLaw, SamplesPerCh: 240}, muPayload)
	if err != nil {
		t.Fatalf("EncodeQ72M mu-law: %v", err)
	}
	srv.onDatagram(nil, 42, buf[:mn])
	if got := sinkCalls.Load(); got != 2 {
		t.Fatalf("unmuted mu-law Q72M sink calls = %d, want 2", got)
	}
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, len(muWant)*2)), muWant, "Q72M mu-law -> stream")
	ocxTrack2MicPostMute(t, base, ocxTrack2MicToken, true)
	srv.onDatagram(nil, 42, buf[:mn])
	if got := sinkCalls.Load(); got != 2 {
		t.Fatalf("muted mu-law Q72M invoked sink (calls=%d), want still 2", got)
	}
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, stream.readExact(t, len(muWant)*2)), make([]int16, len(muWant)), "muted mu-law -> silence")
	ocxTrack2MicPostMute(t, base, ocxTrack2MicToken, false)
	stream.closeStream()
	ocxTrack2MicWaitSubscribers(t, srv, 0)

	// 16 kHz muted carry must never leak pre-mute live tail samples: a
	// 2-sample live leftover followed by a muted frame still yields pure
	// silence (only the sample count advances the timeline).
	s16 := ocxTrack2MicOpen(t, base, "?rate=16000", ocxTrack2MicBearer(ocxTrack2MicToken))
	ocxTrack2MicWaitSubscribers(t, srv, 1)
	srv.PublishMicPCM([]int16{9000, 9000}) // leftover carry only, nothing emitted
	ocxTrack2MicPostMute(t, base, ocxTrack2MicToken, true)
	srv.PublishMicPCM([]int16{1111, 2222, 3333, 4444, 5555, 6666})
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, s16.readExact(t, 4)), []int16{0, 0}, "muted 16k carry silence")
	ocxTrack2MicPostMute(t, base, ocxTrack2MicToken, false)
	// Timeline/count unchanged: 2 muted carry samples + first live sample
	// make an output due. The mute cleared the FIR history, so the value
	// is only the first (edge) tap's contribution of the 3000 sample
	// (~1) -- any pre-mute 9000 tail leaking through would be far larger.
	srv.PublishMicPCM([]int16{3000, 3000, 3000})
	ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, s16.readExact(t, 2)), []int16{1}, "post-mute 16k phase")
	// Live PCM fully resumes once the cleared history refills: a sustained
	// 3000 settles back to exactly 3000 at DC (unity DC gain).
	settle := make([]int16, 240)
	for i := range settle {
		settle[i] = 3000
	}
	srv.PublishMicPCM(settle)
	settled := ocxTrack2MicDecode(t, s16.readExact(t, 160))
	if len(settled) == 0 || settled[len(settled)-1] != 3000 {
		t.Fatalf("post-mute settled 16k = %v, want last sample 3000", settled)
	}
	s16.closeStream()
	ocxTrack2MicWaitSubscribers(t, srv, 0)
}

// Test (d): a stalled subscriber drops chunks (bounded channel, bounded
// memory) without ever blocking Publish or starving a fast reader;
// unsubscribe/disconnect decrements the registry back to zero; hub Close
// wakes subscribers and refuses new ones.
func TestOpenCloudXRTrack2MicStreamSlowConsumer(t *testing.T) {
	srv, err := NewServer(ServerConfig{
		HTTPAddr: "127.0.0.1:0",
		WTAddr:   "127.0.0.1:0",
		Token:    ocxTrack2MicToken,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	hub := srv.micStreamHub
	if hub == nil {
		t.Fatal("micStreamHub is nil")
	}
	slow, err := hub.Subscribe(48000)
	if err != nil {
		t.Fatalf("Subscribe slow: %v", err)
	}
	fast, err := hub.Subscribe(48000)
	if err != nil {
		t.Fatalf("Subscribe fast: %v", err)
	}
	defer hub.Unsubscribe(slow)
	defer hub.Unsubscribe(fast)

	const publishes = 200
	start := time.Now()
	for i := 0; i < publishes; i++ {
		frame := []int16{int16(i), int16(-i), 1000}
		hub.Publish(frame, false) // synchronous: returns even though slow is stalled
		select {
		case chunk := <-fast.ch:
			ocxTrack2MicRequireSamples(t, ocxTrack2MicDecode(t, chunk), frame, fmt.Sprintf("fast chunk %d", i))
		default:
			t.Fatalf("fast subscriber missed chunk %d (Publish dropped for a healthy reader?)", i)
		}
		if len(slow.ch) > micStreamSubscriberChanCap {
			t.Fatalf("slow channel grew to %d, cap %d (unbounded memory!)", len(slow.ch), micStreamSubscriberChanCap)
		}
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("%d publishes with a stalled consumer took %v; Publish must never block", publishes, elapsed)
	}
	if len(slow.ch) != micStreamSubscriberChanCap {
		t.Fatalf("stalled channel holds %d chunks, want exactly cap %d", len(slow.ch), micStreamSubscriberChanCap)
	}
	if hub.DroppedChunks() == 0 {
		t.Fatal("expected dropped-chunk counter > 0 for the stalled consumer")
	}
	if fast.Rate() != 48000 || len(fast.Chan()) != 0 {
		t.Fatalf("fast subscriber = rate %d buffered %d, want 48000/0 (drained per publish)", fast.Rate(), len(fast.Chan()))
	}
	if got := hub.SubscriberCount(); got != 2 {
		t.Fatalf("SubscriberCount = %d, want 2", got)
	}

	// Disconnect semantics at the hub level: unsubscribe decrements the
	// registry and closes the channel after its buffered chunks drain.
	hub.Unsubscribe(slow)
	if got := hub.SubscriberCount(); got != 1 {
		t.Fatalf("after slow unsubscribe count = %d, want 1", got)
	}
	drained := 0
	for range slow.ch {
		drained++
	}
	if drained != micStreamSubscriberChanCap {
		t.Fatalf("drained %d buffered chunks from closed slow channel, want %d", drained, micStreamSubscriberChanCap)
	}
	hub.Unsubscribe(fast)
	if got := hub.SubscriberCount(); got != 0 {
		t.Fatalf("after fast unsubscribe count = %d, want 0", got)
	}
	// Zero-subscriber fast path (also via the exported feeder): no-op,
	// and provably allocation-free.
	zeroFrame := []int16{1, 2, 3}
	hub.Publish(zeroFrame, false)
	srv.PublishMicPCM(zeroFrame)
	if allocs := testing.AllocsPerRun(100, func() { srv.PublishMicPCM(zeroFrame) }); allocs != 0 {
		t.Fatalf("PublishMicPCM with zero subscribers allocated %v times/run, want 0", allocs)
	}

	// Close: wakes the remaining subscriber, empties the registry, and
	// refuses new subscriptions; Publish stays a safe no-op afterwards.
	lonely, err := hub.Subscribe(16000)
	if err != nil {
		t.Fatalf("Subscribe lonely: %v", err)
	}
	hub.Close()
	if got := hub.SubscriberCount(); got != 0 {
		t.Fatalf("after Close count = %d, want 0", got)
	}
	if _, ok := <-lonely.ch; ok {
		t.Fatal("lonely subscriber channel not closed by hub Close")
	}
	if _, err := hub.Subscribe(48000); !errors.Is(err, errMicStreamClosed) {
		t.Fatalf("Subscribe after Close err = %v, want errMicStreamClosed", err)
	}
	hub.Publish([]int16{9, 9, 9}, false)
	hub.Unsubscribe(lonely) // idempotent no-op after Close
}

// Test (e): concurrency under -race -- rapid POST /api/mic mute toggles
// against N concurrent HTTP readers (mixed rates), concurrent
// PublishMicPCM publishers, and subscribe/unsubscribe churn. Readers keep
// receiving (muted silence or live PCM); a final post-unmute marker must
// reach every reader; disconnect drops the subscriber count to zero.
func TestOpenCloudXRTrack2MicStreamConcurrentMutePublishRace(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{Token: ocxTrack2MicToken})
	base := "http://" + srv.HTTPAddr()

	type readerState struct {
		stream *ocxTrack2MicStream
		rate   int
		mu     sync.Mutex
		buf    []byte
		done   chan struct{}
	}
	const nReaders = 6
	readers := make([]*readerState, 0, nReaders)
	for i := 0; i < nReaders; i++ {
		rate := micStreamRate48k
		if i%2 == 1 {
			rate = micStreamRate16k
		}
		rd := &readerState{
			stream: ocxTrack2MicOpen(t, base, fmt.Sprintf("?rate=%d", rate), ocxTrack2MicBearer(ocxTrack2MicToken)),
			rate:   rate,
			done:   make(chan struct{}),
		}
		readers = append(readers, rd)
		go func(rd *readerState) {
			defer close(rd.done)
			tmp := make([]byte, 256)
			for {
				n, err := rd.stream.resp.Body.Read(tmp)
				if n > 0 {
					rd.mu.Lock()
					rd.buf = append(rd.buf, tmp[:n]...)
					rd.mu.Unlock()
				}
				if err != nil {
					return
				}
			}
		}(rd)
	}
	stopReaders := func() {
		for _, rd := range readers {
			rd.stream.cancel()
		}
		deadline := time.Now().Add(3 * time.Second)
		for _, rd := range readers {
			remain := time.Until(deadline)
			if remain <= 0 {
				break
			}
			select {
			case <-rd.done:
			case <-time.After(remain):
			}
		}
		for _, rd := range readers {
			rd.stream.closeStream()
		}
	}
	defer stopReaders()
	ocxTrack2MicWaitSubscribers(t, srv, nReaders)

	var pubWG sync.WaitGroup
	for p := 0; p < 4; p++ {
		pubWG.Add(1)
		go func(p int) {
			defer pubWG.Done()
			for i := 0; i < 75; i++ {
				frame := make([]int16, 240)
				v := int16(500 + p*137 + i)
				for j := range frame {
					frame[j] = v
				}
				srv.PublishMicPCM(frame)
				if i%20 == 0 {
					runtime.Gosched()
				}
			}
		}(p)
	}

	var churnWG sync.WaitGroup
	for c := 0; c < 2; c++ {
		churnWG.Add(1)
		go func(c int) {
			defer churnWG.Done()
			for i := 0; i < 40; i++ {
				rate := micStreamRate48k
				if (i+c)%2 == 1 {
					rate = micStreamRate16k
				}
				sub, err := srv.micStreamHub.Subscribe(rate)
				if err != nil {
					continue
				}
				select {
				case <-sub.ch:
				default:
				}
				runtime.Gosched()
				srv.micStreamHub.Unsubscribe(sub)
			}
		}(c)
	}

	// Rapid clinician mute/unmute toggles on the HTTP path, racing the
	// publishers and churn above (all on the test goroutine, so the
	// helper's Fatalf stays legal).
	for i := 0; i < 40; i++ {
		ocxTrack2MicPostMute(t, base, ocxTrack2MicToken, i%2 == 0)
		time.Sleep(time.Millisecond)
	}
	ocxTrack2MicPostMute(t, base, ocxTrack2MicToken, false)

	workersDone := make(chan struct{})
	go func() {
		pubWG.Wait()
		churnWG.Wait()
		close(workersDone)
	}()
	select {
	case <-workersDone:
	case <-time.After(5 * time.Second):
		t.Fatal("publishers/churn did not finish (deadlock?)")
	}

	// Post-unmute marker: every reader (48k verbatim, 16k FIR-decimated)
	// must observe it -- proving live PCM resumes across the whole
	// fan-out. The marker is a sustained constant, long enough for the
	// 63-tap FIR to settle, so the settled 16k marker is the same value
	// repeated (a per-sample alternating marker sits in the FIR stop
	// band and would correctly be filtered out).
	marker := make([]int16, 480)
	for i := range marker {
		marker[i] = 23456
	}
	marker48 := ocxTrack2MicEncode(marker)
	down16 := make([]int16, 32)
	for i := range down16 {
		down16[i] = 23456
	}
	marker16 := ocxTrack2MicEncode(down16)

	found := make([]bool, nReaders)
	deadline := time.Now().Add(4 * time.Second)
	for {
		all := true
		for i, rd := range readers {
			if found[i] {
				continue // already observed; don't rescan a growing buffer
			}
			want := marker48
			if rd.rate == micStreamRate16k {
				want = marker16
			}
			rd.mu.Lock()
			snapshot := append([]byte(nil), rd.buf...)
			rd.mu.Unlock()
			if bytes.Contains(snapshot, want) {
				found[i] = true
			} else {
				all = false
			}
		}
		if all {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("post-unmute marker not seen by all readers (found=%v)", found)
		}
		srv.PublishMicPCM(marker)
		time.Sleep(2 * time.Millisecond)
	}

	stopReaders()
	ocxTrack2MicWaitSubscribers(t, srv, 0)
	for i, rd := range readers {
		rd.mu.Lock()
		got := append([]byte(nil), rd.buf...)
		rd.mu.Unlock()
		if len(got) == 0 {
			t.Fatalf("reader %d (%d Hz) received no PCM at all", i, rd.rate)
		}
		want := marker48
		if rd.rate == micStreamRate16k {
			want = marker16
		}
		if !bytes.Contains(got, want) {
			t.Fatalf("reader %d (%d Hz) final buffer lacks the post-unmute marker", i, rd.rate)
		}
	}
}
