// mic_level_disconnect_test.go -- the dashboard mic meter (MicRMS /
// audioMicRms on /api/status) must drop to 0 on an ordinary headset
// disconnect and on takeover install, without an old session's cleanup
// clearing the new headset's level and without clearing the clinician
// mute latch.
package transport

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

// micLevelLog is a goroutine-safe slog sink used to know when a session
// handler's deferred cleanup has finished: "viewer disconnected" is the
// last statement of that cleanup, after any meter clear.
type micLevelLog struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *micLevelLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func (l *micLevelLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

func micLevelWaitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func micLevelStatus(t *testing.T, srv *Server) map[string]any {
	t.Helper()
	resp, body := phase9Get(t, "http://"+srv.HTTPAddr()+"/api/status", phase9SessionToken)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/api/status = %d (%s), want 200", resp.StatusCode, body)
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(body), &m); err != nil {
		t.Fatalf("/api/status %q: %v", body, err)
	}
	return m
}

// TestMicLevelClearedOnNormalDisconnect connects a headset, publishes a
// non-zero mic level, then closes the client normally (no kick). The meter
// must fall to 0 in both MicRMS() and /api/status.
func TestMicLevelClearedOnNormalDisconnect(t *testing.T) {
	srv := startPhase9Server(t, ServerConfig{Token: phase9SessionToken, DisableTrace: true})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	tr := phase12Dialer()
	defer func() { _ = tr.Close() }()

	client, resp, err := phase9Dial(ctx, tr, "https://"+srv.WTAddr()+"/q72b?token="+phase9SessionToken, "")
	if err != nil {
		t.Fatalf("Dial: %v", err)
	}
	defer func() { _ = client.CloseWithError(0, "done") }()
	if resp == nil || resp.StatusCode < 200 || resp.StatusCode >= 300 {
		t.Fatalf("handshake status = %v, want 2xx", resp)
	}
	phase9WaitSessGen(t, srv, 1)

	srv.SetMicRMS(0.8)
	if got := srv.MicRMS(); got != 0.8 {
		t.Fatalf("MicRMS() = %v, want 0.8", got)
	}
	if got := micLevelStatus(t, srv)["audioMicRms"]; got != float64(0.8) {
		t.Fatalf("/api/status audioMicRms = %v, want 0.8", got)
	}

	if err := client.CloseWithError(0, "done"); err != nil {
		t.Fatalf("client close: %v", err)
	}
	micLevelWaitFor(t, "MicRMS to drop to 0 after normal disconnect", func() bool {
		return srv.MicRMS() == 0
	})
	if srv.Connected() {
		t.Fatal("server still reports a connected session after disconnect")
	}
	if got := micLevelStatus(t, srv)["audioMicRms"]; got != float64(0) {
		t.Fatalf("/api/status audioMicRms after disconnect = %v, want 0", got)
	}
}

// TestMicLevelTakeoverStartsAtZeroAndOldCleanupKeepsNewLevel proves a
// takeover installs the new session at a 0 meter level, and that the
// replaced session's deferred cleanup (which runs after the new level is
// published) does not clear the new headset's level.
func TestMicLevelTakeoverStartsAtZeroAndOldCleanupKeepsNewLevel(t *testing.T) {
	logBuf := &micLevelLog{}
	srv := startPhase9Server(t, ServerConfig{
		Token:        phase9SessionToken,
		DisableTrace: true,
		Logger:       slog.New(slog.NewTextHandler(logBuf, nil)),
	})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	tr := phase12Dialer()
	defer func() { _ = tr.Close() }()
	wtURL := "https://" + srv.WTAddr() + "/q72b?token=" + phase9SessionToken

	client1, _, err := phase9Dial(ctx, tr, wtURL, "")
	if err != nil {
		t.Fatalf("client 1 Dial: %v", err)
	}
	defer func() { _ = client1.CloseWithError(0, "done") }()
	phase9WaitSessGen(t, srv, 1)
	srv.SetMicRMS(0.8)

	client2, resp2, err := phase9Dial(ctx, tr, wtURL, "")
	if err != nil {
		t.Fatalf("client 2 Dial: %v", err)
	}
	defer func() { _ = client2.CloseWithError(0, "done") }()
	if resp2 == nil || resp2.StatusCode < 200 || resp2.StatusCode >= 300 {
		t.Fatalf("client 2 handshake status = %v, want 2xx", resp2)
	}
	phase9WaitSessGen(t, srv, 2)
	// Install clears the meter under s.mu before the new generation is
	// observable, so it is already 0 here; no live packet has arrived yet.
	if got := srv.MicRMS(); got != 0 {
		t.Fatalf("MicRMS() at takeover install = %v, want 0", got)
	}

	// A level for the new headset, published before the old handler's
	// deferred cleanup runs, must survive that cleanup.
	srv.SetMicRMS(0.6)
	micLevelWaitFor(t, "old session cleanup (viewer disconnected log)", func() bool {
		return strings.Contains(logBuf.String(), "viewer disconnected")
	})
	if got := srv.MicRMS(); got != 0.6 {
		t.Fatalf("MicRMS() after old cleanup = %v, want 0.6 (new headset level kept)", got)
	}
}

// TestMicMuteLatchSurvivesNormalDisconnect proves clearing the meter on
// disconnect does not clear the clinician mute latch.
func TestMicMuteLatchSurvivesNormalDisconnect(t *testing.T) {
	srv := startPhase9Server(t, ServerConfig{Token: phase9SessionToken, DisableTrace: true})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	tr := phase12Dialer()
	defer func() { _ = tr.Close() }()

	client, _, err := phase9Dial(ctx, tr, "https://"+srv.WTAddr()+"/q72b?token="+phase9SessionToken, "")
	if err != nil {
		t.Fatalf("client Dial: %v", err)
	}
	defer func() { _ = client.CloseWithError(0, "done") }()
	phase9WaitSessGen(t, srv, 1)

	srv.SetMicRMS(0.8)
	srv.SetMicMuted(true)

	if err := client.CloseWithError(0, "done"); err != nil {
		t.Fatalf("client close: %v", err)
	}
	micLevelWaitFor(t, "MicRMS to drop to 0 after disconnect", func() bool {
		return srv.MicRMS() == 0
	})
	if !srv.MicMuted() {
		t.Fatal("MicMuted() = false after disconnect, want mute latch to survive")
	}
	st := micLevelStatus(t, srv)
	if st["audioMicMuted"] != true || st["audioMicRms"] != float64(0) {
		t.Fatalf("/api/status after disconnect = muted:%v rms:%v, want true/0", st["audioMicMuted"], st["audioMicRms"])
	}
}
