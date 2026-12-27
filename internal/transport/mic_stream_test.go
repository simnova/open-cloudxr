// mic_stream_test.go -- StatusSnapshot mic fields, Prometheus mic-stream
// exposition, and the hub counters behind them (SubscriberCount /
// DroppedChunks). Covers the real HTTP subscription lifecycle reflected in
// /api/status and /api/metrics, full-channel drop accounting via
// PublishMicPCM (including aggregation across slow subscribers), JSON tag
// exactness, nil-hub safety, and the zero-subscriber allocation-free fast
// path that keeps the 90 Hz video hot path untouched.
package transport

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	micObsSessionToken = "mic-obs-session-token-0123456789abcdef"
	micObsMetricsToken = "mic-obs-metrics-token-fedcba9876543210"
)

// --- helpers (micObs prefix: no other transport test helper collides) ---

type micObsStream struct {
	resp   *http.Response
	cancel context.CancelFunc
}

func (s *micObsStream) close() {
	if s.cancel != nil {
		s.cancel()
	}
	if s.resp != nil && s.resp.Body != nil {
		_ = s.resp.Body.Close()
	}
}

func micObsOpen(t *testing.T, base, query string) *micObsStream {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/api/mic/stream"+query, nil)
	if err != nil {
		cancel()
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+micObsSessionToken)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		cancel()
		t.Fatalf("GET /api/mic/stream: %v", err)
	}
	s := &micObsStream{resp: resp, cancel: cancel}
	t.Cleanup(s.close)
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		s.close()
		t.Fatalf("GET /api/mic/stream%s = %d (%q), want 200", query, resp.StatusCode, b)
	}
	return s
}

// micObsReadExact reads n PCM bytes with a deadline so a wedged stream
// fails the test instead of hanging it. Main test goroutine only.
func micObsReadExact(t *testing.T, s *micObsStream, n int) []byte {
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

func micObsDecode(t *testing.T, b []byte) []int16 {
	t.Helper()
	if len(b)%2 != 0 {
		t.Fatalf("PCM16LE chunk has odd byte length %d", len(b))
	}
	out := make([]int16, len(b)/2)
	for i := range out {
		out[i] = int16(uint16(b[i*2]) | uint16(b[i*2+1])<<8)
	}
	return out
}

func micObsRequireSamples(t *testing.T, got, want []int16, what string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s: got %d samples %v, want %d %v", what, len(got), got, len(want), want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("%s: sample[%d] = %d, want %d", what, i, got[i], want[i])
		}
	}
}

