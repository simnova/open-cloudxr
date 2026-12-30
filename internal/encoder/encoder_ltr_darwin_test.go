//go:build darwin

package encoder

import (
	"sync"
	"testing"
	"time"
)

func TestLTRRecovery(t *testing.T) {
	var (
		mu     sync.Mutex
		frames []EncodedFrame
	)
	cfg := Config{
		Raster:            Raster1792x1792,
		BitrateMbpsPerEye: 15,
		FPS:               90,
		LowLatencyRTVC:    true,
		StillQPPulse:      true,
		EnableLTR:         true,
	}
	var sess *Session
	var err error
	sess, err = Open(cfg, func(f EncodedFrame) {
		mu.Lock()
		cp := EncodedFrame{
			Eye:          f.Eye,
			PairID:       f.PairID,
			PTSMicros:    f.PTSMicros,
			IsKey:        f.IsKey,
			CodecEpoch:   f.CodecEpoch,
			TopDown:      f.TopDown,
			Status:       f.Status,
			HasLTRToken:  f.HasLTRToken,
			LTRToken:     f.LTRToken,
			IsLTRRefresh: f.IsLTRRefresh,
		}
		if len(f.HVCC) > 0 {
			cp.HVCC = append([]byte(nil), f.HVCC...)
		}
		if len(f.AU) > 0 {
			cp.AU = append([]byte(nil), f.AU...)
		}
		frames = append(frames, cp)
		mu.Unlock()

		if f.Status == 0 && f.HasLTRToken && sess != nil {
			// Ack as soon as a token is reported.
			_ = sess.AckLTRToken(f.Eye, f.LTRToken)
		}
	})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer sess.Close()

	// Submit 30 synthetic pairs. Ack tokens in callback (above).
	const totalPairs = 30
	for pair := uint64(1); pair <= totalPairs; pair++ {
		// Wait briefly when ErrBusy.
		for tries := 0; tries < 200; tries++ {
			err := sess.SubmitSyntheticPair(pair, int64(pair)*11111)
			if err == nil {
				break
			}
			if err == ErrBusy {
				time.Sleep(2 * time.Millisecond)
				continue
			}
			t.Fatalf("SubmitSyntheticPair(%d): %v", pair, err)
		}

		if pair == 18 {
			// Give a moment for at least some tokens to have been acked.
			time.Sleep(50 * time.Millisecond)
			ok0 := sess.RequestLTRRecovery(0)
			ok1 := sess.RequestLTRRecovery(1)
			if !ok0 || !ok1 {
				// Drain a bit and retry once; tokens arrive async.
				deadline := time.Now().Add(500 * time.Millisecond)
				for time.Now().Before(deadline) && (!ok0 || !ok1) {
					time.Sleep(10 * time.Millisecond)
					if !ok0 {
						ok0 = sess.RequestLTRRecovery(0)
					}
					if !ok1 {
						ok1 = sess.RequestLTRRecovery(1)
					}
				}
			}
			if !ok0 || !ok1 {
				t.Fatalf("RequestLTRRecovery returned false (eye0=%v eye1=%v); no acked LTR token observed before pair 18", ok0, ok1)
			}
			t.Logf("requested LTR recovery on both eyes at pair %d", pair)
		}
		if pair == 24 {
			sess.RequestKeyframe()
			t.Logf("requested forced IDR keyframe at pair %d", pair)
		}
	}

	// Wait for frames to drain.
	deadline := time.Now().Add(3 * time.Second)
	for {
		mu.Lock()
		n := len(frames)
		mu.Unlock()
		// We expect roughly 2*totalPairs completed frames (some may drop, but not many).
		if n >= totalPairs*2-4 {
			break
		}
		if time.Now().After(deadline) {
			t.Logf("drain timeout: got %d frames", n)
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	// Small extra settle time.
	time.Sleep(100 * time.Millisecond)

	mu.Lock()
	got := append([]EncodedFrame(nil), frames...)
	mu.Unlock()

	var (
		ltrFrames    []EncodedFrame
		idrAfter24   []EncodedFrame
		tokenCount   int
		statusErrors int
	)
	for _, f := range got {
		if f.Status != 0 {
			if f.PairID < 24 {
				t.Fatalf("unexpected pre-IDR status error: eye=%d pair=%d status=%d (LTR recovery must not bump epoch or drop in-flight pairs)", f.Eye, f.PairID, f.Status)
			}
			t.Logf("status error: eye=%d pair=%d status=%d isKey=%v isLTRRefresh=%v", f.Eye, f.PairID, f.Status, f.IsKey, f.IsLTRRefresh)
			statusErrors++
			continue
		}
		if f.PairID < 24 && f.CodecEpoch != 1 {
			t.Fatalf("LTR recovery bumped CodecEpoch to %d on pair %d (want 1)", f.CodecEpoch, f.PairID)
		}
		if f.HasLTRToken {
			tokenCount++
		}
		if f.IsLTRRefresh && !f.IsKey {
			ltrFrames = append(ltrFrames, f)
		}
		// Forced IDR from pair 24 request should appear on/after pair 24.
		if f.IsKey && f.PairID >= 24 {
			idrAfter24 = append(idrAfter24, f)
		}
	}

	t.Logf("total frames=%d tokenFrames=%d ltrRefreshFrames=%d idrAfter24=%d statusErrors=%d",
		len(got), tokenCount, len(ltrFrames), len(idrAfter24), statusErrors)

	if tokenCount == 0 {
		t.Fatalf("expected at least one frame with HasLTRToken=true")
	}
	if len(ltrFrames) == 0 {
		t.Fatalf("expected LTR recovery frames (IsLTRRefresh==true, IsKey==false), got none")
	}

	// Log LTR recovery AU bytes vs forced IDR AU bytes.
	var maxLTR, minIDR int
	for i, f := range ltrFrames {
		sz := len(f.AU)
		if i == 0 || sz > maxLTR {
			maxLTR = sz
		}
		t.Logf("LTR recovery: eye=%d pair=%d bytes=%d isKey=%v isLTRRefresh=%v", f.Eye, f.PairID, sz, f.IsKey, f.IsLTRRefresh)
	}
	for i, f := range idrAfter24 {
		sz := len(f.AU)
		if i == 0 || sz < minIDR {
			minIDR = sz
		}
		t.Logf("Forced IDR:    eye=%d pair=%d bytes=%d isKey=%v isLTRRefresh=%v", f.Eye, f.PairID, sz, f.IsKey, f.IsLTRRefresh)
	}
	if minIDR == 0 {
		t.Fatalf("expected forced IDR frames after pair 24, got none")
	}
	if maxLTR == 0 {
		t.Fatalf("expected non-empty LTR recovery AU")
	}

	// LTR recovery should be significantly smaller than forced IDR (at least 3x).
	if minIDR < maxLTR*3 {
		t.Fatalf("expected LTR recovery AU to be >=3x smaller than forced IDR: maxLTR=%d minIDR=%d ratio=%.2fx", maxLTR, minIDR, float64(minIDR)/float64(maxLTR))
	}
	t.Logf("size check OK: minIDR=%d maxLTR=%d ratio=%.2fx", minIDR, maxLTR, float64(minIDR)/float64(maxLTR))
}

// A key frame drops every earlier reference, so an acknowledgement from before
// it must not make the next recovery refer to a frame the decoder has discarded.
func TestLTRKeyframeForgetsEarlierAcks(t *testing.T) {
	tokens := make(chan EncodedFrame, 256)
	sess, err := Open(Config{
		Raster:            Raster1792x1792,
		BitrateMbpsPerEye: 15,
		FPS:               90,
		LowLatencyRTVC:    true,
		EnableLTR:         true,
	}, func(f EncodedFrame) {
		if f.Status == 0 && f.HasLTRToken && f.Eye == 0 {
			tokens <- EncodedFrame{PairID: f.PairID, IsKey: f.IsKey, LTRToken: f.LTRToken}
		}
	})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer sess.Close()

	pair := uint64(0)
	submit := func(n int) {
		t.Helper()
		for range n {
			pair++
			deadline := time.Now().Add(2 * time.Second)
			for {
				err := sess.SubmitSyntheticPair(pair, int64(pair)*11111)
				if err == nil {
					break
				}
				if err != ErrBusy || time.Now().After(deadline) {
					t.Fatalf("SubmitSyntheticPair(%d): %v", pair, err)
				}
				time.Sleep(2 * time.Millisecond)
			}
		}
	}
	next := func(what string) EncodedFrame {
		t.Helper()
		select {
		case f := <-tokens:
			t.Logf("%s: pair=%d key=%v token=%d", what, f.PairID, f.IsKey, f.LTRToken)
			return f
		case <-time.After(3 * time.Second):
			t.Fatalf("no token frame: %s", what)
			return EncodedFrame{}
		}
	}

	// Frames are encoded in the background, and an ack counts only once the next
	// frame has been encoded with it.
	waitForRecovery := func(what string) {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for !sess.RequestLTRRecovery(0) {
			if time.Now().After(deadline) {
				t.Fatalf("recovery refused %s", what)
			}
			time.Sleep(2 * time.Millisecond)
		}
	}

	submit(4)
	old := next("before the key frame")
	if !sess.AckLTRToken(0, old.LTRToken) {
		t.Fatal("ack before the key frame refused")
	}
	submit(2)
	waitForRecovery("after an ack")

	sess.RequestKeyframe()
	keyPair := pair + 1
	submit(4)
	fresh := next("drain")
	for fresh.PairID < keyPair {
		fresh = next("drain")
	}
	if sess.RequestLTRRecovery(0) {
		t.Fatal("recovery accepted with only an ack from before the key frame")
	}
	if sess.AckLTRToken(0, old.LTRToken) {
		t.Fatal("late ack from before the key frame accepted")
	}
	if !sess.AckLTRToken(0, fresh.LTRToken) {
		t.Fatal("ack after the key frame refused")
	}
	submit(2)
	waitForRecovery("after a fresh ack")
}
