package encoder

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// fakeLiveSession encodes a pair by calling back at once from Submit.
type fakeLiveSession struct {
	onFrame FrameHandler
	sceneRC error

	mu       sync.Mutex
	epoch    uint32
	forceKey bool
	bad      bool
	closed   int
	token    int64
	acked    []int64
	scene    string
	opts     SceneOptions
	bps      [2]int

	onBitrate func()
}

func (f *fakeLiveSession) StartupReport() string { return "fake" }

func (f *fakeLiveSession) SubmitDemoPair(pairID uint64, pts int64, _ DemoSceneParams, _, _, _, _ [16]float32) error {
	f.mu.Lock()
	if f.closed > 0 || f.bad {
		f.mu.Unlock()
		return errors.New("submit failed")
	}
	key := f.forceKey
	f.forceKey = false
	epoch, token := f.epoch, f.token
	f.token++
	f.mu.Unlock()
	for eye := range 2 {
		f.onFrame(EncodedFrame{Eye: eye, PairID: pairID, PTSMicros: pts, IsKey: key, CodecEpoch: epoch, HasLTRToken: true, LTRToken: token})
	}
	return nil
}

func (f *fakeLiveSession) SubmitScenePair(pairID uint64, pts int64, s DemoSceneParams, a, b, c, d [16]float32) error {
	return f.SubmitDemoPair(pairID, pts, s, a, b, c, d)
}

func (f *fakeLiveSession) LoadSceneWithOptions(path string, opts SceneOptions) error {
	f.scene, f.opts = path, opts
	return f.sceneRC
}

func (f *fakeLiveSession) SetBitrateDRL(eye, bps, _ int, _ float64) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.bad || f.closed > 0 {
		return errors.New("dead")
	}
	f.bps[eye] = bps
	if f.onBitrate != nil {
		f.onBitrate()
	}
	return nil
}

func (f *fakeLiveSession) RequestKeyframe() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.epoch++
	f.forceKey = true
}

func (f *fakeLiveSession) AckLTRToken(_ int, token int64) bool {
	f.acked = append(f.acked, token)
	return true
}

func (f *fakeLiveSession) RequestLTRRecovery(int) bool { return true }

func (f *fakeLiveSession) Stats() Stats {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.closed > 0 {
		return Stats{} // like Session
	}
	st := Stats{Epoch: f.epoch, Bad: f.bad}
	if f.bad {
		st.Error = "EncodeFrame rejected"
	}
	return st
}

func (f *fakeLiveSession) Close() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closed++
	return nil
}

func (f *fakeLiveSession) fault() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.bad = true
}

func (f *fakeLiveSession) closeCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.closed
}

// liveRig is a Live over fakes. onOpen may prepare or refuse the nth session.
type liveRig struct {
	live     *Live
	sessions []*fakeLiveSession
	configs  []Config
	openedAt []time.Time
	frames   []EncodedFrame
	logs     bytes.Buffer
	onOpen   func(n int, s *fakeLiveSession) error
	pair     uint64
}

func newLiveRig(t *testing.T) *liveRig {
	t.Helper()
	r := &liveRig{}
	live, err := OpenLive(DefaultConfig(), func(f EncodedFrame) { r.frames = append(r.frames, f) },
		func(cfg Config, onFrame FrameHandler) (LiveSession, error) {
			s := &fakeLiveSession{onFrame: onFrame, epoch: 1, forceKey: true}
			n := len(r.openedAt)
			r.openedAt = append(r.openedAt, time.Now())
			r.configs = append(r.configs, cfg)
			if r.onOpen != nil {
				if err := r.onOpen(n, s); err != nil {
					return nil, err
				}
			}
			r.sessions = append(r.sessions, s)
			return s, nil
		}, slog.New(slog.NewTextHandler(&r.logs, nil)))
	if err != nil {
		t.Fatal(err)
	}
	r.live = live
	return r
}

func (r *liveRig) submit() error {
	r.pair++
	var m [16]float32
	return r.live.SubmitDemoPair(r.pair, int64(r.pair), DemoSceneParams{}, m, m, m, m)
}

