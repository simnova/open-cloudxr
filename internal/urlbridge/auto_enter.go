package urlbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"time"
)

// Auto-enter VR for --url pages.
//
// The previous loop fired Runtime.evaluate 30 times at 900 ms intervals and
// gave up silently after ~27 s, discarding every response, so Go never knew
// whether entry worked. A slow page (the clinic demo keeps #VRButton
// disabled until its assets load; one missed asset can take up to two
// minutes) therefore outlasted the loop and the headset never got a picture.
//
// This loop instead waits for each evaluate response: it retries until the
// page reports an active session, the loop is replaced by Navigate, or the
// browser session ends. Once a session has been active on a page the loop
// stops for that page, so a session the page or user ends is not re-entered.
// After warnAfter without an active session it logs one warning (never the
// target URL, so no query string or token can leak) and slows the retry
// rate. Nothing here runs on the 90 Hz pose/frame path: evaluates ride the
// separate CDP pump connection at retry cadence.

// autoEnterClickJS reports ACTIVE without clicking when a session is already
// active, clicks the first plausible Enter-VR control otherwise, and reports
// WAITING when none is clickable yet. Clicking a still-disabled button is a
// no-op; the next retry (after assets load) does the real entry. A plain button
// or link, found only by its text, is clicked at most 30 times per page: it may
// not be an Enter-VR control at all.
const autoEnterClickJS = `(() => {
		if (window.__opencloudxrBridgeStats && window.__opencloudxrBridgeStats().sessionActive) return 'ACTIVE';
		const selectors = [
			'#VRButton', '#ARButton', '#XRButton', '.webxr-button', '.babylonVRiconbtn',
			'.a-enter-vr-button', '.sse-vrMode', '[data-vr-button]', 'button', 'a'
		];
		for (const sel of selectors) {
			for (const el of document.querySelectorAll(sel)) {
				const txt = (el.textContent || el.getAttribute('aria-label') || el.title || '').trim();
				if (sel !== 'button' && sel !== 'a') {
					el.click();
					return 'CLICKED:' + sel;
				}
				if (/^(vr|ar|webxr)$/i.test(txt) || /\b(enter|start)\s*(vr|ar|xr)\b/i.test(txt)) {
					const clicks = window.__opencloudxrAutoEnterClicks || 0;
					if (el.disabled || clicks >= 30) continue;
					window.__opencloudxrAutoEnterClicks = clicks + 1;
					el.click();
					return 'CLICKED:' + txt;
				}
			}
		}
		return 'WAITING';
	})()`

// autoEnterSettings controls the auto-enter-VR retry loop. The zero value
// selects production defaults via normalized. Tests override the intervals
// on a Bridge before Start so retries run in milliseconds.
type autoEnterSettings struct {
	interval     time.Duration // retry interval before warnAfter
	slowInterval time.Duration // retry interval after warnAfter
	warnAfter    time.Duration // log one warning once VR has been inactive this long
	evalTimeout  time.Duration // max wait for one Runtime.evaluate response
}

const (
	autoEnterDefaultInterval     = 900 * time.Millisecond
	autoEnterDefaultSlowInterval = 3 * time.Second
	autoEnterDefaultWarnAfter    = 30 * time.Second
	autoEnterDefaultEvalTimeout  = 5 * time.Second
)

func (s autoEnterSettings) normalized() autoEnterSettings {
	if s.interval <= 0 {
		s.interval = autoEnterDefaultInterval
	}
	if s.slowInterval <= 0 {
		s.slowInterval = autoEnterDefaultSlowInterval
	}
	if s.warnAfter <= 0 {
		s.warnAfter = autoEnterDefaultWarnAfter
	}
	if s.evalTimeout <= 0 {
		s.evalTimeout = autoEnterDefaultEvalTimeout
	}
	return s
}

// cdpCallKey identifies one in-flight CDP command on one browser session.
// Session matters because command IDs restart at 1 on a relaunched browser.
type cdpCallKey struct {
	session *chromeSession
	id      int
}

// cdpEvalResult is the string value of a Runtime.evaluate response ("" when
// the evaluation errored or returned a non-string).
type cdpEvalResult struct {
	value string
}

var errAutoEnterEvalTimeout = errors.New("urlbridge: Runtime.evaluate timed out")

// startAutoEnterLoop starts the single auto-enter loop for a browser session,
// cancelling any previous loop (from launch or an earlier Navigate) so only
// one runs per session. The loop ends when its context does — replacement,
// or the session ending — and is waited on by chromeSession.end, so Close
// cannot leak it.
func (b *Bridge) startAutoEnterLoop(s *chromeSession) {
	if s == nil {
		return
	}
	loopCtx, cancel := context.WithCancel(s.ctx)
	b.autoEnterMu.Lock()
	b.autoEnterGen++
	gen := b.autoEnterGen
	prev := b.autoEnterCancel
	b.autoEnterCtx = loopCtx
	b.autoEnterCancel = cancel
	settings := b.autoEnter.normalized()
	b.autoEnterMu.Unlock()
	if prev != nil {
		prev()
	}
	s.spawn(func() {
		defer cancel()
		b.runAutoEnterLoop(loopCtx, s, settings)
		b.clearAutoEnterLoop(gen)
	})
}

