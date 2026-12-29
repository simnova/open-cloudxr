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
	if len(rep.Comfort.DepthSweep) != 4 {
		t.Fatalf("expected 4-depth retinal sweep, got %d", len(rep.Comfort.DepthSweep))
	}
}

func TestNormalizeTraceForScenePreservesIPDHeightAndClampsRadius(t *testing.T) {
	proj := defaultSymProj()
	mkSample := func(tMs float64, x, y, z float32) transport.TraceSample {
		l := transport.IdentityMat4()
		l[12], l[13], l[14] = x-0.032, y, z
		r := transport.IdentityMat4()
		r[12], r[13], r[14] = x+0.032, y, z
		return transport.TraceSample{TMs: tMs, SampleMs: tMs, C2WL: l, ProjL: proj, C2WR: r, ProjR: proj}
	}
	// Trace recorded far away at (-5, 1.2, -9) with a +0.4m stand-up and 8m walk.
	raw := []transport.TraceSample{
		mkSample(0, -5.0, 1.2, -9.0),
		mkSample(11, -5.0, 1.6, -9.0),
		mkSample(22, 3.0, 1.6, -9.0),
	}
	norm := normalizeTraceForScene(raw, [3]float64{0, 1.6, 0}, math.Pi/2, 2.0)
	if len(norm) != 3 {
		t.Fatalf("len = %d, want 3", len(norm))
	}
	// Frame 0 midpoint must land exactly on anchor (0, 1.6, 0) with exact 64mm IPD preserved.
	m0x := 0.5 * float64(norm[0].C2WL[12]+norm[0].C2WR[12])
	m0y := 0.5 * float64(norm[0].C2WL[13]+norm[0].C2WR[13])
	m0z := 0.5 * float64(norm[0].C2WL[14]+norm[0].C2WR[14])
	if math.Abs(m0x) > 1e-4 || math.Abs(m0y-1.6) > 1e-4 || math.Abs(m0z) > 1e-4 {
		t.Fatalf("frame 0 anchor mismatch: got (%.4f, %.4f, %.4f)", m0x, m0y, m0z)
	}
	ipd := math.Hypot(float64(norm[0].C2WR[12]-norm[0].C2WL[12]), float64(norm[0].C2WR[14]-norm[0].C2WL[14]))
	if math.Abs(ipd-0.064) > 1e-4 {
		t.Fatalf("IPD = %.5f m, want 0.064 m", ipd)
	}
	// Frame 1 preserves +0.4m sit->stand delta (1.6 -> 2.0 m).
	if diff := math.Abs(float64(norm[1].C2WL[13]) - 2.0); diff > 1e-4 {
		t.Fatalf("sit->stand height delta not preserved: got %.4f want 2.0", norm[1].C2WL[13])
	}
	// Frame 2 (8m excursion) must stay cleanly inside navigable radius 2.0m.
	m2r := math.Hypot(0.5*float64(norm[2].C2WL[12]+norm[2].C2WR[12]), 0.5*float64(norm[2].C2WL[14]+norm[2].C2WR[14]))
	if m2r > 2.01 {
		t.Fatalf("excursion radius = %.3f m, want <= 2.0 m", m2r)
	}
}

func TestParseAnchor(t *testing.T) {
	tests := []struct {
		name    string
		input   string
		want    [4]float64
		wantErr bool
	}{
		{
			name:  "valid",
			input: "1.5,1.6,-2.25,90",
			want:  [4]float64{1.5, 1.6, -2.25, 90},
		},
		{
			name:  "surrounding whitespace",
			input: "  1.5 ,  1.6,\t-2.25 , 90  ",
			want:  [4]float64{1.5, 1.6, -2.25, 90},
		},
		{
			name:    "too few fields",
			input:   "1.5,1.6,-2.25",
			wantErr: true,
		},
		{
			name:    "too many fields",
			input:   "1.5,1.6,-2.25,90,42",
			wantErr: true,
		},
		{
			name:    "empty input",
			input:   "",
			wantErr: true,
		},
		{
			name:    "invalid numeric field",
			input:   "1.5,abc,-2.25,90",
			wantErr: true,
		},
		{
			name:    "empty numeric field",
			input:   "1.5,, -2.25,90",
			wantErr: true,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			x, y, z, yawDeg, err := parseAnchor(tc.input)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("parseAnchor(%q) = (%v, %v, %v, %v), want error", tc.input, x, y, z, yawDeg)
				}
				return
			}
			if err != nil {
				t.Fatalf("parseAnchor(%q) error: %v", tc.input, err)
			}
			got := [4]float64{x, y, z, yawDeg}
			for i := range got {
				if math.Abs(got[i]-tc.want[i]) > 1e-9 {
					t.Errorf("parseAnchor(%q)[%d] = %v, want %v", tc.input, i, got[i], tc.want[i])
				}
			}
		})
	}
}
