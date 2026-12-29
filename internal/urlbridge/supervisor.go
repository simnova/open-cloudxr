package urlbridge

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// relaunchPolicy bounds how hard the supervisor tries to bring the host
// browser back.
type relaunchPolicy struct {
	initialDelay time.Duration // doubles on every consecutive attempt
	maxDelay     time.Duration
	maxAttempts  int
	// stableAfter is how long a browser must live before its loss counts as a
	// new incident. A page that crashes sooner keeps using up maxAttempts.
	stableAfter time.Duration
}

var defaultRelaunchPolicy = relaunchPolicy{
	initialDelay: 500 * time.Millisecond,
	maxDelay:     10 * time.Second,
	maxAttempts:  6,
	stableAfter:  time.Minute,
}

func (p relaunchPolicy) delay(attempt int) time.Duration {
	d := p.initialDelay
	for ; attempt > 0 && d < p.maxDelay; attempt-- {
		d *= 2
	}
	return min(d, p.maxDelay)
}

const (
	// launchTimeout covers one whole launch, including CDP calls that would
	// otherwise block on a hung browser.
	launchTimeout = 30 * time.Second
	// exitGrace lets a dying process report its exit status before the loss is
	// blamed on the CDP socket, which closes first.
	exitGrace = 500 * time.Millisecond
	// profileRemoveTimeout outlasts browser helper processes that still write
	// to the profile for a moment after the main process is gone.
	profileRemoveTimeout = 2 * time.Second
)

// chromeSession is one launched browser process with its CDP connection and
// temporary profile. It ends when ctx does; context.Cause(ctx) says why.
// Ending it kills the process this session started, and no other.
type chromeSession struct {
	ctx     context.Context
	cancel  context.CancelCauseFunc
	started time.Time
	userDir string
	cdp     *WSConn       // set before the session is published, then immutable
	exited  chan struct{} // closed once cmd.Wait has returned

	mu     sync.Mutex
	seq    int
	ending bool
	wg     sync.WaitGroup
}

// startChromeProcess starts the browser. The goroutine here is the only caller
// of cmd.Wait for the process.
func startChromeProcess(ctx context.Context, bin, userDir string, args []string) (*chromeSession, error) {
	sctx, cancel := context.WithCancelCause(ctx)
	cmd := exec.CommandContext(sctx, bin, args...) //nolint:gosec // user-requested browser launch
	if err := cmd.Start(); err != nil {
		cancel(err)
		return nil, err
	}
	s := &chromeSession{ctx: sctx, cancel: cancel, started: time.Now(), userDir: userDir, exited: make(chan struct{})}
	go func() {
		defer close(s.exited)
		if err := cmd.Wait(); err != nil {
			cancel(fmt.Errorf("process exited: %w", err))
			return
		}
		cancel(errors.New("process exited: exit status 0"))
	}()
	return s, nil
}

// spawn runs f in a goroutine that end waits for. f must return soon after
// s.ctx is done.
func (s *chromeSession) spawn(f func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ending {
		return
	}
	s.wg.Go(f)
}

// end stops the session and returns once its process is reaped and its
// goroutines have finished.
func (s *chromeSession) end() {
	s.cancel(context.Canceled)
	s.mu.Lock()
	s.ending = true
	s.mu.Unlock()
	if s.cdp != nil {
		_ = s.cdp.Close()
	}
	<-s.exited
	s.wg.Wait()
}

func (s *chromeSession) call(method string, params map[string]any) error {
	s.mu.Lock()
	s.seq++
	id := s.seq
	s.mu.Unlock()
	msg := map[string]any{"id": id, "method": method}
	if params != nil {
		msg["params"] = params
	}
	raw, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	return s.cdp.WriteText(raw)
}

// skipOversized discards the next CDP message if it is too large for
// ReadMessage, and returns its size, or 0 if there was nothing to skip. A page
// can cause one, by logging a huge string for example, and that must not count
// as a lost connection. Chromium sends every message as one unmasked frame.
func (s *chromeSession) skipOversized() (uint64, error) {
	hdr, err := s.cdp.br.Peek(2)
	if err != nil {
		return 0, err
	}
	if hdr[1] != 127 { // only the 64-bit length form can exceed the cap
		return 0, nil
	}
	if hdr, err = s.cdp.br.Peek(10); err != nil {
		return 0, err
	}
	n := binary.BigEndian.Uint64(hdr[2:])
	if n <= wsMaxPayload || n > math.MaxInt32 {
		return 0, nil
	}
	_, err = s.cdp.br.Discard(10 + int(n))
	return n, err
}

// pump dispatches CDP messages until the connection or the page is lost.
func (s *chromeSession) pump(log *slog.Logger, dispatch func(msg []byte)) {
	for {
		skipped, err := s.skipOversized()
		if skipped > 0 && err == nil {
			log.Warn("urlbridge skipped an oversized CDP message", "bytes", skipped)
			continue
		}
		var msg []byte
		if err == nil {
			_, msg, err = s.cdp.ReadMessage()
		}
		if err != nil {
			select {
			case <-s.exited:
			case <-s.ctx.Done():
			case <-time.After(exitGrace):
			}
			s.cancel(fmt.Errorf("CDP connection lost: %w", err)) // no-op if the exit was reported
			return
		}
		if isTargetCrashed(msg) {
			s.cancel(errors.New("page renderer crashed"))
			return
		}
		dispatch(msg)
	}
}