func micObsWaitStatusSubs(t *testing.T, srv *Server, want int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		if got := srv.Status().MicStreamSubscribers; got == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("Status().MicStreamSubscribers = %d, want %d", srv.Status().MicStreamSubscribers, want)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// micObsGet performs a terminating GET with the X-OpenCloudXR-Token carrier.
func micObsGet(t *testing.T, rawURL, token string) (int, string) {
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
	return resp.StatusCode, string(body)
}

func micObsStatusHTTP(t *testing.T, base string) (StatusSnapshot, string) {
	t.Helper()
	code, body := micObsGet(t, base+"/api/status", micObsSessionToken)
	if code != http.StatusOK {
		t.Fatalf("GET /api/status = %d (%s), want 200", code, body)
	}
	var st StatusSnapshot
	if err := json.Unmarshal([]byte(body), &st); err != nil {
		t.Fatalf("decode /api/status JSON: %v (body %s)", err, body)
	}
	return st, body
}

// micObsDirectMetrics drives handleMetrics through httptest (main goroutine
// only; it Fatalf's on a bad scrape).
func micObsDirectMetrics(t *testing.T, srv *Server) string {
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

// micObsAssertMetric checks exactly one HELP, one TYPE, and one sample line
// ("name value") for an unlabelled metric. Errorf-based so it is also safe
// to reason about from helper goroutines if ever needed.
func micObsAssertMetric(t *testing.T, body, name, typ, wantValue string) {
	t.Helper()
	if n := strings.Count(body, "# HELP "+name+" "); n != 1 {
		t.Errorf("metric %s: %d HELP lines, want exactly 1 (body:\n%s)", name, n, body)
	}
	if n := strings.Count(body, "# TYPE "+name+" "+typ+"\n"); n != 1 {
		t.Errorf("metric %s: %d '# TYPE %s %s' lines, want exactly 1 (body:\n%s)", name, n, name, typ, body)
	}
	want := name + " " + wantValue
	var found []string
	for _, line := range strings.Split(body, "\n") {
		if line == name || strings.HasPrefix(line, name+" ") {
			found = append(found, line)
		}
	}
	if len(found) != 1 {
		t.Errorf("metric %s sample lines = %v, want exactly one %q (body:\n%s)", name, found, want, body)
		return
	}
	if found[0] != want {
		t.Errorf("metric line = %q, want %q", found[0], want)
	}
}

func micObsNewServer(t *testing.T, cfg ServerConfig) *Server {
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
	if srv.micStreamHub == nil {
		t.Fatal("precondition: NewServer left micStreamHub nil")
	}
	return srv
}

// --- real HTTP subscription lifecycle reflected in Status + metrics ---

func TestMicStreamStatusLifecycleOverRealHTTP(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{
		Token:        micObsSessionToken,
		MetricsToken: micObsMetricsToken,
	})
	base := "http://" + srv.HTTPAddr()

	// Nobody subscribed yet: both fields are 0 and both JSON keys are
	// present (no omitempty hiding the zeros).
	if st := srv.Status(); st.MicStreamSubscribers != 0 || st.MicStreamDroppedChunks != 0 {
		t.Fatalf("initial Status mic = %d subs / %d dropped, want 0/0",
			st.MicStreamSubscribers, st.MicStreamDroppedChunks)
	}
	stHTTP, body := micObsStatusHTTP(t, base)
	if stHTTP.MicStreamSubscribers != 0 || stHTTP.MicStreamDroppedChunks != 0 {
		t.Fatalf("initial /api/status mic = %d/%d, want 0/0 (body %s)",
			stHTTP.MicStreamSubscribers, stHTTP.MicStreamDroppedChunks, body)
	}
	for _, key := range []string{`"micStreamSubscribers":0`, `"micStreamDroppedChunks":0`} {
		if !strings.Contains(body, key) {
			t.Fatalf("/api/status body missing %s (body %s)", key, body)
		}
	}
	_, metricsBody := micObsGet(t, base+"/api/metrics", micObsMetricsToken)
	micObsAssertMetric(t, metricsBody, "opencloudxr_mic_stream_subscribers", "gauge", "0")
	micObsAssertMetric(t, metricsBody, "opencloudxr_mic_stream_dropped_chunks_total", "counter", "0")

	// First real HTTP subscriber (48 kHz default): Status and both HTTP
	// endpoints must observe it.
	s1 := micObsOpen(t, base, "")
	micObsWaitStatusSubs(t, srv, 1)
	stHTTP, body = micObsStatusHTTP(t, base)
	if stHTTP.MicStreamSubscribers != 1 || stHTTP.MicStreamDroppedChunks != 0 {
		t.Fatalf("/api/status with 1 stream = %d/%d, want 1/0 (body %s)",
			stHTTP.MicStreamSubscribers, stHTTP.MicStreamDroppedChunks, body)
	}
	if !strings.Contains(body, `"micStreamSubscribers":1`) {
		t.Fatalf("/api/status body missing micStreamSubscribers=1 (body %s)", body)
	}
	_, metricsBody = micObsGet(t, base+"/api/metrics", micObsMetricsToken)
	micObsAssertMetric(t, metricsBody, "opencloudxr_mic_stream_subscribers", "gauge", "1")
	micObsAssertMetric(t, metricsBody, "opencloudxr_mic_stream_dropped_chunks_total", "counter", "0")

	// The stream really is live while Status reports it.
	frame := []int16{11, -22, 33}
	srv.PublishMicPCM(frame)
	micObsRequireSamples(t, micObsDecode(t, micObsReadExact(t, s1, len(frame)*2)), frame, "live 48k frame")
	if st := srv.Status(); st.MicStreamSubscribers != 1 || st.MicStreamDroppedChunks != 0 {
		t.Fatalf("Status after publish = %d/%d, want 1/0", st.MicStreamSubscribers, st.MicStreamDroppedChunks)
	}

	// Second subscriber at 16 kHz: count climbs to 2 everywhere.
	s2 := micObsOpen(t, base, "?rate=16000")
	micObsWaitStatusSubs(t, srv, 2)
	stHTTP, _ = micObsStatusHTTP(t, base)
	if stHTTP.MicStreamSubscribers != 2 {
		t.Fatalf("/api/status with 2 streams = %d subs, want 2", stHTTP.MicStreamSubscribers)
	}
	_, metricsBody = micObsGet(t, base+"/api/metrics", micObsMetricsToken)
	micObsAssertMetric(t, metricsBody, "opencloudxr_mic_stream_subscribers", "gauge", "2")

	// Disconnecting one stream decrements; disconnecting the last zeroes
	// the gauge without losing the (still zero) counter key.
	s1.close()
	micObsWaitStatusSubs(t, srv, 1)
	stHTTP, _ = micObsStatusHTTP(t, base)
	if stHTTP.MicStreamSubscribers != 1 {
		t.Fatalf("/api/status after first close = %d subs, want 1", stHTTP.MicStreamSubscribers)
	}
	s2.close()
	micObsWaitStatusSubs(t, srv, 0)
	stHTTP, body = micObsStatusHTTP(t, base)
	if stHTTP.MicStreamSubscribers != 0 || stHTTP.MicStreamDroppedChunks != 0 {
		t.Fatalf("/api/status after all closes = %d/%d, want 0/0",
			stHTTP.MicStreamSubscribers, stHTTP.MicStreamDroppedChunks)
	}
	if !strings.Contains(body, `"micStreamSubscribers":0`) || !strings.Contains(body, `"micStreamDroppedChunks":0`) {
		t.Fatalf("/api/status after closes lost zero mic keys (body %s)", body)
	}
	_, metricsBody = micObsGet(t, base+"/api/metrics", micObsMetricsToken)
	micObsAssertMetric(t, metricsBody, "opencloudxr_mic_stream_subscribers", "gauge", "0")

	// Publishing with nobody listening neither resurrects a subscriber nor
	// counts a drop.
	srv.PublishMicPCM([]int16{1, 2, 3})
	if st := srv.Status(); st.MicStreamSubscribers != 0 || st.MicStreamDroppedChunks != 0 {
		t.Fatalf("Status after no-listener publish = %d/%d, want 0/0",
			st.MicStreamSubscribers, st.MicStreamDroppedChunks)
	}
}

// --- full-channel drops via PublishMicPCM, aggregated across subscribers ---

func TestMicStreamDroppedChunksViaPublishMicPCM(t *testing.T) {
	srv := micObsNewServer(t, ServerConfig{Token: micObsSessionToken})
	hub := srv.micStreamHub

	// requireStatus cross-checks the snapshot against the hub atomics and
	// the Server accessors: all three views must agree exactly.
	requireStatus := func(wantSubs int, wantDropped uint64, what string) {
		t.Helper()
		st := srv.Status()
		if st.MicStreamSubscribers != wantSubs || st.MicStreamDroppedChunks != wantDropped {
			t.Fatalf("%s: Status mic = %d subs / %d dropped, want %d/%d",
				what, st.MicStreamSubscribers, st.MicStreamDroppedChunks, wantSubs, wantDropped)
		}
		if got := hub.SubscriberCount(); got != wantSubs {
			t.Fatalf("%s: hub.SubscriberCount() = %d, want %d", what, got, wantSubs)
		}
		if got := hub.DroppedChunks(); got != wantDropped {
			t.Fatalf("%s: hub.DroppedChunks() = %d, want %d", what, got, wantDropped)
		}
		if got := srv.MicStreamSubscribers(); got != wantSubs {
			t.Fatalf("%s: Server.MicStreamSubscribers() = %d, want %d", what, got, wantSubs)
		}
		if got := srv.MicStreamDroppedChunks(); got != wantDropped {
			t.Fatalf("%s: Server.MicStreamDroppedChunks() = %d, want %d", what, got, wantDropped)
		}
	}

	// Zero subscribers: publishes are no-ops and count no drops.
	for i := 0; i < 5; i++ {
		srv.PublishMicPCM([]int16{1, 2, 3})
	}
	requireStatus(0, 0, "zero subscribers")

	slow1, err := hub.Subscribe(micStreamRate48k)
	if err != nil {
		t.Fatalf("Subscribe slow1: %v", err)
	}
	slow2, err := hub.Subscribe(micStreamRate48k)
	if err != nil {
		t.Fatalf("Subscribe slow2: %v", err)
	}
	fast, err := hub.Subscribe(micStreamRate48k)
	if err != nil {
		t.Fatalf("Subscribe fast: %v", err)
	}
	defer hub.Unsubscribe(slow1)
	defer hub.Unsubscribe(slow2)
	defer hub.Unsubscribe(fast)
	requireStatus(3, 0, "three subscribers")

	drainFast := func(want []int16, what string) {
		t.Helper()
		select {
		case chunk := <-fast.Chan():
			micObsRequireSamples(t, micObsDecode(t, chunk), want, what)
		default:
			t.Fatalf("%s: fast subscriber missed its chunk", what)
		}
	}
	frameAt := func(i int) []int16 { return []int16{int16(i), int16(-i), int16(1000 + i)} }

	// Fill both slow channels past capacity while draining the fast one.
	// cap publishes succeed for everyone; the next 5 drop once per slow
	// subscriber: 2 subscribers x 5 = 10 aggregated drops.
	const overflow = 5
	for i := 0; i < micStreamSubscriberChanCap+overflow; i++ {
		frame := frameAt(i)
		srv.PublishMicPCM(frame) // must never block on the stalled pair
		drainFast(frame, fmt.Sprintf("fast chunk %d", i))
		if len(slow1.Chan()) > micStreamSubscriberChanCap || len(slow2.Chan()) > micStreamSubscriberChanCap {
			t.Fatalf("slow channel exceeded its bound at publish %d (hub grew unbounded memory)", i)
		}
	}
	if len(slow1.Chan()) != micStreamSubscriberChanCap || len(slow2.Chan()) != micStreamSubscriberChanCap {
		t.Fatalf("slow channels hold %d/%d chunks, want exactly cap %d each",
			len(slow1.Chan()), len(slow2.Chan()), micStreamSubscriberChanCap)
	}
	requireStatus(3, 2*overflow, "two full slow subscribers")

	// Removing one slow subscriber stops its contribution: each further
	// publish now drops exactly once (slow1 only).
	hub.Unsubscribe(slow2)
	requireStatus(2, 2*overflow, "slow2 unsubscribed")
	for i := 0; i < 3; i++ {
		frame := frameAt(100 + i)
		srv.PublishMicPCM(frame)
		drainFast(frame, fmt.Sprintf("post-unsub fast chunk %d", i))
	}
	requireStatus(2, 2*overflow+3, "only slow1 still dropping")

	// Removing the last slow subscriber stops drops entirely; the healthy
	// reader keeps receiving every chunk.
	hub.Unsubscribe(slow1)
	requireStatus(1, 2*overflow+3, "slow1 unsubscribed")
	for i := 0; i < 2; i++ {
		frame := frameAt(200 + i)
		srv.PublishMicPCM(frame)
		drainFast(frame, fmt.Sprintf("healthy-only fast chunk %d", i))
	}
	requireStatus(1, 2*overflow+3, "no slow subscribers")

	// A stalled 16 kHz subscriber drops per emitted (downsampled) chunk:
	// one 3-sample frame in -> one chunk attempt out.
	slow16, err := hub.Subscribe(micStreamRate16k)
	if err != nil {
		t.Fatalf("Subscribe slow16: %v", err)
	}
	defer hub.Unsubscribe(slow16)
	requireStatus(2, 2*overflow+3, "slow16 subscribed")
	const overflow16 = 2
	for i := 0; i < micStreamSubscriberChanCap+overflow16; i++ {
		frame := []int16{3000, 3000, 3000}
		srv.PublishMicPCM(frame)
		drainFast(frame, fmt.Sprintf("16k-phase fast chunk %d", i))
	}
	if len(slow16.Chan()) != micStreamSubscriberChanCap {
		t.Fatalf("slow16 channel holds %d chunks, want cap %d", len(slow16.Chan()), micStreamSubscriberChanCap)
	}
	requireStatus(2, 2*overflow+3+overflow16, "slow16 full")

	// Everyone gone: counters freeze, further publishes drop nothing.
	hub.Unsubscribe(slow16)
	hub.Unsubscribe(fast)
	requireStatus(0, 2*overflow+3+overflow16, "all unsubscribed")
	for i := 0; i < 3; i++ {
		srv.PublishMicPCM(frameAt(i))
	}
	requireStatus(0, 2*overflow+3+overflow16, "publishes after unsubscribe")
}

// --- JSON tags exactness + Prometheus HELP/TYPE/values ---

func TestMicStreamStatusJSONTagsAndPrometheusMetrics(t *testing.T) {
	// Struct tags are part of the /api/status contract: exact key names,
	// exact Go types, and no omitempty (zero values must stay visible).
	typ := reflect.TypeOf(StatusSnapshot{})
	subsField, ok := typ.FieldByName("MicStreamSubscribers")
	if !ok {
		t.Fatal("StatusSnapshot has no MicStreamSubscribers field")
	}
	if subsField.Type != reflect.TypeOf(int(0)) {
		t.Fatalf("MicStreamSubscribers type = %v, want int", subsField.Type)
	}
	if got := subsField.Tag.Get("json"); got != "micStreamSubscribers" {
		t.Fatalf("MicStreamSubscribers json tag = %q, want exactly %q", got, "micStreamSubscribers")
	}
	droppedField, ok := typ.FieldByName("MicStreamDroppedChunks")
	if !ok {
		t.Fatal("StatusSnapshot has no MicStreamDroppedChunks field")
	}
	if droppedField.Type != reflect.TypeOf(uint64(0)) {
		t.Fatalf("MicStreamDroppedChunks type = %v, want uint64", droppedField.Type)
	}
	if got := droppedField.Tag.Get("json"); got != "micStreamDroppedChunks" {
		t.Fatalf("MicStreamDroppedChunks json tag = %q, want exactly %q", got, "micStreamDroppedChunks")
	}

	srv := micObsNewServer(t, ServerConfig{Token: micObsSessionToken})
	hub := srv.micStreamHub
	slow, err := hub.Subscribe(micStreamRate48k)
	if err != nil {
		t.Fatalf("Subscribe slow: %v", err)
	}
	fast, err := hub.Subscribe(micStreamRate48k)
	if err != nil {
		t.Fatalf("Subscribe fast: %v", err)
	}
	defer hub.Unsubscribe(slow)
	defer hub.Unsubscribe(fast)

	// Deterministic state: 2 subscribers, slow channel full + 3 drops,
	// fast reader drained every publish.
	for i := 0; i < micStreamSubscriberChanCap+3; i++ {
		frame := []int16{int16(i), -int16(i)}
		srv.PublishMicPCM(frame)
		select {
		case chunk := <-fast.Chan():
			micObsRequireSamples(t, micObsDecode(t, chunk), frame, fmt.Sprintf("fast chunk %d", i))
		default:
			t.Fatalf("fast subscriber missed chunk %d", i)
		}
	}

	st := srv.Status()
	if st.MicStreamSubscribers != 2 || st.MicStreamDroppedChunks != 3 {
		t.Fatalf("Status mic = %d/%d, want 2/3", st.MicStreamSubscribers, st.MicStreamDroppedChunks)
	}
	raw, err := json.Marshal(st)
	if err != nil {
		t.Fatalf("marshal Status: %v", err)
	}
	for _, want := range []string{`"micStreamSubscribers":2`, `"micStreamDroppedChunks":3`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("status JSON missing %s (json %s)", want, raw)
		}
	}
	for _, unwanted := range []string{`"MicStreamSubscribers"`, `"MicStreamDroppedChunks"`} {
		if strings.Contains(string(raw), unwanted) {
			t.Fatalf("status JSON leaked Go field name %s (json %s)", unwanted, raw)
		}
	}
	var decoded map[string]any
	if unmarshalErr := json.Unmarshal(raw, &decoded); unmarshalErr != nil {
		t.Fatalf("unmarshal status JSON: %v", unmarshalErr)
	}
	if got, ok := decoded["micStreamSubscribers"]; !ok || got != float64(2) {
		t.Fatalf("decoded micStreamSubscribers = %v (present=%v), want 2", got, ok)
	}
	if got, ok := decoded["micStreamDroppedChunks"]; !ok || got != float64(3) {
		t.Fatalf("decoded micStreamDroppedChunks = %v (present=%v), want 3", got, ok)
	}

	// Prometheus: gauge + counter with HELP/TYPE, agreeing with Status,
	// and credential-free.
	body := micObsDirectMetrics(t, srv)
	micObsAssertMetric(t, body, "opencloudxr_mic_stream_subscribers", "gauge", "2")
	micObsAssertMetric(t, body, "opencloudxr_mic_stream_dropped_chunks_total", "counter", "3")
	if strings.Contains(body, micObsSessionToken) || strings.Contains(body, srv.BridgeToken()) {
		t.Fatalf("/api/metrics leaked a credential:\n%s", body)
	}

	// Live updates: unsubscribe drops the gauge, counter stays; one more
	// overflow on a fresh slow subscriber bumps only the counter.
	hub.Unsubscribe(slow)
	body = micObsDirectMetrics(t, srv)
	micObsAssertMetric(t, body, "opencloudxr_mic_stream_subscribers", "gauge", "1")
	micObsAssertMetric(t, body, "opencloudxr_mic_stream_dropped_chunks_total", "counter", "3")

	slow2, err := hub.Subscribe(micStreamRate48k)
	if err != nil {
		t.Fatalf("Subscribe slow2: %v", err)
	}
	defer hub.Unsubscribe(slow2)
	for i := 0; i < micStreamSubscriberChanCap+1; i++ {
		frame := []int16{7, -7}
		srv.PublishMicPCM(frame)
		select {
		case <-fast.Chan():
		default:
			t.Fatalf("fast subscriber missed chunk %d in second phase", i)
		}
	}
	st = srv.Status()
	body = micObsDirectMetrics(t, srv)
	micObsAssertMetric(t, body, "opencloudxr_mic_stream_subscribers", "gauge", fmt.Sprintf("%d", st.MicStreamSubscribers))
	micObsAssertMetric(t, body, "opencloudxr_mic_stream_dropped_chunks_total", "counter", fmt.Sprintf("%d", st.MicStreamDroppedChunks))
	if st.MicStreamSubscribers != 2 || st.MicStreamDroppedChunks != 4 {
		t.Fatalf("Status after second overflow = %d/%d, want 2/4", st.MicStreamSubscribers, st.MicStreamDroppedChunks)
	}
}

