package encoder

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// Wait before the second, third, ... reopen attempt after a fault. The
	// first attempt is immediate.
	reopenBackoffMin = 250 * time.Millisecond
	reopenBackoffMax = 5 * time.Second
	// A replacement that fails sooner than this after recovering continues the
	// backoff instead of restarting it, so a flapping encoder cannot spin.
	reopenStableAfter = 10 * time.Second
	// Interval between log lines while reopening keeps failing.
	reopenLogEvery = 30 * time.Second
	// How long a canceled Reopen waits for an attempt that is already running;
	// opening an encoder and loading a scene cannot be interrupted.
	reopenCancelGrace = 2 * time.Second
)

// LiveSession is the part of Session that Live drives.
type LiveSession interface {
	StartupReport() string
	SubmitDemoPair(pairID uint64, ptsMicros int64, scene DemoSceneParams,
		leftC2W, leftProj, rightC2W, rightProj [16]float32) error
	SubmitScenePair(pairID uint64, ptsMicros int64, scene DemoSceneParams,
		leftC2W, leftProj, rightC2W, rightProj [16]float32) error
	LoadSceneWithOptions(scenePath string, opts SceneOptions) error
	SetBitrateDRL(eye, bps, drlBytes int, drlSec float64) error
	RequestKeyframe()
	AckLTRToken(eye int, token int64) bool
	RequestLTRRecovery(eye int) bool
	Stats() Stats
	Close() error
}

// LiveOpener opens one encoder session.
type LiveOpener func(Config, FrameHandler) (LiveSession, error)

func openLiveSession(cfg Config, onFrame FrameHandler) (LiveSession, error) {
	s, err := Open(cfg, onFrame)
	if err != nil {
		return nil, err // not s: a nil *Session is a non-nil LiveSession
	}
	return s, nil
}

// Live is an encoder session that can be replaced after a fatal fault while the
// headset stays connected. To the frame handler the replacements look like one
// session: codec epochs and LTR tokens keep increasing.
//
// SubmitDemoPair, SubmitScenePair, Faulted and Reopen belong to one goroutine,
// the frame loop. LoadSceneWithOptions comes before it starts and Close after
// it ends. The other methods may be called at any time, but Close and Reopen
// never from a frame handler.
type Live struct {
	cfg     Config
	onFrame FrameHandler
	open    LiveOpener
	log     *slog.Logger

	gen atomic.Pointer[liveGen]

	// Orders bitrate changes against publishing a replacement.
	rateMu sync.Mutex
	rates  [2]liveRate

	scenePath string // "" = no scene
	sceneOpts SceneOptions

	// Owned by the frame loop.
	recovering   bool // a fault was logged and its recovery was not
	attempts     int  // reopen attempts since the encoder was last stable
	faultAt      time.Time
	healthySince time.Time
	lastRetryLog time.Time
}

type liveRate struct {
	bps, drlBytes int
	drlSec        float64
}

// liveGen is one underlying session. Its codec epochs and LTR tokens start
// afresh, so the bases move them above everything its predecessors used.
type liveGen struct {
	sess      LiveSession
	epochBase uint32
	tokenBase int64
	nextToken atomic.Int64 // above every token delivered so far
	keyed     [2]atomic.Bool
	retired   atomic.Bool
	closed    atomic.Bool
}

func (g *liveGen) close() {
	if g.closed.CompareAndSwap(false, true) {
		_ = g.sess.Close()
	}
}

// OpenLive opens the first session. A nil open uses Open, and a nil log
// discards.
func OpenLive(cfg Config, onFrame FrameHandler, open LiveOpener, log *slog.Logger) (*Live, error) {
	if onFrame == nil {
		return nil, errors.New("encoder: frame handler is required")
	}
	if open == nil {
		open = openLiveSession
	}
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	l := &Live{cfg: cfg, onFrame: onFrame, open: open, log: log}
	g, err := l.openGen(0, 0)
	if err != nil {
		return nil, err
	}
	l.gen.Store(g)
	return l, nil
}

