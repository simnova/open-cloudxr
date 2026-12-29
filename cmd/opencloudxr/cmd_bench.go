package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simnova/open-cloudxr/internal/audio"
	"github.com/simnova/open-cloudxr/internal/encoder"
	"github.com/simnova/open-cloudxr/internal/transport"
)

// BenchReport is the structured output of `opencloudxr bench` (table, JSON, or Markdown).
type BenchReport struct {
	Version    string           `json:"version"`
	Timestamp  string           `json:"timestamp"`
	Host       BenchHost        `json:"host"`
	Video      BenchVideo       `json:"video"`
	Audio      BenchAudio       `json:"audio"`
	Wire       BenchWire        `json:"wire"`
	OK         bool             `json:"ok"`
	Notes      []string         `json:"notes,omitempty"`
	Comparison *BenchComparison `json:"comparison,omitempty"`
	RunStats   *BenchRunStats   `json:"run_stats,omitempty"`
}

// BenchRunMetricStats summarizes one metric across multiple benchmark runs.
type BenchRunMetricStats struct {
	Name   string  `json:"name"`
	Unit   string  `json:"unit,omitempty"`
	Runs   int     `json:"runs"`
	Min    float64 `json:"min"`
	Median float64 `json:"median"`
	P95    float64 `json:"p95"`
	Max    float64 `json:"max"`
}

// BenchRunStats is attached to BenchReport when --runs > 1.
type BenchRunStats struct {
	Runs    int                   `json:"runs"`
	Metrics []BenchRunMetricStats `json:"metrics"`
}

// BenchMetricComparison describes the baseline-vs-current delta for one metric.
type BenchMetricComparison struct {
	Name          string  `json:"name"`
	Baseline      float64 `json:"baseline"`
	Current       float64 `json:"current"`
	DeltaPct      float64 `json:"delta_pct"`
	Regressed     bool    `json:"regressed"`
	HigherIsWorse bool    `json:"higher_is_worse"`
	Unit          string  `json:"unit,omitempty"`
}

// BenchComparison aggregates per-metric regression verdicts.
type BenchComparison struct {
	Passed            bool                    `json:"passed"`
	MaxRegressionPct  float64                 `json:"max_regression_pct"`
	Metrics           []BenchMetricComparison `json:"metrics"`
	SkippedSubsystems []string                `json:"skipped_subsystems,omitempty"`
	// Failure names a subsystem (or config mismatch) that prevented a valid
	// comparison, e.g. "video: <reason>" when the current run produced no
	// usable video result. Empty when the verdict rests on Metrics alone.
	Failure string `json:"failure,omitempty"`
}

type BenchHost struct {
	OS           string `json:"os"`
	Arch         string `json:"arch"`
	Chip         string `json:"chip"`
	GPU          string `json:"gpu,omitempty"`
	GPUCores     int    `json:"gpu_cores,omitempty"`
	CPUs         int    `json:"cpus"`
	RAMGB        uint64 `json:"ram_gb,omitempty"`
	Topology     string `json:"topology,omitempty"`
	ThermalState string `json:"thermal_state,omitempty"`
}

type BenchVideo struct {
	Skipped      bool    `json:"skipped,omitempty"`
	Supported    bool    `json:"supported"`
	Reason       string  `json:"reason,omitempty"`
	Raster       string  `json:"raster,omitempty"`
	TargetMbps   int     `json:"target_mbps_per_eye,omitempty"`
	WarmupPairs  int     `json:"warmup_pairs,omitempty"`
	Pairs        int     `json:"pairs,omitempty"`
	ElapsedMs    float64 `json:"elapsed_ms,omitempty"`
	StereoFPS    float64 `json:"stereo_fps,omitempty"`
	P50Ms        float64 `json:"p50_ms,omitempty"`
	P95Ms        float64 `json:"p95_ms,omitempty"`
	P99Ms        float64 `json:"p99_ms,omitempty"`
	ActualMbps   float64 `json:"actual_mbps_per_eye,omitempty"`
	Budget90HzOK bool    `json:"budget_90hz_ok,omitempty"`

	// Set only for --scene runs (FovK also for an explicit --fov-k).
	Scene         string  `json:"scene,omitempty"`
	InternalRes   string  `json:"internal_res,omitempty"`
	OutputRes     string  `json:"output_res,omitempty"`
	EncodeRes     string  `json:"encode_res,omitempty"`
	FovK          float64 `json:"fov_k,omitempty"`
	GPUEye0MeanMs float64 `json:"gpu_eye0_mean_ms,omitempty"`
	GPUEye1MeanMs float64 `json:"gpu_eye1_mean_ms,omitempty"`
	GPUPairMeanMs float64 `json:"gpu_pair_mean_ms,omitempty"` // sum of both eyes
	GPUPairWallMs float64 `json:"gpu_pair_wall_ms,omitempty"` // first start to last end; eyes overlap
	LODErrorPx    float64 `json:"lod_error_px,omitempty"`
	TrisPerPair   float64 `json:"tris_per_pair,omitempty"` // submitted, both eyes
}

type BenchAudio struct {
	Skipped     bool    `json:"skipped,omitempty"`
	Blocks      int     `json:"blocks,omitempty"`
	BudgetUs    int     `json:"budget_us,omitempty"`
	MeanUs      float64 `json:"mean_us,omitempty"`
	P95Us       float64 `json:"p95_us,omitempty"`
	P99Us       float64 `json:"p99_us,omitempty"`
	HeadroomPct float64 `json:"headroom_pct,omitempty"`
	RealtimeOK  bool    `json:"realtime_ok,omitempty"`
}

type BenchWire struct {
	Skipped  bool    `json:"skipped,omitempty"`
	Q72FNsOp float64 `json:"q72f_ns_op,omitempty"`
	Q72ANsOp float64 `json:"q72a_ns_op,omitempty"`
	Q72INsOp float64 `json:"q72i_ns_op,omitempty"`
	Q72HNsOp float64 `json:"q72h_ns_op,omitempty"`
	Q72FMops float64 `json:"q72f_mops,omitempty"`
	Q72AMops float64 `json:"q72a_mops,omitempty"`
	Q72IMops float64 `json:"q72i_mops,omitempty"`
	Q72HMops float64 `json:"q72h_mops,omitempty"`
}