// --- nil hub: Status, metrics, PublishMicPCM and handlers stay safe ---

func TestMicStreamNilHubStatusMetricsAndPublish(t *testing.T) {
	// Hub methods themselves are nil-receiver safe.
	var nilHub *micStreamHub
	if got := nilHub.SubscriberCount(); got != 0 {
		t.Fatalf("nil hub SubscriberCount() = %d, want 0", got)
	}
	if got := nilHub.DroppedChunks(); got != 0 {
		t.Fatalf("nil hub DroppedChunks() = %d, want 0", got)
	}
	nilHub.Publish([]int16{1, 2, 3}, false) // must not panic
	nilHub.Close()                          // must not panic
	nilHub.Unsubscribe(&micSubscriber{rate: micStreamRate48k, ch: make(chan []byte)})
	nilHub.Unsubscribe(nil)

	// Server accessors are nil-receiver safe.
	var nilSrv *Server
	if got := nilSrv.MicStreamSubscribers(); got != 0 {
		t.Fatalf("nil server MicStreamSubscribers() = %d, want 0", got)
	}
	if got := nilSrv.MicStreamDroppedChunks(); got != 0 {
		t.Fatalf("nil server MicStreamDroppedChunks() = %d, want 0", got)
	}
	nilSrv.PublishMicPCM([]int16{1, 2, 3}) // must not panic

	// A real server whose hub was cleared: Status and metrics report
	// zeroes (with JSON keys present), publishing is a no-op, and the
	// stream endpoint refuses with 503 instead of panicking.
	srv := micObsNewServer(t, ServerConfig{}) // no token: handleMicStream reaches the hub check
	srv.micStreamHub = nil

	if got := srv.MicStreamSubscribers(); got != 0 {
		t.Fatalf("nil-hub MicStreamSubscribers() = %d, want 0", got)
	}
	if got := srv.MicStreamDroppedChunks(); got != 0 {
		t.Fatalf("nil-hub MicStreamDroppedChunks() = %d, want 0", got)
	}
	st := srv.Status() // must not panic
	if st.MicStreamSubscribers != 0 || st.MicStreamDroppedChunks != 0 {
		t.Fatalf("nil-hub Status mic = %d/%d, want 0/0", st.MicStreamSubscribers, st.MicStreamDroppedChunks)
	}
	raw, err := json.Marshal(st)
	if err != nil {
		t.Fatalf("marshal nil-hub Status: %v", err)
	}
	for _, want := range []string{`"micStreamSubscribers":0`, `"micStreamDroppedChunks":0`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("nil-hub status JSON missing %s (json %s)", want, raw)
		}
	}
	srv.PublishMicPCM([]int16{1, 2, 3}) // must not panic
	if st := srv.Status(); st.MicStreamDroppedChunks != 0 {
		t.Fatalf("nil-hub dropped after publish = %d, want 0", st.MicStreamDroppedChunks)
	}

	body := micObsDirectMetrics(t, srv) // must not panic
	micObsAssertMetric(t, body, "opencloudxr_mic_stream_subscribers", "gauge", "0")
	micObsAssertMetric(t, body, "opencloudxr_mic_stream_dropped_chunks_total", "counter", "0")

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/mic/stream", nil)
	srv.handleMicStream(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("nil-hub handleMicStream = %d, want 503 (body %q)", rec.Code, rec.Body.String())
	}
	if rec.Body.Len() != 0 {
		t.Fatalf("nil-hub handleMicStream body = %q, want empty", rec.Body.String())
	}

	// Zero-value server (no hub field ever set) accessors are safe too.
	empty := &Server{}
	if got := empty.MicStreamSubscribers(); got != 0 {
		t.Fatalf("zero-value server subs = %d, want 0", got)
	}
	if got := empty.MicStreamDroppedChunks(); got != 0 {
		t.Fatalf("zero-value server dropped = %d, want 0", got)
	}
	empty.PublishMicPCM([]int16{1}) // must not panic
}

