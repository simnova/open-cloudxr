package urlbridge

import (
	"context"
	"encoding/binary"
	"errors"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

const testBridgeToken = "s3cret-bridge-nonce"

type supervised struct {
	*Bridge
	chromes *fakeChromes
	logs    *logBuffer
	cancel  context.CancelFunc // ends the context given to Start
}

// startSupervised starts a relaunching bridge and returns its first browser,
// already navigated. The backoff is short unless mod changes it.
func startSupervised(t *testing.T, mod func(*Bridge)) (*supervised, *fakeChrome) {
	t.Helper()
	logs := &logBuffer{}
	chromes := newFakeChromes(t)
	b, err := New(Config{
		TargetURL: "https://example.com/start",
		ChromeBin: chromes.bin,
		Relaunch:  true,
		Logger:    logs.logger(),
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	b.policy.initialDelay = 5 * time.Millisecond
	if mod != nil {
		mod(b)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() {
		cancel()
		_ = b.Close()
		requireNoBridgeGoroutines(t)
	})
	started := make(chan error, 1)
	go func() {
		started <- b.StartWithWSURL(ctx, WithBridgeToken("ws://127.0.0.1:1/api/url-bridge", testBridgeToken))
	}()
	first := chromes.next(t, "serve")
	first.untilNavigate(t)
	if err := <-started; err != nil {
		t.Fatalf("Start: %v", err)
	}
	return &supervised{Bridge: b, chromes: chromes, logs: logs, cancel: cancel}, first
}

// requireNoBridgeGoroutines fails if a goroutine still runs bridge code.
func requireNoBridgeGoroutines(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		buf := make([]byte, 1<<20)
		stacks := string(buf[:runtime.Stack(buf, true)])
		leaked := ""
		for _, g := range strings.Split(stacks, "\n\n")[1:] { // [0] is this goroutine
			if strings.Contains(g, "/urlbridge/supervisor.go") || strings.Contains(g, "/urlbridge/bridge.go") || strings.Contains(g, "/urlbridge/auto_enter.go") {
				leaked = g
			}
		}
		if leaked == "" {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("leaked goroutine:\n%s", leaked)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (s *supervised) requireLogged(t *testing.T, want string, times int) {
	t.Helper()
	if n := strings.Count(s.logs.String(), want); n != times {
		t.Fatalf("logged %q %d times, want %d:\n%s", want, n, times, s.logs.String())
	}
}

// requireBrowserLost waits for the lost-browser signal and checks its cause.
func (s *supervised) requireBrowserLost(t *testing.T, wantCause string) {
	t.Helper()
	select {
	case <-s.BrowserLost():
	case <-time.After(5 * time.Second):
		t.Fatalf("browser-lost signal never fired:\n%s", s.logs.String())
	}
	err := s.LostError()
	if err == nil {
		t.Fatal("BrowserLost fired but LostError is nil")
	}
	if wantCause != "" && !strings.Contains(err.Error(), wantCause) {
		t.Fatalf("LostError %q must contain cause %q", err, wantCause)
	}
	if strings.Contains(err.Error(), testBridgeToken) {
		t.Fatalf("LostError %q leaks the bridge token", err)
	}
	if strings.Contains(err.Error(), "https://example.com/start") {
		t.Fatalf("LostError %q leaks the target URL", err)
	}
}

// requireNoBrowserLost fails if a lost-browser signal was recorded.
func (s *supervised) requireNoBrowserLost(t *testing.T) {
	t.Helper()
	if err := s.LostError(); err != nil {
		t.Fatalf("LostError = %v, want nil (not a lost browser)", err)
	}
	select {
	case <-s.BrowserLost():
		t.Fatal("BrowserLost fired, want no lost browser")
	default:
	}
}

func (s *supervised) requireNoLaunch(t *testing.T) {
	t.Helper()
	if s.chromes.accept(t, 300*time.Millisecond) != nil {
		t.Fatalf("unexpected relaunch:\n%s", s.logs.String())
	}
}

func TestSupervisorRelaunchesAfterCrash(t *testing.T) {
	s, first := startSupervised(t, func(b *Bridge) {
		b.cfg.AssetCache = openCacheFor(t, "https://example.com")
	})
	if _, err := s.Navigate(context.Background(), "https://example.com/second"); err != nil {
		t.Fatalf("Navigate: %v", err)
	}
	first.untilNavigate(t)
	s.netMu.Lock()
	s.netPending = map[string]bool{"stale": true}
	s.netMu.Unlock()

	first.do("exit 3")
	second := s.chromes.next(t, "serve")
	first.requireGone(t)
	if second.UserDir == first.UserDir {
		t.Fatal("relaunch reused the temp profile")
	}

	var methods []string
	evs := second.untilNavigate(t)
	for _, ev := range evs {
		methods = append(methods, ev.Method)
		if ev.Method == "Page.addScriptToEvaluateOnNewDocument" {
			src, _ := ev.Params["source"].(string)
			if !strings.Contains(src, testBridgeToken) || !strings.Contains(src, "__opencloudxrShimInstalled") {
				t.Fatal("relaunch injected an incomplete shim")
			}
		}
	}
	want := "Page.enable Runtime.enable Page.setBypassCSP Page.addScriptToEvaluateOnNewDocument Network.enable Fetch.enable Page.navigate"
	if got := strings.Join(methods, " "); got != want {
		t.Fatalf("relaunch CDP sequence = %s\nwant %s", got, want)
	}
	if got := evs[len(evs)-1].Params["url"]; got != "https://example.com/second" {
		t.Fatalf("relaunch loaded %v, want the navigated URL", got)
	}
	s.logs.waitFor(t, "relaunched host Chromium")
	if pending, _, _ := s.NetworkSnapshot(); pending != 0 {
		t.Fatalf("%d requests of the dead browser still pending", pending)
	}
	s.requireLogged(t, "lost host Chromium", 1)
	s.requireLogged(t, `cause="process exited: exit status 3"`, 1)
	// A loss that will be relaunched is not a final browser loss.
	s.requireNoBrowserLost(t)

	_ = s.Close()
	second.requireGone(t)
	s.requireNoLaunch(t)
	s.requireLogged(t, "lost host Chromium", 1)
	s.requireLogged(t, testBridgeToken, 0)
}

func TestSupervisorRelaunchesAfterCDPLoss(t *testing.T) {
	for name, tc := range map[string]struct{ cmd, cause string }{
		"socket":   {"dropcdp", "CDP connection lost"},
		"renderer": {`emit {"method":"Inspector.targetCrashed","params":{}}`, "page renderer crashed"},
	} {
		t.Run(name, func(t *testing.T) {
			s, first := startSupervised(t, nil)
			first.do(tc.cmd)
			second := s.chromes.next(t, "serve")
			first.requireGone(t) // the browser itself was still alive
			second.untilNavigate(t)
			s.requireLogged(t, "lost host Chromium", 1)
			s.requireLogged(t, tc.cause, 1)
		})
	}
}

func TestSupervisorStopsDuringBackoff(t *testing.T) {
	for name, stop := range map[string]func(*supervised){
		"close":  func(s *supervised) { _ = s.Close() },
		"cancel": func(s *supervised) { s.cancel(); <-s.done },
	} {
		t.Run(name, func(t *testing.T) {
			s, first := startSupervised(t, func(b *Bridge) {
				b.policy.initialDelay, b.policy.maxDelay = time.Hour, time.Hour
			})
			first.do("exit 0")
			s.logs.waitFor(t, "relaunching host Chromium")
			begin := time.Now()
			stop(s)
			if d := time.Since(begin); d > 2*time.Second {
				t.Fatalf("stopping took %v", d)
			}
			first.requireGone(t)
			s.requireNoLaunch(t)
		})
	}
}

func TestContextCancelStopsBrowserWithoutRelaunch(t *testing.T) {
	s, first := startSupervised(t, nil)
	s.cancel()
	<-s.done
	first.requireGone(t)
	s.requireNoLaunch(t)
	s.requireLogged(t, "lost host Chromium", 0)
}

func TestCloseDuringRelaunch(t *testing.T) {
	s, first := startSupervised(t, nil)
	first.do("exit 1")
	second := s.chromes.accept(t, 10*time.Second) // never serves CDP
	if second == nil {
		t.Fatal("no relaunch")
	}
	_ = s.Close()
	second.requireGone(t)
	s.requireNoLaunch(t)
}

func TestSupervisorGivesUpAtRetryCap(t *testing.T) {
	s, first := startSupervised(t, func(b *Bridge) { b.policy.maxAttempts = 3 })
	first.do("exit 1")
	// One relaunch comes up and dies again at once: it must not reset the cap.
	second := s.chromes.next(t, "serve")
	second.untilNavigate(t)
	s.logs.waitFor(t, "relaunched host Chromium")
	second.do("exit 1")
	for range 2 {
		s.chromes.next(t, "exit 7")
	}
	s.logs.waitFor(t, "gave up")
	<-s.done
	// Giving up is a final loss: waiters on BrowserLost must wake.
	s.requireBrowserLost(t, "exit status 1")
	s.requireNoLaunch(t)
	s.requireLogged(t, "level=ERROR", 1)
	s.requireLogged(t, "exit status 7", 2)
	if _, err := s.Navigate(context.Background(), "https://example.com/late"); err == nil {
		t.Fatal("Navigate succeeded with no browser and no relaunch to come")
	}
}

func TestSupervisorResetsRetriesAfterStableRun(t *testing.T) {
	s, chrome := startSupervised(t, func(b *Bridge) {
		b.policy.maxAttempts, b.policy.stableAfter = 1, 0
	})
	for range 3 {
		chrome.do("exit 1")
		chrome = s.chromes.next(t, "serve")
		chrome.untilNavigate(t)
	}
	s.requireLogged(t, "gave up", 0)
}

func TestNavigateWhileBrowserIsDown(t *testing.T) {
	s, first := startSupervised(t, func(b *Bridge) { b.policy.initialDelay = 500 * time.Millisecond })
	first.do("exit 1")
	s.logs.waitFor(t, "relaunching host Chromium")
	if _, err := s.Navigate(context.Background(), "https://example.com/queued"); err != nil {
		t.Fatalf("Navigate: %v", err)
	}
	evs := s.chromes.next(t, "serve").untilNavigate(t)
	if got := evs[len(evs)-1].Params["url"]; got != "https://example.com/queued" {
		t.Fatalf("relaunch loaded %v", got)
	}
}

func TestLossWithoutRelaunchIsLoggedOnce(t *testing.T) {
	s, first := startSupervised(t, func(b *Bridge) { b.cfg.Relaunch = false })
	first.do("exit 4")
	<-s.done
	first.requireGone(t)
	s.requireNoLaunch(t)
	s.requireLogged(t, "lost host Chromium", 1)
	s.requireLogged(t, "exit status 4", 1)
}

// TestSupervisorSignalsBrowserLostWithoutRelaunch covers every way the
// browser can die under prefetch (which never relaunches): process exit, CDP
// connection loss, and a renderer crash. Each must fire BrowserLost promptly
// with the cause, end the supervisor, and not relaunch.
func TestSupervisorSignalsBrowserLostWithoutRelaunch(t *testing.T) {
	for name, tc := range map[string]struct{ cmd, cause string }{
		"process exit":   {"exit 3", "process exited: exit status 3"},
		"cdp loss":       {"dropcdp", "CDP connection lost"},
		"renderer crash": {`emit {"method":"Inspector.targetCrashed","params":{}}`, "page renderer crashed"},
	} {
		t.Run(name, func(t *testing.T) {
			s, first := startSupervised(t, func(b *Bridge) { b.cfg.Relaunch = false })
			first.do(tc.cmd)
			s.requireBrowserLost(t, tc.cause)
			<-s.done
			first.requireGone(t)
			s.requireNoLaunch(t)
			s.requireLogged(t, "lost host Chromium", 1)
		})
	}
}

func TestSupervisorCloseIsNotBrowserLost(t *testing.T) {
	s, first := startSupervised(t, func(b *Bridge) { b.cfg.Relaunch = false })
	_ = s.Close()
	<-s.done
	first.requireGone(t)
	s.requireNoBrowserLost(t)
	s.requireLogged(t, "lost host Chromium", 0)
}

func TestSupervisorContextCancelIsNotBrowserLost(t *testing.T) {
	s, first := startSupervised(t, func(b *Bridge) { b.cfg.Relaunch = false })
	s.cancel()
	<-s.done
	first.requireGone(t)
	s.requireNoBrowserLost(t)
	s.requireLogged(t, "lost host Chromium", 0)
}

func TestBrowserLostErrorRedactsBridgeToken(t *testing.T) {
	logs := &logBuffer{}
	b, err := New(Config{
		TargetURL: "https://example.com/start?secret=query",
		Logger:    logs.logger(),
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	b.cfg.BridgeWSURL = WithBridgeToken("ws://127.0.0.1:1/api/url-bridge", testBridgeToken)
	b.setBrowserLost(errors.New("CDP connection lost: ws://127.0.0.1:1/api/url-bridge?token=" + testBridgeToken))
	lost := b.LostError()
	if lost == nil {
		t.Fatal("LostError is nil after setBrowserLost")
	}
	if strings.Contains(lost.Error(), testBridgeToken) {
		t.Fatalf("LostError %q leaks the bridge token", lost)
	}
	if !strings.Contains(lost.Error(), "REDACTED") || !strings.Contains(lost.Error(), "CDP connection lost") {
		t.Fatalf("LostError %q must keep the redacted cause", lost)
	}
	select {
	case <-b.BrowserLost():
	default:
		t.Fatal("BrowserLost not closed after setBrowserLost")
	}
	// A second loss must neither panic (double close) nor overwrite the first.
	b.setBrowserLost(errors.New("second cause"))
	if got := b.LostError(); got.Error() != lost.Error() {
		t.Fatalf("second setBrowserLost overwrote %q with %q", lost, got)
	}
}

func TestStartFailureLeavesNothingBehind(t *testing.T) {
	chromes := newFakeChromes(t)
	b, err := New(Config{TargetURL: "https://example.com/", ChromeBin: chromes.bin, Relaunch: true, Logger: (&logBuffer{}).logger()})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	started := make(chan error, 1)
	go func() { started <- b.Start(context.Background()) }()
	c := chromes.next(t, "exit 5")
	if err := <-started; err == nil || !strings.Contains(err.Error(), "exit status 5") {
		t.Fatalf("Start err = %v, want the exit status", err)
	}
	c.requireGone(t)
	requireNoBridgeGoroutines(t)
}

func TestPageConsoleLogRedactsBridgeToken(t *testing.T) {
	s, first := startSupervised(t, nil)
	first.do(`emit {"method":"Runtime.consoleAPICalled","params":{"args":[{"value":"[opencloudxr-urlbridge] connected"},{"value":"ws://x/?token=` + testBridgeToken + `"}]}}`)
	s.logs.waitFor(t, "REDACTED")
	s.requireLogged(t, testBridgeToken, 0)
}

func TestReconnectReplaysRenderState(t *testing.T) {
	s, first := startSupervised(t, nil)
	srv := httptest.NewServer(s.Handler())
	defer srv.Close()
	dialShim := func() *WSConn {
		t.Helper()
		ws, err := DialWS(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http"))
		if err != nil {
			t.Fatalf("DialWS: %v", err)
		}
		t.Cleanup(func() { _ = ws.Close() })
		_ = ws.conn.SetReadDeadline(time.Now().Add(10 * time.Second))
		return ws
	}
	read := func(ws *WSConn, typ byte) []byte {
		t.Helper()
		_, msg, err := ws.ReadMessage()
		if err != nil {
			t.Fatalf("shim read: %v", err)
		}
		if msg[0] != typ {
			t.Fatalf("shim got message 0x%02x, want 0x%02x", msg[0], typ)
		}
		return msg
	}
	push := func() bool {
		var m [16]float32
		return s.PushPose(1, 1, m, m, m, m, &[2]encoder.HandState{})
	}
	eventually := func(what string, ok func() bool) {
		t.Helper()
		for deadline := time.Now().Add(10 * time.Second); !ok(); time.Sleep(time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal(errors.New("timed out: " + what))
			}
		}
	}

	shim := dialShim()
	eventually("shim connect", func() bool { return s.PushRenderControl(80, true, int(AutoDRSPaused)) })
	read(shim, 0x05)
	if !s.UpdateBitrate(20_000_000) {
		t.Fatal("UpdateBitrate failed")
	}
	read(shim, 0x05)

	first.do("exit 1")
	_ = shim.Close() // the page dies with its browser
	eventually("page loss", func() bool { return !push() })
	// Bitrate control keeps running while the page is away.
	s.UpdateBitrate(12_000_000)
	s.chromes.next(t, "serve").untilNavigate(t)

	shim = dialShim()
	ctrl := read(shim, 0x05)
	if ctrl[3] != ctrlFlagBitrate|ctrlFlagScale|ctrlFlagAuto {
		t.Fatalf("replay flags = %d", ctrl[3])
	}
	if bps := binary.LittleEndian.Uint32(ctrl[8:12]); bps != 12_000_000 {
		t.Fatalf("replayed bitrate = %d", bps)
	}
	if pct := binary.LittleEndian.Uint16(ctrl[12:14]); pct != 80 || ctrl[14] != AutoDRSPaused {
		t.Fatalf("replayed scale=%d auto=%d", pct, ctrl[14])
	}
	if !push() {
		t.Fatal("pose not delivered to the new page")
	}
	if flags := binary.LittleEndian.Uint32(read(shim, 0x01)[20:24]); flags&1 == 0 {
		t.Fatal("first pose for the new page does not force an IDR")
	}
}

func TestRelaunchPolicyDelay(t *testing.T) {
	p := relaunchPolicy{initialDelay: 500 * time.Millisecond, maxDelay: 3 * time.Second}
	for attempt, want := range []time.Duration{500 * time.Millisecond, time.Second, 2 * time.Second, 3 * time.Second, 3 * time.Second} {
		if got := p.delay(attempt); got != want {
			t.Fatalf("delay(%d) = %v, want %v", attempt, got, want)
		}
	}
	if got := defaultRelaunchPolicy.delay(1000); got != defaultRelaunchPolicy.maxDelay {
		t.Fatalf("delay is not bounded: %v", got)
	}
}

func TestOversizedCDPMessageKeepsBrowser(t *testing.T) {
	s, first := startSupervised(t, nil)
	first.do("emitlarge")
	first.do(`emit {"method":"Runtime.consoleAPICalled","params":{"args":[{"value":"[opencloudxr-urlbridge] still here"}]}}`)
	s.logs.waitFor(t, "still here")
	s.requireLogged(t, "skipped an oversized CDP message", 1)
	s.requireLogged(t, "lost host Chromium", 0)
}

func TestRelaunchEntersVRAgain(t *testing.T) {
	s, first := startSupervised(t, func(b *Bridge) { b.cfg.AutoEnterVR = true })
	first.do("exit 1")
	second := s.chromes.next(t, "serve")
	second.untilNavigate(t)
	select {
	case ev := <-second.events:
		if ev.Method != "Runtime.evaluate" {
			t.Fatalf("got %s, want the enter-VR click", ev.Method)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("relaunched page was not asked to enter VR")
	}
}
