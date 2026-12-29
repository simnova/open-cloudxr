package main

import (
	"strings"
	"testing"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

// gateGoodBenchReport is a fully-populated, passing report with recorded
// video configuration (raster/target bitrate), built without any hardware.
func gateGoodBenchReport() BenchReport {
	return BenchReport{
		Version: "test",
		OK:      true,
		Video: BenchVideo{
			Supported: true, Raster: "1792x1792", TargetMbps: 24, WarmupPairs: 30,
			Pairs: 180, ElapsedMs: 2000, StereoFPS: 90,
			P50Ms: 8, P95Ms: 10, P99Ms: 12, ActualMbps: 20, Budget90HzOK: true,
		},
		Audio: BenchAudio{
			Blocks: 500, BudgetUs: 10000, MeanUs: 100, P95Us: 150, P99Us: 200,
			HeadroomPct: 98, RealtimeOK: true,
		},
		Wire: BenchWire{
			Q72FNsOp: 100, Q72ANsOp: 100, Q72INsOp: 100, Q72HNsOp: 100,
		},
	}
}

func gateReportWithVideo(v BenchVideo) BenchReport {
	r := gateGoodBenchReport()
	r.Video = v
	return r
}

func gateContainsString(list []string, want string) bool {
	for _, s := range list {
		if s == want {
			return true
		}
	}
	return false
}

func TestBenchGateCompareVideoDidNotRun(t *testing.T) {
	good := gateGoodBenchReport()

	encoderFailed := good.Video
	encoderFailed.Supported = false
	encoderFailed.Reason = "encoder failed to open"
	encoderFailed.StereoFPS = 0
	encoderFailed.P50Ms, encoderFailed.P95Ms, encoderFailed.P99Ms = 0, 0, 0

	submitFailed := good.Video
	submitFailed.Reason = "submit boom"
	submitFailed.StereoFPS = 0
	submitFailed.Pairs = 0
	submitFailed.P50Ms, submitFailed.P95Ms, submitFailed.P99Ms = 0, 0, 0

	zeroPairs := good.Video
	zeroPairs.StereoFPS = 0
	zeroPairs.Pairs = 0
	zeroPairs.P50Ms, zeroPairs.P95Ms, zeroPairs.P99Ms = 0, 0, 0

	platformCurrent := good.Video
	platformCurrent.Supported = false
	platformCurrent.Reason = "native Metal + VideoToolbox requires macOS Apple Silicon"
	platformCurrent.StereoFPS = 0

	for _, tc := range []struct {
		name        string
		baseline    BenchVideo
		current     BenchVideo
		wantPassed  bool
		wantFailure string // substring required in Failure ("" = no failure)
		wantSkipped bool   // video listed in SkippedSubsystems
	}{
		{"encoder failed to open", good.Video, encoderFailed, false, "encoder failed to open", false},
		{"submit failed", good.Video, submitFailed, false, "submit boom", false},
		{"zero measured pairs", good.Video, zeroPairs, false, "zero", false},
		{"unsupported platform current", good.Video, platformCurrent, false, "macOS Apple Silicon", false},
		{"current skipped video", good.Video, BenchVideo{Skipped: true}, true, "", true},
		{"baseline skipped video", BenchVideo{Skipped: true}, encoderFailed, true, "", true},
		{"baseline unsupported video", platformCurrent, good.Video, true, "", true},
		{"both good", good.Video, good.Video, true, "", false},
		{"both skipped video", BenchVideo{Skipped: true}, BenchVideo{Skipped: true}, true, "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmp := compareBenchReports(gateReportWithVideo(tc.baseline), gateReportWithVideo(tc.current), 15.0)
			if cmp.Passed != tc.wantPassed {
				t.Fatalf("Passed=%v, want %v (failure=%q metrics=%+v skipped=%v)",
					cmp.Passed, tc.wantPassed, cmp.Failure, cmp.Metrics, cmp.SkippedSubsystems)
			}
			if tc.wantFailure != "" {
				if !strings.Contains(cmp.Failure, "video") {
					t.Fatalf("Failure must name the video subsystem, got %q", cmp.Failure)
				}
				if !strings.Contains(cmp.Failure, tc.wantFailure) {
					t.Fatalf("Failure %q must contain reason %q", cmp.Failure, tc.wantFailure)
				}
				if !strings.Contains(formatBenchComparison(cmp), tc.wantFailure) ||
					!strings.Contains(formatBenchComparison(cmp), "FAIL") {
					t.Fatalf("formatted comparison must show failure and FAIL:\n%s", formatBenchComparison(cmp))
				}
				if !strings.Contains(formatBenchComparisonMarkdown(cmp), tc.wantFailure) {
					t.Fatalf("markdown comparison must show failure:\n%s", formatBenchComparisonMarkdown(cmp))
				}
				for _, m := range cmp.Metrics {
					if strings.HasPrefix(m.Name, "video.") {
						t.Fatalf("no video metrics may be judged when video did not run, got %+v", m)
					}
				}
			} else if cmp.Failure != "" {
				t.Fatalf("expected no Failure, got %q", cmp.Failure)
			}
			if gateContainsString(cmp.SkippedSubsystems, "video") != tc.wantSkipped {
				t.Fatalf("video in SkippedSubsystems=%v, want %v (skipped=%v)",
					gateContainsString(cmp.SkippedSubsystems, "video"), tc.wantSkipped, cmp.SkippedSubsystems)
			}
		})
	}

	// A valid run keeps the same 9 metrics even when it merely misses the
	// 90 Hz budget (that stays a run note, not a comparison failure).
	cur := gateGoodBenchReport()
	cur.Video.StereoFPS = 85 // -5.6% vs 90, within 15%
	cur.Video.Budget90HzOK = false
	cmp := compareBenchReports(good, cur, 15.0)
	if !cmp.Passed || len(cmp.Metrics) != 9 {
		t.Fatalf("valid budget-miss run must pass with 9 metrics, got passed=%v metrics=%d failure=%q",
			cmp.Passed, len(cmp.Metrics), cmp.Failure)
	}
}

