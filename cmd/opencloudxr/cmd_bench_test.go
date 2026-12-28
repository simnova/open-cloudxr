package main

import (
	"encoding/json"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

func testBaselineReport() BenchReport {
	return BenchReport{
		Version: "test",
		OK:      true,
		Video:   BenchVideo{Supported: true, StereoFPS: 100, P95Ms: 10, P99Ms: 12},
		Audio:   BenchAudio{MeanUs: 100, P99Us: 200},
		Wire:    BenchWire{Q72FNsOp: 100, Q72ANsOp: 100, Q72INsOp: 100, Q72HNsOp: 100},
	}
}

func TestExecuteBenchAudioAndWire(t *testing.T) {
	rep := executeBench(benchOptions{
		Raster:    encoder.Raster1792x1792,
		Bitrate:   24,
		Frames:    30,
		SkipVideo: true,
	})
	if !rep.OK {
		t.Fatalf("expected OK benchmark report, got notes=%v", rep.Notes)
	}
	if !rep.Audio.RealtimeOK || rep.Audio.MeanUs <= 0 || rep.Audio.HeadroomPct <= 0 {
		t.Fatalf("unexpected audio bench metrics: %+v", rep.Audio)
	}
	if rep.Wire.Q72FMops <= 0 || rep.Wire.Q72AMops <= 0 || rep.Wire.Q72IMops <= 0 || rep.Wire.Q72HMops <= 0 {
		t.Fatalf("unexpected wire bench metrics: %+v", rep.Wire)
	}
	b, err := json.Marshal(rep)
	if err != nil || !strings.Contains(string(b), `"q72f_ns_op"`) {
		t.Fatalf("json marshal failed: %v", err)
	}
	md := formatBenchMarkdown(rep)
	if !strings.Contains(md, "48 kHz Binaural Spatial Audio") || !strings.Contains(md, "Q72 Wire Codecs") {
		t.Fatalf("markdown output missing expected rows: %s", md)
	}
	tbl := formatBenchTable(rep)
	if !strings.Contains(tbl, "[Audio]") || !strings.Contains(tbl, "[Wire]") {
		t.Fatalf("table output missing expected sections: %s", tbl)
	}
}

func TestParseBenchRaster(t *testing.T) {
	for _, tc := range []struct {
		in   int
		want encoder.Raster
	}{
		{1680, encoder.Raster1680x1760},
		{1792, encoder.Raster1792x1792},
		{2048, encoder.Raster2048x2048},
		{2176, encoder.Raster2176x2176},
	} {
		got, err := parseBenchRaster(tc.in)
		if err != nil || got != tc.want {
			t.Fatalf("parseBenchRaster(%d) = (%v, %v), want %v", tc.in, got, err, tc.want)
		}
	}
	if _, err := parseBenchRaster(1024); err == nil {
		t.Fatal("expected error for unsupported raster 1024")
	}
}

func TestCompareBenchReportsPassing(t *testing.T) {
	base := testBaselineReport()
	cur := testBaselineReport()
	cur.Video.StereoFPS = 95 // -5% (lower is worse, within 15%)
	cur.Video.P95Ms = 11     // +10%
	cur.Audio.MeanUs = 105   // +5%
	cur.Wire.Q72FNsOp = 110  // +10%
	cmp := compareBenchReports(base, cur, 15.0)
	if !cmp.Passed {
		t.Fatalf("expected pass, got %+v", cmp)
	}
	if len(cmp.Metrics) != 9 {
		t.Fatalf("expected 9 metrics, got %d", len(cmp.Metrics))
	}
	for _, m := range cmp.Metrics {
		if m.Regressed {
			t.Fatalf("unexpected regressed metric: %+v", m)
		}
		if math.IsNaN(m.DeltaPct) || math.IsInf(m.DeltaPct, 0) {
			t.Fatalf("non-finite delta: %+v", m)
		}
	}
	s := formatBenchComparison(cmp)
	if !strings.Contains(s, "PASS") {
		t.Fatalf("expected PASS in summary: %s", s)
	}
}

func TestCompareBenchVideoFPSDrop(t *testing.T) {
	base := testBaselineReport()
	cur := testBaselineReport()
	cur.Video.StereoFPS = 80 // -20% -> regressed
	cmp := compareBenchReports(base, cur, 15.0)
	if cmp.Passed {
		t.Fatal("expected FAIL on video FPS drop")
	}
	found := false
	for _, m := range cmp.Metrics {
		if m.Name == "video.stereo_fps" {
			found = true
			if !m.Regressed {
				t.Fatalf("video.stereo_fps should be regressed: %+v", m)
			}
			if m.DeltaPct >= -15.0 {
				t.Fatalf("expected delta < -15%%, got %v", m.DeltaPct)
			}
		}
	}
	if !found {
		t.Fatal("video.stereo_fps metric missing")
	}
	if !strings.Contains(formatBenchComparison(cmp), "FAIL") {
		t.Fatal("expected FAIL in summary")
	}
}

func TestCompareBenchVideoLatency(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*BenchReport)
		metric string
	}{
		{"p95", func(r *BenchReport) { r.Video.P95Ms = 12 }, "video.p95_ms"}, // +20%
		{"p99", func(r *BenchReport) { r.Video.P99Ms = 15 }, "video.p99_ms"}, // +25%
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := testBaselineReport()
			cur := testBaselineReport()
			tc.mutate(&cur)
			cmp := compareBenchReports(base, cur, 15.0)
			if cmp.Passed {
				t.Fatalf("expected FAIL on %s", tc.metric)
			}
			found := false
			for _, m := range cmp.Metrics {
				if m.Name == tc.metric && m.Regressed {
					found = true
				}
			}
			if !found {
				t.Fatalf("expected regressed %s in %+v", tc.metric, cmp.Metrics)
			}
		})
	}
}

