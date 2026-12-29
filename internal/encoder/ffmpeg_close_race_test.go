package encoder

// Regression tests for the ffmpeg encoder close/submit race: closing the
// encoder while a frame is being submitted must return errSessionClosed,
// never panic with "send on closed channel". Stub eyes stand in for the
// ffmpeg subprocesses, so no ffmpeg binary is needed.

import (
	"errors"
	"os/exec"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// stubFFmpegEyeState records the jobs a stub writer goroutine drained.
type stubFFmpegEyeState struct {
	mu   sync.Mutex
	jobs []ffmpegFrameJob
}

func (s *stubFFmpegEyeState) snapshot() []ffmpegFrameJob {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]ffmpegFrameJob(nil), s.jobs...)
}

// newStubFFmpegEncoder builds an ffmpegEncoder whose eyes are stubs: a
// goroutine drains each jobs channel (recording every job) and closes
// finished when the channel is closed and drained, mirroring the real
// writer. If gate is non-nil the writers wait for it to be closed before
// draining, which lets a test keep the depth-1 queues full. If emitAU is
// set, each drained job also drives onAccessUnit with a minimal slice AU,
// exercising the reader-to-onFrame path (including handlers that call
// Stats) during the close drain.
func newStubFFmpegEncoder(onFrame FrameHandler, gate <-chan struct{}, emitAU bool) (*ffmpegEncoder, [2]*stubFFmpegEyeState) {
	if onFrame == nil {
		onFrame = func(EncodedFrame) {}
	}
	enc := &ffmpegEncoder{onFrame: onFrame}
	enc.epoch.Store(1)
	enc.counters.Epoch = 1

	var states [2]*stubFFmpegEyeState
	for eye := 0; eye < 2; eye++ {
		st := &stubFFmpegEyeState{}
		states[eye] = st
		fe := &ffmpegEye{
			eye:      eye,
			cmd:      &exec.Cmd{}, // Process is nil; shutdown must guard it.
			stderr:   &lockedBuffer{},
			jobs:     make(chan ffmpegFrameJob, 1),
			procDone: make(chan struct{}),
			finished: make(chan struct{}),
		}
		enc.eyes[eye] = fe
		go func(eye int, fe *ffmpegEye, st *stubFFmpegEyeState) {
			if gate != nil {
				<-gate
			}
			for job := range fe.jobs {
				st.mu.Lock()
				st.jobs = append(st.jobs, job)
				st.mu.Unlock()
				if emitAU {
					enc.onAccessUnit(eye, []byte{0, 0, 0, 1, 0x02, 0x01, 0x80})
				}
			}
			close(fe.finished)
		}(eye, fe, st)
	}
	return enc, states
}

// waitWithTimeout fails the test if wg is not done promptly, so a deadlock
// in close's drain wait reports as a test failure instead of a hang.
func waitWithTimeout(t *testing.T, wg *sync.WaitGroup, what string) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatalf("%s did not finish within 10s (possible deadlock)", what)
	}
}

// TestFFmpegCloseRacesSubmitPair races submitPair against close for at
// least 200 iterations. On the buggy code a submit that has passed the
// closed check can send on a jobs channel that close has just closed,
// panicking the test binary. On the fixed code every racing submit either
// is admitted (and then delivered) or returns ErrBusy/errSessionClosed.
func TestFFmpegCloseRacesSubmitPair(t *testing.T) {
	const iterations = 250
	var totalAdmitted uint64
	for i := 0; i < iterations; i++ {
		col := &frameCollector{}
		var holder atomic.Pointer[ffmpegEncoder]
		onFrame := func(f EncodedFrame) {
			col.handler(f)
			// Handlers may call Stats during the drain; that must not
			// deadlock against close.
			if enc := holder.Load(); enc != nil {
				_ = enc.stats()
			}
		}
		enc, states := newStubFFmpegEncoder(onFrame, nil, true)
		holder.Store(enc)

		start := make(chan struct{})
		errCh := make(chan error, 1)
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for pairID := uint64(1); ; pairID++ {
				err := enc.submitPair(pairID, int64(pairID))
				switch {
				case err == nil:
					// Admitted; keep racing the close.
				case errors.Is(err, ErrBusy):
					runtime.Gosched()
				case errors.Is(err, errSessionClosed):
					return
				default:
					select {
					case errCh <- err:
					default:
					}
					return
				}
			}
		}()
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			// Let the submitter get properly into its loop so close
			// lands mid-race (at a different phase each iteration),
			// not before the first submit.
			time.Sleep(time.Duration(i%5+1) * 200 * time.Microsecond)
			_ = enc.close()
		}()
		close(start)
		waitWithTimeout(t, &wg, "submit/close race")
		select {
		case err := <-errCh:
			t.Fatalf("iteration %d: unexpected submit error: %v", i, err)
		default:
		}

		if err := enc.submitPair(999999, 0); !errors.Is(err, errSessionClosed) {
			t.Fatalf("iteration %d: submit after close = %v, want errSessionClosed", i, err)
		}
		if err := enc.close(); err != nil {
			t.Fatalf("iteration %d: second close = %v, want nil (idempotent)", i, err)
		}

		stats := enc.stats()
		totalAdmitted += stats.AdmittedPairs
		for eye := 0; eye < 2; eye++ {
			got := states[eye].snapshot()
			if uint64(len(got)) != stats.AdmittedEye[eye] {
				t.Fatalf("iteration %d eye %d: delivered %d jobs, want AdmittedEye=%d (admitted frames must survive close)", i, eye, len(got), stats.AdmittedEye[eye])
			}
		}
		frames := col.snapshot()
		if uint64(len(frames)) != stats.AdmittedPairs*2 {
			t.Fatalf("iteration %d: onFrame got %d frames, want %d (2 per admitted pair)", i, len(frames), stats.AdmittedPairs*2)
		}
	}
	if totalAdmitted == 0 {
		t.Fatal("race test never admitted a pair; it is not exercising the submit path")
	}
}