func TestBenchGateCompareConfigMismatch(t *testing.T) {
	withConfig := func(mutate func(*BenchVideo)) BenchReport {
		r := gateGoodBenchReport()
		r.Video.Scene = "room.cxrscene"
		r.Video.FovK = 0.35
		r.Video.LODErrorPx = 1.5
		if mutate != nil {
			mutate(&r.Video)
		}
		return r
	}

	for _, tc := range []struct {
		name       string
		baseline   BenchReport
		current    BenchReport
		wantPassed bool
		wantField  string // substring required in Failure for mismatches
	}{
		{"raster differs", withConfig(nil), withConfig(func(v *BenchVideo) { v.Raster = "2176x2176" }), false, "raster"},
		{"bitrate differs", withConfig(nil), withConfig(func(v *BenchVideo) { v.TargetMbps = 60 }), false, "bitrate"},
		{"bug example 1680/8 vs 2176/60", withConfig(func(v *BenchVideo) {
			v.Raster, v.TargetMbps = "1680x1760", 8
		}), withConfig(func(v *BenchVideo) {
			v.Raster, v.TargetMbps = "2176x2176", 60
		}), false, "raster"},
		{"scene differs", withConfig(nil), withConfig(func(v *BenchVideo) { v.Scene = "other.cxrscene" }), false, "scene"},
		{"fov_k differs", withConfig(nil), withConfig(func(v *BenchVideo) { v.FovK = 0.6 }), false, "fov_k"},
		{"fov_k zero vs recorded scene run", withConfig(func(v *BenchVideo) { v.FovK = 0 }), withConfig(nil), false, "fov_k"},
		{"lod_error_px differs", withConfig(nil), withConfig(func(v *BenchVideo) { v.LODErrorPx = 4 }), false, "lod_error_px"},
		{"identical config passes", withConfig(nil), withConfig(nil), true, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmp := compareBenchReports(tc.baseline, tc.current, 15.0)
			if cmp.Passed != tc.wantPassed {
				t.Fatalf("Passed=%v, want %v (failure=%q)", cmp.Passed, tc.wantPassed, cmp.Failure)
			}
			if tc.wantField != "" {
				if !strings.Contains(cmp.Failure, "config mismatch") {
					t.Fatalf("Failure must say config mismatch, got %q", cmp.Failure)
				}
				if !strings.Contains(cmp.Failure, tc.wantField) {
					t.Fatalf("Failure %q must mention %q", cmp.Failure, tc.wantField)
				}
				if len(cmp.Metrics) != 0 {
					t.Fatalf("config mismatch must not judge deltas, got metrics %+v", cmp.Metrics)
				}
				if !strings.Contains(formatBenchComparison(cmp), "config mismatch") {
					t.Fatalf("formatted comparison must show config mismatch:\n%s", formatBenchComparison(cmp))
				}
			}
		})
	}

	// Baselines (or currents) lacking the recorded config fields still load
	// and compare normally on metrics.
	t.Run("baseline lacking config fields still compares", func(t *testing.T) {
		base := gateGoodBenchReport()
		base.Video.Raster = ""
		base.Video.TargetMbps = 0
		base.Video.Scene = ""
		base.Video.FovK = 0
		base.Video.LODErrorPx = 0
		cmp := compareBenchReports(base, gateGoodBenchReport(), 15.0)
		if !cmp.Passed || cmp.Failure != "" || len(cmp.Metrics) != 9 {
			t.Fatalf("lacking-config baseline must pass with 9 metrics, got %+v", cmp)
		}
	})
	t.Run("current lacking config fields still compares", func(t *testing.T) {
		cur := gateGoodBenchReport()
		cur.Video.Raster = ""
		cur.Video.TargetMbps = 0
		cmp := compareBenchReports(gateGoodBenchReport(), cur, 15.0)
		if !cmp.Passed || cmp.Failure != "" {
			t.Fatalf("lacking-config current must pass, got %+v", cmp)
		}
	})
}