// --- zero subscribers: allocation-free, video counters untouched ---

func TestMicStreamZeroSubscriberPublishIsAllocationFree(t *testing.T) {
	srv := micObsNewServer(t, ServerConfig{Token: micObsSessionToken})
	frame := []int16{1, -2, 3}

	before := srv.Status()
	if before.MicStreamSubscribers != 0 || before.MicStreamDroppedChunks != 0 {
		t.Fatalf("precondition: mic = %d/%d, want 0/0", before.MicStreamSubscribers, before.MicStreamDroppedChunks)
	}

	// Warm-up call (mirrors the production feeder), then prove the
	// zero-subscriber fast path allocates nothing per call. This is the
	// guarantee that the Q72M/video-adjacent publish path pays nothing
	// when nobody is listening.
	srv.PublishMicPCM(frame)
	if allocs := testing.AllocsPerRun(100, func() { srv.PublishMicPCM(frame) }); allocs != 0 {
		t.Fatalf("PublishMicPCM with zero subscribers allocated %v times/run, want 0", allocs)
	}
	if allocs := testing.AllocsPerRun(100, func() { srv.micStreamHub.Publish(frame, false) }); allocs != 0 {
		t.Fatalf("hub.Publish with zero subscribers allocated %v times/run, want 0", allocs)
	}

	for i := 0; i < 10; i++ {
		srv.PublishMicPCM(frame)
	}
	after := srv.Status()
	if after.MicStreamSubscribers != 0 || after.MicStreamDroppedChunks != 0 {
		t.Fatalf("after zero-subscriber publishes mic = %d/%d, want 0/0",
			after.MicStreamSubscribers, after.MicStreamDroppedChunks)
	}
	// Proxy check for "no impact on the video hot path": publishing mic
	// PCM (with or without listeners) must not move any video/audio-ingress
	// counter PublishMicPCM does not own.
	if after.FramesSent != before.FramesSent || after.FramesDropped != before.FramesDropped ||
		after.PosesReceived != before.PosesReceived || after.AudioMicPackets != before.AudioMicPackets {
		t.Fatalf("PublishMicPCM perturbed non-mic counters: before sent=%v dropped=%v poses=%d micpkts=%d; after sent=%v dropped=%v poses=%d micpkts=%d",
			before.FramesSent, before.FramesDropped, before.PosesReceived, before.AudioMicPackets,
			after.FramesSent, after.FramesDropped, after.PosesReceived, after.AudioMicPackets)
	}

	// With one drained subscriber the mic path works and still leaves the
	// video counters exactly as they were.
	sub, err := srv.micStreamHub.Subscribe(micStreamRate48k)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	defer srv.micStreamHub.Unsubscribe(sub)
	for i := 0; i < 5; i++ {
		srv.PublishMicPCM(frame)
		select {
		case chunk := <-sub.Chan():
			micObsRequireSamples(t, micObsDecode(t, chunk), frame, "subscribed publish")
		default:
			t.Fatalf("subscriber missed chunk %d", i)
		}
	}
	withSub := srv.Status()
	if withSub.MicStreamSubscribers != 1 || withSub.MicStreamDroppedChunks != 0 {
		t.Fatalf("with subscriber mic = %d/%d, want 1/0", withSub.MicStreamSubscribers, withSub.MicStreamDroppedChunks)
	}
	if withSub.FramesSent != before.FramesSent || withSub.FramesDropped != before.FramesDropped ||
		withSub.PosesReceived != before.PosesReceived || withSub.AudioMicPackets != before.AudioMicPackets {
		t.Fatalf("subscribed PublishMicPCM perturbed non-mic counters: sent=%v dropped=%v poses=%d micpkts=%d",
			withSub.FramesSent, withSub.FramesDropped, withSub.PosesReceived, withSub.AudioMicPackets)
	}
}