func (r *liveRig) mustSubmit(t *testing.T) {
	t.Helper()
	if err := r.submit(); err != nil {
		t.Fatalf("submit pair %d: %v", r.pair, err)
	}
}

func (r *liveRig) last() *fakeLiveSession { return r.sessions[len(r.sessions)-1] }

func (r *liveRig) logLines(substr string) int {
	n := 0
	for line := range strings.Lines(r.logs.String()) {
		if strings.Contains(line, substr) {
			n++
		}
	}
	return n
}

func TestLiveReopenRestoresState(t *testing.T) {
	r := newLiveRig(t)
	opts := SceneOptions{LODErrorPx: 1.5}
	if err := r.live.LoadSceneWithOptions("ward.cxrscene", opts); err != nil {
		t.Fatal(err)
	}
	r.live.RequestKeyframe()
	r.live.RequestKeyframe() // epoch 3
	r.mustSubmit(t)
	_ = r.live.SetBitrateDRL(0, 9_000_000, 360_000, 0.066)
	_ = r.live.SetBitrateDRL(1, 9_000_000, 360_000, 0.066)

	old := r.last()
	old.fault()
	if r.submit() == nil || !r.live.Faulted() {
		t.Fatal("fault not reported")
	}
	// The controller lowers the rate again during the outage, and the old session
	// flushes a frame while it closes.
	r.onOpen = func(int, *fakeLiveSession) error {
		if old.closeCount() != 1 {
			t.Error("replacement opened before the old session was closed")
		}
		_ = r.live.SetBitrateDRL(0, 8_000_000, 360_000, 0.066)
		_ = r.live.SetBitrateDRL(1, 8_000_000, 360_000, 0.066)
		return nil
	}
	if err := r.live.Reopen(t.Context()); err != nil {
		t.Fatal(err)
	}
	before := len(r.frames)
	old.onFrame(EncodedFrame{Eye: 0, PairID: 1, CodecEpoch: 3})
	if len(r.frames) != before {
		t.Error("late frame from the replaced session was delivered")
	}

	fresh := r.last()
	if fresh == old || r.live.Faulted() {
		t.Fatal("session was not replaced")
	}
	if r.configs[1] != r.configs[0] {
		t.Errorf("config = %+v, want %+v", r.configs[1], r.configs[0])
	}
	if fresh.scene != "ward.cxrscene" || fresh.opts != opts {
		t.Errorf("scene = %q %+v", fresh.scene, fresh.opts)
	}
	if fresh.bps != [2]int{8_000_000, 8_000_000} {
		t.Errorf("bitrate = %v, want the current one", fresh.bps)
	}
	r.mustSubmit(t)
	for eye, f := range r.frames[before:] {
		if f.Eye != eye || !f.IsKey || f.CodecEpoch != 4 {
			t.Errorf("frame %d = %+v, want a key frame at epoch 4", eye, f)
		}
	}

	// Epochs keep rising over a second fault, too.
	fresh.fault()
	if err := r.live.Reopen(t.Context()); err != nil {
		t.Fatal(err)
	}
	r.mustSubmit(t)
	if got := r.frames[len(r.frames)-1].CodecEpoch; got != 5 {
		t.Errorf("epoch after the second fault = %d, want 5", got)
	}
	_ = r.live.Close()
	_ = r.live.Close()
	for i, s := range r.sessions {
		if s.closeCount() != 1 {
			t.Errorf("session %d closed %d times", i, s.closeCount())
		}
	}
}

func TestLiveReopenKeepsStartupBitrateWhenNeverChanged(t *testing.T) {
	r := newLiveRig(t)
	r.last().fault()
	if err := r.live.Reopen(t.Context()); err != nil {
		t.Fatal(err)
	}
	if r.last().bps != [2]int{} {
		t.Errorf("bitrate = %v, want it left to Config", r.last().bps)
	}
}