func TestBenchGateAggregateVideoFailures(t *testing.T) {
	good := gateGoodBenchReport()

	encoderFailed := gateGoodBenchReport()
	encoderFailed.Video.Supported = false
	encoderFailed.Video.Reason = "encoder failed to open"
	encoderFailed.Video.StereoFPS = 0

	secondFailed := gateGoodBenchReport()
	secondFailed.Video.Supported = false
	secondFailed.Video.Reason = "second boom"
	secondFailed.Video.StereoFPS = 0

	submitFailed := gateGoodBenchReport()
	submitFailed.Video.Reason = "submit boom"
	submitFailed.Video.StereoFPS = 0
	submitFailed.Video.Pairs = 0
	submitFailed.Video.P50Ms, submitFailed.Video.P95Ms, submitFailed.Video.P99Ms = 0, 0, 0

	zeroPairs := gateGoodBenchReport()
	zeroPairs.Video.StereoFPS = 0
	zeroPairs.Video.Pairs = 0
	zeroPairs.Video.P50Ms, zeroPairs.Video.P95Ms, zeroPairs.Video.P99Ms = 0, 0, 0

	platformRun := gateGoodBenchReport()
	platformRun.Video.Supported = false
	platformRun.Video.Reason = "native Metal + VideoToolbox requires macOS Apple Silicon"
	platformRun.Video.StereoFPS = 0
	platformRun.Video.P50Ms, platformRun.Video.P95Ms, platformRun.Video.P99Ms = 0, 0, 0

	joinedNotes := func(agg BenchReport) string { return strings.Join(agg.Notes, "\n") }

	t.Run("good failed failed fails aggregate with count and first reason", func(t *testing.T) {
		agg := aggregateBenchRuns([]BenchReport{good, encoderFailed, secondFailed})
		if agg.OK {
			t.Fatalf("aggregate with failed video runs must not be OK, notes=%v", agg.Notes)
		}
		notes := joinedNotes(agg)
		if !strings.Contains(notes, "2") || !strings.Contains(notes, "encoder failed to open") {
			t.Fatalf("note must give failed count 2 and first reason, got %q", notes)
		}
		if strings.Contains(notes, "second boom") {
			t.Fatalf("note must give the first reason only, got %q", notes)
		}
		// Existing passthrough behavior for a disabled aggregation is kept.
		if !agg.Video.Supported || agg.Video.StereoFPS != good.Video.StereoFPS {
			t.Fatalf("expected first-run video passthrough, got %+v", agg.Video)
		}
	})

	t.Run("submit failed run fails aggregate", func(t *testing.T) {
		agg := aggregateBenchRuns([]BenchReport{good, submitFailed, good})
		if agg.OK {
			t.Fatalf("aggregate with a submit-failed run must not be OK, notes=%v", agg.Notes)
		}
		notes := joinedNotes(agg)
		if !strings.Contains(notes, "1") || !strings.Contains(notes, "submit boom") {
			t.Fatalf("note must give failed count 1 and first reason, got %q", notes)
		}
	})

	t.Run("zero pairs run fails aggregate", func(t *testing.T) {
		agg := aggregateBenchRuns([]BenchReport{good, zeroPairs, good})
		if agg.OK {
			t.Fatalf("aggregate with a zero-pairs run must not be OK, notes=%v", agg.Notes)
		}
		if !strings.Contains(joinedNotes(agg), "zero") {
			t.Fatalf("note must mention zero measured pairs, got %q", joinedNotes(agg))
		}
	})

	t.Run("all good aggregate stays OK", func(t *testing.T) {
		agg := aggregateBenchRuns([]BenchReport{good, good, good})
		if !agg.OK || len(agg.Notes) != 0 {
			t.Fatalf("all-good aggregate must be OK with no notes, got OK=%v notes=%v", agg.OK, agg.Notes)
		}
	})

	t.Run("all platform-unsupported aggregate keeps OK", func(t *testing.T) {
		agg := aggregateBenchRuns([]BenchReport{platformRun, platformRun, platformRun})
		if !agg.OK {
			t.Fatalf("platform-unsupported runs keep today's OK result without --scene, notes=%v", agg.Notes)
		}
	})

	t.Run("all skipped aggregate stays OK", func(t *testing.T) {
		skipped := gateGoodBenchReport()
		skipped.Video = BenchVideo{Skipped: true}
		skipped.Audio = BenchAudio{Skipped: true}
		skipped.Wire = BenchWire{Skipped: true}
		agg := aggregateBenchRuns([]BenchReport{skipped, skipped})
		if !agg.OK {
			t.Fatalf("all-skipped aggregate must stay OK, notes=%v", agg.Notes)
		}
	})
}