func TestCompareBenchAudio(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*BenchReport)
		metric string
	}{
		{"mean", func(r *BenchReport) { r.Audio.MeanUs = 120 }, "audio.mean_us"}, // +20%
		{"p99", func(r *BenchReport) { r.Audio.P99Us = 250 }, "audio.p99_us"},    // +25%
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := testBaselineReport()
			cur := testBaselineReport()
			tc.mutate(&cur)
			cmp := compareBenchReports(base, cur, 15.0)
			if cmp.Passed {
				t.Fatalf("expected FAIL on %s", tc.metric)
			}
		})
	}
}

func TestCompareBenchWire(t *testing.T) {
	for _, metric := range []string{"wire.q72f_ns_op", "wire.q72a_ns_op", "wire.q72i_ns_op", "wire.q72h_ns_op"} {
		t.Run(metric, func(t *testing.T) {
			base := testBaselineReport()
			cur := testBaselineReport()
			switch metric {
			case "wire.q72f_ns_op":
				cur.Wire.Q72FNsOp = 120
			case "wire.q72a_ns_op":
				cur.Wire.Q72ANsOp = 120
			case "wire.q72i_ns_op":
				cur.Wire.Q72INsOp = 120
			case "wire.q72h_ns_op":
				cur.Wire.Q72HNsOp = 120
			}
			cmp := compareBenchReports(base, cur, 15.0)
			if cmp.Passed {
				t.Fatalf("expected FAIL on %s", metric)
			}
			found := false
			for _, m := range cmp.Metrics {
				if m.Name == metric && m.Regressed {
					found = true
				}
			}
			if !found {
				t.Fatalf("expected regressed %s", metric)
			}
		})
	}
}

func TestCompareBenchSkippedIgnored(t *testing.T) {
	base := testBaselineReport()
	cur := testBaselineReport()
	base.Video = BenchVideo{Skipped: true}
	cur.Video = BenchVideo{Skipped: true}
	base.Audio = BenchAudio{Skipped: true}
	cur.Audio = BenchAudio{Skipped: true}
	base.Wire = BenchWire{Skipped: true}
	cur.Wire = BenchWire{Skipped: true}
	cmp := compareBenchReports(base, cur, 15.0)
	if !cmp.Passed {
		t.Fatalf("expected pass with all skipped, got %+v", cmp)
	}
	if len(cmp.Metrics) != 0 {
		t.Fatalf("expected no metrics, got %+v", cmp.Metrics)
	}
	if !strings.Contains(formatBenchComparison(cmp), "no comparable metrics") {
		t.Fatalf("expected no-comparable-metrics message: %s", formatBenchComparison(cmp))
	}
	// Unsupported video is also ignored.
	base2 := testBaselineReport()
	cur2 := testBaselineReport()
	base2.Video.Supported = false
	cmp2 := compareBenchReports(base2, cur2, 15.0)
	for _, m := range cmp2.Metrics {
		if strings.HasPrefix(m.Name, "video.") {
			t.Fatalf("video metrics should be absent when unsupported: %+v", m)
		}
	}
}

func TestCompareBenchZeroBaseline(t *testing.T) {
	base := testBaselineReport()
	cur := testBaselineReport()
	base.Audio.MeanUs = 0
	cur.Audio.MeanUs = 50
	cmp := compareBenchReports(base, cur, 15.0)
	for _, m := range cmp.Metrics {
		if math.IsNaN(m.DeltaPct) || math.IsInf(m.DeltaPct, 0) {
			t.Fatalf("non-finite delta with zero baseline: %+v", m)
		}
	}
	raw, err := json.Marshal(cmp)
	if err != nil {
		t.Fatal(err)
	}
	var roundTrip BenchComparison
	if err := json.Unmarshal(raw, &roundTrip); err != nil {
		t.Fatalf("comparison JSON round-trip failed: %v", err)
	}
}