func runBench(args []string) error {
	fs := flag.NewFlagSet("bench", flag.ContinueOnError)
	rasterOpt := fs.Int("raster", 1792, "Per-eye raster preset: 1680, 1792, 2048, or 2176")
	bitrate := fs.Int("bitrate", 24, "Target HEVC bitrate in Mbps per eye (8-60)")
	frames := fs.Int("frames", 180, "Measured stereo pairs after 30-frame VideoToolbox warmup (30-600)")
	asJSON := fs.Bool("json", false, "Emit machine-readable JSON report to stdout")
	asMarkdown := fs.Bool("markdown", false, "Emit copy-pasteable GitHub Markdown hardware table")
	skipVideo := fs.Bool("skip-video", false, "Skip Metal + VideoToolbox stereo encode benchmark")
	skipAudio := fs.Bool("skip-audio", false, "Skip 48 kHz spatial audio engine benchmark")
	skipWire := fs.Bool("skip-wire", false, "Skip Q72F/Q72A/Q72I/Q72H wire codec benchmark")
	outPath := fs.String("out", "", "Write deterministic JSON BenchReport to <path>")
	comparePath := fs.String("compare", "", "Load previously saved JSON BenchReport baseline and compare against it")
	maxRegressionPct := fs.Float64("max-regression-pct", 15.0, "Maximum allowed regression percent before --compare fails (must be > 0 and finite)")
	runsOpt := fs.Int("runs", 1, "Execute N benchmark runs and aggregate metrics (median reported; 1-20)")
	formatOpt := fs.String("format", "table", "Output format: table, json, or markdown (legacy --json/--markdown take precedence)")
	scenePath := fs.String("scene", "", "Benchmark a baked .cxrscene PBR world instead of the built-in demo room")
	lodErrorPx := fs.Float64("lod-error-px", 0, "Geometry LOD for --scene: simplify dense meshes while vertices move at most this many render pixels, 0..8 (0 = full geometry)")
	fovK := fs.Float64("fov-k", -1, "Foveation strength >= 0 (-1 = default: 0.30 demo, 0.0 scene); scene + fov-k > 0 at --raster 1792 encodes 1536x1536 like serve")
	if err := fs.Parse(args); err != nil {
		return err
	}

	sceneOpts, err := resolveSceneOptions(*lodErrorPx, *scenePath)
	if err != nil {
		return fmt.Errorf("bench: %w", err)
	}
	if math.IsNaN(*fovK) || math.IsInf(*fovK, 0) || (*fovK < 0 && *fovK != -1) {
		return fmt.Errorf("bench: --fov-k must be >= 0 and finite, or -1 for the default, got %v", *fovK)
	}
	if *scenePath != "" && !*skipVideo {
		if _, statErr := os.Stat(*scenePath); statErr != nil {
			return fmt.Errorf("bench: --scene: %w", statErr)
		}
	}

	// Validate the regression threshold early, before any expensive benchmark work.
	if math.IsNaN(*maxRegressionPct) || math.IsInf(*maxRegressionPct, 0) || *maxRegressionPct <= 0 {
		return fmt.Errorf("bench: --max-regression-pct must be > 0 and finite, got %v", *maxRegressionPct)
	}

	runs, err := parseBenchRuns(*runsOpt)
	if err != nil {
		return err
	}

	format, err := parseBenchFormat(*formatOpt)
	if err != nil {
		return err
	}
	if *asJSON {
		format = benchFormatJSON
	} else if *asMarkdown {
		format = benchFormatMarkdown
	}

	// Load the baseline early so a missing/corrupt file fails fast.
	var baseline *BenchReport
	if *comparePath != "" {
		loaded, loadErr := loadBenchBaseline(*comparePath)
		if loadErr != nil {
			return loadErr
		}
		baseline = loaded
	}

	if *frames < 30 {
		*frames = 30
	} else if *frames > 600 {
		*frames = 600
	}
	if *bitrate < 8 || *bitrate > 60 {
		return fmt.Errorf("bench: --bitrate must be in [8, 60], got %d", *bitrate)
	}

	raster, err := parseBenchRaster(*rasterOpt)
	if err != nil {
		return err
	}

	report := executeBenchRuns(benchOptions{
		Raster:    raster,
		Bitrate:   *bitrate,
		Frames:    *frames,
		SkipVideo: *skipVideo,
		SkipAudio: *skipAudio,
		SkipWire:  *skipWire,
		ScenePath: *scenePath,
		SceneOpts: sceneOpts,
		FovK:      *fovK,
	}, runs)

	if baseline != nil {
		cmp := compareBenchReports(*baseline, report, *maxRegressionPct)
		report.Comparison = &cmp
	}

	switch format {
	case benchFormatJSON:
		b, err := json.MarshalIndent(report, "", "  ")
		if err != nil {
			return err
		}
		fmt.Println(string(b))
	case benchFormatMarkdown:
		out := formatBenchMarkdown(report)
		if report.Comparison != nil {
			out += "\n" + formatBenchComparisonMarkdown(*report.Comparison) + "\n"
		}
		fmt.Print(out)
	default:
		out := formatBenchTable(report)
		if report.Comparison != nil {
			out += "\n" + formatBenchComparison(*report.Comparison) + "\n"
		}
		fmt.Print(out)
	}

	if *outPath != "" {
		b, err := json.MarshalIndent(report, "", "  ")
		if err != nil {
			return fmt.Errorf("bench: --out: marshal report: %w", err)
		}
		if err := os.WriteFile(*outPath, b, 0o644); err != nil {
			return fmt.Errorf("bench: --out: write %q: %w", *outPath, err)
		}
	}

	if report.Comparison != nil && !report.Comparison.Passed {
		regressed := make([]string, 0)
		for _, m := range report.Comparison.Metrics {
			if m.Regressed {
				regressed = append(regressed, fmt.Sprintf("%s (%.2f%%)", m.Name, m.DeltaPct))
			}
		}
		detail := report.Comparison.Failure
		if len(regressed) > 0 {
			regMsg := fmt.Sprintf("benchmark regression exceeded --max-regression-pct=%.2f%%: %s",
				*maxRegressionPct, strings.Join(regressed, ", "))
			if detail != "" {
				detail += "; " + regMsg
			} else {
				detail = regMsg
			}
		}
		if detail == "" {
			detail = "benchmark comparison failed"
		}
		if !report.OK {
			return fmt.Errorf("hardware benchmark did not meet real-time budget; %s", detail)
		}
		return errors.New(detail)
	}
	if !report.OK {
		return errors.New("hardware benchmark did not meet real-time budget")
	}
	return nil
}

func parseBenchRuns(v int) (int, error) {
	if v < 1 || v > 20 {
		return 0, fmt.Errorf("bench: --runs must be in [1, 20], got %d", v)
	}
	return v, nil
}

type benchFormat int

const (
	benchFormatTable benchFormat = iota
	benchFormatJSON
	benchFormatMarkdown
)

func parseBenchFormat(v string) (benchFormat, error) {
	switch v {
	case "table":
		return benchFormatTable, nil
	case "json":
		return benchFormatJSON, nil
	case "markdown":
		return benchFormatMarkdown, nil
	default:
		return 0, fmt.Errorf("bench: unsupported --format %q (expected table, json, or markdown)", v)
	}
}

func loadBenchBaseline(path string) (*BenchReport, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("bench: --compare: read baseline %q: %w", path, err)
	}
	var rep BenchReport
	if err := json.Unmarshal(raw, &rep); err != nil {
		return nil, fmt.Errorf("bench: --compare: parse baseline %q: %w", path, err)
	}
	return &rep, nil
}

// compareBenchMetric computes a signed delta_pct = (current-baseline)/baseline*100.
// Higher-is-worse metrics regress iff delta_pct > maxPct; lower-is-worse (fps)
// metrics regress iff delta_pct < -maxPct. A zero baseline never yields
// Inf/NaN: equal zeros give 0, any other move from zero gives +/-100.
func compareBenchMetric(name string, baseline, current, maxPct float64, higherIsWorse bool, unit string) BenchMetricComparison {
	var delta float64
	switch {
	case baseline == 0 && current == 0:
		delta = 0
	case baseline == 0:
		if current > 0 {
			delta = 100
		} else {
			delta = -100
		}
	default:
		delta = (current - baseline) / baseline * 100
	}
	if math.IsNaN(delta) || math.IsInf(delta, 0) {
		delta = 0
	}
	regressed := false
	if higherIsWorse {
		regressed = delta > maxPct
	} else {
		regressed = delta < -maxPct
	}
	return BenchMetricComparison{
		Name:          name,
		Baseline:      baseline,
		Current:       current,
		DeltaPct:      delta,
		Regressed:     regressed,
		HigherIsWorse: higherIsWorse,
		Unit:          unit,
	}
}

// benchUnsupportedPlatformReason is recorded in BenchVideo.Reason when the
// host has no native Metal + VideoToolbox backend (ErrUnsupportedPlatform).
const benchUnsupportedPlatformReason = "native Metal + VideoToolbox requires macOS Apple Silicon"