func TestBenchGateFinalizeVideoVerdict(t *testing.T) {
	goodVideo := func() BenchVideo { return gateGoodBenchReport().Video }

	for _, tc := range []struct {
		name      string
		video     BenchVideo
		wantOK    bool
		wantNote  string // substring required in some note ("" = no notes)
		exactNote bool   // require exactly one note
	}{
		{
			name: "submit failed after supported",
			video: func() BenchVideo {
				v := goodVideo()
				v.Reason = "submit boom"
				v.StereoFPS = 0
				return v
			}(),
			wantOK: false, wantNote: "submit boom", exactNote: true,
		},
		{
			name: "encoder failed to open",
			video: func() BenchVideo {
				v := goodVideo()
				v.Supported = false
				v.Reason = "encoder failed to open"
				return v
			}(),
			wantOK: false, wantNote: "encoder failed to open", exactNote: true,
		},
		{
			name: "zero measured pairs",
			video: func() BenchVideo {
				v := goodVideo()
				v.Pairs = 0
				v.StereoFPS = 0
				v.P50Ms, v.P95Ms, v.P99Ms = 0, 0, 0
				return v
			}(),
			wantOK: false, wantNote: "zero", exactNote: true,
		},
		{
			name: "unsupported platform without scene keeps OK",
			video: func() BenchVideo {
				v := goodVideo()
				v.Supported = false
				v.Reason = "native Metal + VideoToolbox requires macOS Apple Silicon"
				return v
			}(),
			wantOK: true, wantNote: "",
		},
		{
			name: "unsupported platform sentinel message keeps OK",
			video: func() BenchVideo {
				v := goodVideo()
				v.Supported = false
				v.Reason = encoder.ErrUnsupportedPlatform.Error()
				return v
			}(),
			wantOK: true, wantNote: "",
		},
		{
			name: "unsupported platform with scene fails",
			video: func() BenchVideo {
				v := goodVideo()
				v.Supported = false
				v.Scene = "room.cxrscene"
				v.Reason = "native Metal + VideoToolbox requires macOS Apple Silicon"
				return v
			}(),
			wantOK: false, wantNote: "Requested --scene", exactNote: true,
		},
		{
			name: "scene submit failed",
			video: func() BenchVideo {
				v := goodVideo()
				v.Scene = "room.cxrscene"
				v.Reason = "scene boom"
				v.StereoFPS = 0
				return v
			}(),
			wantOK: false, wantNote: "scene boom", exactNote: true,
		},
		{
			name:      "valid run missing 90 Hz budget is only a note",
			video:     func() BenchVideo { v := goodVideo(); v.Budget90HzOK = false; v.P95Ms = 25; return v }(),
			wantOK:    true,
			wantNote:  "90 Hz budget",
			exactNote: true,
		},
		{
			name:     "valid run",
			video:    goodVideo(),
			wantOK:   true,
			wantNote: "",
		},
		{
			name: "explicitly skipped video",
			video: func() BenchVideo {
				return BenchVideo{Skipped: true, Reason: "not requested"}
			}(),
			wantOK: true, wantNote: "",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rep := BenchReport{
				OK:    true,
				Video: tc.video,
				Audio: BenchAudio{Skipped: true},
				Wire:  BenchWire{Skipped: true},
			}
			finalizeBenchVerdict(&rep)
			if rep.OK != tc.wantOK {
				t.Fatalf("OK=%v, want %v (notes=%v)", rep.OK, tc.wantOK, rep.Notes)
			}
			if tc.wantNote == "" {
				if len(rep.Notes) != 0 {
					t.Fatalf("expected no notes, got %v", rep.Notes)
				}
				return
			}
			if tc.exactNote && len(rep.Notes) != 1 {
				t.Fatalf("expected exactly one note, got %v", rep.Notes)
			}
			found := false
			for _, n := range rep.Notes {
				if strings.Contains(n, tc.wantNote) {
					found = true
				}
			}
			if !found {
				t.Fatalf("notes %v must contain %q", rep.Notes, tc.wantNote)
			}
		})
	}
}
