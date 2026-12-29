package main

import (
	"math"
	"strings"
	"testing"

	"github.com/simnova/open-cloudxr/internal/transport"
)

func gateSwaySamples(n int) []transport.TraceSample {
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
	return samples
}

func gateTeleportSamples(n int) []transport.TraceSample {
	samples := make([]transport.TraceSample, n)
	proj := defaultSymProj()
	for i := 0; i < n; i++ {
		tSec := float64(i) / 90.0
		x := float32(0)
		if i%2 == 1 {
			x = 1.0
		}
		c2wL := transport.IdentityMat4()
		c2wL[12], c2wL[13], c2wL[14] = x-0.032, 1.60, 0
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
	return samples
}

func gateNotesContain(rep ReplayReport, substr string) bool {
	for _, note := range rep.Notes {
		if strings.Contains(note, substr) {
			return true
		}
	}
	return false
}

func TestRunReplayRejectsInvalidFlagsBeforeLoadingTrace(t *testing.T) {
	const missingPath = "/nonexistent/replay-gate-trace.jsonl"
	cases := []struct {
		name      string
		args      []string
		wantFlag  string
		wantValue string
		wantLoad  bool
	}{
		{name: "latency NaN", args: []string{"--latency-ms=NaN", missingPath}, wantFlag: "--latency-ms", wantValue: "NaN"},
		{name: "latency +Inf", args: []string{"--latency-ms=+Inf", missingPath}, wantFlag: "--latency-ms", wantValue: "+Inf"},
		{name: "latency -Inf", args: []string{"--latency-ms=-Inf", missingPath}, wantFlag: "--latency-ms", wantValue: "-Inf"},
		{name: "latency negative", args: []string{"--latency-ms=-1", missingPath}, wantFlag: "--latency-ms", wantValue: "-1"},
		{name: "depth NaN", args: []string{"--depth=NaN", missingPath}, wantFlag: "--depth", wantValue: "NaN"},
		{name: "depth +Inf", args: []string{"--depth=+Inf", missingPath}, wantFlag: "--depth", wantValue: "+Inf"},
		{name: "depth -Inf", args: []string{"--depth=-Inf", missingPath}, wantFlag: "--depth", wantValue: "-Inf"},
		{name: "depth zero", args: []string{"--depth=0", missingPath}, wantFlag: "--depth", wantValue: "0"},
		{name: "depth negative", args: []string{"--depth=-1", missingPath}, wantFlag: "--depth", wantValue: "-1"},
		{name: "latency zero stays valid", args: []string{"--latency-ms=0", missingPath}, wantLoad: true},
		{name: "valid flags pass validation", args: []string{"--latency-ms=55", "--depth=2.2", missingPath}, wantLoad: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := runReplay(tc.args)
			if err == nil {
				t.Fatalf("runReplay(%v) = nil error, want rejection or load error", tc.args)
			}
			if tc.wantLoad {
				if !strings.Contains(err.Error(), "load trace") {
					t.Fatalf("valid flags: error = %v, want load-trace error proving validation passed", err)
				}
				return
			}
			if strings.Contains(err.Error(), "load trace") {
				t.Fatalf("error = %v, want flag validation before loading the trace", err)
			}
			if !strings.Contains(err.Error(), tc.wantFlag) {
				t.Fatalf("error = %v, want it to name flag %q", err, tc.wantFlag)
			}
			if !strings.Contains(err.Error(), tc.wantValue) {
				t.Fatalf("error = %v, want it to name value %q", err, tc.wantValue)
			}
		})
	}
}

