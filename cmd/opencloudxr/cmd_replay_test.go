package main

import (
	"math"
	"testing"

	"github.com/simnova/open-cloudxr/internal/transport"
)

func TestAnalyzeTraceValidatesSwayReductionAndVORLock(t *testing.T) {
	// Synthesize 3 seconds of realistic sinusoidal lateral sway (+/- 0.25 m @ 0.8 Hz, ~1.25 m/s peak)
	// plus gentle head yaw at 90 Hz — mirroring a user swaying back and forth in VR.
	const n = 270
	samples := make([]transport.TraceSample, n)
	proj := defaultSymProj()
	for i := 0; i < n; i++ {
		tSec := float64(i) / 90.0
		x := float32(0.25 * math.Sin(2*math.Pi*0.8*tSec))
		z := float32(0.08 * math.Cos(2*math.Pi*0.4*tSec))
		yaw := 0.15 * math.Sin(2*math.Pi*0.5*tSec)
		cy, sy := float32(math.Cos(yaw)), float32(math.Sin(yaw))

		c2wL := transport.IdentityMat4()
		c2wL[0], c2wL[2] = cy, -sy
		c2wL[8], c2wL[10] = sy, cy
		c2wL[12], c2wL[13], c2wL[14] = x-0.032, 1.60, z

		c2wR := c2wL
		c2wR[12] = x + 0.032

		samples[i] = transport.TraceSample{
			TMs:      tSec * 1000.0,
			Seq:      uint32(i + 1),
			SampleMs: tSec * 1000.0,
			C2WL:     c2wL,
			ProjL:    proj,
			C2WR:     c2wR,
			ProjR:    proj,
		}
	}

	rep := analyzeTrace("synthetic-sway.jsonl.gz", transport.TraceMeta{Scene: "sponza"}, samples, 55.0, 2.2)
	if !rep.OK {
		t.Fatalf("expected replay comfort scorecard OK, notes=%v", rep.Notes)
	}
	if rep.Cadence.SwayReversals < 3 {
		t.Fatalf("expected >= 3 sway reversals detected, got %d", rep.Cadence.SwayReversals)
	}
	// Planar-parallax + damped host prediction must slash retinal VOR error from >80 arcmin to <1 arcmin!
	if rep.Comfort.Baseline.RetinalErrP95Arcm < 50.0 {
		t.Fatalf("baseline retinal error unexpectedly small: %.2f arcmin", rep.Comfort.Baseline.RetinalErrP95Arcm)
	}
	if rep.Comfort.Current.RetinalErrP95Arcm > 1.0 {
		t.Fatalf("current retinal VOR error p95 = %.2f arcmin, want < 1.0 arcmin", rep.Comfort.Current.RetinalErrP95Arcm)
	}
	// Host prediction must cut 3D positional lag by >= 35% without excessive reversal overshoot.
	if rep.Comfort.PosLagReductionPct < 35.0 {
		t.Fatalf("positional lag reduction = %.1f%%, want >= 35%%", rep.Comfort.PosLagReductionPct)
	}
	if rep.Comfort.Current.OvershootP95Mm > 15.0 {
		t.Fatalf("sway reversal overshoot p95 = %.1f mm, want <= 15 mm", rep.Comfort.Current.OvershootP95Mm)
	}
	if rep.Comfort.Current.ViewportCoveredPct < 99.0 {
		t.Fatalf("viewport coverage = %.2f%%, want >= 99%%", rep.Comfort.Current.ViewportCoveredPct)
	}
}
