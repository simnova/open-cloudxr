package urlbridge

import (
	"context"
	"strings"
	"testing"
	"time"
)

// startAutoEnter starts a relaunching bridge with AutoEnterVR on, fast
// injected retry intervals, and extra fake-browser commands (such as
// "evalafter 35") sent before the fake starts serving CDP, so the
// evaluate-reply behaviour is armed before the first click attempt.
// The target URL carries a query secret on purpose: the slow-entry warning
// must never log it (or the bridge token).
func startAutoEnter(t *testing.T, settings autoEnterSettings, fakeCmds ...string) (*supervised, *fakeChrome) {
	t.Helper()
	logs := &logBuffer{}
	chromes := newFakeChromes(t)
	b, err := New(Config{
		TargetURL:   "https://example.com/start?session=query-secret-123",
		ChromeBin:   chromes.bin,
		Relaunch:    true,
		AutoEnterVR: true,
		Logger:      logs.logger(),
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	b.policy.initialDelay = 5 * time.Millisecond
	b.autoEnter = settings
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
	first := chromes.accept(t, 10*time.Second)
	if first == nil {
		t.Fatal("host browser was not launched")
	}
	for _, cmd := range fakeCmds {
		first.do(cmd)
	}
	first.do("serve")
	first.untilNavigate(t)
	if err := <-started; err != nil {
		t.Fatalf("Start: %v", err)
	}
	return &supervised{Bridge: b, chromes: chromes, logs: logs, cancel: cancel}, first
}

func fastAutoEnter(warnAfter time.Duration) autoEnterSettings {
	return autoEnterSettings{
		interval:     2 * time.Millisecond,
		slowInterval: 2 * time.Millisecond,
		warnAfter:    warnAfter,
		evalTimeout:  time.Second,
	}
}

// evalCollector consumes fake-browser CDP events and counts Runtime.evaluate
// calls (the auto-enter click attempts).
type evalCollector struct {
	c     *fakeChrome
	total int
}

func (e *evalCollector) poll(d time.Duration, want int) {
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		select {
		case ev := <-e.c.events:
			if ev.Method == "Runtime.evaluate" {
				e.total++
			}
			continue
		default:
		}
		if want > 0 && e.total >= want {
			return
		}
		time.Sleep(time.Millisecond)
	}
}

// waitFor blocks until at least want evaluates have been seen in total.
func (e *evalCollector) waitFor(t *testing.T, want int) {
	t.Helper()
	e.poll(10*time.Second, want)
	if e.total < want {
		t.Fatalf("only %d Runtime.evaluate calls, want at least %d", e.total, want)
	}
}

// drainFor consumes events for d and returns how many additional evaluates
// arrived during the window.
func (e *evalCollector) drainFor(d time.Duration) int {
	before := e.total
	e.poll(d, 0)
	return e.total - before
}

func (b *Bridge) autoEnterLoopCtx() context.Context {
	b.autoEnterMu.Lock()
	defer b.autoEnterMu.Unlock()
	return b.autoEnterCtx
}

// Late activation: a cold page whose button stays disabled past the old
// 30-try cap must still be entered once its session becomes active.
func TestAutoEnterKeepsTryingPastThirtyUntilActive(t *testing.T) {
	_, first := startAutoEnter(t, fastAutoEnter(time.Hour), "evalafter 35")
	collector := &evalCollector{c: first}
	// 35 WAITING answers, then ACTIVE on the 36th evaluate: past the old cap.
	collector.waitFor(t, 36)
}

// Stop after active: once ACTIVE is seen the loop must not send further
// evaluates, so a session the page or user later ends is not re-entered.
func TestAutoEnterStopsAfterActive(t *testing.T) {
	s, first := startAutoEnter(t, fastAutoEnter(time.Hour), "evalafter 0")
	collector := &evalCollector{c: first}
	collector.waitFor(t, 1)
	if extra := collector.drainFor(150 * time.Millisecond); extra != 0 {
		t.Fatalf("%d evaluates after the session was active, want 0", extra)
	}
	s.requireLogged(t, "VR session active", 1)
}

// Slow entry: exactly one warning after warnAfter, retries keep going, and
// the warning line carries no URL query string or bridge token.
func TestAutoEnterWarnsOnceWhenSlow(t *testing.T) {
	settings := fastAutoEnter(50 * time.Millisecond)
	s, first := startAutoEnter(t, settings, "evalafter -1")
	collector := &evalCollector{c: first}
	s.logs.waitFor(t, "has not become active")
	collector.waitFor(t, 60)
	if extra := collector.drainFor(60 * time.Millisecond); extra == 0 {
		t.Fatal("auto-enter stopped trying after the warning")
	}
	s.requireLogged(t, "has not become active", 1)
	for _, line := range strings.Split(s.logs.String(), "\n") {
		if !strings.Contains(line, "has not become active") {
			continue
		}
		if strings.Contains(line, "query-secret") || strings.Contains(line, testBridgeToken) {
			t.Fatalf("slow-entry warning leaks credentials: %s", line)
		}
	}
}

// Response routing: a waiting evaluate receives its string value (Chrome
// may space the JSON), and responses nobody waits on fall through.
func TestHandleCDPResponseRoutesEvaluateResult(t *testing.T) {
	b := &Bridge{}
	s := &chromeSession{}
	ch := make(chan cdpEvalResult, 1)
	b.cdpPending = map[cdpCallKey]chan cdpEvalResult{{session: s, id: 7}: ch}

	msg := []byte(`{"id": 7, "result": {"result": {"type": "string", "value": "ACTIVE"}}}`)
	if !b.handleCDPResponse(s, msg) {
		t.Fatal("response for a pending evaluate was not consumed")
	}
	select {
	case res := <-ch:
		if res.value != "ACTIVE" {
			t.Fatalf("routed value = %q, want ACTIVE", res.value)
		}
	default:
		t.Fatal("pending evaluate never received its result")
	}

	if b.handleCDPResponse(s, []byte(`{"id":99,"result":{}}`)) {
		t.Fatal("response with no waiter must fall through")
	}
	if b.handleCDPResponse(s, []byte(`{"method":"Runtime.consoleAPICalled","params":{}}`)) {
		t.Fatal("event must fall through")
	}
}

// Navigate replaces the loop: the previous loop's context is cancelled and
// only the new loop keeps evaluating.
func TestNavigateCancelsPreviousAutoEnterLoop(t *testing.T) {
	s, first := startAutoEnter(t, fastAutoEnter(time.Hour), "evalafter -1")
	collector := &evalCollector{c: first}
	collector.waitFor(t, 3)

	deadline := time.Now().Add(10 * time.Second)
	var firstCtx context.Context
	for time.Now().Before(deadline) {
		if firstCtx = s.autoEnterLoopCtx(); firstCtx != nil {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if firstCtx == nil {
		t.Fatal("no auto-enter loop registered after Start")
	}
	before := collector.total

	if _, err := s.Navigate(context.Background(), "https://example.com/second?session=query-secret-123"); err != nil {
		t.Fatalf("Navigate: %v", err)
	}
	select {
	case <-firstCtx.Done():
	case <-time.After(10 * time.Second):
		t.Fatal("previous auto-enter loop was not cancelled by Navigate")
	}

	// The replacement loop is registered and keeps trying on the new page.
	replaced := false
	deadline = time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if ctx := s.autoEnterLoopCtx(); ctx != nil && ctx != firstCtx {
			replaced = true
			break
		}
		time.Sleep(time.Millisecond)
	}
	if !replaced {
		t.Fatal("no replacement auto-enter loop after Navigate")
	}
	collector.waitFor(t, before+3)
}

func TestAutoEnterRestartsOnDocumentNavigation(t *testing.T) {
	s, first := startAutoEnter(t, fastAutoEnter(time.Hour), "evalafter 0")
	collector := &evalCollector{c: first}
	collector.waitFor(t, 1)
	collector.drainFor(50 * time.Millisecond)
	for _, event := range []string{
		`{"method":"Page.frameNavigated","params":{"frame":{"parentId":"main","url":"https://example.com/frame"}}}`,
		`{"method":"Page.navigatedWithinDocument","params":{"frameId":"main","url":"https://example.com/#hash"}}`,
		`{"method":"Page.frameNavigated","params":{"frame":{"url":"about:blank"}}}`,
	} {
		s.dispatchCDPMessage(s.session, []byte(event))
		if n := collector.drainFor(30 * time.Millisecond); n != 0 {
			t.Fatalf("ignored navigation caused %d evaluates", n)
		}
	}
	before := collector.total
	s.dispatchCDPMessage(s.session, []byte(`{"method":"Page.frameNavigated","params":{"frame":{"url":"https://example.com/reloaded"}}}`))
	collector.waitFor(t, before+1)
	if n := collector.drainFor(50 * time.Millisecond); n != 0 {
		t.Fatalf("new document did not stop at ACTIVE: %d", n)
	}
	s.cfg.AutoEnterVR = false
	s.dispatchCDPMessage(s.session, []byte(`{"method":"Page.frameNavigated","params":{"frame":{"url":"https://example.com/off"}}}`))
	if n := collector.drainFor(30 * time.Millisecond); n != 0 {
		t.Fatalf("disabled auto-enter caused %d evaluates", n)
	}
}
