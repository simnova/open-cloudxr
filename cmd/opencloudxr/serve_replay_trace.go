package main

import (
	"context"
	"github.com/simnova/open-cloudxr/internal/transport"
	"math"
	"time"
)

const liveReplayDefaultDelay = time.Second / 90

// Prefer the headset clock to arrival times, which include network jitter.
func liveReplayDelay(a, b transport.TraceSample) time.Duration {
	delta := b.SampleMs - a.SampleMs
	if a.SampleMs <= 0 || b.SampleMs <= 0 || math.IsNaN(a.SampleMs) || math.IsNaN(b.SampleMs) || math.IsInf(a.SampleMs, 0) || math.IsInf(b.SampleMs, 0) || delta <= 0 {
		delta = b.TMs - a.TMs
	}
	if math.IsNaN(delta) || math.IsInf(delta, 0) || delta <= 0 || delta > 250 {
		return liveReplayDefaultDelay
	}
	delay := time.Duration(delta * float64(time.Millisecond))
	if delay <= 0 {
		return liveReplayDefaultDelay
	}
	return delay
}

// Rebase after a stall so missed deadlines cannot produce a catch-up burst.
func liveReplayNextTick(previous, now time.Time, delay time.Duration) time.Time {
	if now.Sub(previous) > 100*time.Millisecond {
		previous = now
	}
	return previous.Add(delay)
}

func runLiveTraceReplayLoop(ctx context.Context, srv *transport.Server, samples []transport.TraceSample) {
	if len(samples) == 0 {
		return
	}
	var seq uint32
	idx := 0
	nextTick := time.Now()
	for {
		if wait := time.Until(nextTick); wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
		} else if ctx.Err() != nil {
			return
		}
		s := samples[idx]
		idx = (idx + 1) % len(samples)
		seq++
		if seq == 0 {
			seq = 1
		}
		pL, pR := s.ProjL, s.ProjR
		if pL[0] == 0 {
			pL = defaultSymProj()
			pR = pL
		}
		var mats [64]float32
		copy(mats[0:16], s.C2WL[:])
		copy(mats[16:32], pL[:])
		copy(mats[32:48], s.C2WR[:])
		copy(mats[48:64], pR[:])
		srv.InjectPose(transport.PoseDatagram{
			Seq:      seq,
			SampleMs: 0, // leave unset so viewer ageAtDraw falls back to real measured RTT instead of cross-clock delta
			Mats:     mats,
		})
		delay := liveReplayDefaultDelay
		if idx != 0 {
			delay = liveReplayDelay(s, samples[idx])
		}
		nextTick = liveReplayNextTick(nextTick, time.Now(), delay)
	}
}
