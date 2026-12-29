package main

import (
	"math"
	"slices"
	"testing"
)

// The bench tests check reports, files and exit codes, not how fast this
// machine is. Under -race on a shared CI runner the real budget can be missed.
func init() { benchAudioLimitP99Us = math.MaxFloat64 }

func setAudioLimit(t *testing.T, us float64) {
	t.Helper()
	old := benchAudioLimitP99Us
	benchAudioLimitP99Us = us
	t.Cleanup(func() { benchAudioLimitP99Us = old })
}

func TestAudioBudgetIsTenMilliseconds(t *testing.T) {
	setAudioLimit(t, benchAudioBudgetP99Us)
	if !audioRealtimeOK(9_999) || audioRealtimeOK(10_000) {
		t.Fatalf("budget = %v us, want p99 below 10000", benchAudioLimitP99Us)
	}
}

func TestBenchFailsWhenAudioMissesBudget(t *testing.T) {
	setAudioLimit(t, 0) // every run misses
	rep := executeBench(benchOptions{SkipVideo: true, SkipWire: true})
	const note = "Spatial audio p99 exceeded 10 ms real-time budget."
	if rep.OK || rep.Audio.RealtimeOK || !slices.Contains(rep.Notes, note) {
		t.Fatalf("missed budget reported as OK=%v, RealtimeOK=%v, notes=%v", rep.OK, rep.Audio.RealtimeOK, rep.Notes)
	}
	if err := runBench([]string{"--skip-video", "--skip-wire"}); err == nil {
		t.Fatal("bench succeeded although audio missed its budget")
	}
}