// isTargetCrashed matches the event that says the tab's renderer died while
// the browser process and its CDP socket stayed up.
func isTargetCrashed(msg []byte) bool {
	if !bytes.Contains(msg, []byte("Inspector.targetCrashed")) {
		return false
	}
	var ev struct {
		Method string `json:"method"`
	}
	return json.Unmarshal(msg, &ev) == nil && ev.Method == "Inspector.targetCrashed"
}

// setSession publishes the live browser session, or nil between sessions.
func (b *Bridge) setSession(s *chromeSession) {
	b.mu.Lock()
	b.session = s
	b.mu.Unlock()
}

// endSession tears a session down and removes its profile.
func (b *Bridge) endSession(s *chromeSession) {
	b.setSession(nil)
	b.fetchEnabled.Store(false)
	s.end()
	b.removeProfile(s.userDir)
}

func (b *Bridge) removeProfile(dir string) {
	deadline := time.Now().Add(profileRemoveTimeout)
	for {
		err := os.RemoveAll(dir)
		if err == nil {
			return
		}
		if time.Now().After(deadline) {
			b.log.Warn("urlbridge could not remove temporary browser profile", "dir", dir, "err", err)
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// BrowserLost returns a channel that is closed when the supervisor has ended
// because the host browser was lost and will not be relaunched (process exit,
// CDP connection loss, or a renderer crash, in no-relaunch mode or after the
// relaunch cap ran out). It is not closed by a normal Close or context
// cancellation. Safe to call before or after Start.
func (b *Bridge) BrowserLost() <-chan struct{} {
	b.lostMu.Lock()
	defer b.lostMu.Unlock()
	if b.lostCh == nil {
		b.lostCh = make(chan struct{})
	}
	return b.lostCh
}

// LostError returns why the browser was lost, once BrowserLost fires, and nil
// otherwise. The cause text is passed through redact, so it carries no bridge
// token.
func (b *Bridge) LostError() error {
	b.lostMu.Lock()
	defer b.lostMu.Unlock()
	return b.lostErr
}

// setBrowserLost records the final browser loss and wakes BrowserLost waiters.
// Only the first loss counts; later calls are no-ops.
func (b *Bridge) setBrowserLost(cause error) {
	b.lostMu.Lock()
	defer b.lostMu.Unlock()
	if b.lostCh == nil {
		b.lostCh = make(chan struct{})
	}
	if b.lostErr != nil {
		return
	}
	msg := "host Chromium stopped"
	if cause != nil {
		msg += ": " + b.redact(cause.Error())
	}
	b.lostErr = errors.New(msg)
	close(b.lostCh)
}

// supervise owns the session until ctx is done, or until the browser is lost
// and may not (or can no longer) be relaunched.
func (b *Bridge) supervise(ctx context.Context, s *chromeSession) {
	defer b.relaunching.Store(false)
	attempts := 0
	var lastCause error
	for s != nil {
		<-s.ctx.Done()
		cause := context.Cause(s.ctx)
		lastCause = cause
		lived := time.Since(s.started)
		b.endSession(s)
		if ctx.Err() != nil {
			return
		}
		b.log.Warn("urlbridge lost host Chromium", "cause", b.redact(cause.Error()), "uptime", lived.Round(time.Millisecond))
		if !b.cfg.Relaunch {
			b.setBrowserLost(cause)
			return
		}
		if lived >= b.policy.stableAfter {
			attempts = 0
		}
		s = b.relaunch(ctx, &attempts)
	}
	// The loop only exits here when relaunch gave up (or ctx ended during
	// backoff). A deliberate shutdown is not a lost browser.
	if ctx.Err() == nil {
		b.setBrowserLost(lastCause)
	}
}

// relaunch returns the new session, or nil if ctx ended or the attempts ran out.
func (b *Bridge) relaunch(ctx context.Context, attempts *int) *chromeSession {
	for *attempts < b.policy.maxAttempts {
		delay := b.policy.delay(*attempts)
		*attempts++
		b.log.Info("urlbridge relaunching host Chromium", "attempt", *attempts, "maxAttempts", b.policy.maxAttempts, "delay", delay)
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil
		case <-timer.C:
		}
		s, err := b.launch(ctx)
		if err == nil {
			b.log.Info("urlbridge relaunched host Chromium", "attempt", *attempts)
			return s
		}
		if ctx.Err() != nil {
			return nil
		}
		b.log.Warn("urlbridge host Chromium relaunch failed", "attempt", *attempts, "err", b.redact(err.Error()))
	}
	b.log.Error("urlbridge gave up relaunching host Chromium; restart serve to resume rendering", "attempts", *attempts)
	return nil
}

// redact removes the loopback bridge token from text that is about to be
// logged. The shim prints its WebSocket URL to the page console, and the page
// itself can print anything.
func (b *Bridge) redact(s string) string {
	u, err := url.Parse(b.cfg.BridgeWSURL)
	if err != nil {
		return s
	}
	token := u.Query().Get(BridgeTokenQueryParam)
	if token == "" {
		return s
	}
	return strings.NewReplacer(token, "REDACTED", url.QueryEscape(token), "REDACTED").Replace(s)
}