// benchVideoIsUnsupportedPlatform reports whether v.Reason marks the
// ErrUnsupportedPlatform case (canonical bench string or the sentinel's
// own message, which runVideoBench may surface via a wrapped scene load).
func benchVideoIsUnsupportedPlatform(v BenchVideo) bool {
	if v.Reason == "" {
		return false
	}
	return strings.Contains(v.Reason, "macOS Apple Silicon") ||
		strings.Contains(v.Reason, "native GPU backend not yet implemented")
}

// benchVideoZeroMeasuredPairs reports whether no stereo pair was measured:
// Pairs and StereoFPS are both zero. (Pairs==0 with a measured FPS is a
// legacy/synthetic shape and still counts as having run.)
func benchVideoZeroMeasuredPairs(v BenchVideo) bool {
	return v.Pairs == 0 && v.StereoFPS == 0
}

// benchVideoUsableResult reports whether v carries a usable video result:
// supported, no error, and at least one measured pair.
func benchVideoUsableResult(v BenchVideo) bool {
	return !v.Skipped && v.Supported && v.Reason == "" && !benchVideoZeroMeasuredPairs(v)
}

// benchVideoRunFailed reports whether a single --runs iteration's video
// attempt failed. A bare unsupported-platform result (no --scene) is not a
// failure: bench has always reported OK on such hosts. Any other error, an
// unsupported result reached during aggregation (which already disables
// median aggregation), or zero measured pairs counts as failed.
func benchVideoRunFailed(v BenchVideo) bool {
	if v.Skipped {
		return false
	}
	if v.Scene == "" && benchVideoIsUnsupportedPlatform(v) {
		return false
	}
	switch {
	case v.Reason != "":
		return true
	case !v.Supported:
		return true
	case benchVideoZeroMeasuredPairs(v):
		return true
	}
	return false
}

// benchConfigMismatchReasons lists recorded benchmark configurations that
// differ between baseline and current. A field is only compared when both
// reports record it (non-zero/non-empty); fov_k and lod_error_px count as
// recorded for scene runs, which always set them (JSON omits a zero fov_k).
func benchConfigMismatchReasons(baseline, current BenchReport) []string {
	bv, cv := baseline.Video, current.Video
	var out []string
	if bv.Raster != "" && cv.Raster != "" && bv.Raster != cv.Raster {
		out = append(out, fmt.Sprintf("raster baseline %q vs current %q", bv.Raster, cv.Raster))
	}
	if bv.TargetMbps != 0 && cv.TargetMbps != 0 && bv.TargetMbps != cv.TargetMbps {
		out = append(out, fmt.Sprintf("target bitrate baseline %d Mbps vs current %d Mbps", bv.TargetMbps, cv.TargetMbps))
	}
	if bv.Scene != "" && cv.Scene != "" && bv.Scene != cv.Scene {
		out = append(out, fmt.Sprintf("scene baseline %q vs current %q", bv.Scene, cv.Scene))
	}
	bFovRecorded := bv.FovK != 0 || bv.Scene != ""
	cFovRecorded := cv.FovK != 0 || cv.Scene != ""
	if bFovRecorded && cFovRecorded && bv.FovK != cv.FovK {
		out = append(out, fmt.Sprintf("fov_k baseline %g vs current %g", bv.FovK, cv.FovK))
	}
	bLODRecorded := bv.LODErrorPx != 0 || bv.Scene != ""
	cLODRecorded := cv.LODErrorPx != 0 || cv.Scene != ""
	if bLODRecorded && cLODRecorded && bv.LODErrorPx != cv.LODErrorPx {
		out = append(out, fmt.Sprintf("lod_error_px baseline %g vs current %g", bv.LODErrorPx, cv.LODErrorPx))
	}
	return out
}

// compareBenchReports diffs current against baseline across all non-skipped
// subsystems. Passed is true when no compared metric regressed. The
// comparison fails (with Failure naming the subsystem) when the baseline
// has supported video but the current run produced no usable video result,
// and when both reports record differing benchmark configurations.
func compareBenchReports(baseline, current BenchReport, maxRegressionPct float64) BenchComparison {
	cmp := BenchComparison{
		Passed:           true,
		MaxRegressionPct: maxRegressionPct,
		Metrics:          []BenchMetricComparison{},
	}
	if !baseline.Video.Skipped && !current.Video.Skipped {
		if mismatches := benchConfigMismatchReasons(baseline, current); len(mismatches) > 0 {
			cmp.Passed = false
			cmp.Failure = "config mismatch: " + strings.Join(mismatches, "; ")
			return cmp
		}
	}
	switch {
	case baseline.Video.Skipped || current.Video.Skipped:
		cmp.SkippedSubsystems = append(cmp.SkippedSubsystems, "video")
	case baseline.Video.Supported && benchVideoUsableResult(current.Video):
		cmp.Metrics = append(cmp.Metrics,
			compareBenchMetric("video.stereo_fps", baseline.Video.StereoFPS, current.Video.StereoFPS, maxRegressionPct, false, "fps"),
			compareBenchMetric("video.p95_ms", baseline.Video.P95Ms, current.Video.P95Ms, maxRegressionPct, true, "ms"),
			compareBenchMetric("video.p99_ms", baseline.Video.P99Ms, current.Video.P99Ms, maxRegressionPct, true, "ms"),
		)
	case baseline.Video.Supported:
		// Current run attempted video (not skipped, per above) but produced
		// no usable result while the baseline has supported video: fail.
		reason := current.Video.Reason
		if reason == "" {
			if benchVideoZeroMeasuredPairs(current.Video) {
				reason = "zero measured stereo pairs"
			} else {
				reason = "video not supported"
			}
		}
		cmp.Failure = fmt.Sprintf("video benchmark did not run: %s", reason)
	default:
		cmp.SkippedSubsystems = append(cmp.SkippedSubsystems, "video")
	}
	if baseline.Audio.Skipped || current.Audio.Skipped {
		cmp.SkippedSubsystems = append(cmp.SkippedSubsystems, "audio")
	} else {
		cmp.Metrics = append(cmp.Metrics,
			compareBenchMetric("audio.mean_us", baseline.Audio.MeanUs, current.Audio.MeanUs, maxRegressionPct, true, "us"),
			compareBenchMetric("audio.p99_us", baseline.Audio.P99Us, current.Audio.P99Us, maxRegressionPct, true, "us"),
		)
	}
	if baseline.Wire.Skipped || current.Wire.Skipped {
		cmp.SkippedSubsystems = append(cmp.SkippedSubsystems, "wire")
	} else {
		cmp.Metrics = append(cmp.Metrics,
			compareBenchMetric("wire.q72f_ns_op", baseline.Wire.Q72FNsOp, current.Wire.Q72FNsOp, maxRegressionPct, true, "ns/op"),
			compareBenchMetric("wire.q72a_ns_op", baseline.Wire.Q72ANsOp, current.Wire.Q72ANsOp, maxRegressionPct, true, "ns/op"),
			compareBenchMetric("wire.q72i_ns_op", baseline.Wire.Q72INsOp, current.Wire.Q72INsOp, maxRegressionPct, true, "ns/op"),
			compareBenchMetric("wire.q72h_ns_op", baseline.Wire.Q72HNsOp, current.Wire.Q72HNsOp, maxRegressionPct, true, "ns/op"),
		)
	}
	for _, m := range cmp.Metrics {
		if m.Regressed {
			cmp.Passed = false
			break
		}
	}
	if cmp.Failure != "" {
		cmp.Passed = false
	}
	return cmp
}