func TestAnalyzeTraceGateFailures(t *testing.T) {
	sway270 := gateSwaySamples(270)
	cases := []struct {
		name             string
		samples          []transport.TraceSample
		latencyMs        float64
		depthM           float64
		wantOK           bool
		wantEvalZero     bool
		wantNonFiniteP95 bool
		wantNotes        []string
	}{
		{
			name:         "zero pairs latency exceeds 12-pose trace",
			samples:      gateSwaySamples(12),
			latencyMs:    500,
			depthM:       2.2,
			wantOK:       false,
			wantEvalZero: true,
			wantNotes:    []string{"no pose pairs could be evaluated", "trace shorter than the simulated latency"},
		},
		{
			name:         "zero pairs huge latency on 270 poses",
			samples:      sway270,
			latencyMs:    1e6,
			depthM:       2.2,
			wantOK:       false,
			wantEvalZero: true,
			wantNotes:    []string{"no pose pairs could be evaluated", "trace shorter than the simulated latency"},
		},
		{
			name:         "teleport-only trace",
			samples:      gateTeleportSamples(270),
			latencyMs:    55,
			depthM:       2.2,
			wantOK:       false,
			wantEvalZero: true,
			wantNotes:    []string{"no pose pairs could be evaluated", "every span skipped as a teleport"},
		},
		{
			name:             "depth NaN gives non-finite retinal p95",
			samples:          sway270,
			latencyMs:        55,
			depthM:           math.NaN(),
			wantOK:           false,
			wantNonFiniteP95: true,
			wantNotes:        []string{"non-finite retinal p95"},
		},
		{
			name:             "depth Inf gives non-finite retinal p95",
			samples:          sway270,
			latencyMs:        55,
			depthM:           math.Inf(1),
			wantOK:           false,
			wantNonFiniteP95: true,
			wantNotes:        []string{"non-finite retinal p95"},
		},
		{
			name:             "latency NaN gives non-finite retinal p95",
			samples:          sway270,
			latencyMs:        math.NaN(),
			depthM:           2.2,
			wantOK:           false,
			wantNonFiniteP95: true,
			wantNotes:        []string{"non-finite retinal p95"},
		},
		{
			name:      "depth zero invalid",
			samples:   sway270,
			latencyMs: 55,
			depthM:    0,
			wantOK:    false,
			wantNotes: []string{"invalid --depth"},
		},
		{
			name:      "depth negative invalid",
			samples:   sway270,
			latencyMs: 55,
			depthM:    -1,
			wantOK:    false,
			wantNotes: []string{"invalid --depth"},
		},
		{
			name:      "latency negative invalid",
			samples:   sway270,
			latencyMs: -1,
			depthM:    2.2,
			wantOK:    false,
			wantNotes: []string{"invalid --latency-ms"},
		},
		{
			name:         "empty trace",
			samples:      nil,
			latencyMs:    55,
			depthM:       2.2,
			wantOK:       false,
			wantEvalZero: true,
			wantNotes:    []string{"no pose pairs could be evaluated"},
		},
		{
			name:      "valid sway trace",
			samples:   sway270,
			latencyMs: 55,
			depthM:    2.2,
			wantOK:    true,
		},
		{
			name:      "latency zero stays valid",
			samples:   sway270,
			latencyMs: 0,
			depthM:    2.2,
			wantOK:    true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rep := analyzeTraceOpts("gate-trace.jsonl", transport.TraceMeta{Scene: "sponza"}, tc.samples, tc.latencyMs, tc.depthM, false, false)
			if rep.OK != tc.wantOK {
				t.Fatalf("OK = %v, want %v (notes=%v, base p95=%v cur p95=%v)", rep.OK, tc.wantOK, rep.Notes, rep.Comfort.Baseline.RetinalErrP95Arcm, rep.Comfort.Current.RetinalErrP95Arcm)
			}
			if tc.wantEvalZero {
				if rep.Comfort.Baseline.EvaluatedPairs != 0 || rep.Comfort.Current.EvaluatedPairs != 0 {
					t.Fatalf("evaluated_pairs baseline=%d current=%d, want 0/0", rep.Comfort.Baseline.EvaluatedPairs, rep.Comfort.Current.EvaluatedPairs)
				}
				if rep.Comfort.Baseline.ViewportCoveredPct != 0 || rep.Comfort.Current.ViewportCoveredPct != 0 {
					t.Fatalf("coverage baseline=%v current=%v, want 0/0", rep.Comfort.Baseline.ViewportCoveredPct, rep.Comfort.Current.ViewportCoveredPct)
				}
			}
			if tc.wantNonFiniteP95 {
				p95 := rep.Comfort.Current.RetinalErrP95Arcm
				if !math.IsNaN(p95) && !math.IsInf(p95, 0) {
					t.Fatalf("current retinal p95 = %v, want non-finite", p95)
				}
			}
			if tc.wantOK {
				if rep.Comfort.Current.EvaluatedPairs <= 0 {
					t.Fatalf("valid trace evaluated_pairs = %d, want > 0", rep.Comfort.Current.EvaluatedPairs)
				}
				p95 := rep.Comfort.Current.RetinalErrP95Arcm
				if math.IsNaN(p95) || math.IsInf(p95, 0) {
					t.Fatalf("valid trace retinal p95 = %v, want finite", p95)
				}
				if gateNotesContain(rep, "no pose pairs could be evaluated") || gateNotesContain(rep, "non-finite") {
					t.Fatalf("valid trace has gate notes: %v", rep.Notes)
				}
			}
			for _, want := range tc.wantNotes {
				if !gateNotesContain(rep, want) {
					t.Fatalf("notes = %v, want a note containing %q", rep.Notes, want)
				}
			}
		})
	}
}