// clearAutoEnterLoop unregisters a finished loop, unless a newer loop has
// already replaced it.
func (b *Bridge) clearAutoEnterLoop(gen uint64) {
	b.autoEnterMu.Lock()
	defer b.autoEnterMu.Unlock()
	if b.autoEnterGen == gen {
		b.autoEnterCtx = nil
		b.autoEnterCancel = nil
	}
}

// runAutoEnterLoop retries entering VR until the page session is active.
func (b *Bridge) runAutoEnterLoop(ctx context.Context, s *chromeSession, settings autoEnterSettings) {
	start := time.Now()
	warned := false
	ticker := time.NewTicker(settings.interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		value, _ := b.evaluateAutoEnter(ctx, s, settings)
		if ctx.Err() != nil {
			return
		}
		if value == "ACTIVE" {
			// Stop for this page: never re-enter a session the page or
			// user ends later. A Navigate or relaunch starts a new loop.
			b.log.Info("urlbridge VR session active; stopping auto-enter retries")
			return
		}
		if !warned && time.Since(start) >= settings.warnAfter {
			warned = true
			// No URL here by design: query strings can carry tokens.
			b.log.Warn("urlbridge VR session has not become active yet; will keep trying to enter VR",
				"elapsed", time.Since(start).Round(time.Second))
			ticker.Reset(settings.slowInterval)
		}
	}
}

// evaluateAutoEnter sends one Runtime.evaluate and waits for its response.
// chromeSession.call in supervisor.go is fire-and-forget, so this allocates
// the command ID from the same sequence, registers a waiter before writing,
// and lets dispatchCDPMessage route the response back via handleCDPResponse.
func (b *Bridge) evaluateAutoEnter(ctx context.Context, s *chromeSession, settings autoEnterSettings) (string, error) {
	if s == nil || s.cdp == nil {
		return "", errors.New("urlbridge: no CDP connection for auto-enter evaluate")
	}
	s.mu.Lock()
	s.seq++
	id := s.seq
	s.mu.Unlock()

	key := cdpCallKey{session: s, id: id}
	ch := make(chan cdpEvalResult, 1)
	b.cdpMu.Lock()
	if b.cdpPending == nil {
		b.cdpPending = make(map[cdpCallKey]chan cdpEvalResult)
	}
	b.cdpPending[key] = ch
	b.cdpMu.Unlock()
	defer func() {
		b.cdpMu.Lock()
		delete(b.cdpPending, key)
		b.cdpMu.Unlock()
	}()

	raw, err := json.Marshal(map[string]any{
		"id":     id,
		"method": "Runtime.evaluate",
		"params": map[string]any{
			"expression":    autoEnterClickJS,
			"userGesture":   true,
			"returnByValue": true,
		},
	})
	if err != nil {
		return "", err
	}
	if err := s.cdp.WriteText(raw); err != nil {
		return "", err
	}

	timer := time.NewTimer(settings.evalTimeout)
	defer timer.Stop()
	select {
	case res := <-ch:
		return res.value, nil
	case <-ctx.Done():
		return "", ctx.Err()
	case <-timer.C:
		return "", errAutoEnterEvalTimeout
	}
}

// handleCDPResponse routes a CDP command response to a waiting
// evaluateAutoEnter call, reporting whether it consumed the message.
// Messages with no registered waiter fall through to the existing handling.
func (b *Bridge) handleCDPResponse(s *chromeSession, msg []byte) bool {
	// Cheap pre-filter: command responses carry a top-level "id" (Chrome
	// may or may not put a space after the colon).
	if !bytes.Contains(msg, []byte(`"id"`)) {
		return false
	}
	var head struct {
		ID *int `json:"id"`
	}
	if err := json.Unmarshal(msg, &head); err != nil || head.ID == nil {
		return false
	}
	key := cdpCallKey{session: s, id: *head.ID}
	b.cdpMu.Lock()
	ch, ok := b.cdpPending[key]
	b.cdpMu.Unlock()
	if !ok {
		return false
	}
	var resp struct {
		Result struct {
			Result struct {
				Value json.RawMessage `json:"value"`
			} `json:"result"`
		} `json:"result"`
	}
	value := ""
	if err := json.Unmarshal(msg, &resp); err == nil && len(resp.Result.Result.Value) > 0 {
		var str string
		if err := json.Unmarshal(resp.Result.Result.Value, &str); err == nil {
			value = str
		}
	}
	select {
	case ch <- cdpEvalResult{value: value}:
	default:
	}
	return true
}
