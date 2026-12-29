package main

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

func replayOKFrame(pairID uint64, eye int) encoder.EncodedFrame {
	return encoder.EncodedFrame{PairID: pairID, Eye: eye, AU: []byte{1, 2, 3}}
}

func replayFailFrame(pairID uint64, eye int) encoder.EncodedFrame {
	return encoder.EncodedFrame{PairID: pairID, Eye: eye, Status: 1}
}

func measuringTracker(t *testing.T, pairs int) *replayPairTracker {
	t.Helper()
	tr := newReplayPairTracker(pairs)
	tr.StartMeasuring()
	return tr
}

func TestReplayPairTrackerOneEyeFails(t *testing.T) {
	tr := measuringTracker(t, 2)

	// Left eye encodes, right eye fails: the pair settles dropped, not completed.
	tr.Begin(1)
	tr.OnFrame(replayOKFrame(1, 0))
	tr.OnFrame(replayFailFrame(1, 1))

	// Failure-first ordering settles the same way.
	tr.Begin(2)
	tr.OnFrame(replayFailFrame(2, 0))
	tr.OnFrame(replayOKFrame(2, 1)) // late success for a settled pair is ignored

	// An empty AU with status 0 is also a failed eye.
	tr.Begin(3)
	tr.OnFrame(encoder.EncodedFrame{PairID: 3, Eye: 0})
	tr.OnFrame(replayOKFrame(3, 1))

	if err := tr.Wait(time.Second); err != nil {
		t.Fatalf("Wait after failed eyes: %v (must not hang)", err)
	}
	stats := tr.Stats()
	if stats.Completed != 0 || stats.Dropped != 3 || stats.Pending != 0 {
		t.Fatalf("stats = completed %d dropped %d pending %d, want 0/3/0",
			stats.Completed, stats.Dropped, stats.Pending)
	}
}

func TestReplayPairTrackerBothEyesFailSettlesOnce(t *testing.T) {
	tr := measuringTracker(t, 1)
	tr.Begin(9)
	tr.OnFrame(replayFailFrame(9, 0))
	tr.OnFrame(replayFailFrame(9, 1))
	tr.OnFrame(replayFailFrame(9, 1)) // duplicate failure callback

	if err := tr.Wait(time.Second); err != nil {
		t.Fatalf("Wait after both eyes failed: %v (must not hang)", err)
	}
	stats := tr.Stats()
	if stats.Completed != 0 || stats.Dropped != 1 || stats.Pending != 0 {
		t.Fatalf("stats = completed %d dropped %d pending %d, want exactly one drop (0/1/0)",
			stats.Completed, stats.Dropped, stats.Pending)
	}
}

func TestReplayPairTrackerBothEyesSucceed(t *testing.T) {
	tr := measuringTracker(t, 1)
	tr.Begin(5)

	// A duplicate left-eye frame must not complete the pair on its own.
	tr.OnFrame(replayOKFrame(5, 0))
	tr.OnFrame(replayOKFrame(5, 0))
	if got := tr.Stats().Completed; got != 0 {
		t.Fatalf("completed = %d after duplicate eye 0, want 0", got)
	}

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		tr.OnFrame(replayOKFrame(5, 1)) // encoder callbacks arrive off-thread
	}()
	wg.Wait()

	if err := tr.Wait(time.Second); err != nil {
		t.Fatalf("Wait: %v", err)
	}
	stats := tr.Stats()
	if stats.Completed != 1 || stats.Dropped != 0 || stats.Pending != 0 {
		t.Fatalf("stats = completed %d dropped %d pending %d, want 1/0/0",
			stats.Completed, stats.Dropped, stats.Pending)
	}
	if stats.TotalBytes != 6 { // one AU per eye, duplicate left eye excluded
		t.Fatalf("totalBytes = %d, want 6", stats.TotalBytes)
	}
	if len(stats.PairLatMs) != 1 {
		t.Fatalf("pairLatMs len = %d, want 1", len(stats.PairLatMs))
	}
}

func TestReplayWarmupSubmitRejectedDoesNotHang(t *testing.T) {
	tr := newReplayPairTracker(45)

	start := time.Now()
	err := submitReplayWarmupPair(tr, 42, func() error {
		return errors.New("encoder rejected pair")
	}, 5*time.Second)
	elapsed := time.Since(start)

	if err == nil {
		t.Fatal("rejected warmup submit: err = nil, want error")
	}
	if !strings.Contains(err.Error(), "42") || !strings.Contains(err.Error(), "encoder rejected pair") {
		t.Fatalf("rejected warmup submit err = %v, want pair id and cause", err)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("rejected warmup submit blocked for %s, want prompt return", elapsed)
	}
	stats := tr.Stats()
	if stats.Pending != 0 || stats.WarmupDropped != 1 {
		t.Fatalf("stats = pending %d warmupDropped %d, want 0/1", stats.Pending, stats.WarmupDropped)
	}
	if waitErr := tr.Wait(time.Second); waitErr != nil {
		t.Fatalf("Wait after rejected submit: %v (must not hang)", waitErr)
	}

	// A successful warmup submit whose frames encode settles cleanly.
	err = submitReplayWarmupPair(tr, 43, func() error {
		tr.OnFrame(replayOKFrame(43, 0))
		tr.OnFrame(replayOKFrame(43, 1))
		return nil
	}, time.Second)
	if err != nil {
		t.Fatalf("successful warmup submit: %v", err)
	}
	if got := tr.WarmupCompleted(); got != 1 {
		t.Fatalf("warmupCompleted = %d, want 1", got)
	}

	// ErrBusy is a dropped warmup pair, not a fatal error: the other eye of
	// the previous pair may still be in flight when a failure settles it.
	if err := submitReplayWarmupPair(tr, 44, func() error { return encoder.ErrBusy }, time.Second); err != nil {
		t.Fatalf("busy warmup submit: %v, want dropped pair", err)
	}
	stats = tr.Stats()
	if stats.Pending != 0 || stats.WarmupDropped != 2 {
		t.Fatalf("stats = pending %d warmupDropped %d, want 0/2", stats.Pending, stats.WarmupDropped)
	}
}