func formatBenchComparison(c BenchComparison) string {
	var b []byte
	add := func(format string, args ...any) { b = fmt.Appendf(b, format, args...) }
	verdict := "PASS"
	if !c.Passed {
		verdict = "FAIL"
	}
	add("Benchmark Regression vs Baseline (max allowed %.2f%%) [%s]\n", c.MaxRegressionPct, verdict)
	if c.Failure != "" {
		add("  Failure: %s\n", c.Failure)
	}
	if len(c.Metrics) == 0 {
		add("  (no comparable metrics: all compared subsystems skipped or unsupported)\n")
		return string(b)
	}
	add("  %-20s %14s %14s %10s  %s\n", "metric", "baseline", "current", "delta%", "status")
	for _, m := range c.Metrics {
		status := "ok"
		if m.Regressed {
			status = "REGRESSED"
		}
		add("  %-20s %14.2f %14.2f %+9.2f%%  %s\n", m.Name, m.Baseline, m.Current, m.DeltaPct, status)
	}
	add("  Overall: %s\n", verdict)
	return string(b)
}

// formatBenchComparisonMarkdown renders the regression comparison as a
// GitHub-flavored Markdown table with pass/regression indicators.
func formatBenchComparisonMarkdown(c BenchComparison) string {
	var b []byte
	add := func(format string, args ...any) { b = fmt.Appendf(b, format, args...) }
	verdict := "PASS"
	if !c.Passed {
		verdict = "FAIL"
	}
	add("#### Benchmark Regression vs Baseline (max allowed %.2f%%) - %s\n\n", c.MaxRegressionPct, verdict)
	if c.Failure != "" {
		add("**Failure:** %s\n\n", c.Failure)
	}
	if len(c.Metrics) == 0 {
		add("_(no comparable metrics: all compared subsystems skipped or unsupported)_\n\n")
		add("**Overall: %s**\n", verdict)
		return string(b)
	}
	add("| Metric | Baseline | Current | Delta %% | Status |\n")
	add("| :--- | ---: | ---: | ---: | :--- |\n")
	for _, m := range c.Metrics {
		status := "PASS"
		if m.Regressed {
			status = "REGRESSED"
		}
		baseline := fmt.Sprintf("%.2f", m.Baseline)
		if m.Unit != "" {
			baseline += " " + m.Unit
		}
		current := fmt.Sprintf("%.2f", m.Current)
		if m.Unit != "" {
			current += " " + m.Unit
		}
		add("| `%s` | %s | %s | %+.2f%% | %s |\n", m.Name, baseline, current, m.DeltaPct, status)
	}
	add("\n**Overall: %s**\n", verdict)
	return string(b)
}

type benchOptions struct {
	Raster    encoder.Raster
	Bitrate   int
	Frames    int
	SkipVideo bool
	SkipAudio bool
	SkipWire  bool
	ScenePath string // empty = built-in demo room
	SceneOpts encoder.SceneOptions
	FovK      float64 // negative = default for the content; the zero value is explicit 0
}

// resolveBenchFovK maps the --fov-k flag to the foveation strength to render.
func resolveBenchFovK(flagValue float64, useScene bool) float64 {
	switch {
	case flagValue >= 0:
		return flagValue
	case useScene:
		return 0
	default:
		return 0.30
	}
}

func parseBenchRaster(v int) (encoder.Raster, error) {
	switch v {
	case 1680:
		return encoder.Raster1680x1760, nil
	case 1792:
		return encoder.Raster1792x1792, nil
	case 2048:
		return encoder.Raster2048x2048, nil
	case 2176:
		return encoder.Raster2176x2176, nil
	default:
		return 0, fmt.Errorf("bench: unsupported --raster %d (expected 1680, 1792, 2048, or 2176)", v)
	}
}

// finalizeBenchVerdict derives Notes and OK from the report's own values,
// mirroring the single-run verdict logic exactly.
func finalizeBenchVerdict(rep *BenchReport) {
	v := rep.Video
	// Exactly one failure note when the requested video benchmark did not
	// run. Priority: an explicit --scene request that never became
	// supported, then any error on a supported platform, then measuring
	// zero pairs. A bare ErrUnsupportedPlatform host without --scene keeps
	// the historical OK verdict (video is simply unavailable there).
	switch {
	case v.Scene != "" && !v.Supported:
		rep.OK = false
		rep.Notes = append(rep.Notes, fmt.Sprintf("Requested --scene benchmark did not run: %s", v.Reason))
	case !v.Skipped && v.Reason != "" && !benchVideoIsUnsupportedPlatform(v):
		rep.OK = false
		rep.Notes = append(rep.Notes, fmt.Sprintf("Video benchmark did not run: %s", v.Reason))
	case !v.Skipped && v.Supported && benchVideoZeroMeasuredPairs(v):
		rep.OK = false
		rep.Notes = append(rep.Notes, "Video benchmark did not run: zero measured stereo pairs.")
	}
	if benchVideoUsableResult(v) {
		if !v.Budget90HzOK {
			rep.Notes = append(rep.Notes, fmt.Sprintf("Video p95 (%.2f ms) or FPS (%.1f) exceeded 90 Hz budget (11.11 ms); try --raster 1680 or check thermals.", v.P95Ms, v.StereoFPS))
		}
		if v.P50Ms > 0 && v.P99Ms > 2.0*v.P50Ms {
			rep.Notes = append(rep.Notes, fmt.Sprintf("High tail latency ratio p99/p50 = %.2fx (possible thermal throttling or background GPU load).", v.P99Ms/v.P50Ms))
		}
	}
	if !rep.Audio.Skipped && !rep.Audio.RealtimeOK {
		rep.OK = false
		rep.Notes = append(rep.Notes, "Spatial audio p99 exceeded 10 ms real-time budget.")
	}
}

func median(sorted []float64) float64 {
	n := len(sorted)
	if n == 0 {
		return 0
	}
	if n%2 == 1 {
		return sorted[n/2]
	}
	return (sorted[n/2-1] + sorted[n/2]) / 2.0
}

func collectRunValues(reps []BenchReport, get func(BenchReport) float64) []float64 {
	vals := make([]float64, len(reps))
	for i, r := range reps {
		vals[i] = get(r)
	}
	return vals
}

func runMetricStats(name, unit string, vals []float64) BenchRunMetricStats {
	sorted := append([]float64(nil), vals...)
	sort.Float64s(sorted)
	return BenchRunMetricStats{
		Name:   name,
		Unit:   unit,
		Runs:   len(sorted),
		Min:    sorted[0],
		Median: median(sorted),
		P95:    percentile(sorted, 0.95),
		Max:    sorted[len(sorted)-1],
	}
}

func benchNsToMops(ns float64) float64 {
	if ns <= 0 {
		return 0
	}
	return 1000.0 / ns
}

// benchAudioBudgetP99Us is the 10 ms real-time budget of one audio frame.
const benchAudioBudgetP99Us = 10_000.0

// benchAudioLimitP99Us is the enforced limit. Only tests change it: whether a
// shared CI machine meets the real budget says nothing about the code.
var benchAudioLimitP99Us = benchAudioBudgetP99Us

func audioRealtimeOK(p99Us float64) bool { return p99Us < benchAudioLimitP99Us }

// benchExecute runs one live benchmark pass. It is a variable only so tests
// can substitute fixed measurements: whether a shared CI machine is fast says
// nothing about the --compare verdict, so comparing two live timings makes
// pass/regress tests flake under load. Production never reassigns it.
var benchExecute = executeBench

func executeBenchRuns(opts benchOptions, runs int) BenchReport {
	if runs <= 1 {
		return benchExecute(opts)
	}
	reps := make([]BenchReport, 0, runs)
	for i := 0; i < runs; i++ {
		reps = append(reps, benchExecute(opts))
	}
	return aggregateBenchRuns(reps)
}