func TestLiveReopenVoidsOldLTRTokens(t *testing.T) {
	r := newLiveRig(t)
	for range 5 {
		r.mustSubmit(t)
	}
	oldToken := r.frames[len(r.frames)-1].LTRToken
	r.last().fault()
	if err := r.live.Reopen(t.Context()); err != nil {
		t.Fatal(err)
	}
	r.mustSubmit(t)
	newToken := r.frames[len(r.frames)-1].LTRToken
	if newToken <= oldToken {
		t.Fatalf("token %d is not above %d", newToken, oldToken)
	}
	if r.live.AckLTRToken(0, oldToken) {
		t.Error("ack of a replaced session's token accepted")
	}
	if !r.live.AckLTRToken(0, newToken) {
		t.Error("ack of a current token refused")
	}
	if got := r.last().acked; !slices.Equal(got, []int64{0}) {
		t.Errorf("session saw acks %v, want its own token 0", got)
	}
}

func TestLiveReopenBacksOffAndCancels(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newLiveRig(t)
		r.last().fault()
		r.onOpen = func(int, *fakeLiveSession) error { return errors.New("no encoder") }
		ctx, cancel := context.WithCancel(t.Context())
		start := time.Now()
		done := make(chan error, 1)
		go func() { done <- r.live.Reopen(ctx) }()

		const outage = 10 * time.Minute
		time.Sleep(outage)
		synctest.Wait()
		canceled := time.Now()
		cancel()
		if err := <-done; !errors.Is(err, context.Canceled) {
			t.Fatalf("Reopen = %v", err)
		}
		if waited := time.Since(canceled); waited != 0 {
			t.Errorf("cancel took %v", waited)
		}

		tries := r.openedAt[1:]
		if tries[0] != start {
			t.Error("first attempt was not immediate")
		}
		for i, want := range []time.Duration{250, 500, 1000, 2000, 4000, 5000, 5000} {
			if got := tries[i+1].Sub(tries[i]); got != want*time.Millisecond {
				t.Errorf("gap %d = %v, want %v", i, got, want*time.Millisecond)
			}
		}
		if n := r.logLines("reopening it"); n != 1 {
			t.Errorf("%d fault lines, want 1", n)
		}
		if n := r.logLines("still down"); n < 2 || n > int(outage/reopenLogEvery)+1 {
			t.Errorf("%d retry lines", n)
		}
		if !strings.Contains(r.logs.String(), "EncodeFrame rejected") {
			t.Error("fault line lacks the encoder's error")
		}
		_ = r.live.Close()
		if n := r.sessions[0].closeCount(); n != 1 {
			t.Errorf("old session closed %d times", n)
		}
	})
}

func TestLiveReopenRetriesFailedSceneLoad(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newLiveRig(t)
		if err := r.live.LoadSceneWithOptions("ward.cxrscene", SceneOptions{}); err != nil {
			t.Fatal(err)
		}
		r.last().fault()
		r.onOpen = func(n int, s *fakeLiveSession) error {
			if n == 1 {
				s.sceneRC = errors.New("no memory")
			}
			return nil
		}
		if err := r.live.Reopen(t.Context()); err != nil {
			t.Fatal(err)
		}
		if len(r.sessions) != 3 || r.sessions[1].closeCount() != 1 || r.sessions[2].closeCount() != 0 {
			t.Errorf("sessions = %d; the one without a scene must be closed and replaced", len(r.sessions))
		}
	})
}

// A replacement that opens but fails before both eyes have a key frame is a
// failed attempt; one that fails soon after recovering must not spin either.
func TestLiveFlappingReplacementBacksOff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newLiveRig(t)
		r.mustSubmit(t)
		reopen := func() time.Duration {
			t.Helper()
			r.last().fault()
			start := time.Now()
			if err := r.live.Reopen(t.Context()); err != nil {
				t.Fatal(err)
			}
			return time.Since(start)
		}
		if d := reopen(); d != 0 {
			t.Errorf("first reopen waited %v", d)
		}
		if d := reopen(); d != 250*time.Millisecond {
			t.Errorf("reopen after a dead replacement waited %v", d)
		}
		if f, ok := r.logLines("reopening it"), r.logLines("recovered"); f != 1 || ok != 0 {
			t.Errorf("fault lines = %d, recovery lines = %d; want 1 and 0", f, ok)
		}
		r.mustSubmit(t)
		r.mustSubmit(t)
		if n := r.logLines("recovered"); n != 1 {
			t.Errorf("%d recovery lines, want 1", n)
		}
		if d := reopen(); d != 500*time.Millisecond {
			t.Errorf("reopen right after recovery waited %v", d)
		}
		r.mustSubmit(t)
		time.Sleep(reopenStableAfter)
		if d := reopen(); d != 0 {
			t.Errorf("reopen after a stable period waited %v", d)
		}
	})
}