// openGen opens a session and loads the current scene into it.
func (l *Live) openGen(epochBase uint32, tokenBase int64) (*liveGen, error) {
	g := &liveGen{epochBase: epochBase, tokenBase: tokenBase}
	g.nextToken.Store(tokenBase)
	sess, err := l.open(l.cfg, func(f EncodedFrame) { l.deliver(g, f) })
	if err != nil {
		return nil, err
	}
	g.sess = sess
	if l.scenePath != "" {
		if err = sess.LoadSceneWithOptions(l.scenePath, l.sceneOpts); err != nil {
			g.close()
			return nil, fmt.Errorf("reload scene: %w", err)
		}
	}
	return g, nil
}

// deliver runs on encoder threads, for both eyes concurrently.
func (l *Live) deliver(g *liveGen, f EncodedFrame) {
	if g.retired.Load() {
		return
	}
	f.CodecEpoch += g.epochBase
	if f.HasLTRToken {
		f.LTRToken += g.tokenBase
		for next := g.nextToken.Load(); f.LTRToken >= next; next = g.nextToken.Load() {
			if g.nextToken.CompareAndSwap(next, f.LTRToken+1) {
				break
			}
		}
	}
	if f.Status == 0 && f.IsKey && (f.Eye == 0 || f.Eye == 1) {
		g.keyed[f.Eye].Store(true)
	}
	l.onFrame(f)
}

// StartupReport is Session.StartupReport of the current session.
func (l *Live) StartupReport() string { return l.gen.Load().sess.StartupReport() }

// LoadSceneWithOptions loads a scene and remembers it for replacements.
func (l *Live) LoadSceneWithOptions(scenePath string, opts SceneOptions) error {
	if err := l.gen.Load().sess.LoadSceneWithOptions(scenePath, opts); err != nil {
		return err
	}
	l.scenePath, l.sceneOpts = scenePath, opts
	return nil
}

// SubmitDemoPair is Session.SubmitDemoPair on the current session.
func (l *Live) SubmitDemoPair(pairID uint64, ptsMicros int64, scene DemoSceneParams,
	leftC2W, leftProj, rightC2W, rightProj [16]float32) error {
	g := l.gen.Load()
	err := g.sess.SubmitDemoPair(pairID, ptsMicros, scene, leftC2W, leftProj, rightC2W, rightProj)
	if l.recovering {
		l.noteRecovery(g)
	}
	return err
}

// SubmitScenePair is Session.SubmitScenePair on the current session.
func (l *Live) SubmitScenePair(pairID uint64, ptsMicros int64, scene DemoSceneParams,
	leftC2W, leftProj, rightC2W, rightProj [16]float32) error {
	g := l.gen.Load()
	err := g.sess.SubmitScenePair(pairID, ptsMicros, scene, leftC2W, leftProj, rightC2W, rightProj)
	if l.recovering {
		l.noteRecovery(g)
	}
	return err
}

// noteRecovery ends the outage once the replacement has delivered a good key
// frame for both eyes. Opening alone proves nothing.
func (l *Live) noteRecovery(g *liveGen) {
	if !g.keyed[0].Load() || !g.keyed[1].Load() {
		return
	}
	l.recovering = false
	l.healthySince = time.Now()
	l.log.Info("native encoder recovered; headset video resumed",
		"outage", l.healthySince.Sub(l.faultAt).Round(time.Millisecond), "attempts", l.attempts)
}

// SetBitrateDRL is Session.SetBitrateDRL. The value also applies to
// replacements, even when the current session is dead and refuses it.
func (l *Live) SetBitrateDRL(eye, bps, drlBytes int, drlSec float64) error {
	if eye < 0 || eye > 1 {
		return fmt.Errorf("encoder: eye must be 0 or 1, got %d", eye)
	}
	l.rateMu.Lock()
	defer l.rateMu.Unlock()
	l.rates[eye] = liveRate{bps: bps, drlBytes: drlBytes, drlSec: drlSec}
	return l.gen.Load().sess.SetBitrateDRL(eye, bps, drlBytes, drlSec)
}

// publish makes g the current session, at the current live bitrate.
func (l *Live) publish(g *liveGen) error {
	l.rateMu.Lock()
	defer l.rateMu.Unlock()
	var errs [2]error
	for eye, r := range l.rates {
		if r.bps > 0 { // else never changed: the Config bitrate still holds
			errs[eye] = g.sess.SetBitrateDRL(eye, r.bps, r.drlBytes, r.drlSec)
		}
	}
	l.gen.Store(g)
	return errors.Join(errs[:]...)
}