// aggregateBenchRuns folds N single-run reports into one report whose numeric
// metrics are medians across runs; derived booleans/percentages are recomputed
// from the medians, and RunStats carries per-metric min/median/p95/max.
func aggregateBenchRuns(reps []BenchReport) BenchReport {
	if len(reps) == 0 {
		return BenchReport{}
	}
	if len(reps) == 1 {
		return reps[0]
	}
	agg := BenchReport{
		Version:   reps[0].Version,
		Timestamp: time.Now().UTC().Format(time.RFC3339),
		Host:      reps[0].Host,
		OK:        true,
	}
	stats := BenchRunStats{Runs: len(reps)}

	// Any run whose video attempt failed fails the aggregate (below, after
	// the shared verdict logic has run on the aggregated video).
	videoFailedRuns := 0
	var firstFailedVideo BenchVideo
	for _, r := range reps {
		if benchVideoRunFailed(r.Video) {
			if videoFailedRuns == 0 {
				firstFailedVideo = r.Video
			}
			videoFailedRuns++
		}
	}

	// VIDEO
	videoUnsupported := false
	for _, r := range reps {
		if !r.Video.Supported {
			videoUnsupported = true
			break
		}
	}
	switch {
	case reps[0].Video.Skipped:
		agg.Video = BenchVideo{Skipped: true}
	case videoUnsupported:
		agg.Video = reps[0].Video
	default:
		fpsVals := collectRunValues(reps, func(r BenchReport) float64 { return r.Video.StereoFPS })
		p50Vals := collectRunValues(reps, func(r BenchReport) float64 { return r.Video.P50Ms })
		p95Vals := collectRunValues(reps, func(r BenchReport) float64 { return r.Video.P95Ms })
		p99Vals := collectRunValues(reps, func(r BenchReport) float64 { return r.Video.P99Ms })
		elapsedVals := collectRunValues(reps, func(r BenchReport) float64 { return r.Video.ElapsedMs })
		mbpsVals := collectRunValues(reps, func(r BenchReport) float64 { return r.Video.ActualMbps })
		pairsVals := collectRunValues(reps, func(r BenchReport) float64 { return float64(r.Video.Pairs) })
		medPairs := median(sortedCopy(pairsVals))
		medFPS := median(sortedCopy(fpsVals))
		medP50 := median(sortedCopy(p50Vals))
		medP95 := median(sortedCopy(p95Vals))
		medP99 := median(sortedCopy(p99Vals))
		medElapsed := median(sortedCopy(elapsedVals))
		medMbps := median(sortedCopy(mbpsVals))
		agg.Video = BenchVideo{
			Supported:    true,
			Raster:       reps[0].Video.Raster,
			TargetMbps:   reps[0].Video.TargetMbps,
			WarmupPairs:  reps[0].Video.WarmupPairs,
			Pairs:        int(math.Round(medPairs)),
			ElapsedMs:    medElapsed,
			StereoFPS:    medFPS,
			P50Ms:        medP50,
			P95Ms:        medP95,
			P99Ms:        medP99,
			ActualMbps:   medMbps,
			Budget90HzOK: medFPS >= 85.0 && medP95 <= 20.0,

			Scene:       reps[0].Video.Scene,
			InternalRes: reps[0].Video.InternalRes,
			OutputRes:   reps[0].Video.OutputRes,
			EncodeRes:   reps[0].Video.EncodeRes,
			FovK:        reps[0].Video.FovK,
			LODErrorPx:  reps[0].Video.LODErrorPx,
			TrisPerPair: reps[0].Video.TrisPerPair,
		}
		stats.Metrics = append(stats.Metrics,
			runMetricStats("video.stereo_fps", "fps", fpsVals),
			runMetricStats("video.p50_ms", "ms", p50Vals),
			runMetricStats("video.p95_ms", "ms", p95Vals),
			runMetricStats("video.p99_ms", "ms", p99Vals),
			runMetricStats("video.actual_mbps_per_eye", "mbps", mbpsVals),
		)
		if reps[0].Video.Scene != "" {
			eye0Vals := collectRunValues(reps, func(r BenchReport) float64 { return r.Video.GPUEye0MeanMs })
			eye1Vals := collectRunValues(reps, func(r BenchReport) float64 { return r.Video.GPUEye1MeanMs })
			pairVals := collectRunValues(reps, func(r BenchReport) float64 { return r.Video.GPUPairMeanMs })
			agg.Video.GPUEye0MeanMs = median(sortedCopy(eye0Vals))
			agg.Video.GPUEye1MeanMs = median(sortedCopy(eye1Vals))
			agg.Video.GPUPairMeanMs = median(sortedCopy(pairVals))
			wallVals := collectRunValues(reps, func(r BenchReport) float64 { return r.Video.GPUPairWallMs })
			agg.Video.GPUPairWallMs = median(sortedCopy(wallVals))
			stats.Metrics = append(stats.Metrics,
				runMetricStats("video.gpu_eye0_mean_ms", "ms", eye0Vals),
				runMetricStats("video.gpu_eye1_mean_ms", "ms", eye1Vals),
				runMetricStats("video.gpu_pair_mean_ms", "ms", pairVals),
				runMetricStats("video.gpu_pair_wall_ms", "ms", wallVals),
			)
		}
	}

	// AUDIO
	if reps[0].Audio.Skipped {
		agg.Audio = BenchAudio{Skipped: true}
	} else {
		meanVals := collectRunValues(reps, func(r BenchReport) float64 { return r.Audio.MeanUs })
		p95Vals := collectRunValues(reps, func(r BenchReport) float64 { return r.Audio.P95Us })
		p99Vals := collectRunValues(reps, func(r BenchReport) float64 { return r.Audio.P99Us })
		medMean := median(sortedCopy(meanVals))
		medP95 := median(sortedCopy(p95Vals))
		medP99 := median(sortedCopy(p99Vals))
		headroom := (10_000.0 - medP99) / 100.0
		if headroom < 0 {
			headroom = 0
		}
		agg.Audio = BenchAudio{
			Blocks:      reps[0].Audio.Blocks,
			BudgetUs:    reps[0].Audio.BudgetUs,
			MeanUs:      medMean,
			P95Us:       medP95,
			P99Us:       medP99,
			HeadroomPct: headroom,
			RealtimeOK:  audioRealtimeOK(medP99),
		}
		stats.Metrics = append(stats.Metrics,
			runMetricStats("audio.mean_us", "us", meanVals),
			runMetricStats("audio.p95_us", "us", p95Vals),
			runMetricStats("audio.p99_us", "us", p99Vals),
		)
	}

	// WIRE
	if reps[0].Wire.Skipped {
		agg.Wire = BenchWire{Skipped: true}
	} else {
		fVals := collectRunValues(reps, func(r BenchReport) float64 { return r.Wire.Q72FNsOp })
		aVals := collectRunValues(reps, func(r BenchReport) float64 { return r.Wire.Q72ANsOp })
		iVals := collectRunValues(reps, func(r BenchReport) float64 { return r.Wire.Q72INsOp })
		hVals := collectRunValues(reps, func(r BenchReport) float64 { return r.Wire.Q72HNsOp })
		medF := median(sortedCopy(fVals))
		medA := median(sortedCopy(aVals))
		medI := median(sortedCopy(iVals))
		medH := median(sortedCopy(hVals))
		agg.Wire = BenchWire{
			Q72FNsOp: medF,
			Q72ANsOp: medA,
			Q72INsOp: medI,
			Q72HNsOp: medH,
			Q72FMops: benchNsToMops(medF),
			Q72AMops: benchNsToMops(medA),
			Q72IMops: benchNsToMops(medI),
			Q72HMops: benchNsToMops(medH),
		}
		stats.Metrics = append(stats.Metrics,
			runMetricStats("wire.q72f_ns_op", "ns/op", fVals),
			runMetricStats("wire.q72a_ns_op", "ns/op", aVals),
			runMetricStats("wire.q72i_ns_op", "ns/op", iVals),
			runMetricStats("wire.q72h_ns_op", "ns/op", hVals),
		)
	}

	finalizeBenchVerdict(&agg)
	if videoFailedRuns > 0 {
		agg.OK = false
		reason := firstFailedVideo.Reason
		if reason == "" {
			if benchVideoZeroMeasuredPairs(firstFailedVideo) {
				reason = "zero measured stereo pairs"
			} else {
				reason = "video not supported"
			}
		}
		agg.Notes = append(agg.Notes, fmt.Sprintf("Video benchmark failed in %d of %d runs: %s", videoFailedRuns, len(reps), reason))
	}
	agg.RunStats = &stats
	return agg
}

