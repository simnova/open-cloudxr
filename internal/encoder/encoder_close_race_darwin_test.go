//go:build darwin

package encoder

// Regression tests for freeing the native encoder, scene or demo renderer while
// another goroutine is still inside a C call that uses it. Without in-flight
// tracking these crash the test binary or corrupt native memory.

import (
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const closeRaceTimeout = 20 * time.Second

var identityMat = [16]float32{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1}

func openCloseRaceSession(t *testing.T, onFrame FrameHandler) *Session {
	t.Helper()
	sess, err := Open(DefaultConfig(), onFrame)
	if err != nil {
		t.Skipf("no hardware encoder: %v", err)
	}
	return sess
}

// within fails the test, instead of hanging it, when fn deadlocks.
func within(t *testing.T, what string, fn func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	select {
	case <-done:
	case <-time.After(closeRaceTimeout):
		t.Fatalf("%s did not finish within %s (possible deadlock)", what, closeRaceTimeout)
	}
}

func submitDemo(s *Session, pair uint64) error {
	return s.SubmitDemoPair(pair, int64(pair)*11111, DemoSceneParams{TimeSec: 1, FovK: 1, FovCx: 0.5, FovCy: 0.5},
		identityMat, identityMat, identityMat, identityMat)
}

func submitScene(s *Session, pair uint64) error {
	return s.SubmitScenePair(pair, int64(pair)*11111, DemoSceneParams{TimeSec: 1, FovK: 1, FovCx: 0.5, FovCy: 0.5},
		identityMat, identityMat, identityMat, identityMat)
}

func isClosedErr(err error) bool {
	return err != nil && err.Error() == "encoder: session closed"
}

// submitUntilClosed submits as fast as it can until the session reports closed.
func submitUntilClosed(t *testing.T, submit func(uint64) error, admitted *atomic.Uint64) {
	for pair := uint64(1); ; pair++ {
		err := submit(pair)
		switch {
		case err == nil:
			admitted.Add(1)
		case errors.Is(err, ErrBusy):
		case isClosedErr(err):
			return
		default:
			t.Errorf("submit pair %d: %v", pair, err)
			return
		}
	}
}

func assertClosed(t *testing.T, s *Session) {
	t.Helper()
	if err := s.Close(); err != nil {
		t.Errorf("second Close = %v, want nil", err)
	}
	for name, err := range map[string]error{
		"SubmitDemoPair":      submitDemo(s, 1),
		"SubmitScenePair":     submitScene(s, 1),
		"SubmitSyntheticPair": s.SubmitSyntheticPair(1, 1),
		"SetBitrateDRL":       s.SetBitrateDRL(0, 15_000_000, 360_000, 0.066),
		"SetMaxQP":            s.SetMaxQP(0, 51),
		"LoadScene":           s.LoadScene("unused.cxrscene"),
	} {
		if !isClosedErr(err) {
			t.Errorf("%s after Close = %v, want session closed", name, err)
		}
	}
	s.RequestKeyframe()
	if s.AckLTRToken(0, 1) || s.RequestLTRRecovery(0) {
		t.Error("LTR call accepted after Close")
	}
	if !s.IsBusy() {
		t.Error("IsBusy after Close = false, want true")
	}
	if st := s.Stats(); st != (Stats{}) {
		t.Errorf("Stats after Close = %+v, want zero", st)
	}
	if _, ok := s.SceneStats(); ok {
		t.Error("SceneStats available after Close")
	}
}

func TestCloseRacesNativeCalls(t *testing.T) {
	const iterations = 15
	var admitted atomic.Uint64
	for i := range iterations {
		var holder atomic.Pointer[Session]
		sess := openCloseRaceSession(t, func(EncodedFrame) {
			if s := holder.Load(); s != nil {
				_ = s.Stats()
			}
		})
		holder.Store(sess)
		// Create the demo renderer up front so Close lands in a frame, not in
		// shader compilation.
		if err := submitDemo(sess, 1); err != nil {
			t.Fatalf("first SubmitDemoPair: %v", err)
		}

		var wg sync.WaitGroup
		stop := make(chan struct{})
		control := func(fn func()) {
			wg.Go(func() {
				for {
					select {
					case <-stop:
						return
					default:
						fn()
					}
				}
			})
		}
		wg.Go(func() { submitUntilClosed(t, func(p uint64) error { return submitDemo(sess, p) }, &admitted) })
		wg.Go(func() {
			submitUntilClosed(t, func(p uint64) error { return sess.SubmitSyntheticPair(p, int64(p)*11111) }, &admitted)
		})
		control(func() { _ = sess.Stats() })
		control(func() { _ = sess.IsBusy() })
		control(func() {
			_ = sess.SetBitrateDRL(0, 15_000_000, 360_000, 0.066)
			_ = sess.SetMaxQP(1, 51)
		})
		control(func() {
			sess.RequestKeyframe()
			_ = sess.AckLTRToken(0, 1)
			_ = sess.RequestLTRRecovery(1)
			time.Sleep(time.Millisecond)
		})

		// Vary where in a frame Close lands.
		time.Sleep(time.Duration(20+i*3) * time.Millisecond)
		within(t, "Close", func() { _ = sess.Close() })
		close(stop)
		within(t, "racing calls", wg.Wait)
		assertClosed(t, sess)
	}
	if admitted.Load() == 0 {
		t.Fatal("no pair was admitted; the race was not exercised")
	}
}

func TestSceneReplaceAndCloseRaceSubmit(t *testing.T) {
	path := writeValidateScene(t, quadScene())
	var admitted atomic.Uint64
	for range 3 {
		sess := openCloseRaceSession(t, func(EncodedFrame) {})
		if err := sess.LoadScene(path); err != nil {
			t.Fatalf("LoadScene: %v", err)
		}
		var wg sync.WaitGroup
		// One submitter: a scene renders one pair at a time, as in serve.
		wg.Go(func() { submitUntilClosed(t, func(p uint64) error { return submitScene(sess, p) }, &admitted) })
		for j := range 5 {
			time.Sleep(time.Duration(5+j*3) * time.Millisecond)
			within(t, "scene replacement", func() {
				if err := sess.LoadScene(path); err != nil {
					t.Errorf("replace scene: %v", err)
				}
			})
		}
		time.Sleep(10 * time.Millisecond)
		within(t, "Close", func() { _ = sess.Close() })
		within(t, "scene submits", wg.Wait)
		assertClosed(t, sess)
	}
	if admitted.Load() == 0 {
		t.Fatal("no pair was admitted; the race was not exercised")
	}
}

// TestCloseWithCallbackCallingStats holds a frame callback until Close has
// started, then calls back into the session from it.
func TestCloseWithCallbackCallingStats(t *testing.T) {
	var holder atomic.Pointer[Session]
	var during atomic.Uint64
	entered := make(chan struct{}, 16)
	closing := make(chan struct{})
	sess := openCloseRaceSession(t, func(EncodedFrame) {
		entered <- struct{}{}
		<-closing
		time.Sleep(50 * time.Millisecond) // let Close reach the native destroy
		s := holder.Load()
		_ = s.Stats()
		_ = s.IsBusy()
		s.RequestKeyframe()
		during.Add(1)
	})
	holder.Store(sess)
	if err := sess.SubmitSyntheticPair(1, 11111); err != nil {
		t.Fatalf("SubmitSyntheticPair: %v", err)
	}
	select {
	case <-entered:
	case <-time.After(closeRaceTimeout):
		t.Fatal("no frame callback")
	}
	within(t, "Close with a callback calling Stats", func() {
		close(closing)
		_ = sess.Close()
		if during.Load() == 0 {
			t.Error("Close returned before the pending frame callback finished")
		}
	})
	assertClosed(t, sess)
}