func TestBenchOutAndCompareRoundTrip(t *testing.T) {
	dir := t.TempDir()
	out := filepath.Join(dir, "baseline.json")
	if err := runBench([]string{"--skip-video", "--out", out}); err != nil {
		t.Fatalf("runBench --out failed: %v", err)
	}
	raw, err := os.ReadFile(out)
	if err != nil {
		t.Fatalf("read --out file: %v", err)
	}
	var rep BenchReport
	if err = json.Unmarshal(raw, &rep); err != nil {
		t.Fatalf("parse --out file: %v", err)
	}
	// Compare against an inflated baseline (10x slower): the live run must
	// pass deterministically despite machine timing jitter.
	rep.Audio.MeanUs *= 10
	rep.Audio.P99Us *= 10
	rep.Wire.Q72FNsOp *= 10
	rep.Wire.Q72ANsOp *= 10
	rep.Wire.Q72INsOp *= 10
	rep.Wire.Q72HNsOp *= 10
	passBytes, _ := json.MarshalIndent(rep, "", "  ")
	passPath := filepath.Join(dir, "pass-baseline.json")
	if err = os.WriteFile(passPath, passBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err = runBench([]string{"--skip-video", "--compare", passPath, "--out", filepath.Join(dir, "withcmp.json")}); err != nil {
		t.Fatalf("runBench --compare (inflated baseline) failed: %v", err)
	}
	raw2, err := os.ReadFile(filepath.Join(dir, "withcmp.json"))
	if err != nil {
		t.Fatal(err)
	}
	var rep2 BenchReport
	if err := json.Unmarshal(raw2, &rep2); err != nil {
		t.Fatalf("parse --compare output: %v", err)
	}
	if rep2.Comparison == nil || !rep2.Comparison.Passed {
		t.Fatalf("expected passing comparison in output: %+v", rep2.Comparison)
	}
	// Craft a regressed baseline: 10x better (smaller) than the live run
	// measured above, so current looks ~900% worse on every metric.
	// (rep currently holds the 10x-inflated values; divide by 100.)
	rep.Audio.MeanUs = rep.Audio.MeanUs / 100
	regBytes, _ := json.MarshalIndent(rep, "", "  ")
	regPath := filepath.Join(dir, "regressed.json")
	if err := os.WriteFile(regPath, regBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := runBench([]string{"--skip-video", "--compare", regPath}); err == nil {
		t.Fatal("expected regression error with deflated baseline, got nil")
	} else if !strings.Contains(err.Error(), "regression") {
		t.Fatalf("expected regression error, got: %v", err)
	}
}

func TestBenchCompareMissingAndCorrupt(t *testing.T) {
	if err := runBench([]string{"--skip-video", "--compare", filepath.Join(t.TempDir(), "nope.json")}); err == nil {
		t.Fatal("expected error for missing baseline")
	}
	p := filepath.Join(t.TempDir(), "bad.json")
	if err := os.WriteFile(p, []byte("{not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := runBench([]string{"--skip-video", "--compare", p}); err == nil {
		t.Fatal("expected error for corrupt baseline")
	}
}

func TestBenchInvalidMaxRegressionPct(t *testing.T) {
	for _, v := range []string{"0", "-5", "NaN", "+Inf", "-Inf", "Inf"} {
		if err := runBench([]string{"--skip-video", "--max-regression-pct", v}); err == nil {
			t.Fatalf("expected error for --max-regression-pct=%s", v)
		}
	}
}

func TestParseBenchRuns(t *testing.T) {
	for _, v := range []int{1, 3, 20} {
		got, err := parseBenchRuns(v)
		if err != nil || got != v {
			t.Fatalf("parseBenchRuns(%d) = (%d, %v), want (%d, nil)", v, got, err, v)
		}
	}
	for _, v := range []int{0, -3, 21} {
		if _, err := parseBenchRuns(v); err == nil {
			t.Fatalf("expected error for parseBenchRuns(%d)", v)
		}
	}
	// runBench validation happens before any benchmark executes.
	for _, args := range [][]string{
		{"--runs", "0"},
		{"--runs", "21"},
		{"--runs", "bogus"},
	} {
		if err := runBench(args); err == nil {
			t.Fatalf("expected error for runBench %v", args)
		}
	}
}

type synthBenchValues struct {
	fps, p50, p95, p99, elapsed, mbps float64
	pairs                             int
	aMean, aP95, aP99                 float64
	wF, wA, wI, wH                    float64
}

func synthBenchReport(v synthBenchValues) BenchReport {
	return BenchReport{
		Version: "test",
		OK:      true,
		Video: BenchVideo{
			Supported: true, Raster: "1792x1792", TargetMbps: 24, WarmupPairs: 30,
			Pairs: v.pairs, ElapsedMs: v.elapsed, StereoFPS: v.fps,
			P50Ms: v.p50, P95Ms: v.p95, P99Ms: v.p99, ActualMbps: v.mbps, Budget90HzOK: true,
		},
		Audio: BenchAudio{
			Blocks: 500, BudgetUs: 10000, MeanUs: v.aMean, P95Us: v.aP95, P99Us: v.aP99,
			HeadroomPct: (10000.0 - v.aP99) / 100.0, RealtimeOK: true,
		},
		Wire: BenchWire{
			Q72FNsOp: v.wF, Q72ANsOp: v.wA, Q72INsOp: v.wI, Q72HNsOp: v.wH,
			Q72FMops: benchNsToMops(v.wF), Q72AMops: benchNsToMops(v.wA),
			Q72IMops: benchNsToMops(v.wI), Q72HMops: benchNsToMops(v.wH),
		},
	}
}

func findRunStat(t *testing.T, stats *BenchRunStats, name string) BenchRunMetricStats {
	t.Helper()
	for _, m := range stats.Metrics {
		if m.Name == name {
			return m
		}
	}
	t.Fatalf("metric %q missing in run stats: %+v", name, stats.Metrics)
	return BenchRunMetricStats{}
}

func TestAggregateBenchRunsMedian(t *testing.T) {
	reps := []BenchReport{
		synthBenchReport(synthBenchValues{fps: 100, p50: 5, p95: 10, p99: 12, elapsed: 1000, mbps: 20, pairs: 180, aMean: 100, aP95: 150, aP99: 180, wF: 100, wA: 50, wI: 30, wH: 10}),
		synthBenchReport(synthBenchValues{fps: 90, p50: 6, p95: 12, p99: 13, elapsed: 1100, mbps: 22, pairs: 180, aMean: 120, aP95: 160, aP99: 200, wF: 90, wA: 60, wI: 30, wH: 12}),
		synthBenchReport(synthBenchValues{fps: 110, p50: 7, p95: 14, p99: 18, elapsed: 900, mbps: 24, pairs: 179, aMean: 140, aP95: 170, aP99: 220, wF: 110, wA: 70, wI: 30, wH: 11}),
	}
	agg := aggregateBenchRuns(reps)

	if agg.Video.StereoFPS != 100 || agg.Video.P50Ms != 6 || agg.Video.P95Ms != 12 ||
		agg.Video.P99Ms != 13 || agg.Video.ElapsedMs != 1000 || agg.Video.ActualMbps != 22 ||
		agg.Video.Pairs != 180 || !agg.Video.Budget90HzOK {
		t.Fatalf("unexpected aggregated video: %+v", agg.Video)
	}
	if agg.Audio.MeanUs != 120 || agg.Audio.P95Us != 160 || agg.Audio.P99Us != 200 ||
		agg.Audio.HeadroomPct != 98 || !agg.Audio.RealtimeOK {
		t.Fatalf("unexpected aggregated audio: %+v", agg.Audio)
	}
	if agg.Wire.Q72FNsOp != 100 || agg.Wire.Q72HNsOp != 11 || agg.Wire.Q72FMops != 10 ||
		math.Abs(agg.Wire.Q72AMops-1000.0/60) > 1e-9 {
		t.Fatalf("unexpected aggregated wire: %+v", agg.Wire)
	}
	if !agg.OK {
		t.Fatalf("expected OK aggregated report, notes=%v", agg.Notes)
	}
	// Median tail ratio p99/p50 = 13/6 ≈ 2.17x exceeds 2x, so exactly one
	// (tail-latency) note is expected from the shared verdict logic.
	if len(agg.Notes) != 1 || !strings.Contains(agg.Notes[0], "p99/p50") {
		t.Fatalf("expected single tail-latency note, got %v", agg.Notes)
	}

	if agg.RunStats == nil {
		t.Fatal("expected RunStats to be attached")
	}
	if agg.RunStats.Runs != 3 {
		t.Fatalf("expected Runs=3, got %d", agg.RunStats.Runs)
	}
	wantOrder := []string{
		"video.stereo_fps", "video.p50_ms", "video.p95_ms", "video.p99_ms", "video.actual_mbps_per_eye",
		"audio.mean_us", "audio.p95_us", "audio.p99_us",
		"wire.q72f_ns_op", "wire.q72a_ns_op", "wire.q72i_ns_op", "wire.q72h_ns_op",
	}
	if len(agg.RunStats.Metrics) != len(wantOrder) {
		t.Fatalf("expected %d run metrics, got %d: %+v", len(wantOrder), len(agg.RunStats.Metrics), agg.RunStats.Metrics)
	}
	for i, name := range wantOrder {
		if agg.RunStats.Metrics[i].Name != name {
			t.Fatalf("metric order mismatch at %d: got %q, want %q", i, agg.RunStats.Metrics[i].Name, name)
		}
	}
	fpsStat := findRunStat(t, agg.RunStats, "video.stereo_fps")
	if fpsStat.Min != 90 || fpsStat.Median != 100 || fpsStat.P95 != 110 || fpsStat.Max != 110 {
		t.Fatalf("unexpected video.stereo_fps stats: %+v", fpsStat)
	}
	meanStat := findRunStat(t, agg.RunStats, "audio.mean_us")
	if meanStat.Min != 100 || meanStat.Median != 120 || meanStat.P95 != 140 || meanStat.Max != 140 {
		t.Fatalf("unexpected audio.mean_us stats: %+v", meanStat)
	}

	aggJSON, err := json.Marshal(agg)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(aggJSON), `"run_stats"`) {
		t.Fatalf("aggregated JSON must contain run_stats: %s", aggJSON)
	}
	singleJSON, err := json.Marshal(reps[0])
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(singleJSON), `"run_stats"`) {
		t.Fatalf("single-run JSON must not contain run_stats: %s", singleJSON)
	}
}

func TestAggregateBenchRunsEvenMedian(t *testing.T) {
	reps := []BenchReport{
		synthBenchReport(synthBenchValues{fps: 90, p50: 5, p95: 10, p99: 11, elapsed: 1000, mbps: 20, pairs: 180, aMean: 100, aP95: 150, aP99: 180, wF: 100, wA: 50, wI: 30, wH: 10}),
		synthBenchReport(synthBenchValues{fps: 110, p50: 7, p95: 14, p99: 15, elapsed: 1000, mbps: 24, pairs: 179, aMean: 140, aP95: 170, aP99: 220, wF: 110, wA: 70, wI: 30, wH: 12}),
	}
	agg := aggregateBenchRuns(reps)
	if agg.Video.StereoFPS != 100 {
		t.Fatalf("expected median StereoFPS=100, got %v", agg.Video.StereoFPS)
	}
	if agg.Audio.MeanUs != 120 {
		t.Fatalf("expected median MeanUs=120, got %v", agg.Audio.MeanUs)
	}
	if agg.Video.Pairs != 180 {
		t.Fatalf("expected Pairs=round(179.5)=180, got %d", agg.Video.Pairs)
	}
	if agg.RunStats == nil || agg.RunStats.Runs != 2 {
		t.Fatalf("expected RunStats.Runs=2, got %+v", agg.RunStats)
	}
	fpsStat := findRunStat(t, agg.RunStats, "video.stereo_fps")
	if fpsStat.Min != 90 || fpsStat.Median != 100 || fpsStat.P95 != 110 || fpsStat.Max != 110 {
		t.Fatalf("unexpected video.stereo_fps stats: %+v", fpsStat)
	}
}

func TestAggregateBenchRunsSkippedAndUnsupported(t *testing.T) {
	skipped := BenchReport{
		Version: "test",
		OK:      true,
		Video:   BenchVideo{Skipped: true},
		Audio:   BenchAudio{Skipped: true},
		Wire:    BenchWire{Skipped: true},
	}
	agg := aggregateBenchRuns([]BenchReport{skipped, skipped})
	if !agg.Video.Skipped || !agg.Audio.Skipped || !agg.Wire.Skipped {
		t.Fatalf("expected all subsystems skipped: %+v", agg)
	}
	if agg.RunStats == nil || agg.RunStats.Runs != 2 || len(agg.RunStats.Metrics) != 0 {
		t.Fatalf("expected RunStats{Runs:2} with no metrics, got %+v", agg.RunStats)
	}
	raw, err := json.Marshal(agg)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"run_stats"`) {
		t.Fatalf("all-skipped aggregated JSON must contain run_stats: %s", raw)
	}

	supported := testBaselineReport()
	unsupported := testBaselineReport()
	unsupported.Video.Supported = false
	unsupported.Video.Reason = "native Metal + VideoToolbox requires macOS Apple Silicon"
	agg2 := aggregateBenchRuns([]BenchReport{supported, unsupported, supported})
	// ANY unsupported run disables aggregation: the first run is passed
	// through verbatim and no video.* stats are recorded.
	if agg2.Video.StereoFPS != supported.Video.StereoFPS || !agg2.Video.Supported {
		t.Fatalf("expected passthrough of first run, got %+v", agg2.Video)
	}
	if agg2.RunStats == nil {
		t.Fatal("expected RunStats to be attached")
	}
	for _, m := range agg2.RunStats.Metrics {
		if strings.HasPrefix(m.Name, "video.") {
			t.Fatalf("video metrics must be absent when unsupported: %+v", m)
		}
	}
}

func TestRunBenchSingleRunNoRunStats(t *testing.T) {
	for _, extra := range [][]string{{}, {"--runs", "1"}} {
		out := filepath.Join(t.TempDir(), "single.json")
		args := append([]string{"--skip-video"}, append(extra, "--out", out)...)
		if err := runBench(args); err != nil {
			t.Fatalf("runBench %v failed: %v", args, err)
		}
		raw, err := os.ReadFile(out)
		if err != nil {
			t.Fatalf("read --out file: %v", err)
		}
		if strings.Contains(string(raw), "run_stats") {
			t.Fatalf("single-run output must not contain run_stats: %s", raw)
		}
		var rep BenchReport
		if err := json.Unmarshal(raw, &rep); err != nil {
			t.Fatalf("parse --out file: %v", err)
		}
		if rep.RunStats != nil {
			t.Fatalf("expected nil RunStats for single run, got %+v", rep.RunStats)
		}
	}
}

func TestRunBenchMultiRunAggregation(t *testing.T) {
	out := filepath.Join(t.TempDir(), "multi.json")
	if err := runBench([]string{"--skip-video", "--runs", "3", "--out", out}); err != nil {
		t.Fatalf("runBench --runs 3 failed: %v", err)
	}
	raw, err := os.ReadFile(out)
	if err != nil {
		t.Fatalf("read --out file: %v", err)
	}
	var rep BenchReport
	if err := json.Unmarshal(raw, &rep); err != nil {
		t.Fatalf("parse --out file: %v", err)
	}
	if rep.RunStats == nil {
		t.Fatal("expected RunStats for --runs 3")
	}
	if rep.RunStats.Runs != 3 {
		t.Fatalf("expected Runs=3, got %d", rep.RunStats.Runs)
	}
	wantNames := []string{
		"audio.mean_us", "audio.p95_us", "audio.p99_us",
		"wire.q72f_ns_op", "wire.q72a_ns_op", "wire.q72i_ns_op", "wire.q72h_ns_op",
	}
	if len(rep.RunStats.Metrics) != len(wantNames) {
		t.Fatalf("expected %d metrics (video skipped), got %+v", len(wantNames), rep.RunStats.Metrics)
	}
	byName := make(map[string]BenchRunMetricStats, len(rep.RunStats.Metrics))
	for i, m := range rep.RunStats.Metrics {
		if m.Name != wantNames[i] {
			t.Fatalf("metric order mismatch at %d: got %q, want %q", i, m.Name, wantNames[i])
		}
		byName[m.Name] = m
	}
	for _, m := range byName {
		if m.Runs != 3 {
			t.Fatalf("expected Runs=3 for %q, got %d", m.Name, m.Runs)
		}
		if m.Min <= 0 || m.Min > m.Median || m.Median > m.Max {
			t.Fatalf("inconsistent stats for %q: %+v", m.Name, m)
		}
	}
	if math.Abs(rep.Audio.MeanUs-byName["audio.mean_us"].Median) > 1e-9 {
		t.Fatalf("Audio.MeanUs %v != audio.mean_us median %v", rep.Audio.MeanUs, byName["audio.mean_us"].Median)
	}
	if math.Abs(rep.Wire.Q72FNsOp-byName["wire.q72f_ns_op"].Median) > 1e-9 {
		t.Fatalf("Wire.Q72FNsOp %v != wire.q72f_ns_op median %v", rep.Wire.Q72FNsOp, byName["wire.q72f_ns_op"].Median)
	}
	if !rep.OK {
		t.Fatalf("expected OK multi-run report, notes=%v", rep.Notes)
	}
}

func TestRunBenchAllSkippedMultiRun(t *testing.T) {
	out := filepath.Join(t.TempDir(), "allskipped.json")
	if err := runBench([]string{"--skip-video", "--skip-audio", "--skip-wire", "--runs", "2", "--out", out}); err != nil {
		t.Fatalf("runBench all-skipped --runs 2 failed: %v", err)
	}
	raw, err := os.ReadFile(out)
	if err != nil {
		t.Fatalf("read --out file: %v", err)
	}
	var rep BenchReport
	if err := json.Unmarshal(raw, &rep); err != nil {
		t.Fatalf("parse --out file: %v", err)
	}
	if rep.RunStats == nil || rep.RunStats.Runs != 2 || len(rep.RunStats.Metrics) != 0 {
		t.Fatalf("expected RunStats{Runs:2} with no metrics, got %+v", rep.RunStats)
	}
}

func TestFormatBenchComparisonMarkdown(t *testing.T) {
	base := testBaselineReport()
	cur := testBaselineReport()
	cur.Video.StereoFPS = 95 // -5%
	passCmp := compareBenchReports(base, cur, 15.0)
	if !passCmp.Passed {
		t.Fatalf("expected passing comparison, got %+v", passCmp)
	}
	passOut := formatBenchComparisonMarkdown(passCmp)
	for _, want := range []string{
		"#### Benchmark Regression vs Baseline",
		"| Metric | Baseline | Current | Delta % | Status |",
		"`video.stereo_fps`",
		"-5.00%",
		"PASS",
		"**Overall: PASS**",
	} {
		if !strings.Contains(passOut, want) {
			t.Fatalf("markdown comparison missing %q:\n%s", want, passOut)
		}
	}
	if strings.Contains(passOut, "REGRESSED") {
		t.Fatalf("passing comparison must not contain REGRESSED:\n%s", passOut)
	}

	reg := testBaselineReport()
	reg.Video.StereoFPS = 80 // -20%
	failCmp := compareBenchReports(base, reg, 15.0)
	failOut := formatBenchComparisonMarkdown(failCmp)
	for _, want := range []string{"REGRESSED", "-20.00%", "**Overall: FAIL**"} {
		if !strings.Contains(failOut, want) {
			t.Fatalf("regressed comparison missing %q:\n%s", want, failOut)
		}
	}

	emptyBase := testBaselineReport()
	emptyBase.Video = BenchVideo{Skipped: true}
	emptyBase.Audio = BenchAudio{Skipped: true}
	emptyBase.Wire = BenchWire{Skipped: true}
	emptyCur := emptyBase
	emptyCmp := compareBenchReports(emptyBase, emptyCur, 15.0)
	emptyOut := formatBenchComparisonMarkdown(emptyCmp)
	for _, want := range []string{"no comparable metrics", "**Overall: PASS**"} {
		if !strings.Contains(emptyOut, want) {
			t.Fatalf("empty comparison missing %q:\n%s", want, emptyOut)
		}
	}
}

func captureBenchStdout(t *testing.T, fn func() error) (string, error) {
	t.Helper()
	old := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe: %v", err)
	}
	os.Stdout = w
	defer func() { os.Stdout = old }()
	fnErr := fn()
	if cerr := w.Close(); cerr != nil {
		t.Fatalf("close pipe: %v", cerr)
	}
	out, rerr := io.ReadAll(r)
	if rerr != nil {
		t.Fatalf("read pipe: %v", rerr)
	}
	return string(out), fnErr
}

func TestRunBenchFormatFlag(t *testing.T) {
	if err := runBench([]string{"--skip-video", "--format", "bogus"}); err == nil {
		t.Fatal("expected error for --format bogus")
	}

	mdOut, err := captureBenchStdout(t, func() error {
		return runBench([]string{"--skip-video", "--format", "markdown"})
	})
	if err != nil {
		t.Fatalf("runBench --format markdown failed: %v", err)
	}
	if !strings.Contains(mdOut, "### opencloudxr Hardware Benchmark") ||
		!strings.Contains(mdOut, "| Subsystem | Metric | Result | Budget / Notes |") {
		t.Fatalf("markdown output missing expected content:\n%s", mdOut)
	}

	jsonOut, err := captureBenchStdout(t, func() error {
		return runBench([]string{"--skip-video", "--format", "json"})
	})
	if err != nil {
		t.Fatalf("runBench --format json failed: %v", err)
	}
	trimmed := strings.TrimSpace(jsonOut)
	if !strings.HasPrefix(trimmed, "{") {
		t.Fatalf("json output must start with '{':\n%s", jsonOut)
	}
	var rep BenchReport
	if err = json.Unmarshal([]byte(trimmed), &rep); err != nil {
		t.Fatalf("json output failed to parse: %v", err)
	}

	tableOut, err := captureBenchStdout(t, func() error {
		return runBench([]string{"--skip-video", "--format", "table"})
	})
	if err != nil {
		t.Fatalf("runBench --format table failed: %v", err)
	}
	if !strings.Contains(tableOut, "[Audio]") {
		t.Fatalf("table output missing [Audio]:\n%s", tableOut)
	}

	legacyOut, err := captureBenchStdout(t, func() error {
		return runBench([]string{"--skip-video", "--json", "--format", "markdown"})
	})
	if err != nil {
		t.Fatalf("runBench --json --format markdown failed: %v", err)
	}
	if !strings.HasPrefix(strings.TrimSpace(legacyOut), "{") {
		t.Fatalf("legacy --json must win over --format markdown:\n%s", legacyOut)
	}
}

func TestRunBenchMarkdownCompare(t *testing.T) {
	dir := t.TempDir()
	baseOut := filepath.Join(dir, "baseline.json")
	if err := runBench([]string{"--skip-video", "--out", baseOut}); err != nil {
		t.Fatalf("runBench --out failed: %v", err)
	}
	raw, err := os.ReadFile(baseOut)
	if err != nil {
		t.Fatalf("read --out file: %v", err)
	}
	var rep BenchReport
	if err = json.Unmarshal(raw, &rep); err != nil {
		t.Fatalf("parse --out file: %v", err)
	}
	rep.Audio.MeanUs *= 10
	rep.Audio.P99Us *= 10
	rep.Wire.Q72FNsOp *= 10
	rep.Wire.Q72ANsOp *= 10
	rep.Wire.Q72INsOp *= 10
	rep.Wire.Q72HNsOp *= 10
	passBytes, err := json.MarshalIndent(rep, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	passPath := filepath.Join(dir, "pass-baseline.json")
	if err = os.WriteFile(passPath, passBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	rep.Audio.MeanUs = rep.Audio.MeanUs / 100
	regBytes, err := json.MarshalIndent(rep, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	regPath := filepath.Join(dir, "regressed.json")
	if err = os.WriteFile(regPath, regBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	assertPassMarkdown := func(t *testing.T, out string) {
		t.Helper()
		for _, want := range []string{
			"#### Benchmark Regression vs Baseline",
			"| Metric | Baseline | Current | Delta % | Status |",
			"audio.mean_us",
			"PASS",
			"**Overall: PASS**",
		} {
			if !strings.Contains(out, want) {
				t.Fatalf("markdown compare output missing %q:\n%s", want, out)
			}
		}
		if strings.Contains(out, "REGRESSED") {
			t.Fatalf("passing compare must not contain REGRESSED:\n%s", out)
		}
		if strings.Contains(out, "- **Runs:**") {
			t.Fatalf("single-run markdown must not contain a Runs line:\n%s", out)
		}
	}

	mdOut, err := captureBenchStdout(t, func() error {
		return runBench([]string{"--skip-video", "--markdown", "--compare", passPath})
	})
	if err != nil {
		t.Fatalf("runBench --markdown --compare (passing) failed: %v", err)
	}
	assertPassMarkdown(t, mdOut)

	fmtOut, err := captureBenchStdout(t, func() error {
		return runBench([]string{"--skip-video", "--format", "markdown", "--compare", passPath})
	})
	if err != nil {
		t.Fatalf("runBench --format markdown --compare (passing) failed: %v", err)
	}
	assertPassMarkdown(t, fmtOut)

	failOut, err := captureBenchStdout(t, func() error {
		return runBench([]string{"--skip-video", "--markdown", "--compare", regPath})
	})
	if err == nil {
		t.Fatal("expected regression error with deflated baseline, got nil")
	}
	if !strings.Contains(err.Error(), "regression") {
		t.Fatalf("expected regression error, got: %v", err)
	}
	if !strings.Contains(failOut, "REGRESSED") || !strings.Contains(failOut, "**Overall: FAIL**") {
		t.Fatalf("regressed markdown compare missing expected content:\n%s", failOut)
	}

	multiOut, err := captureBenchStdout(t, func() error {
		return runBench([]string{"--skip-video", "--runs", "2", "--markdown", "--compare", passPath})
	})
	if err != nil {
		t.Fatalf("runBench --runs 2 --markdown --compare failed: %v", err)
	}
	if !strings.Contains(multiOut, "- **Runs:** 2 (reported values are medians across runs)") {
		t.Fatalf("multi-run markdown missing Runs line:\n%s", multiOut)
	}
}

func TestRunBenchSceneFlagValidation(t *testing.T) {
	skip := []string{"--skip-video", "--skip-audio", "--skip-wire"}
	for _, tc := range []struct {
		name string
		args []string
		want string
	}{
		{"unknown upscale", []string{"--upscale", "temporal"}, "--upscale"},
		{"scale too small", []string{"--scene", "x", "--upscale", "spatial", "--render-scale", "0.4"}, "--render-scale"},
		{"scale too large", []string{"--scene", "x", "--upscale", "spatial", "--render-scale", "1.1"}, "--render-scale"},
		{"scale NaN", []string{"--scene", "x", "--upscale", "spatial", "--render-scale", "NaN"}, "--render-scale"},
		{"spatial without scene", []string{"--upscale", "spatial"}, "requires --scene"},
		{"scale without spatial", []string{"--scene", "x", "--render-scale", "0.67"}, "requires --upscale spatial"},
		{"lod without scene", []string{"--lod-error-px", "1"}, "requires --scene"},
		{"lod negative", []string{"--scene", "x", "--lod-error-px", "-1"}, "--lod-error-px"},
		{"lod too large", []string{"--scene", "x", "--lod-error-px", "9"}, "--lod-error-px"},
		{"lod NaN", []string{"--scene", "x", "--lod-error-px", "NaN"}, "--lod-error-px"},
		{"fov-k NaN", []string{"--fov-k", "NaN"}, "--fov-k"},
		{"fov-k negative", []string{"--fov-k", "-0.3"}, "--fov-k"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := runBench(append(tc.args, skip...))
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want substring %q", err, tc.want)
			}
		})
	}
	missing := filepath.Join(t.TempDir(), "missing.cxrscene")
	if err := runBench([]string{"--scene", missing, "--skip-audio", "--skip-wire"}); err == nil || !strings.Contains(err.Error(), "--scene") {
		t.Fatalf("missing scene file: err = %v", err)
	}
}

func TestResolveSceneUpscaleAccepts(t *testing.T) {
	for _, tc := range []struct {
		mode  string
		scale float64
		scene string
	}{
		{"off", 0, ""}, {"off", 1, ""}, {"off", 0, "s"}, {"spatial", 0, "s"}, {"spatial", 0.5, "s"}, {"spatial", 1, "s"},
	} {
		cfg, err := resolveSceneUpscale(tc.mode, tc.scale, tc.scene)
		if err != nil || string(cfg.Mode) != tc.mode || cfg.RenderScale != tc.scale || cfg.ForceFallback {
			t.Errorf("resolveSceneUpscale(%q, %v, %q) = (%+v, %v)", tc.mode, tc.scale, tc.scene, cfg, err)
		}
	}
}

func TestResolveBenchFovK(t *testing.T) {
	for _, tc := range []struct {
		flag  float64
		scene bool
		want  float64
	}{
		{-1, false, 0.30}, {-1, true, 0}, {0, false, 0}, {0.35, true, 0.35}, {0.2, false, 0.2},
	} {
		if got := resolveBenchFovK(tc.flag, tc.scene); got != tc.want {
			t.Errorf("resolveBenchFovK(%v, %v) = %v, want %v", tc.flag, tc.scene, got, tc.want)
		}
	}
}

func testMetalFXReport() BenchReport {
	r := testBaselineReport()
	r.Video.Scene = "sponza.cxrscene"
	r.Video.UpscaleMode = "spatial"
	r.Video.UpscaleActive = true
	r.Video.InternalRes = "1202x1202"
	r.Video.OutputRes = "1792x1792"
	r.Video.EncodeRes = "1536x1536"
	r.Video.FovK = 0.35
	r.Video.GPUEye0MeanMs = 2.25
	r.Video.GPUEye1MeanMs = 2.5
	r.Video.GPUPairMeanMs = 4.75
	r.Video.GPUPairWallMs = 3.125
	r.Video.LODErrorPx = 1.5
	r.Video.TrisPerPair = 1.25e6
	return r
}

func TestBenchMetalFXReportRendering(t *testing.T) {
	r := testMetalFXReport()
	tbl, md := formatBenchTable(r), formatBenchMarkdown(r)
	for _, out := range []string{tbl, md} {
		for _, want := range []string{"sponza.cxrscene", "spatial (MetalFX)", "1202x1202 -> 1792x1792", "1536x1536", "0.35", "2.25", "2.50", "4.75", "3.12", "1.25M tris/pair", "1.5 px"} {
			if !strings.Contains(out, want) {
				t.Errorf("output missing %q:\n%s", want, out)
			}
		}
	}
	r.Video.UpscaleActive, r.Video.FallbackUsed = false, true
	if out := formatBenchTable(r); !strings.Contains(out, "native fallback") {
		t.Errorf("fallback not reported:\n%s", out)
	}
	finalizeBenchVerdict(&r)
	if len(r.Notes) == 0 || !strings.Contains(strings.Join(r.Notes, "\n"), "native rendering") {
		t.Errorf("fallback note missing: %v", r.Notes)
	}
}

func TestBenchLegacyReportOmitsMetalFXFields(t *testing.T) {
	r := testBaselineReport()
	raw, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"scene", "upscale_mode", "upscale_active", "fallback_used", "internal_res", "output_res", "encode_res", "fov_k", "gpu_eye0_mean_ms", "gpu_eye1_mean_ms", "gpu_pair_mean_ms", "gpu_pair_wall_ms", "lod_error_px", "tris_per_pair"} {
		if strings.Contains(string(raw), `"`+key+`"`) {
			t.Errorf("legacy JSON must omit %q: %s", key, raw)
		}
	}
	if out := formatBenchTable(r) + formatBenchMarkdown(r); strings.Contains(out, "GPU time") || strings.Contains(out, "Scene") {
		t.Errorf("legacy output must not contain scene rows:\n%s", out)
	}
}

func TestAggregateBenchRunsMetalFX(t *testing.T) {
	a, b, c := testMetalFXReport(), testMetalFXReport(), testMetalFXReport()
	b.Video.GPUPairMeanMs = 6
	c.Video.GPUPairMeanMs = 5
	agg := aggregateBenchRuns([]BenchReport{a, b, c})
	v := agg.Video
	if v.Scene != a.Video.Scene || !v.UpscaleActive || v.InternalRes != a.Video.InternalRes ||
		v.EncodeRes != a.Video.EncodeRes || v.FovK != a.Video.FovK || v.GPUPairMeanMs != 5 ||
		v.GPUPairWallMs != 3.125 || v.LODErrorPx != 1.5 || v.TrisPerPair != 1.25e6 {
		t.Fatalf("scene fields not aggregated: %+v", v)
	}
	found := false
	for _, m := range agg.RunStats.Metrics {
		found = found || m.Name == "video.gpu_pair_mean_ms"
	}
	if !found {
		t.Fatal("run stats missing video.gpu_pair_mean_ms")
	}
}

func TestBenchVerdictFailsWhenSceneDidNotRun(t *testing.T) {
	r := BenchReport{OK: true, Video: BenchVideo{Scene: "s.cxrscene", Reason: "boom"}, Audio: BenchAudio{Skipped: true}}
	finalizeBenchVerdict(&r)
	if r.OK || len(r.Notes) != 1 || !strings.Contains(r.Notes[0], "boom") {
		t.Fatalf("expected failed verdict with reason, got OK=%v notes=%v", r.OK, r.Notes)
	}
}