func sortedCopy(vals []float64) []float64 {
	s := append([]float64(nil), vals...)
	sort.Float64s(s)
	return s
}

func executeBench(opts benchOptions) BenchReport {
	rep := BenchReport{
		Version:   version,
		Timestamp: time.Now().UTC().Format(time.RFC3339),
		Host: BenchHost{
			OS:   runtime.GOOS,
			Arch: runtime.GOARCH,
			CPUs: runtime.NumCPU(),
			Chip: runtime.GOARCH,
		},
		OK: true,
	}

	if prof, _, err := encoder.ProbeHardware(); err == nil && prof != nil {
		if prof.Device.BrandString != "" {
			rep.Host.Chip = prof.Device.BrandString
		}
		if prof.Device.NCPU > 0 {
			rep.Host.CPUs = prof.Device.NCPU
		}
		rep.Host.RAMGB = prof.Device.MemSizeGB
		if prof.GPU.Present {
			rep.Host.GPU = prof.GPU.Name
			if prof.GPU.CoreCount != nil {
				rep.Host.GPUCores = *prof.GPU.CoreCount
			}
		}
		rep.Host.Topology = prof.Topology.Verdict
		rep.Host.ThermalState = prof.Thermal.StateName
	}

	if opts.SkipVideo {
		rep.Video = BenchVideo{Skipped: true}
	} else {
		rep.Video = runVideoBench(opts)
	}

	if opts.SkipAudio {
		rep.Audio = BenchAudio{Skipped: true}
	} else {
		rep.Audio = runAudioBench(500)
	}

	if opts.SkipWire {
		rep.Wire = BenchWire{Skipped: true}
	} else {
		rep.Wire = runWireBench(50_000)
	}

	finalizeBenchVerdict(&rep)

	return rep
}

func runVideoBench(opts benchOptions) BenchVideo {
	measuredPairs := opts.Frames
	useScene := opts.ScenePath != ""
	fovK := resolveBenchFovK(opts.FovK, useScene)
	w, h, _ := opts.Raster.Dimensions()
	out := BenchVideo{
		Raster:      fmt.Sprintf("%dx%d", w, h),
		TargetMbps:  opts.Bitrate,
		WarmupPairs: 30,
		Pairs:       measuredPairs,
	}
	if useScene {
		// Base name only: reports are shared, and paths can identify the user.
		out.Scene = filepath.Base(opts.ScenePath)
		out.LODErrorPx = opts.SceneOpts.LODErrorPx
	}
	if useScene || opts.FovK >= 0 {
		out.FovK = fovK
	}

	const warmup = 30
	totalPairs := warmup + measuredPairs

	var mu sync.Mutex
	submitAt := make(map[uint64]time.Time, totalPairs)
	eyeMask := make(map[uint64]uint8, totalPairs)
	pairDone := make(chan uint64, 16)
	latMs := make([]float64, 0, measuredPairs)
	var measuredBytes uint64

	cfg := encoder.DefaultConfig()
	cfg.Raster = opts.Raster
	cfg.BitrateMbpsPerEye = opts.Bitrate
	// Same policy as serve; only 1792x1792 has a smaller foveated encode size.
	cfg.FoveatedEncode = useScene && fovK > 0

	sess, err := encoder.Open(cfg, func(f encoder.EncodedFrame) {
		if f.Status != 0 || f.Eye < 0 || f.Eye > 1 {
			return
		}
		now := time.Now()
		mu.Lock()
		m := eyeMask[f.PairID] | uint8(1<<f.Eye)
		eyeMask[f.PairID] = m
		if f.PairID > warmup {
			measuredBytes += uint64(len(f.AU))
		}
		if m == 3 {
			if t0, ok := submitAt[f.PairID]; ok {
				if f.PairID > warmup {
					latMs = append(latMs, float64(now.Sub(t0).Microseconds())/1000.0)
				}
				delete(submitAt, f.PairID)
			}
			delete(eyeMask, f.PairID)
			mu.Unlock()
			select {
			case pairDone <- f.PairID:
			default:
			}
			return
		}
		mu.Unlock()
	})
	if err != nil {
		out.Supported = false
		if errors.Is(err, encoder.ErrUnsupportedPlatform) {
			out.Reason = benchUnsupportedPlatformReason
		} else {
			out.Reason = err.Error()
		}
		return out
	}
	defer func() { _ = sess.Close() }()
	if useScene {
		if loadErr := sess.LoadSceneWithOptions(opts.ScenePath, opts.SceneOpts); loadErr != nil {
			out.Reason = loadErr.Error()
			return out
		}
		if st, ok := sess.SceneStats(); ok {
			out.InternalRes = fmt.Sprintf("%dx%d", st.InternalW, st.InternalH)
			out.OutputRes = fmt.Sprintf("%dx%d", st.OutputW, st.OutputH)
			out.EncodeRes = fmt.Sprintf("%dx%d", st.EncW, st.EncH)
		}
	}
	out.Supported = true

	// Reduce GC pauses during the hot encode timing window.
	prevGC := debug.SetGCPercent(1000)
	defer debug.SetGCPercent(prevGC)
	runtime.GC()

	leftProj := benchPerspective(1.0, 0.1, 100.0)
	rightProj := leftProj

	submit := sess.SubmitDemoPair
	if useScene {
		submit = sess.SubmitScenePair
	}
	var warmupStats encoder.SceneStats
	var measureStart time.Time
	var busyDrops int
	const pairInterval = time.Second / 90 // 11.111 ms real 90 Hz streaming cadence
	nextTick := time.Now()
	for i := 1; i <= totalPairs; i++ {
		if now := time.Now(); now.Before(nextTick) {
			time.Sleep(nextTick.Sub(now))
		}
		nextTick = nextTick.Add(pairInterval)

		pairID := uint64(i)
		tSec := float32(i) / 90.0
		yaw := 0.25 * math.Sin(float64(tSec)*1.3)
		leftC2W := benchEyeMat(-0.032, 1.6, 0.0, yaw)
		rightC2W := benchEyeMat(0.032, 1.6, 0.0, yaw)
		scene := encoder.DemoSceneParams{
			TimeSec: tSec,
			FovK:    float32(fovK),
			FovCx:   0.5,
			FovCy:   0.5,
		}
		scene.Hands[0] = encoder.HandState{Mode: 1, Grip: [3]float32{-0.3, 1.35, -0.45}, Aim: [3]float32{0, 0, -1}}
		scene.Hands[1] = encoder.HandState{Mode: 1, Grip: [3]float32{0.3, 1.35, -0.45}, Aim: [3]float32{0, 0, -1}}

		if i == warmup+1 {
			sess.RequestKeyframe()
			warmupStats, _ = sess.SceneStats()
			measureStart = time.Now()
			nextTick = measureStart.Add(pairInterval)
		}
		mu.Lock()
		submitAt[pairID] = time.Now()
		mu.Unlock()

		ptsUs := int64(i) * 11111
		err := submit(pairID, ptsUs, scene, leftC2W, leftProj, rightC2W, rightProj)
		if errors.Is(err, encoder.ErrBusy) {
			if i > warmup {
				busyDrops++
			}
			continue
		}
		if err != nil {
			mu.Lock()
			out.Pairs = len(latMs)
			mu.Unlock()
			out.Reason = err.Error()
			return out
		}
	}

	// Drain the final 1-2 in-flight pairs from VideoToolbox.
	drainDeadline := time.After(150 * time.Millisecond)
	targetPairs := measuredPairs - busyDrops
	for {
		mu.Lock()
		doneN := len(latMs)
		mu.Unlock()
		if doneN >= targetPairs {
			break
		}
		select {
		case <-pairDone:
		case <-drainDeadline:
			goto doneDrain
		}
	}
doneDrain:

	elapsed := time.Since(measureStart)
	out.ElapsedMs = float64(elapsed.Microseconds()) / 1000.0
	if st, ok := sess.SceneStats(); ok {
		// Excludes warmup, which contains the one-time shadow map build.
		measured := st.Since(warmupStats)
		out.GPUEye0MeanMs = measured.MeanGPUEye0Ms()
		out.GPUEye1MeanMs = measured.MeanGPUEye1Ms()
		out.GPUPairMeanMs = measured.MeanGPUPairMs()
		out.GPUPairWallMs = measured.MeanGPUPairWallMs()
		out.TrisPerPair = measured.MeanTrisPerPair()
	}
	mu.Lock()
	defer mu.Unlock()
	out.Pairs = len(latMs)
	if len(latMs) == 0 && out.Reason == "" {
		out.Reason = "zero measured stereo pairs"
	}
	if len(latMs) > 0 && elapsed > 0 {
		sort.Float64s(latMs)
		out.Pairs = len(latMs)
		out.StereoFPS = float64(len(latMs)) / elapsed.Seconds()
		out.P50Ms = percentile(latMs, 0.50)
		out.P95Ms = percentile(latMs, 0.95)
		out.P99Ms = percentile(latMs, 0.99)
		// Average per-eye bitrate across both eyes
		out.ActualMbps = (float64(measuredBytes) * 8.0 / elapsed.Seconds()) / 2_000_000.0
		out.Budget90HzOK = out.StereoFPS >= 85.0 && out.P95Ms <= 20.0
	}
	return out
}