// RequestKeyframe is Session.RequestKeyframe. A replacement always starts with
// a key frame, so a request lost to a dead session does not matter.
func (l *Live) RequestKeyframe() { l.gen.Load().sess.RequestKeyframe() }

// AckLTRToken is Session.AckLTRToken. Tokens from a replaced session are void.
func (l *Live) AckLTRToken(eye int, token int64) bool {
	g := l.gen.Load()
	if token < g.tokenBase {
		return false
	}
	return g.sess.AckLTRToken(eye, token-g.tokenBase)
}

// RequestLTRRecovery is Session.RequestLTRRecovery on the current session.
func (l *Live) RequestLTRRecovery(eye int) bool { return l.gen.Load().sess.RequestLTRRecovery(eye) }

// Faulted reports whether the current session has failed for good. Call it when
// a submit returns an error other than ErrBusy.
func (l *Live) Faulted() bool { return l.gen.Load().sess.Stats().Bad }

// Reopen replaces a faulted session. It blocks, retrying with backoff, until a
// new session is in place, or returns ctx's error.
func (l *Live) Reopen(ctx context.Context) error {
	old := l.gen.Load()
	// Retire first: then no frame can be delivered with an epoch above st.Epoch.
	old.retired.Store(true)
	st := old.sess.Stats()
	epochBase := old.epochBase + st.Epoch

	now := time.Now()
	if l.recovering {
		l.logRetry(now, fmt.Errorf("replacement failed before both eyes had a key frame: %s", st.Error))
	} else {
		if now.Sub(l.healthySince) >= reopenStableAfter {
			l.attempts = 0
		}
		l.recovering = true
		l.faultAt = now
		l.lastRetryLog = time.Time{}
		l.log.Error("native encoder failed; reopening it", "err", st.Error)
	}

	for {
		if err := sleepCtx(ctx, reopenBackoff(l.attempts)); err != nil {
			return err
		}
		l.attempts++
		g, err := l.replace(ctx, old, epochBase)
		if ctx.Err() != nil && g == nil {
			return ctx.Err()
		}
		if err != nil {
			l.logRetry(time.Now(), err)
			continue
		}
		if err = l.publish(g); err != nil {
			l.logRetry(time.Now(), fmt.Errorf("restore live bitrate: %w", err))
		}
		return ctx.Err() // canceled meanwhile: Close closes g
	}
}

// replace closes old and opens its successor. Closing first waits for old's
// last callbacks, and two scenes never have to fit in GPU memory. The work runs
// in its own goroutine so that a stuck one cannot block shutdown; a session it
// opens too late is closed there.
func (l *Live) replace(ctx context.Context, old *liveGen, epochBase uint32) (*liveGen, error) {
	type result struct {
		g   *liveGen
		err error
	}
	done := make(chan result, 1)
	go func() {
		old.close()
		g, err := l.openGen(epochBase, old.nextToken.Load())
		if err == nil && ctx.Err() != nil {
			g.close()
			g, err = nil, ctx.Err()
		}
		done <- result{g, err}
	}()
	select {
	case r := <-done:
		return r.g, r.err
	case <-ctx.Done():
	}
	grace := time.NewTimer(reopenCancelGrace)
	defer grace.Stop()
	select {
	case r := <-done:
		return r.g, r.err // published if open, so that Close closes it
	case <-grace.C:
		return nil, ctx.Err()
	}
}

// logRetry logs the first failure of an outage, then one per reopenLogEvery.
func (l *Live) logRetry(now time.Time, err error) {
	if !l.lastRetryLog.IsZero() && now.Sub(l.lastRetryLog) < reopenLogEvery {
		return
	}
	l.lastRetryLog = now
	l.log.Warn("native encoder is still down; retrying", "attempts", l.attempts, "err", err)
}

// Close closes the current session.
func (l *Live) Close() error {
	l.gen.Load().close()
	return nil
}

func reopenBackoff(attempts int) time.Duration {
	if attempts == 0 {
		return 0
	}
	d := reopenBackoffMin
	for i := 1; i < attempts && d < reopenBackoffMax; i++ {
		d *= 2
	}
	return min(d, reopenBackoffMax)
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}