// TestFFmpegCloseDeliversAdmittedFrames: a pair admitted before close is
// still delivered to both stub writers and to onFrame, close is
// idempotent, and submits after close return errSessionClosed.
func TestFFmpegCloseDeliversAdmittedFrames(t *testing.T) {
	col := &frameCollector{}
	var holder atomic.Pointer[ffmpegEncoder]
	onFrame := func(f EncodedFrame) {
		col.handler(f)
		if enc := holder.Load(); enc != nil {
			_ = enc.stats()
		}
	}
	enc, states := newStubFFmpegEncoder(onFrame, nil, true)
	holder.Store(enc)

	if err := enc.submitPair(42, 123); err != nil {
		t.Fatalf("submitPair before close: %v", err)
	}

	var wg sync.WaitGroup
	wg.Add(1)
	var closeErr error
	go func() {
		defer wg.Done()
		closeErr = enc.close()
	}()
	waitWithTimeout(t, &wg, "close")
	if closeErr != nil {
		t.Fatalf("close: %v", closeErr)
	}
	if err := enc.close(); err != nil {
		t.Fatalf("second close = %v, want nil (idempotent)", err)
	}
	if err := enc.submitPair(43, 124); !errors.Is(err, errSessionClosed) {
		t.Fatalf("submit after close = %v, want errSessionClosed", err)
	}

	for eye := 0; eye < 2; eye++ {
		got := states[eye].snapshot()
		if len(got) != 1 || got[0].pairID != 42 || got[0].ptsMicros != 123 {
			t.Fatalf("eye %d delivered jobs %v, want exactly [{42 123}]", eye, got)
		}
	}
	frames := col.snapshot()
	if len(frames) != 2 {
		t.Fatalf("onFrame got %d frames, want 2 (one per eye)", len(frames))
	}
	for _, f := range frames {
		if f.PairID != 42 || f.PTSMicros != 123 {
			t.Fatalf("frame = %+v, want pair 42 pts 123", f)
		}
	}
}

// TestFFmpegSubmitBusyWhenQueueFull: depth-1 admission is unchanged —
// with the stub writers gated shut, the first submit fills the queue and
// the second returns ErrBusy; once the gate opens, only the admitted
// pair is delivered.
func TestFFmpegSubmitBusyWhenQueueFull(t *testing.T) {
	gate := make(chan struct{})
	enc, states := newStubFFmpegEncoder(nil, gate, false)

	if err := enc.submitPair(1, 10); err != nil {
		t.Fatalf("first submitPair: %v", err)
	}
	if err := enc.submitPair(2, 20); !errors.Is(err, ErrBusy) {
		t.Fatalf("second submitPair with a full queue = %v, want ErrBusy", err)
	}
	if got := enc.stats().DroppedPairs; got != 1 {
		t.Fatalf("DroppedPairs = %d, want 1", got)
	}

	close(gate) // release the stub writers so the admitted pair can drain.
	if err := enc.close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	if err := enc.close(); err != nil {
		t.Fatalf("second close = %v, want nil (idempotent)", err)
	}
	if err := enc.submitPair(3, 30); !errors.Is(err, errSessionClosed) {
		t.Fatalf("submit after close = %v, want errSessionClosed", err)
	}
	for eye := 0; eye < 2; eye++ {
		got := states[eye].snapshot()
		if len(got) != 1 || got[0].pairID != 1 {
			t.Fatalf("eye %d delivered jobs %v, want exactly pair 1", eye, got)
		}
	}
}