func runAudioBench(blocks int) BenchAudio {
	eng := audio.NewSpatialEngine(false)
	eng.TriggerChime([3]float32{0, 1.5, -2.0}, 1)
	var pcm [audio.FrameSamples10ms * 2]int16
	var ulaw [audio.FrameSamples10ms * 2]byte
	// Warmup
	for i := 0; i < 20; i++ {
		eng.MixStereo10ms(&pcm)
		transport.EncodeMuLawStereo(ulaw[:], pcm[:])
	}
	us := make([]float64, blocks)
	var sum float64
	for i := 0; i < blocks; i++ {
		t0 := time.Now()
		eng.MixStereo10ms(&pcm)
		transport.EncodeMuLawStereo(ulaw[:], pcm[:])
		d := float64(time.Since(t0).Nanoseconds()) / 1000.0
		us[i] = d
		sum += d
	}
	sort.Float64s(us)
	p95 := percentile(us, 0.95)
	p99 := percentile(us, 0.99)
	headroom := (10_000.0 - p99) / 100.0
	if headroom < 0 {
		headroom = 0
	}
	return BenchAudio{
		Blocks:      blocks,
		BudgetUs:    10_000,
		MeanUs:      sum / float64(blocks),
		P95Us:       p95,
		P99Us:       p99,
		HeadroomPct: headroom,
		RealtimeOK:  audioRealtimeOK(p99),
	}
}

func runWireBench(iters int) BenchWire {
	// Q72F frame header encode
	fh := transport.FrameHeader{
		PoseSeq: 1, PrevEncoded: 0, Eye: 0, IsKey: false, SampleMs: 1234.5,
		Width: 1792, Height: 1792, AULen: 32768, Epoch: 1,
		CamToWorld: transport.IdentityMat4(), Proj: transport.IdentityMat4(),
	}
	t0 := time.Now()
	for i := 1; i <= iters; i++ {
		fh.PoseSeq = uint32(i)
		_, _ = fh.Encode()
	}
	q72fNs := float64(time.Since(t0).Nanoseconds()) / float64(iters)

	// Q72A audio datagram encode + decode (10 ms stereo u-law = 976B)
	var aBuf [1200]byte
	var payload [960]byte
	ah := transport.AudioHeader{Seq: 1, RTPTs: 480, Codec: transport.AudioCodecMuLaw, Flags: transport.AudioFlagStereo | transport.AudioFlagPLCOK, SamplesPerCh: 480}
	t0 = time.Now()
	for i := 1; i <= iters; i++ {
		ah.Seq = uint32(i)
		n, _ := transport.EncodeQ72A(&aBuf, ah, payload[:])
		_, _, _ = transport.DecodeQ72A(aBuf[:n])
	}
	q72aNs := float64(time.Since(t0).Nanoseconds()) / float64(iters)

	// Q72I input datagram decode (252B)
	var inBuf [transport.InputLen]byte
	copy(inBuf[0:4], "Q72I")
	binary.LittleEndian.PutUint32(inBuf[4:8], 1)
	inBuf[20] = 1 // left controller active
	inBuf[136] = 1
	t0 = time.Now()
	for i := 0; i < iters; i++ {
		_, _ = transport.DecodeInput(inBuf[:])
	}
	q72iNs := float64(time.Since(t0).Nanoseconds()) / float64(iters)

	// Q72H haptic datagram encode + decode (20B)
	hd := transport.HapticDatagram{Hand: 1, Intensity: 180, Flags: 1, DurationMs: 40, Seq: 1}
	t0 = time.Now()
	for i := 1; i <= iters; i++ {
		hd.Seq = uint32(i)
		pkt, _ := transport.EncodeQ72H(hd)
		_, _ = transport.DecodeQ72H(pkt[:])
	}
	q72hNs := float64(time.Since(t0).Nanoseconds()) / float64(iters)

	return BenchWire{
		Q72FNsOp: q72fNs,
		Q72ANsOp: q72aNs,
		Q72INsOp: q72iNs,
		Q72HNsOp: q72hNs,
		Q72FMops: benchNsToMops(q72fNs),
		Q72AMops: benchNsToMops(q72aNs),
		Q72IMops: benchNsToMops(q72iNs),
		Q72HMops: benchNsToMops(q72hNs),
	}
}

func benchEyeMat(tx, ty, tz float32, yaw float64) [16]float32 {
	c := float32(math.Cos(yaw))
	s := float32(math.Sin(yaw))
	return [16]float32{
		c, 0, -s, 0,
		0, 1, 0, 0,
		s, 0, c, 0,
		tx, ty, tz, 1,
	}
}

func benchPerspective(fovScale, near, far float32) [16]float32 {
	a := -(far + near) / (far - near)
	b := -(2 * far * near) / (far - near)
	return [16]float32{
		fovScale, 0, 0, 0,
		0, fovScale, 0, 0,
		0, 0, a, -1,
		0, 0, b, 0,
	}
}

