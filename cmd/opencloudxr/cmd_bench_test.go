package main

import (
	"encoding/json"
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