// --- concurrent publish/subscribe/status/metrics under -race ---

func TestMicStreamConcurrentPublishStatusAndMetricsRace(t *testing.T) {
	srv := micObsNewServer(t, ServerConfig{Token: micObsSessionToken})
	hub := srv.micStreamHub

	// A permanently-stalled subscriber present for every publish below:
	// of 200 total publishes, at least the last 200-cap must drop for it.
	slow, err := hub.Subscribe(micStreamRate48k)
	if err != nil {
		t.Fatalf("Subscribe slow: %v", err)
	}

	const (
		nPublishers    = 4
		pubsEach       = 50
		totalPublishes = nPublishers * pubsEach
		nChurn         = 2
		churnEach      = 40
		nObservers     = 2
		obsIterations  = 30
	)

	start := make(chan struct{})
	var wg sync.WaitGroup

	for p := 0; p < nPublishers; p++ {
		wg.Add(1)
		go func(p int) {
			defer wg.Done()
			<-start
			for i := 0; i < pubsEach; i++ {
				v := int16(500 + p*137 + i)
				srv.PublishMicPCM([]int16{v, -v, v})
			}
		}(p)
	}

	for c := 0; c < nChurn; c++ {
		wg.Add(1)
		go func(c int) {
			defer wg.Done()
			<-start
			for i := 0; i < churnEach; i++ {
				rate := micStreamRate48k
				if (i+c)%2 == 1 {
					rate = micStreamRate16k
				}
				sub, err := hub.Subscribe(rate)
				if err != nil {
					continue
				}
				select {
				case <-sub.Chan():
				default:
				}
				runtime.Gosched()
				hub.Unsubscribe(sub)
			}
		}(c)
	}

	for o := 0; o < nObservers; o++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			var lastDropped uint64
			for i := 0; i < obsIterations; i++ {
				st := srv.Status()
				// DroppedChunks is monotonic for the life of the hub.
				if st.MicStreamDroppedChunks < lastDropped {
					t.Errorf("dropped counter went backwards: %d -> %d", lastDropped, st.MicStreamDroppedChunks)
				}
				lastDropped = st.MicStreamDroppedChunks
				// slow stays subscribed for the entire phase.
				if st.MicStreamSubscribers < 1 || st.MicStreamSubscribers > maxMicStreamSubscribers {
					t.Errorf("observed subs = %d, want 1..%d", st.MicStreamSubscribers, maxMicStreamSubscribers)
				}
				// A full metrics scrape must succeed concurrently too.
				rec := httptest.NewRecorder()
				srv.handleMetrics(rec, httptest.NewRequest(http.MethodGet, "/api/metrics", nil))
				body := rec.Body.String()
				if rec.Code != http.StatusOK ||
					!strings.Contains(body, "# TYPE opencloudxr_mic_stream_subscribers gauge\n") ||
					!strings.Contains(body, "# TYPE opencloudxr_mic_stream_dropped_chunks_total counter\n") {
					t.Errorf("concurrent metrics scrape malformed (code %d)", rec.Code)
					return
				}
			}
		}()
	}

	close(start)
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("concurrent publishers/churn/observers did not finish (deadlock?)")
	}

	// Only the stalled subscriber remains; churn cleaned up after itself.
	st := srv.Status()
	if st.MicStreamSubscribers != 1 {
		t.Fatalf("after workers subs = %d, want 1 (slow only)", st.MicStreamSubscribers)
	}
	minDropped := uint64(totalPublishes - micStreamSubscriberChanCap)
	if st.MicStreamDroppedChunks < minDropped {
		t.Fatalf("dropped = %d, want >= %d (stalled subscriber overflow of %d publishes)",
			st.MicStreamDroppedChunks, minDropped, totalPublishes)
	}
	if got := hub.DroppedChunks(); got != st.MicStreamDroppedChunks {
		t.Fatalf("hub DroppedChunks() = %d, Status = %d (workers done, must agree)", got, st.MicStreamDroppedChunks)
	}

	// Unsubscribing the stalled subscriber freezes the counter; its
	// buffered chunks (exactly cap) drain from the closed channel.
	droppedBefore := st.MicStreamDroppedChunks
	hub.Unsubscribe(slow)
	if st := srv.Status(); st.MicStreamSubscribers != 0 || st.MicStreamDroppedChunks != droppedBefore {
		t.Fatalf("after slow unsubscribe = %d/%d, want 0/%d",
			st.MicStreamSubscribers, st.MicStreamDroppedChunks, droppedBefore)
	}
	drained := 0
	for range slow.Chan() {
		drained++
	}
	if drained != micStreamSubscriberChanCap {
		t.Fatalf("drained %d buffered chunks, want cap %d", drained, micStreamSubscriberChanCap)
	}
	for i := 0; i < 5; i++ {
		srv.PublishMicPCM([]int16{1, 2, 3})
	}
	if st := srv.Status(); st.MicStreamDroppedChunks != droppedBefore {
		t.Fatalf("dropped moved after all unsubscribes: %d -> %d", droppedBefore, st.MicStreamDroppedChunks)
	}
}