func percentile(sorted []float64, p float64) float64 {
	if len(sorted) == 0 {
		return 0
	}
	idx := int(math.Ceil(p*float64(len(sorted)))) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(sorted) {
		idx = len(sorted) - 1
	}
	return sorted[idx]
}

func benchLODLabel(v BenchVideo) string {
	if v.LODErrorPx > 0 {
		return fmt.Sprintf("LOD up to %g px error", v.LODErrorPx)
	}
	return "full geometry"
}

func formatBenchTable(r BenchReport) string {
	var b []byte
	add := func(format string, args ...any) { b = fmt.Appendf(b, format, args...) }
	add("opencloudxr Hardware Benchmark (%s, %s/%s)\n", r.Version, r.Host.OS, r.Host.Arch)
	add("  Host:    %s (%d CPUs", r.Host.Chip, r.Host.CPUs)
	if r.Host.RAMGB > 0 {
		add(", %d GB RAM", r.Host.RAMGB)
	}
	add(")\n")
	if r.Host.GPU != "" {
		add("  GPU:     %s (%d cores)  Topology: %s  Thermal: %s\n", r.Host.GPU, r.Host.GPUCores, r.Host.Topology, r.Host.ThermalState)
	}
	add("\n")
	if !r.Video.Skipped {
		if r.Video.Supported {
			status := "PASS"
			if !r.Video.Budget90HzOK {
				status = "WARN"
			}
			add("  [Video]  Metal PBR 3D Stereo + Dual VideoToolbox hevc.rtvc (%s @ %d Mbps/eye) [%s]\n",
				r.Video.Raster, r.Video.TargetMbps, status)
			add("           Throughput: %.1f stereo FPS (%d pairs in %.0f ms, %.1f Mbps/eye actual)\n",
				r.Video.StereoFPS, r.Video.Pairs, r.Video.ElapsedMs, r.Video.ActualMbps)
			add("           Latency:    p50=%.2f ms  p95=%.2f ms  p99=%.2f ms  (pipelined @ 90 Hz = 11.11 ms/pair)\n",
				r.Video.P50Ms, r.Video.P95Ms, r.Video.P99Ms)
			if r.Video.Scene != "" {
				add("           Scene:      %s  render %s  encode %s  fovK=%.2f\n",
					r.Video.Scene, r.Video.InternalRes, r.Video.EncodeRes, r.Video.FovK)
			}
			if r.Video.GPUPairMeanMs > 0 {
				add("           GPU time:   eye0=%.2f ms  eye1=%.2f ms  sum=%.2f  wall=%.2f ms (mean)\n",
					r.Video.GPUEye0MeanMs, r.Video.GPUEye1MeanMs, r.Video.GPUPairMeanMs, r.Video.GPUPairWallMs)
				add("           Geometry:   %.2fM tris/pair  %s\n", r.Video.TrisPerPair/1e6, benchLODLabel(r.Video))
			}
		} else {
			add("  [Video]  SKIPPED (%s)\n", r.Video.Reason)
		}
	}
	if !r.Audio.Skipped {
		status := "PASS"
		if !r.Audio.RealtimeOK {
			status = "FAIL"
		}
		add("  [Audio]  48 kHz 6-Torch Binaural Spatial Engine + u-law (%d x 10 ms blocks) [%s]\n",
			r.Audio.Blocks, status)
		add("           Block time: mean=%.1f us  p95=%.1f us  p99=%.1f us  (%.1f%% headroom vs 10,000 us)\n",
			r.Audio.MeanUs, r.Audio.P95Us, r.Audio.P99Us, r.Audio.HeadroomPct)
	}
	if !r.Wire.Skipped {
		add("  [Wire]   Zero-Alloc Q72 Binary Codecs\n")
		add("           Q72F (176B frame hdr): %.0f ns/op (%.2f Mops/s)\n", r.Wire.Q72FNsOp, r.Wire.Q72FMops)
		add("           Q72A (976B audio RT):  %.0f ns/op (%.2f Mops/s)\n", r.Wire.Q72ANsOp, r.Wire.Q72AMops)
		add("           Q72I (252B input dec): %.0f ns/op (%.2f Mops/s)\n", r.Wire.Q72INsOp, r.Wire.Q72IMops)
		add("           Q72H (20B haptic RT):  %.0f ns/op (%.2f Mops/s)\n", r.Wire.Q72HNsOp, r.Wire.Q72HMops)
	}
	for _, n := range r.Notes {
		add("\n  Note: %s\n", n)
	}
	return string(b)
}

func formatBenchMarkdown(r BenchReport) string {
	var b []byte
	add := func(format string, args ...any) { b = fmt.Appendf(b, format, args...) }
	add("### opencloudxr Hardware Benchmark\n\n")
	add("- **Host:** %s (%d CPUs", r.Host.Chip, r.Host.CPUs)
	if r.Host.RAMGB > 0 {
		add(", %d GB RAM", r.Host.RAMGB)
	}
	if r.Host.GPU != "" {
		add(", %s %d-core GPU", r.Host.GPU, r.Host.GPUCores)
	}
	add(")\n\n")
	if r.RunStats != nil {
		add("- **Runs:** %d (reported values are medians across runs)\n\n", r.RunStats.Runs)
	}
	add("| Subsystem | Metric | Result | Budget / Notes |\n")
	add("| :--- | :--- | :--- | :--- |\n")
	if !r.Video.Skipped && r.Video.Supported {
		add("| **Metal + VideoToolbox (`hevc.rtvc`)** | %s Stereo Throughput | **%.1f FPS** (%.1f Mbps/eye) | Target 90 Hz (%d Mbps/eye) |\n",
			r.Video.Raster, r.Video.StereoFPS, r.Video.ActualMbps, r.Video.TargetMbps)
		add("| **Dual-Eye Pipeline Latency** | p50 / p95 / p99 | **%.2f / %.2f / %.2f ms** | Render + HEVC encode (90 Hz pipelined) |\n",
			r.Video.P50Ms, r.Video.P95Ms, r.Video.P99Ms)
		if r.Video.Scene != "" {
			add("| **Scene Render** | `%s` | **%s** | Encode %s, fovK %.2f |\n",
				r.Video.Scene, r.Video.InternalRes, r.Video.EncodeRes, r.Video.FovK)
		}
		if r.Video.GPUPairMeanMs > 0 {
			add("| **Scene GPU Time** | Mean eye 0 / eye 1 / sum / wall | **%.2f / %.2f / %.2f / %.2f ms** | Render + NV12 resolve; eyes overlap, so wall < sum |\n",
				r.Video.GPUEye0MeanMs, r.Video.GPUEye1MeanMs, r.Video.GPUPairMeanMs, r.Video.GPUPairWallMs)
			add("| **Scene Geometry** | Submitted for both eyes | **%.2fM tris/pair** | %s |\n", r.Video.TrisPerPair/1e6, benchLODLabel(r.Video))
		}
	}
	if !r.Audio.Skipped {
		add("| **48 kHz Binaural Spatial Audio** | Mean / p99 block time | **%.1f / %.1f us** | %.1f%% headroom vs 10,000 us |\n",
			r.Audio.MeanUs, r.Audio.P99Us, r.Audio.HeadroomPct)
	}
	if !r.Wire.Skipped {
		add("| **Q72 Wire Codecs (`0 B/op`)** | Q72F / Q72A / Q72I / Q72H | **%.0f / %.0f / %.0f / %.0f ns/op** | Zero-alloc binary datagrams |\n",
			r.Wire.Q72FNsOp, r.Wire.Q72ANsOp, r.Wire.Q72INsOp, r.Wire.Q72HNsOp)
	}
	return string(b)
}