// Opening cannot be interrupted, so shutdown must not depend on it, and what it
// opens too late must still be closed.
func TestLiveReopenCancelDuringStuckOpen(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newLiveRig(t)
		r.last().fault()
		release := make(chan struct{})
		r.onOpen = func(int, *fakeLiveSession) error { <-release; return nil }
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan error, 1)
		go func() { done <- r.live.Reopen(ctx) }()
		synctest.Wait()
		cancel()
		start := time.Now()
		if err := <-done; !errors.Is(err, context.Canceled) {
			t.Fatalf("Reopen = %v", err)
		}
		if d := time.Since(start); d != reopenCancelGrace {
			t.Errorf("shutdown waited %v, want %v", d, reopenCancelGrace)
		}
		_ = r.live.Close()
		close(release)
		synctest.Wait()
		for i, s := range r.sessions {
			if s.closeCount() != 1 {
				t.Errorf("session %d closed %d times", i, s.closeCount())
			}
		}
		if len(r.sessions) != 2 {
			t.Errorf("%d sessions, want 2", len(r.sessions))
		}
	})
}

// A replacement that opens just after cancellation must not look like a reason
// to go on submitting.
func TestLiveReopenCanceledWhileOpening(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newLiveRig(t)
		r.last().fault()
		ctx, cancel := context.WithCancel(t.Context())
		r.onOpen = func(int, *fakeLiveSession) error {
			cancel()
			time.Sleep(reopenCancelGrace / 2)
			return nil
		}
		if err := r.live.Reopen(ctx); !errors.Is(err, context.Canceled) {
			t.Errorf("Reopen = %v, want canceled", err)
		}
		// The same, with the session handed over before the cancellation is seen.
		r2 := newLiveRig(t)
		r2.last().fault()
		ctx2, cancel2 := context.WithCancel(t.Context())
		_ = r2.live.SetBitrateDRL(0, 9_000_000, 360_000, 0.066)
		r2.onOpen = func(_ int, s *fakeLiveSession) error { s.onBitrate = cancel2; return nil }
		if err := r2.live.Reopen(ctx2); !errors.Is(err, context.Canceled) {
			t.Errorf("Reopen = %v after a late cancel, want canceled", err)
		}
		for _, rig := range []*liveRig{r, r2} {
			_ = rig.live.Close()
			for i, s := range rig.sessions {
				if s.closeCount() != 1 {
					t.Errorf("session %d closed %d times", i, s.closeCount())
				}
			}
		}
	})
}

func TestLiveCallbacksRaceReopen(t *testing.T) {
	r := newLiveRig(t)
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Go(func() {
		for bps := 8_000_000; ; bps++ {
			select {
			case <-stop:
				return
			default:
				_ = r.live.SetBitrateDRL(0, bps, 360_000, 0.066)
				r.live.RequestKeyframe()
				_ = r.live.RequestLTRRecovery(1)
			}
		}
	})
	for range 50 {
		r.last().fault()
		// Skip the backoff, which has its own test.
		r.live.attempts = 0
		if err := r.live.Reopen(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	close(stop)
	wg.Wait()
	if got, want := r.last().bps[0], r.live.rates[0].bps; got != want {
		t.Errorf("bitrate = %d, want the last one set, %d", got, want)
	}
}

func TestLiveHealthyPathDoesNotAllocate(t *testing.T) {
	var delivered int
	live, err := OpenLive(DefaultConfig(), func(EncodedFrame) { delivered++ },
		func(_ Config, onFrame FrameHandler) (LiveSession, error) {
			return &fakeLiveSession{onFrame: onFrame, epoch: 1, forceKey: true}, nil
		}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var m [16]float32
	if n := testing.AllocsPerRun(100, func() { _ = live.SubmitDemoPair(1, 1, DemoSceneParams{}, m, m, m, m) }); n != 0 {
		t.Errorf("%v allocations per pair", n)
	}
	if delivered == 0 {
		t.Error("no frames delivered")
	}
}