func TestReplayPairTrackerFrameNeverArrivesTimesOut(t *testing.T) {
	tr := measuringTracker(t, 1)
	tr.Begin(7)

	start := time.Now()
	err := tr.Wait(50 * time.Millisecond)
	elapsed := time.Since(start)

	if err == nil {
		t.Fatal("Wait with a frame that never arrives: err = nil, want timeout error")
	}
	if !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("Wait err = %v, want a clear timeout error", err)
	}
	if elapsed < 50*time.Millisecond || elapsed > 2*time.Second {
		t.Fatalf("Wait returned after %s, want ~50ms timeout", elapsed)
	}
	if got := tr.Stats().Pending; got != 1 {
		t.Fatalf("pending = %d, want 1 (unsettled pair remains reported)", got)
	}
	if n := tr.ExpirePendingAsDropped(); n != 1 {
		t.Fatalf("ExpirePendingAsDropped = %d, want 1", n)
	}
	if err := tr.Wait(time.Second); err != nil {
		t.Fatalf("Wait after expiring pending pair: %v", err)
	}
}

func TestReplayZeroCompletedPairsFails(t *testing.T) {
	notes := func(rep ReplayReport) string { return strings.Join(rep.Notes, "\n") }

	t.Run("url zero completed", func(t *testing.T) {
		rep := ReplayReport{OK: true, Visual: &ReplayVisual{PairsEncoded: 0, DroppedPairs: 3}}
		applyReplayVideoOutcome(&rep, true)
		if rep.OK {
			t.Fatal("zero completed pairs in URL mode: OK = true, want FAIL")
		}
		if !strings.Contains(notes(rep), "no stereo pairs completed") || !strings.Contains(notes(rep), "dropped 3") {
			t.Fatalf("notes = %q, want zero-completed and dropped-pair notes", notes(rep))
		}
	})

	t.Run("gpu zero completed", func(t *testing.T) {
		rep := ReplayReport{OK: true, Visual: &ReplayVisual{PairsEncoded: 0, DroppedPairs: 2}}
		applyReplayVideoOutcome(&rep, false)
		if rep.OK {
			t.Fatal("zero completed pairs in GPU mode: OK = true, want FAIL")
		}
		if !strings.Contains(notes(rep), "no stereo pairs completed") {
			t.Fatalf("notes = %q, want zero-completed note", notes(rep))
		}
	})

	t.Run("slow url with real frames stays a warning", func(t *testing.T) {
		rep := ReplayReport{OK: true, Visual: &ReplayVisual{
			PairsEncoded: 100, StereoFPS: 40, PacingP95Ms: 30, Budget90HzOK: false,
		}}
		applyReplayVideoOutcome(&rep, true)
		if !rep.OK {
			t.Fatalf("slow URL with real frames: OK = false, want warning only; notes=%q", notes(rep))
		}
		if !strings.Contains(notes(rep), "External WebXR URL pacing") {
			t.Fatalf("notes = %q, want URL pacing warning", notes(rep))
		}
	})

	t.Run("gpu budget miss with real frames fails", func(t *testing.T) {
		rep := ReplayReport{OK: true, Visual: &ReplayVisual{
			PairsEncoded: 100, StereoFPS: 40, PacingP95Ms: 30, Budget90HzOK: false,
		}}
		applyReplayVideoOutcome(&rep, false)
		if rep.OK {
			t.Fatal("GPU pacing budget miss: OK = true, want FAIL")
		}
	})

	t.Run("good video replay passes and reports drops", func(t *testing.T) {
		rep := ReplayReport{OK: true, Visual: &ReplayVisual{
			PairsEncoded: 100, DroppedPairs: 1, Budget90HzOK: true,
		}}
		applyReplayVideoOutcome(&rep, false)
		if !rep.OK {
			t.Fatalf("good video replay with one drop: OK = false, notes=%q", notes(rep))
		}
		if !strings.Contains(notes(rep), "dropped 1") {
			t.Fatalf("notes = %q, want dropped-pair note", notes(rep))
		}
	})
}
