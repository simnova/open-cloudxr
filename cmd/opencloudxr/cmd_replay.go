package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simnova/open-cloudxr/internal/controller"
	"github.com/simnova/open-cloudxr/internal/encoder"
	"github.com/simnova/open-cloudxr/internal/transport"
	"github.com/simnova/open-cloudxr/internal/urlbridge"
)

// ReplayReport is the structured comfort + visual-quality scorecard produced by
// `opencloudxr replay <trace.jsonl[.gz]>`.
type ReplayReport struct {
	TracePath  string              `json:"trace_path"`
	TargetMode string              `json:"target_mode,omitempty"`
	Normalized bool                `json:"normalized,omitempty"`
	Meta       transport.TraceMeta `json:"meta"`
	Cadence    ReplayCadence       `json:"cadence"`
	Comfort    ReplayComfort       `json:"comfort"`
	Visual     *ReplayVisual       `json:"visual,omitempty"`
	OK         bool                `json:"ok"`
	Notes      []string            `json:"notes,omitempty"`
}

type ReplayCadence struct {
	Samples          int     `json:"samples"`
	DurationSec      float64 `json:"duration_sec"`
	PoseHz           float64 `json:"pose_hz"`
	GapP50Ms         float64 `json:"gap_p50_ms"`
	GapP95Ms         float64 `json:"gap_p95_ms"`
	GapP99Ms         float64 `json:"gap_p99_ms"`
	GapMaxMs         float64 `json:"gap_max_ms"`
	GapsOver22Ms     int     `json:"gaps_over_22ms"`
	PeakLinearMps    float64 `json:"peak_linear_mps"`
	PeakAngularDps   float64 `json:"peak_angular_dps"`
	SwayReversals    int     `json:"sway_reversals"`
	TeleportOrResets int     `json:"teleport_or_resets"`
}

type DepthErrorSummary struct {
	DepthM        float64 `json:"depth_m"`
	BaseP95Arcmin float64 `json:"base_p95_arcmin"`
	CurP95Arcmin  float64 `json:"cur_p95_arcmin"`
	ReductionPct  float64 `json:"reduction_pct"`
}

type ReplayComfortArm struct {
	EvaluatedPairs     int     `json:"evaluated_pairs"`
	PosLagP50Mm        float64 `json:"pos_lag_p50_mm"`
	PosLagP95Mm        float64 `json:"pos_lag_p95_mm"`
	PosLagMaxMm        float64 `json:"pos_lag_max_mm"`
	RetinalErrP50Arcm  float64 `json:"retinal_err_p50_arcmin"`
	RetinalErrP95Arcm  float64 `json:"retinal_err_p95_arcmin"`
	RetinalErrMaxArcm  float64 `json:"retinal_err_max_arcmin"`
	OvershootP95Mm     float64 `json:"overshoot_p95_mm"`
	OvershootMaxMm     float64 `json:"overshoot_max_mm"`
	ViewportCoveredPct float64 `json:"viewport_covered_pct"`
}

type ReplayComfort struct {
	LatencyMode        string              `json:"latency_mode,omitempty"`
	SimulatedLatencyMs float64             `json:"simulated_latency_ms"`
	LatencyP50Ms       float64             `json:"latency_p50_ms,omitempty"`
	LatencyP95Ms       float64             `json:"latency_p95_ms,omitempty"`
	ParallaxDepthM     float64             `json:"parallax_depth_m"`
	Baseline           ReplayComfortArm    `json:"baseline_rot_only"`
	Current            ReplayComfortArm    `json:"current_planar_pred"`
	PosLagReductionPct float64             `json:"pos_lag_reduction_pct"`
	RetinalReductionPc float64             `json:"retinal_reduction_pct"`
	DepthSweep         []DepthErrorSummary `json:"depth_sweep,omitempty"`
}

type ReplayVisual struct {
	Mode          string  `json:"mode"`
	Raster        string  `json:"raster"`
	TargetMbps    int     `json:"target_mbps_per_eye"`
	PairsEncoded  int     `json:"pairs_encoded"`
	DroppedPairs  int     `json:"dropped_pairs"`
	StereoFPS     float64 `json:"stereo_fps"`
	PacingP50Ms   float64 `json:"pacing_p50_ms"`
	PacingP95Ms   float64 `json:"pacing_p95_ms"`
	PacingP99Ms   float64 `json:"pacing_p99_ms"`
	Within90HzPct float64 `json:"within_90hz_pct"`
	PipelineP50Ms float64 `json:"pipeline_p50_ms"`
	PipelineP95Ms float64 `json:"pipeline_p95_ms"`
	ActualMbpsEye float64 `json:"actual_mbps_per_eye"`
	DeltaAUP50KB  float64 `json:"delta_au_p50_kb"`
	DeltaAUP95KB  float64 `json:"delta_au_p95_kb"`
	MaxIDRKB      float64 `json:"max_idr_kb"`
	BitsPerPixel  float64 `json:"bits_per_pixel"`
	Budget90HzOK  bool    `json:"budget_90hz_ok"`
}

func runReplay(args []string) error {
	fs := flag.NewFlagSet("replay", flag.ContinueOnError)
	latencyMs := fs.Float64("latency-ms", 55.0, "Simulated capture-to-display motion-to-photon latency (ms)")
	recordedRTT := fs.Bool("recorded-rtt", false, "Use each sample's real recorded Wi-Fi RTT + 34 ms as display latency instead of fixed --latency-ms")
	depthM := fs.Float64("depth", 2.2, "Reference planar-parallax plane depth in meters (Quest default 2.2)")
	scenePath := fs.String("scene", "", "Optional .cxrscene PBR world to replay through real Metal + VideoToolbox HEVC")
	demoRoom := fs.Bool("demo", false, "Replay through the built-in Metal 3D demo room + VideoToolbox HEVC")
	targetURL := fs.String("url", "", "Optional external WebXR URL to replay through host Chromium urlbridge + HEVC")
	normalize := fs.Bool("normalize", false, "Force spawn-relative trajectory normalization (auto-enabled across different scenes)")
	anchorStr := fs.String("anchor", "0,1.6,0,0", "Target spawn anchor x,y,z,yawDeg for cross-scene normalized replay")
	radiusM := fs.Float64("radius", 2.4, "Navigable horizontal cylinder radius (m) when normalizing across scenes")
	rasterOpt := fs.Int("raster", 1792, "Per-eye raster for GPU replay: 1680, 1792, 2048, or 2176")
	bitrate := fs.Int("bitrate", 18, "Target HEVC bitrate (Mbps/eye) for GPU replay (8..60)")
	maxGPUFrames := fs.Int("max-gpu-frames", 450, "Maximum stereo pairs to run through live GPU/HEVC replay (default 450 = 5s @ 90 Hz)")
	asJSON := fs.Bool("json", false, "Emit machine-readable JSON scorecard")
	diagClips := fs.Bool("diagnose-clips", false, "Print top border-clipped frames for root-cause tuning")
	if err := fs.Parse(reorderFlagsFirst(fs, args)); err != nil {
		return err
	}
	if math.IsNaN(*latencyMs) || math.IsInf(*latencyMs, 0) || *latencyMs < 0 {
		return fmt.Errorf("replay: --latency-ms %v must be finite and >= 0", *latencyMs)
	}
	if math.IsNaN(*depthM) || math.IsInf(*depthM, 0) || *depthM <= 0 {
		return fmt.Errorf("replay: --depth %v must be finite and > 0", *depthM)
	}
	if fs.NArg() < 1 {
		return errors.New("usage: opencloudxr replay [flags] <trace.jsonl[.gz]>")
	}
	tracePath := fs.Arg(0)

	meta, samples, err := transport.LoadTrace(tracePath)
	truncated := false
	if err != nil {
		if errors.Is(err, transport.ErrTraceTruncated) {
			truncated = true
			fmt.Fprintf(os.Stderr, "warning: replay: trace %s is truncated; recovered %d samples (continuing with incomplete trace)\n", tracePath, len(samples))
		} else {
			return fmt.Errorf("replay: load trace: %w", err)
		}
	}
	if len(samples) < 10 {
		return fmt.Errorf("replay: trace has only %d poses (need >= 10)", len(samples))
	}

	targetMode := "offline-comfort"
	crossScene := false
	switch {
	case *targetURL != "":
		targetMode = *targetURL
		crossScene = meta.Scene != *targetURL
	case *scenePath != "":
		targetMode = *scenePath
		crossScene = meta.Scene != "" && filepath.Base(meta.Scene) != filepath.Base(*scenePath)
	case *demoRoom:
		targetMode = "metal-demo-room"
		crossScene = meta.Scene != "" && meta.Scene != "demo-room"
	}

	doNormalize := *normalize || crossScene
	replaySamples := samples
	if doNormalize {
		ax, ay, az, aYawDeg, parseErr := parseAnchor(*anchorStr)
		if parseErr != nil {
			return parseErr
		}
		replaySamples = normalizeTraceForScene(samples, [3]float64{ax, ay, az}, aYawDeg*(math.Pi/180.0), *radiusM)
	}

	rep := analyzeTraceOpts(tracePath, meta, replaySamples, *latencyMs, *depthM, *recordedRTT, *diagClips)
	rep.TargetMode = targetMode
	rep.Normalized = doNormalize
	if truncated {
		rep.Notes = append(rep.Notes, fmt.Sprintf("trace truncated: recovered %d samples before unexpected EOF (incomplete trace)", len(samples)))
	}

	switch {
	case *targetURL != "":
		raster, err := parseBenchRaster(*rasterOpt)
		if err != nil {
			return err
		}
		w, h, err := raster.Dimensions()
		if err != nil {
			return err
		}
		vis, err := replayThroughURL(replaySamples, *targetURL, w, h, *bitrate, *maxGPUFrames)
		if err != nil {
			return fmt.Errorf("replay url: %w", err)
		}
		rep.Visual = vis
		applyReplayVideoOutcome(&rep, true)
	case *scenePath != "" || *demoRoom:
		raster, err := parseBenchRaster(*rasterOpt)
		if err != nil {
			return err
		}
		vis, err := replayThroughGPU(replaySamples, *scenePath, raster, *bitrate, *maxGPUFrames)
		if err != nil {
			return fmt.Errorf("replay gpu: %w", err)
		}
		rep.Visual = vis
		applyReplayVideoOutcome(&rep, false)
	}

	if *asJSON {
		b, err := json.MarshalIndent(rep, "", "  ")
		if err != nil {
			return err
		}
		fmt.Println(string(b))
	} else {
		fmt.Print(formatReplayReport(rep))
	}
	if !rep.OK {
		return errors.New("replay validation reported comfort or frame-pacing issues")
	}
	return nil
}

func parseAnchor(s string) (x, y, z, yawDeg float64, err error) {
	parts := strings.Split(s, ",")
	if len(parts) != 4 {
		return 0, 1.6, 0, 0, fmt.Errorf("replay: --anchor must be x,y,z,yawDeg (got %q)", s)
	}
	vals := make([]float64, 4)
	for i, p := range parts {
		v, e := strconv.ParseFloat(strings.TrimSpace(p), 64)
		if e != nil {
			return 0, 1.6, 0, 0, fmt.Errorf("replay: invalid --anchor value %q: %w", p, e)
		}
		vals[i] = v
	}
	return vals[0], vals[1], vals[2], vals[3], nil
}

// normalizeTraceForScene makes a recorded 90 Hz 6-DoF trace portable across
// arbitrary scenes: it expresses head XZ & yaw relative to the starting pose,
// re-anchors cleanly to (anchorPos, anchorYawRad), preserves exact sitting<->standing
// height deltas & IPD between Left/Right eyes, and softly clamps horizontal travel
// inside a navigable cylinder of radiusM so it never clips into another scene's walls.
func normalizeTraceForScene(samples []transport.TraceSample, anchorPos [3]float64, anchorYawRad, radiusM float64) []transport.TraceSample {
	if len(samples) == 0 {
		return nil
	}
	if radiusM <= 0.2 {
		radiusM = 2.4
	}
	// Starting eye midpoint & initial horizontal yaw from frame 0.
	p0x := 0.5 * (float64(samples[0].C2WL[12]) + float64(samples[0].C2WR[12]))
	p0y := 0.5 * (float64(samples[0].C2WL[13]) + float64(samples[0].C2WR[13]))
	p0z := 0.5 * (float64(samples[0].C2WL[14]) + float64(samples[0].C2WR[14]))
	yaw0 := math.Atan2(float64(samples[0].C2WL[8]), float64(samples[0].C2WL[10]))
	dYaw := anchorYawRad - yaw0
	cy, sy := math.Cos(dYaw), math.Sin(dYaw)

	rotY := func(m [16]float32, ox, oy, oz float64) [16]float32 {
		var o [16]float32
		// Multiply R_y(dYaw) * upper-left 3x3 of m (column-major).
		for col := 0; col < 3; col++ {
			b := col * 4
			lx, ly, lz := float64(m[b]), float64(m[b+1]), float64(m[b+2])
			o[b] = float32(cy*lx + sy*lz)
			o[b+1] = float32(ly)
			o[b+2] = float32(-sy*lx + cy*lz)
		}
		o[12] = float32(ox)
		o[13] = float32(oy)
		o[14] = float32(oz)
		o[15] = 1
		return o
	}

	out := make([]transport.TraceSample, len(samples))
	for i, s := range samples {
		mx := 0.5 * (float64(s.C2WL[12]) + float64(s.C2WR[12]))
		my := 0.5 * (float64(s.C2WL[13]) + float64(s.C2WR[13]))
		mz := 0.5 * (float64(s.C2WL[14]) + float64(s.C2WR[14]))

		// Rotate head midpoint displacement from start into target spawn frame.
		dx, dy, dz := mx-p0x, my-p0y, mz-p0z
		rx := cy*dx + sy*dz
		rz := -sy*dx + cy*dz
		// Soft-clamp horizontal excursion smoothly into the navigable cylinder via tanh
		// so physical sway remains 1:1 near center without abrupt hard-wall stops.
		r := math.Hypot(rx, rz)
		if r > 1e-6 && r > radiusM*0.65 {
			rClamped := radiusM * math.Tanh(r/radiusM)
			sc := rClamped / r
			rx *= sc
			rz *= sc
		}
		newMx := anchorPos[0] + rx
		newMy := clampf(anchorPos[1]+dy, 0.45, 2.25)
		newMz := anchorPos[2] + rz

		// Preserve exact stereo IPD vector rotated by dYaw.
		ipdLx, ipdLy, ipdLz := float64(s.C2WL[12])-mx, float64(s.C2WL[13])-my, float64(s.C2WL[14])-mz
		ipdRx, ipdRy, ipdRz := float64(s.C2WR[12])-mx, float64(s.C2WR[13])-my, float64(s.C2WR[14])-mz
		lOx := newMx + (cy*ipdLx + sy*ipdLz)
		lOy := newMy + ipdLy
		lOz := newMz + (-sy*ipdLx + cy*ipdLz)
		rOx := newMx + (cy*ipdRx + sy*ipdRz)
		rOy := newMy + ipdRy
		rOz := newMz + (-sy*ipdRx + cy*ipdRz)

		ns := s
		ns.C2WL = rotY(s.C2WL, lOx, lOy, lOz)
		ns.C2WR = rotY(s.C2WR, rOx, rOy, rOz)
		out[i] = ns
	}
	return out
}

func sampleDtSec(prev, cur transport.TraceSample) float64 {
	if cur.SampleMs > prev.SampleMs && prev.SampleMs > 0 {
		sDt := (cur.SampleMs - prev.SampleMs) / 1000.0
		if sDt > 0.002 && sDt < 0.25 {
			return sDt
		}
	}
	return (cur.TMs - prev.TMs) / 1000.0
}

func analyzeTrace(path string, meta transport.TraceMeta, samples []transport.TraceSample, latencyMs, depthM float64) ReplayReport {
	return analyzeTraceOpts(path, meta, samples, latencyMs, depthM, false, false)
}

func analyzeTraceOpts(path string, meta transport.TraceMeta, samples []transport.TraceSample, latencyMs, depthM float64, useRecordedRTT, diagClips bool) ReplayReport {
	rep := ReplayReport{
		TracePath: path,
		Meta:      meta,
		OK:        true,
	}

	// 1. Cadence & motion profile.
	n := len(samples)
	if n == 0 {
		rep.OK = false
		rep.Notes = append(rep.Notes, "no pose pairs could be evaluated: trace shorter than the simulated latency (empty trace)")
		rep.Comfort = ReplayComfort{
			SimulatedLatencyMs: latencyMs,
			ParallaxDepthM:     depthM,
		}
		if useRecordedRTT {
			rep.Comfort.LatencyMode = "recorded-rtt"
		} else {
			rep.Comfort.LatencyMode = "fixed"
		}
		return rep
	}
	durSec := 0.0
	if samples[n-1].TMs > samples[0].TMs {
		durSec = (samples[n-1].TMs - samples[0].TMs) / 1000.0
	}
	gaps := make([]float64, 0, n-1)
	var peakLin, peakAng float64
	var gaps22, reversals, jumps int
	var prevVel [3]float64
	var hasPrevVel bool

	for i := 1; i < n; i++ {
		dtMs := samples[i].TMs - samples[i-1].TMs
		if dtMs <= 0 {
			continue
		}
		gaps = append(gaps, dtMs)
		if dtMs > 22.0 {
			gaps22++
		}
		dt := sampleDtSec(samples[i-1], samples[i])
		dx := float64(samples[i].C2WL[12] - samples[i-1].C2WL[12])
		dy := float64(samples[i].C2WL[13] - samples[i-1].C2WL[13])
		dz := float64(samples[i].C2WL[14] - samples[i-1].C2WL[14])
		step := math.Sqrt(dx*dx + dy*dy + dz*dz)
		f0 := norm3f(-float64(samples[i-1].C2WL[8]), -float64(samples[i-1].C2WL[9]), -float64(samples[i-1].C2WL[10]))
		f1 := norm3f(-float64(samples[i].C2WL[8]), -float64(samples[i].C2WL[9]), -float64(samples[i].C2WL[10]))
		dotF := clampf(f0[0]*f1[0]+f0[1]*f1[1]+f0[2]*f1[2], -1, 1)
		angDeg := math.Acos(dotF) * (180.0 / math.Pi)
		if step > 0.12 || angDeg > 12.0 {
			jumps++
			hasPrevVel = false
			continue
		}
		if dt > 0.002 && dt < 0.25 {
			vx, vy, vz := dx/dt, dy/dt, dz/dt
			spd := math.Sqrt(vx*vx + vy*vy + vz*vz)
			if spd > peakLin {
				peakLin = spd
			}
			hSpd := math.Hypot(vx, vz)
			if hSpd > 0.15 {
				hx, hz := vx/hSpd, vz/hSpd
				if !hasPrevVel {
					prevVel = [3]float64{hx, 0, hz}
					hasPrevVel = true
				} else if hx*prevVel[0]+hz*prevVel[2] < -0.5 {
					reversals++
					prevVel = [3]float64{hx, 0, hz}
				}
			}

			angDps := angDeg / dt
			if angDps > peakAng {
				peakAng = angDps
			}
		}
	}

	poseHz := 0.0
	if durSec > 0 {
		poseHz = float64(n-1) / durSec
	}
	rep.Cadence = ReplayCadence{
		Samples:          n,
		DurationSec:      durSec,
		PoseHz:           poseHz,
		GapP50Ms:         percentileFloat(gaps, 0.50),
		GapP95Ms:         percentileFloat(gaps, 0.95),
		GapP99Ms:         percentileFloat(gaps, 0.99),
		GapMaxMs:         percentileFloat(gaps, 1.00),
		GapsOver22Ms:     gaps22,
		PeakLinearMps:    peakLin,
		PeakAngularDps:   peakAng,
		SwayReversals:    reversals,
		TeleportOrResets: jumps,
	}

	// 2. Closed-loop comfort simulation: Baseline (rot-only, no pred) vs Current
	// using the EXACT canonical transport.CaptureLaw shared with live streaming.
	var law transport.CaptureLaw
	var smoothedRate float64
	var basePosMm, curPosMm []float64
	var baseRetArcm, curRetArcm []float64
	var baseOverMm, curOverMm []float64
	var effLats []float64
	sweepDepths := []float64{0.8, 1.4, depthM, 5.0}
	sweepBase := make([][]float64, len(sweepDepths))
	sweepCur := make([][]float64, len(sweepDepths))
	var baseCovered, curCovered, evalN, skippedTeleport int
	tEpoch := time.Unix(0, 0)

	for i := 0; i < n; i++ {
		if samples[i].RttMs > 0 && samples[i].RttMs < 500 {
			law.ObserveRTT(float64(samples[i].RttMs))
		}
		if i > 0 {
			dt := sampleDtSec(samples[i-1], samples[i])
			if dt > 0.002 && dt < 0.25 {
				f0 := norm3f(-float64(samples[i-1].C2WL[8]), -float64(samples[i-1].C2WL[9]), -float64(samples[i-1].C2WL[10]))
				f1 := norm3f(-float64(samples[i].C2WL[8]), -float64(samples[i].C2WL[9]), -float64(samples[i].C2WL[10]))
				dot := clampf(f0[0]*f1[0]+f0[1]*f1[1]+f0[2]*f1[2], -1, 1)
				angDps := math.Acos(dot) * (180.0 / math.Pi) / dt
				if angDps > smoothedRate {
					smoothedRate = 0.85*angDps + 0.15*smoothedRate
				} else {
					smoothedRate = 0.06*angDps + 0.94*smoothedRate
				}
			}
		}
		simNow := tEpoch.Add(time.Duration(samples[i].TMs * float64(time.Millisecond)))
		law.ObservePose(samples[i].C2WL, samples[i].SampleMs, simNow)

		// Find true recorded future pose at t_i + effective latency.
		effLatMs := latencyMs
		if useRecordedRTT && samples[i].RttMs > 0 {
			effLatMs = clampf(float64(samples[i].RttMs)+34.0, 35.0, 140.0)
		}
		effLats = append(effLats, effLatMs)
		dispC2W, dispProj, ok := samplePoseAtTime(samples, i, samples[i].TMs+effLatMs)
		if !ok {
			break
		}
		capC2W := samples[i].C2WL
		capProjBase := samples[i].ProjL
		if capProjBase[0] == 0 {
			capProjBase = defaultSymProj()
			dispProj = capProjBase
		}
		// Skip discrete snap-turn / teleport / recenter spans when evaluating smooth continuous sway.
		trueDx := float64(dispC2W[12] - capC2W[12])
		trueDy := float64(dispC2W[13] - capC2W[13])
		trueDz := float64(dispC2W[14] - capC2W[14])
		trueDist := math.Sqrt(trueDx*trueDx + trueDy*trueDy + trueDz*trueDz)
		fCap := norm3f(-float64(capC2W[8]), -float64(capC2W[9]), -float64(capC2W[10]))
		fDisp := norm3f(-float64(dispC2W[8]), -float64(dispC2W[9]), -float64(dispC2W[10]))
		spanAngDeg := math.Acos(clampf(fCap[0]*fDisp[0]+fCap[1]*fDisp[1]+fCap[2]*fDisp[2], -1, 1)) * (180.0 / math.Pi)
		if trueDist > 0.25 || spanAngDeg > 25.0 {
			skippedTeleport++
			continue
		}

		// --- Baseline: no host prediction, legacy 1.08 rotational-only overscan, rotational-only warp ---
		projBaseX := math.Abs(float64(capProjBase[0]))
		if projBaseX < 0.2 {
			projBaseX = controller.ProjBase0Default
		}
		baseOx := controller.OverscanFeedforward(projBaseX, controller.OverscanNeedXRad(smoothedRate, 0, 0, 0.065), 1.08, controller.OXCap)
		baseOy := math.Max(1.08, math.Min(controller.OYCap, 1.0+0.55*(baseOx-1.0)))
		baseCapProj := transport.ApplyOverscanShifted(capProjBase, float32(baseOx), float32(baseOy), 0, 0)
		HBase := computeHomographyGo(capC2W, baseCapProj, dispC2W, dispProj, 0) // 0 = rotational-only

		basePosMm = append(basePosMm, trueDist*1000.0)
		baseRetArcm = append(baseRetArcm, retinalErrorArcmin(capC2W, baseCapProj, dispC2W, dispProj, HBase, depthM))
		baseOverMm = append(baseOverMm, 0)
		if homographyCoversGo(HBase) {
			baseCovered++
		}

		// --- Current: exact canonical CaptureLaw + 90 Hz planar-parallax homography ---
		dec := law.Apply(capC2W, capProjBase, samples[i].C2WR, samples[i].ProjR, 0)
		predC2W := dec.LeftC2W
		curCapProj := dec.LeftProj
		HCur := computeHomographyGo(predC2W, curCapProj, dispC2W, dispProj, depthM)

		resDx := float64(dispC2W[12] - predC2W[12])
		resDy := float64(dispC2W[13] - predC2W[13])
		resDz := float64(dispC2W[14] - predC2W[14])
		resDist := math.Sqrt(resDx*resDx + resDy*resDy + resDz*resDz)
		curPosMm = append(curPosMm, resDist*1000.0)
		curRetArcm = append(curRetArcm, retinalErrorArcmin(predC2W, curCapProj, dispC2W, dispProj, HCur, depthM))

		for di, dm := range sweepDepths {
			sweepBase[di] = append(sweepBase[di], retinalErrorArcmin(capC2W, baseCapProj, dispC2W, dispProj, HBase, dm))
			sweepCur[di] = append(sweepCur[di], retinalErrorArcmin(predC2W, curCapProj, dispC2W, dispProj, HCur, dm))
		}

		overshoot := 0.0
		if resDist > trueDist {
			overshoot = (resDist - trueDist) * 1000.0
		}
		curOverMm = append(curOverMm, overshoot)
		if homographyCoversGo(HCur) {
			curCovered++
		} else if diagClips {
			var uMin, uMax, vMin, vMax = 1.0, 0.0, 1.0, 0.0
			for _, c := range [4][2]float64{{-1, -1}, {1, -1}, {-1, 1}, {1, 1}} {
				x := HCur[0]*c[0] + HCur[3]*c[1] + HCur[6]
				y := HCur[1]*c[0] + HCur[4]*c[1] + HCur[7]
				w := HCur[2]*c[0] + HCur[5]*c[1] + HCur[8]
				u, v := (x/w)*0.5+0.5, (y/w)*0.5+0.5
				if u < uMin {
					uMin = u
				}
				if u > uMax {
					uMax = u
				}
				if v < vMin {
					vMin = v
				}
				if v > vMax {
					vMax = v
				}
			}
			rCap := norm3f(float64(capC2W[0]), float64(capC2W[1]), float64(capC2W[2]))
			uCap := norm3f(float64(capC2W[4]), float64(capC2W[5]), float64(capC2W[6]))
			spanY := math.Asin(clampf((fDisp[0]-fCap[0])*rCap[0]+(fDisp[1]-fCap[1])*rCap[1]+(fDisp[2]-fCap[2])*rCap[2], -1, 1)) * (180 / math.Pi)
			spanP := math.Asin(clampf((fDisp[0]-fCap[0])*uCap[0]+(fDisp[1]-fCap[1])*uCap[1]+(fDisp[2]-fCap[2])*uCap[2], -1, 1)) * (180 / math.Pi)
			fmt.Printf("CLIP t=%.2fs ox=%.2f oy=%.2f shX=%.3f shY=%.3f | spanYaw=%+5.1f° spanPitch=%+5.1f° dist=%.0fmm | u=[%.3f,%.3f] v=[%.3f,%.3f]\n",
				samples[i].TMs/1000, dec.Overscan[0], dec.Overscan[1], dec.ShiftNDC[0], dec.ShiftNDC[1], spanY, spanP, trueDist*1000, uMin, uMax, vMin, vMax)
		}
		evalN++
	}

	covBase, covCur := 0.0, 0.0
	if evalN > 0 {
		covBase = 100.0 * float64(baseCovered) / float64(evalN)
		covCur = 100.0 * float64(curCovered) / float64(evalN)
	}
	baseArm := ReplayComfortArm{
		EvaluatedPairs:     evalN,
		PosLagP50Mm:        percentileFloat(basePosMm, 0.50),
		PosLagP95Mm:        percentileFloat(basePosMm, 0.95),
		PosLagMaxMm:        percentileFloat(basePosMm, 1.00),
		RetinalErrP50Arcm:  percentileFloat(baseRetArcm, 0.50),
		RetinalErrP95Arcm:  percentileFloat(baseRetArcm, 0.95),
		RetinalErrMaxArcm:  percentileFloat(baseRetArcm, 1.00),
		OvershootP95Mm:     percentileFloat(baseOverMm, 0.95),
		OvershootMaxMm:     percentileFloat(baseOverMm, 1.00),
		ViewportCoveredPct: covBase,
	}
	curArm := ReplayComfortArm{
		EvaluatedPairs:     evalN,
		PosLagP50Mm:        percentileFloat(curPosMm, 0.50),
		PosLagP95Mm:        percentileFloat(curPosMm, 0.95),
		PosLagMaxMm:        percentileFloat(curPosMm, 1.00),
		RetinalErrP50Arcm:  percentileFloat(curRetArcm, 0.50),
		RetinalErrP95Arcm:  percentileFloat(curRetArcm, 0.95),
		RetinalErrMaxArcm:  percentileFloat(curRetArcm, 1.00),
		OvershootP95Mm:     percentileFloat(curOverMm, 0.95),
		OvershootMaxMm:     percentileFloat(curOverMm, 1.00),
		ViewportCoveredPct: covCur,
	}

	posRed, retRed := 0.0, 0.0
	if baseArm.PosLagP95Mm > 1e-3 {
		posRed = 100.0 * (1.0 - curArm.PosLagP95Mm/baseArm.PosLagP95Mm)
	}
	if baseArm.RetinalErrP95Arcm > 1e-3 {
		retRed = 100.0 * (1.0 - curArm.RetinalErrP95Arcm/baseArm.RetinalErrP95Arcm)
	}

	sweep := make([]DepthErrorSummary, len(sweepDepths))
	for di, dm := range sweepDepths {
		bp := percentileFloat(sweepBase[di], 0.95)
		cp := percentileFloat(sweepCur[di], 0.95)
		red := 0.0
		if bp > 1e-3 {
			red = 100.0 * (1.0 - cp/bp)
		}
		sweep[di] = DepthErrorSummary{DepthM: dm, BaseP95Arcmin: bp, CurP95Arcmin: cp, ReductionPct: red}
	}

	latMode := "fixed"
	if useRecordedRTT {
		latMode = "recorded-rtt"
	}
	rep.Comfort = ReplayComfort{
		LatencyMode:        latMode,
		SimulatedLatencyMs: latencyMs,
		LatencyP50Ms:       percentileFloat(effLats, 0.50),
		LatencyP95Ms:       percentileFloat(effLats, 0.95),
		ParallaxDepthM:     depthM,
		Baseline:           baseArm,
		Current:            curArm,
		PosLagReductionPct: posRed,
		RetinalReductionPc: retRed,
		DepthSweep:         sweep,
	}

	if evalN == 0 {
		rep.OK = false
		if skippedTeleport > 0 {
			rep.Notes = append(rep.Notes, fmt.Sprintf("no pose pairs could be evaluated: every span skipped as a teleport (%d spans skipped as teleports/resets)", skippedTeleport))
		} else {
			rep.Notes = append(rep.Notes, fmt.Sprintf("no pose pairs could be evaluated: trace shorter than the simulated latency (%.1f ms)", latencyMs))
		}
	}
	if !isFiniteFloat64(baseArm.RetinalErrP95Arcm) || !isFiniteFloat64(curArm.RetinalErrP95Arcm) {
		rep.OK = false
		rep.Notes = append(rep.Notes, fmt.Sprintf("non-finite retinal p95 arcmin (baseline %v, current %v)", baseArm.RetinalErrP95Arcm, curArm.RetinalErrP95Arcm))
	}
	if !isFiniteFloat64(baseArm.ViewportCoveredPct) || !isFiniteFloat64(curArm.ViewportCoveredPct) {
		rep.OK = false
		rep.Notes = append(rep.Notes, fmt.Sprintf("non-finite viewport coverage %% (baseline %v, current %v)", baseArm.ViewportCoveredPct, curArm.ViewportCoveredPct))
	}
	if !isFiniteFloat64(latencyMs) || latencyMs < 0 {
		rep.OK = false
		rep.Notes = append(rep.Notes, fmt.Sprintf("invalid --latency-ms %v: must be finite and >= 0", latencyMs))
	}
	if !isFiniteFloat64(depthM) || depthM <= 0 {
		rep.OK = false
		rep.Notes = append(rep.Notes, fmt.Sprintf("invalid --depth %v: must be finite and > 0", depthM))
	}
	if curArm.RetinalErrP95Arcm > 5.0 {
		rep.OK = false
		rep.Notes = append(rep.Notes, fmt.Sprintf("planar-parallax retinal error p95 %.2f arcmin > 5.0 arcmin", curArm.RetinalErrP95Arcm))
	}
	if evalN > 0 && curArm.ViewportCoveredPct < 98.5 {
		rep.Notes = append(rep.Notes, fmt.Sprintf("viewport coverage %.2f%% (< 98.5%%) — check rapid combined sway+whip-pan corners", curArm.ViewportCoveredPct))
	}
	if rep.Cadence.GapP95Ms > 20.0 {
		rep.Notes = append(rep.Notes, fmt.Sprintf("recorded headset pose cadence p95 %.1f ms (> 20 ms) indicates uplink/RAF jitter", rep.Cadence.GapP95Ms))
	}
	return rep
}

// --- Stereo-pair accounting for live video replay ---
//
// The encoder reports each eye independently, and a dropped/failed eye still
// produces a callback (Status != 0 or an empty AU). A pair must therefore
// settle exactly once: completed when both eyes encode successfully, dropped
// as soon as either eye fails. Settling is signalled so warmup and final
// waits always finish, and every wait is bounded by a timeout.

const (
	replayWarmupPairTimeout = 10 * time.Second
	replayFinalPairTimeout  = 10 * time.Second
	replayURLDrainTimeout   = 150 * time.Millisecond
)

type replayPairState struct {
	start   time.Time
	eyes    uint8 // bitmask of successfully encoded eyes (0/1)
	generic int   // successes with an out-of-range Eye value
	bytes   uint64
	maxIDR  int
	deltaKB []float64
}

type replayPairStats struct {
	Completed       int
	Dropped         int
	WarmupCompleted int
	WarmupDropped   int
	Pending         int
	TotalBytes      uint64
	MaxIDRBytes     int
	DeltaBytes      []float64
	PairLatMs       []float64
	PacingMs        []float64
	LastPairDone    time.Time
}

type replayPairTracker struct {
	mu        sync.Mutex
	notify    chan struct{}
	pending   map[uint64]*replayPairState
	settled   map[uint64]struct{}
	measuring bool

	warmupCompleted int
	warmupDropped   int
	completed       int
	dropped         int
	totalBytes      uint64
	maxIDRBytes     int
	deltaBytes      []float64
	pairLatMs       []float64
	pacingMs        []float64
	lastPairDone    time.Time
}

func newReplayPairTracker(expected int) *replayPairTracker {
	if expected < 0 {
		expected = 0
	}
	return &replayPairTracker{
		notify:  make(chan struct{}, 1),
		pending: make(map[uint64]*replayPairState, expected),
		settled: make(map[uint64]struct{}, expected),
	}
}

func (t *replayPairTracker) signalLocked() {
	select {
	case t.notify <- struct{}{}:
	default:
	}
}

// Begin registers a submitted stereo pair as pending.
func (t *replayPairTracker) Begin(pairID uint64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, ok := t.settled[pairID]; ok {
		return
	}
	if _, ok := t.pending[pairID]; ok {
		return
	}
	t.pending[pairID] = &replayPairState{start: time.Now()}
}

// Abandon settles a pending pair as dropped (e.g. its submit was rejected).
// It is a no-op for unknown or already-settled pairs.
func (t *replayPairTracker) Abandon(pairID uint64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.settleDroppedLocked(pairID)
}

// ExpirePendingAsDropped settles every still-pending pair as dropped and
// returns how many were expired.
func (t *replayPairTracker) ExpirePendingAsDropped() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	n := len(t.pending)
	for pairID := range t.pending {
		t.settled[pairID] = struct{}{}
		if t.measuring {
			t.dropped++
		} else {
			t.warmupDropped++
		}
	}
	clear(t.pending)
	if n > 0 {
		t.signalLocked()
	}
	return n
}

// StartMeasuring discards warmup accounting and starts a fresh measurement
// phase. Frames for pairs begun before the transition are ignored afterwards
// because they are no longer pending.
func (t *replayPairTracker) StartMeasuring() {
	t.mu.Lock()
	defer t.mu.Unlock()
	clear(t.pending)
	clear(t.settled)
	t.measuring = true
	t.warmupCompleted = 0
	t.warmupDropped = 0
	t.completed = 0
	t.dropped = 0
	t.totalBytes = 0
	t.maxIDRBytes = 0
	t.deltaBytes = nil
	t.pairLatMs = nil
	t.pacingMs = nil
	t.lastPairDone = time.Time{}
	t.signalLocked()
}

// OnFrame is an encoder.FrameHandler. A failed or empty eye frame settles
// its pair as dropped; frames for an already-settled pair are ignored, so a
// pair settles exactly once even if both eyes fail.
func (t *replayPairTracker) OnFrame(f encoder.EncodedFrame) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, ok := t.settled[f.PairID]; ok {
		return
	}
	st, ok := t.pending[f.PairID]
	if !ok {
		if t.measuring {
			return // late/unknown frame; only begun pairs are measured
		}
		st = &replayPairState{start: time.Now()}
		t.pending[f.PairID] = st
	}
	if f.Status != 0 || len(f.AU) == 0 {
		t.settleDroppedLocked(f.PairID)
		return
	}
	// Successful eye: ignore a duplicate delivery for the same eye.
	if f.Eye == 0 || f.Eye == 1 {
		bit := uint8(1) << uint(f.Eye)
		if st.eyes&bit != 0 {
			return
		}
		st.eyes |= bit
	} else {
		st.generic++
	}
	st.bytes += uint64(len(f.AU))
	if f.IsKey {
		if len(f.AU) > st.maxIDR {
			st.maxIDR = len(f.AU)
		}
	} else {
		st.deltaKB = append(st.deltaKB, float64(len(f.AU))/1024.0)
	}
	if st.eyes != 0b11 && st.generic < 2 {
		return
	}
	t.settleCompletedLocked(f.PairID, st)
}

func (t *replayPairTracker) settleCompletedLocked(pairID uint64, st *replayPairState) {
	delete(t.pending, pairID)
	t.settled[pairID] = struct{}{}
	if t.measuring {
		now := time.Now()
		t.completed++
		t.totalBytes += st.bytes
		t.deltaBytes = append(t.deltaBytes, st.deltaKB...)
		if st.maxIDR > t.maxIDRBytes {
			t.maxIDRBytes = st.maxIDR
		}
		if !st.start.IsZero() {
			t.pairLatMs = append(t.pairLatMs, float64(now.Sub(st.start).Microseconds())/1000.0)
		}
		if !t.lastPairDone.IsZero() {
			t.pacingMs = append(t.pacingMs, float64(now.Sub(t.lastPairDone).Microseconds())/1000.0)
		}
		t.lastPairDone = now
	} else {
		t.warmupCompleted++
	}
	t.signalLocked()
}

func (t *replayPairTracker) settleDroppedLocked(pairID uint64) {
	if _, ok := t.pending[pairID]; !ok {
		return
	}
	delete(t.pending, pairID)
	t.settled[pairID] = struct{}{}
	if t.measuring {
		t.dropped++
	} else {
		t.warmupDropped++
	}
	t.signalLocked()
}

// Wait blocks until no pairs are pending or timeout expires.
func (t *replayPairTracker) Wait(timeout time.Duration) error {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		t.mu.Lock()
		pending := len(t.pending)
		t.mu.Unlock()
		if pending == 0 {
			return nil
		}
		select {
		case <-t.notify:
		case <-timer.C:
			t.mu.Lock()
			pending = len(t.pending)
			t.mu.Unlock()
			if pending == 0 {
				return nil
			}
			return fmt.Errorf("timed out after %s waiting for %d stereo pair(s) to finish encoding", timeout, pending)
		}
	}
}

func (t *replayPairTracker) WarmupCompleted() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.warmupCompleted
}

func (t *replayPairTracker) Stats() replayPairStats {
	t.mu.Lock()
	defer t.mu.Unlock()
	return replayPairStats{
		Completed:       t.completed,
		Dropped:         t.dropped,
		WarmupCompleted: t.warmupCompleted,
		WarmupDropped:   t.warmupDropped,
		Pending:         len(t.pending),
		TotalBytes:      t.totalBytes,
		MaxIDRBytes:     t.maxIDRBytes,
		DeltaBytes:      append([]float64(nil), t.deltaBytes...),
		PairLatMs:       append([]float64(nil), t.pairLatMs...),
		PacingMs:        append([]float64(nil), t.pacingMs...),
		LastPairDone:    t.lastPairDone,
	}
}

// submitReplayWarmupPair submits one warmup pair and waits (bounded) for it
// to settle. A rejected submit settles the pair as dropped instead of
// leaving the wait hanging. ErrBusy (the other eye of the previous pair may
// still be in flight when a failed eye settles its pair) is a dropped pair;
// any other submit error is returned.
func submitReplayWarmupPair(tracker *replayPairTracker, pairID uint64, submit func() error, timeout time.Duration) error {
	tracker.Begin(pairID)
	if err := submit(); err != nil {
		tracker.Abandon(pairID)
		if errors.Is(err, encoder.ErrBusy) {
			return nil
		}
		return fmt.Errorf("replay warmup submit pair %d: %w", pairID, err)
	}
	if err := tracker.Wait(timeout); err != nil {
		return fmt.Errorf("replay warmup pair %d: %w", pairID, err)
	}
	return nil
}

// applyReplayVideoOutcome folds a video result into the report: dropped
// pairs are noted, zero completed pairs fails the replay in both modes, a
// missed pacing budget fails GPU replay, and is only a warning for an
// external URL that did encode real frames.
func applyReplayVideoOutcome(rep *ReplayReport, urlMode bool) {
	if rep == nil || rep.Visual == nil {
		return
	}
	vis := rep.Visual
	if vis.DroppedPairs > 0 {
		rep.Notes = append(rep.Notes, fmt.Sprintf("dropped %d stereo pair(s) during video replay (failed or incomplete encode)", vis.DroppedPairs))
	}
	if vis.PairsEncoded == 0 {
		rep.OK = false
		rep.Notes = append(rep.Notes, "no stereo pairs completed encoding during video replay")
		return
	}
	if vis.Budget90HzOK {
		return
	}
	if urlMode {
		rep.Notes = append(rep.Notes, fmt.Sprintf("External WebXR URL pacing %.1f FPS (p95 %.2f ms) — scene GPU-bound on host", vis.StereoFPS, vis.PacingP95Ms))
	} else {
		rep.OK = false
		rep.Notes = append(rep.Notes, fmt.Sprintf("GPU+HEVC pacing p95 %.2f ms / %.1f FPS missed 90 Hz budget", vis.PacingP95Ms, vis.StereoFPS))
	}
}

func replayThroughGPU(samples []transport.TraceSample, scenePath string, raster encoder.Raster, bitrateMbps, maxFrames int) (*ReplayVisual, error) {
	w, h, err := raster.Dimensions()
	if err != nil {
		return nil, err
	}
	count := len(samples)
	if maxFrames > 0 && count > maxFrames {
		count = maxFrames
	}

	tracker := newReplayPairTracker(count)

	ecfg := encoder.DefaultConfig()
	ecfg.Raster = raster
	ecfg.BitrateMbpsPerEye = bitrateMbps
	// Replay always drives fovK=0.40 on the PBR scene. Decouple NV12 to 1536.
	if scenePath != "" && raster == encoder.Raster1792x1792 {
		ecfg.FoveatedEncode = true
	}

	enc, err := encoder.Open(ecfg, tracker.OnFrame)
	if err != nil {
		return nil, err
	}
	logEncoderStartupReport(slog.Default(), enc.StartupReport())
	defer func() { _ = enc.Close() }()

	mode := "metal-demo-room"
	useScene := false
	if scenePath != "" {
		if err := enc.LoadScene(scenePath); err != nil {
			return nil, err
		}
		mode = scenePath
		useScene = true
	}

	// Warm up VideoToolbox & Metal pipelines with 45 pairs before measuring.
	for i := 0; i < 45 && i < count; i++ {
		s := samples[i]
		pL, pR := s.ProjL, s.ProjR
		if pL[0] == 0 {
			pL = defaultSymProj()
			pR = pL
		}
		scene := encoder.DemoSceneParams{TimeSec: float32(i) / 90.0, FovK: 0.40, FovCx: 0.5, FovCy: 0.5}
		pairID := uint64(i + 1)
		submit := func() error {
			if useScene {
				return enc.SubmitScenePair(pairID, int64(i)*11111, scene, s.C2WL, pL, s.C2WR, pR)
			}
			return enc.SubmitDemoPair(pairID, int64(i)*11111, scene, s.C2WL, pL, s.C2WR, pR)
		}
		if err := submitReplayWarmupPair(tracker, pairID, submit, replayWarmupPairTimeout); err != nil {
			return nil, err
		}
	}

	// Reset stats after warmup and replay the recorded trajectory at fixed 90 Hz cadence.
	tracker.StartMeasuring()

	enc.RequestKeyframe()
	var gpuLaw transport.CaptureLaw
	tEpoch := time.Unix(0, 0)
	t0 := time.Now()
	const period = time.Second / 90
	nextTick := t0
	for i := 0; i < count; i++ {
		if wait := time.Until(nextTick); wait > 2*time.Millisecond {
			time.Sleep(wait - 1500*time.Microsecond)
		}
		for time.Now().Before(nextTick) {
		}
		s := samples[i]
		pL, pR := s.ProjL, s.ProjR
		if pL[0] == 0 {
			pL = defaultSymProj()
			pR = pL
		}
		if s.RttMs > 0 {
			gpuLaw.ObserveRTT(float64(s.RttMs))
		}
		gpuLaw.ObservePose(s.C2WL, s.SampleMs, tEpoch.Add(time.Duration(s.TMs*float64(time.Millisecond))))
		dec := gpuLaw.Apply(s.C2WL, pL, s.C2WR, pR, 0)
		pid := uint64(1000 + i)
		tracker.Begin(pid)
		fovK := s.FovK
		if fovK <= 0 {
			fovK = 0.40
		}
		scene := encoder.DemoSceneParams{TimeSec: float32(s.TMs / 1000.0), FovK: fovK, FovCx: 0.5, FovCy: 0.5}
		var subErr error
		if useScene {
			subErr = enc.SubmitScenePair(pid, int64(i)*11111, scene, dec.LeftC2W, dec.LeftProj, dec.RightC2W, dec.RightProj)
		} else {
			subErr = enc.SubmitDemoPair(pid, int64(i)*11111, scene, dec.LeftC2W, dec.LeftProj, dec.RightC2W, dec.RightProj)
		}
		if subErr != nil {
			tracker.Abandon(pid)
		}
		nextTick = nextTick.Add(period)
	}
	if err := tracker.Wait(replayFinalPairTimeout); err != nil {
		return nil, err
	}
	elapsed := time.Since(t0).Seconds()

	stats := tracker.Stats()
	return finalizeVisualStats(mode, w, h, bitrateMbps, stats.Completed, stats.Dropped, elapsed, stats.TotalBytes, stats.MaxIDRBytes, stats.DeltaBytes, stats.PacingMs, stats.PairLatMs), nil
}

// replayThroughURL replays a normalized 90 Hz 6-DoF trace through ANY external
// WebXR URL via headless Chromium + urlbridge + VideoToolbox HEVC and scores
// real stereo FPS, pacing, pipeline latency, and HEVC quality identically.
func replayThroughURL(samples []transport.TraceSample, rawURL string, w, h, bitrateMbps, maxFrames int) (*ReplayVisual, error) {
	count := len(samples)
	if maxFrames > 0 && count > maxFrames {
		count = maxFrames
	}

	tracker := newReplayPairTracker(count)

	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn}))
	bridge, err := urlbridge.New(urlbridge.Config{
		TargetURL:         rawURL,
		EyeWidth:          w,
		EyeHeight:         h,
		BitrateMbpsPerEye: bitrateMbps,
		AutoEnterVR:       true,
		Logger:            logger,
		OnFrame:           tracker.OnFrame,
	})
	if err != nil {
		return nil, err
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	defer func() { _ = ln.Close() }()
	mux := http.NewServeMux()
	mux.Handle("/api/url-bridge", bridge.Handler())
	httpSrv := &http.Server{Handler: mux}
	go func() { _ = httpSrv.Serve(ln) }()
	defer func() {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer shutCancel()
		_ = httpSrv.Shutdown(shutCtx)
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	wsURL := fmt.Sprintf("ws://%s/api/url-bridge", ln.Addr().String())
	if err := bridge.StartWithWSURL(ctx, wsURL); err != nil {
		return nil, err
	}
	defer func() { _ = bridge.Close() }()

	// Wait up to 12 s for headless Chromium WebXR page to connect to the bridge WebSocket.
	var zeroHands [2]encoder.HandState
	readyDeadline := time.Now().Add(12 * time.Second)
	connected := false
	for time.Now().Before(readyDeadline) {
		s := samples[0]
		pL, pR := s.ProjL, s.ProjR
		if pL[0] == 0 {
			pL = defaultSymProj()
			pR = pL
		}
		if bridge.PushPose(1, 1, s.C2WL, pL, s.C2WR, pR, &zeroHands) {
			connected = true
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !connected {
		return nil, fmt.Errorf("external WebXR URL %q did not connect to urlbridge within 12s", rawURL)
	}

	// Warm up page shaders & WebCodecs until >= 20 real stereo pairs have encoded
	// (up to 10s), so measurement reflects steady-state XR fluidity, not page load.
	warmDeadline := time.Now().Add(10 * time.Second)
	for i := 0; time.Now().Before(warmDeadline); i++ {
		if tracker.WarmupCompleted() >= 20 {
			break
		}
		s := samples[i%len(samples)]
		pL, pR := s.ProjL, s.ProjR
		if pL[0] == 0 {
			pL = defaultSymProj()
			pR = pL
		}
		bridge.PushPose(uint64(i+2), uint32(i+2), s.C2WL, pL, s.C2WR, pR, &zeroHands)
		time.Sleep(16 * time.Millisecond)
	}

	tracker.StartMeasuring()
	bridge.RequestIDR()

	var urlLaw transport.CaptureLaw
	tEpochURL := time.Unix(0, 0)
	t0 := time.Now()
	const period = time.Second / 90
	nextTick := t0
	for i := 0; i < count; i++ {
		if wait := time.Until(nextTick); wait > 2*time.Millisecond {
			time.Sleep(wait - 1500*time.Microsecond)
		}
		for time.Now().Before(nextTick) {
		}
		s := samples[i]
		pL, pR := s.ProjL, s.ProjR
		if pL[0] == 0 {
			pL = defaultSymProj()
			pR = pL
		}
		if s.RttMs > 0 {
			urlLaw.ObserveRTT(float64(s.RttMs))
		}
		urlLaw.ObservePose(s.C2WL, s.SampleMs, tEpochURL.Add(time.Duration(s.TMs*float64(time.Millisecond))))
		dec := urlLaw.Apply(s.C2WL, pL, s.C2WR, pR, 0)
		pid := uint64(2000 + i)
		tracker.Begin(pid)
		if !bridge.PushPose(pid, uint32(2000+i), dec.LeftC2W, dec.LeftProj, dec.RightC2W, dec.RightProj, &zeroHands) {
			tracker.Abandon(pid)
		}
		nextTick = nextTick.Add(period)
	}
	// Wait up to 150 ms for the final in-flight stereo pairs, then compute FPS
	// strictly up to lastPairDone (not counting trailing idle drain sleep).
	// Pairs still pending at the deadline never produced both eyes: count
	// them dropped. A slow URL with real frames stays a warning, not an error.
	if err := tracker.Wait(replayURLDrainTimeout); err != nil {
		tracker.ExpirePendingAsDropped()
	}

	stats := tracker.Stats()
	elapsed := time.Since(t0).Seconds()
	if !stats.LastPairDone.IsZero() && stats.LastPairDone.After(t0) {
		elapsed = stats.LastPairDone.Sub(t0).Seconds()
	}
	return finalizeVisualStats(rawURL, w, h, bitrateMbps, stats.Completed, stats.Dropped, elapsed, stats.TotalBytes, stats.MaxIDRBytes, stats.DeltaBytes, stats.PacingMs, stats.PairLatMs), nil
}

func finalizeVisualStats(mode string, w, h, bitrateMbps, completed, dropped int, elapsed float64, totalBytes uint64, maxIDRBytes int, deltaBytes, pacingMs, pairLatMs []float64) *ReplayVisual {
	within90 := 0
	for _, ms := range pacingMs {
		if ms <= 12.5 {
			within90++
		}
	}
	withinPct := 0.0
	if len(pacingMs) > 0 {
		withinPct = 100.0 * float64(within90) / float64(len(pacingMs))
	}
	fps := 0.0
	if elapsed > 0 {
		fps = float64(completed) / elapsed
	}
	actualMbpsEye := 0.0
	if elapsed > 0 {
		actualMbpsEye = (float64(totalBytes) * 8.0 / 2.0) / elapsed / 1e6
	}
	bpp := 0.0
	if completed > 0 {
		bpp = (float64(totalBytes) * 8.0 / 2.0) / (float64(completed) * float64(w) * float64(h))
	}
	paceP95 := percentileFloat(pacingMs, 0.95)
	pipeP95 := percentileFloat(pairLatMs, 0.95)
	return &ReplayVisual{
		Mode:          mode,
		Raster:        fmt.Sprintf("%dx%d", w, h),
		TargetMbps:    bitrateMbps,
		PairsEncoded:  completed,
		DroppedPairs:  dropped,
		StereoFPS:     fps,
		PacingP50Ms:   percentileFloat(pacingMs, 0.50),
		PacingP95Ms:   paceP95,
		PacingP99Ms:   percentileFloat(pacingMs, 0.99),
		Within90HzPct: withinPct,
		PipelineP50Ms: percentileFloat(pairLatMs, 0.50),
		PipelineP95Ms: pipeP95,
		ActualMbpsEye: actualMbpsEye,
		DeltaAUP50KB:  percentileFloat(deltaBytes, 0.50),
		DeltaAUP95KB:  percentileFloat(deltaBytes, 0.95),
		MaxIDRKB:      float64(maxIDRBytes) / 1024.0,
		BitsPerPixel:  bpp,
		Budget90HzOK:  fps >= 85.0 && paceP95 <= 14.5 && pipeP95 <= 25.0,
	}
}

// --- Pure Go port of Quest 3 homography & exact retinal error calculation ---

func samplePoseAtTime(samples []transport.TraceSample, startIdx int, targetTMs float64) ([16]float32, [16]float32, bool) {
	j := startIdx
	for j < len(samples) && samples[j].TMs < targetTMs {
		j++
	}
	if j >= len(samples) {
		return [16]float32{}, [16]float32{}, false
	}
	if j == 0 || samples[j].TMs == targetTMs {
		return samples[j].C2WL, samples[j].ProjL, true
	}
	t0, t1 := samples[j-1].TMs, samples[j].TMs
	if t1 <= t0 {
		return samples[j].C2WL, samples[j].ProjL, true
	}
	u := float32((targetTMs - t0) / (t1 - t0))
	a, b := samples[j-1].C2WL, samples[j].C2WL
	out := b
	out[12] = a[12] + u*(b[12]-a[12])
	out[13] = a[13] + u*(b[13]-a[13])
	out[14] = a[14] + u*(b[14]-a[14])
	c2 := norm3f(
		float64(a[8]+u*(b[8]-a[8])),
		float64(a[9]+u*(b[9]-a[9])),
		float64(a[10]+u*(b[10]-a[10])),
	)
	c1Raw := norm3f(
		float64(a[4]+u*(b[4]-a[4])),
		float64(a[5]+u*(b[5]-a[5])),
		float64(a[6]+u*(b[6]-a[6])),
	)
	c0 := norm3f(
		c1Raw[1]*c2[2]-c1Raw[2]*c2[1],
		c1Raw[2]*c2[0]-c1Raw[0]*c2[2],
		c1Raw[0]*c2[1]-c1Raw[1]*c2[0],
	)
	c1 := norm3f(
		c2[1]*c0[2]-c2[2]*c0[1],
		c2[2]*c0[0]-c2[0]*c0[2],
		c2[0]*c0[1]-c2[1]*c0[0],
	)
	out[0], out[1], out[2] = float32(c0[0]), float32(c0[1]), float32(c0[2])
	out[4], out[5], out[6] = float32(c1[0]), float32(c1[1]), float32(c1[2])
	out[8], out[9], out[10] = float32(c2[0]), float32(c2[1]), float32(c2[2])
	return out, samples[j].ProjL, true
}

func computeHomographyGo(capC2W, capProj, curC2W, curProj [16]float32, refDepthM float64) [9]float64 {
	invCur, ok := mat4Inverse64(curProj)
	if !ok {
		return [9]float64{1, 0, 0, 0, 1, 0, 0, 0, 1}
	}
	A := [3][3]float64{
		norm3f(float64(capC2W[0]), float64(capC2W[1]), float64(capC2W[2])),
		norm3f(float64(capC2W[4]), float64(capC2W[5]), float64(capC2W[6])),
		norm3f(float64(capC2W[8]), float64(capC2W[9]), float64(capC2W[10])),
	}
	B := [3][3]float64{
		norm3f(float64(curC2W[0]), float64(curC2W[1]), float64(curC2W[2])),
		norm3f(float64(curC2W[4]), float64(curC2W[5]), float64(curC2W[6])),
		norm3f(float64(curC2W[8]), float64(curC2W[9]), float64(curC2W[10])),
	}
	var R [16]float64
	R[15] = 1
	for r := 0; r < 3; r++ {
		for c := 0; c < 3; c++ {
			R[c*4+r] = A[r][0]*B[c][0] + A[r][1]*B[c][1] + A[r][2]*B[c][2]
		}
	}
	if refDepthM > 0.2 {
		dx := float64(curC2W[12] - capC2W[12])
		dy := float64(curC2W[13] - capC2W[13])
		dz := float64(curC2W[14] - capC2W[14])
		dist := math.Sqrt(dx*dx + dy*dy + dz*dz)
		if dist > 1e-6 && dist < 0.75 {
			tx := A[0][0]*dx + A[0][1]*dy + A[0][2]*dz
			ty := A[1][0]*dx + A[1][1]*dy + A[1][2]*dz
			tz := A[2][0]*dx + A[2][1]*dy + A[2][2]*dz
			tLen := math.Sqrt(tx*tx + ty*ty + tz*tz)
			if tLen > 0.18 {
				sc := 0.18 / tLen
				tx *= sc
				ty *= sc
				tz *= sc
			}
			invD := 1.0 / refDepthM
			R[8] -= tx * invD
			R[9] -= ty * invD
			R[10] -= tz * invD
		}
	}
	var capP64 [16]float64
	for i := 0; i < 16; i++ {
		capP64[i] = float64(capProj[i])
	}
	M := mat4Mul64(capP64, mat4Mul64(R, invCur))
	return [9]float64{
		M[0], M[1], M[3],
		M[4], M[5], M[7],
		M[12] - M[8], M[13] - M[9], M[15] - M[11],
	}
}

func retinalErrorArcmin(capC2W, capProj, curC2W, curProj [16]float32, h [9]float64, depthM float64) float64 {
	fwdCur := norm3f(-float64(curC2W[8]), -float64(curC2W[9]), -float64(curC2W[10]))
	wx := float64(curC2W[12]) + depthM*fwdCur[0]
	wy := float64(curC2W[13]) + depthM*fwdCur[1]
	wz := float64(curC2W[14]) + depthM*fwdCur[2]

	A := [3][3]float64{
		norm3f(float64(capC2W[0]), float64(capC2W[1]), float64(capC2W[2])),
		norm3f(float64(capC2W[4]), float64(capC2W[5]), float64(capC2W[6])),
		norm3f(float64(capC2W[8]), float64(capC2W[9]), float64(capC2W[10])),
	}
	dx, dy, dz := wx-float64(capC2W[12]), wy-float64(capC2W[13]), wz-float64(capC2W[14])
	cx := A[0][0]*dx + A[0][1]*dy + A[0][2]*dz
	cy := A[1][0]*dx + A[1][1]*dy + A[1][2]*dz
	cz := A[2][0]*dx + A[2][1]*dy + A[2][2]*dz
	if cz >= -1e-4 {
		return 0
	}
	trueClipX := float64(capProj[0])*cx + float64(capProj[4])*cy + float64(capProj[8])*cz
	trueClipY := float64(capProj[1])*cx + float64(capProj[5])*cy + float64(capProj[9])*cz
	trueClipW := float64(capProj[3])*cx + float64(capProj[7])*cy + float64(capProj[11])*cz
	if math.Abs(trueClipW) < 1e-6 {
		return 0
	}
	trueNdcX := trueClipX / trueClipW
	trueNdcY := trueClipY / trueClipW

	curCenterNdcX := -float64(curProj[8])
	curCenterNdcY := -float64(curProj[9])
	hx := h[0]*curCenterNdcX + h[3]*curCenterNdcY + h[6]
	hy := h[1]*curCenterNdcX + h[4]*curCenterNdcY + h[7]
	hw := h[2]*curCenterNdcX + h[5]*curCenterNdcY + h[8]
	if hw <= 1e-6 {
		return 0
	}
	sampNdcX := hx / hw
	sampNdcY := hy / hw

	fx := math.Abs(float64(capProj[0]))
	fy := math.Abs(float64(capProj[5]))
	if fx < 0.1 {
		fx = 1.0
	}
	if fy < 0.1 {
		fy = 1.0
	}
	angX := math.Atan((sampNdcX - trueNdcX) / fx)
	angY := math.Atan((sampNdcY - trueNdcY) / fy)
	angRad := math.Sqrt(angX*angX + angY*angY)
	return angRad * (180.0 / math.Pi) * 60.0
}

func homographyCoversGo(h [9]float64) bool {
	corners := [4][2]float64{{-1, -1}, {1, -1}, {-1, 1}, {1, 1}}
	for _, c := range corners {
		x := h[0]*c[0] + h[3]*c[1] + h[6]
		y := h[1]*c[0] + h[4]*c[1] + h[7]
		w := h[2]*c[0] + h[5]*c[1] + h[8]
		if w <= 1e-9 {
			return false
		}
		u := (x/w)*0.5 + 0.5
		v := (y/w)*0.5 + 0.5
		if u < 0 || u > 1 || v < 0 || v > 1 {
			return false
		}
	}
	return true
}

// reorderFlagsFirst moves flag tokens ahead of positional args so
// `opencloudxr replay trace.jsonl.gz --recorded-rtt` works naturally.
func reorderFlagsFirst(fs *flag.FlagSet, args []string) []string {
	var flags, pos []string
	boolFlags := map[string]bool{}
	fs.VisitAll(func(f *flag.Flag) {
		if bf, ok := f.Value.(interface{ IsBoolFlag() bool }); ok && bf.IsBoolFlag() {
			boolFlags[f.Name] = true
		}
	})
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			pos = append(pos, args[i+1:]...)
			break
		}
		if strings.HasPrefix(a, "-") && len(a) > 1 {
			flags = append(flags, a)
			name := strings.TrimLeft(a, "-")
			if !strings.Contains(name, "=") && !boolFlags[name] && i+1 < len(args) {
				i++
				flags = append(flags, args[i])
			}
		} else {
			pos = append(pos, a)
		}
	}
	return append(flags, pos...)
}

func defaultSymProj() [16]float32 {
	return [16]float32{
		1.0, 0, 0, 0,
		0, 1.0, 0, 0,
		0, 0, -1.001, -1.0,
		0, 0, -0.10005, 0,
	}
}

func norm3f(x, y, z float64) [3]float64 {
	l := math.Sqrt(x*x + y*y + z*z)
	if l < 1e-12 {
		return [3]float64{0, 0, 1}
	}
	return [3]float64{x / l, y / l, z / l}
}

func clampf(v, lo, hi float64) float64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func mat4Mul64(a, b [16]float64) [16]float64 {
	var o [16]float64
	for c := 0; c < 4; c++ {
		for r := 0; r < 4; r++ {
			o[c*4+r] = a[0*4+r]*b[c*4+0] + a[1*4+r]*b[c*4+1] + a[2*4+r]*b[c*4+2] + a[3*4+r]*b[c*4+3]
		}
	}
	return o
}

func mat4Inverse64(m [16]float32) ([16]float64, bool) {
	var a, inv [16]float64
	for i := 0; i < 16; i++ {
		a[i] = float64(m[i])
	}
	inv[0], inv[5], inv[10], inv[15] = 1, 1, 1, 1
	for col := 0; col < 4; col++ {
		piv := col
		maxV := math.Abs(a[col*4+col])
		for r := col + 1; r < 4; r++ {
			if v := math.Abs(a[col*4+r]); v > maxV {
				maxV = v
				piv = r
			}
		}
		if maxV <= 1e-18 {
			return inv, false
		}
		if piv != col {
			for c := 0; c < 4; c++ {
				a[c*4+col], a[c*4+piv] = a[c*4+piv], a[c*4+col]
				inv[c*4+col], inv[c*4+piv] = inv[c*4+piv], inv[c*4+col]
			}
		}
		d := a[col*4+col]
		for c := 0; c < 4; c++ {
			a[c*4+col] /= d
			inv[c*4+col] /= d
		}
		for r := 0; r < 4; r++ {
			if r == col {
				continue
			}
			f := a[col*4+r]
			if f != 0 {
				for c := 0; c < 4; c++ {
					a[c*4+r] -= f * a[c*4+col]
					inv[c*4+r] -= f * inv[c*4+col]
				}
			}
		}
	}
	return inv, true
}

func isFiniteFloat64(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0)
}

func percentileFloat(xs []float64, p float64) float64 {
	if len(xs) == 0 {
		return 0
	}
	cp := append([]float64(nil), xs...)
	sort.Float64s(cp)
	idx := int(math.Floor(p * float64(len(cp)-1)))
	if idx < 0 {
		idx = 0
	}
	if idx >= len(cp) {
		idx = len(cp) - 1
	}
	return cp[idx]
}

func formatReplayReport(r ReplayReport) string {
	verdict := "PASS"
	if !r.OK {
		verdict = "FAIL"
	}
	out := fmt.Sprintf("opencloudxr replay — 6-DoF Motion Comfort & Visual Quality Scorecard [%s]\n", verdict)
	out += fmt.Sprintf("  Trace:             %s\n", r.TracePath)
	if r.TargetMode != "" {
		normLabel := "raw coordinates"
		if r.Normalized {
			normLabel = "spawn-normalized portable trajectory"
		}
		out += fmt.Sprintf("  Target Scene:      %s (%s)\n", r.TargetMode, normLabel)
	}
	if r.Meta.Scene != "" {
		out += fmt.Sprintf("  Recorded Scene:    %s (%dx%d @ %d Mbps/eye)\n", r.Meta.Scene, r.Meta.Width, r.Meta.Height, r.Meta.Bitrate)
	}
	out += fmt.Sprintf("  Cadence:           %d poses over %.2fs (%.1f Hz) | gap p50=%.1fms p95=%.1fms max=%.1fms (>22ms: %d)\n",
		r.Cadence.Samples, r.Cadence.DurationSec, r.Cadence.PoseHz,
		r.Cadence.GapP50Ms, r.Cadence.GapP95Ms, r.Cadence.GapMaxMs, r.Cadence.GapsOver22Ms)
	out += fmt.Sprintf("  Motion Profile:    peak sway=%.2f m/s | peak turn=%.0f deg/s | reversals=%d | teleports/resets=%d\n\n",
		r.Cadence.PeakLinearMps, r.Cadence.PeakAngularDps, r.Cadence.SwayReversals, r.Cadence.TeleportOrResets)

	b, c := r.Comfort.Baseline, r.Comfort.Current
	latLabel := fmt.Sprintf("%.0f ms MTP Latency", r.Comfort.SimulatedLatencyMs)
	if r.Comfort.LatencyMode == "recorded-rtt" {
		latLabel = fmt.Sprintf("Recorded RTT+34ms (p50=%.1fms p95=%.1fms)", r.Comfort.LatencyP50Ms, r.Comfort.LatencyP95Ms)
	}
	out += fmt.Sprintf("  Closed-Loop Comfort @ %s (ref plane %.1f m, %d evaluated pairs):\n",
		latLabel, r.Comfort.ParallaxDepthM, c.EvaluatedPairs)
	out += fmt.Sprintf("    %-28s  %-18s  %-18s  %s\n", "Metric", "Before (Rot-Only)", "After (6-DoF+Pred)", "Delta")
	out += fmt.Sprintf("    %-28s  %-18s  %-18s  %s\n", "----------------------------", "------------------", "------------------", "----------")
	out += fmt.Sprintf("    %-28s  p50=%4.1f p95=%4.1f  p50=%4.1f p95=%4.1f  -%4.1f%%\n",
		"3D Positional Lag (mm)", b.PosLagP50Mm, b.PosLagP95Mm, c.PosLagP50Mm, c.PosLagP95Mm, r.Comfort.PosLagReductionPct)
	out += fmt.Sprintf("    %-28s  p50=%4.1f p95=%4.1f  p50=%4.2f p95=%4.2f  -%4.1f%%\n",
		"Retinal VOR Error (arcmin)", b.RetinalErrP50Arcm, b.RetinalErrP95Arcm, c.RetinalErrP50Arcm, c.RetinalErrP95Arcm, r.Comfort.RetinalReductionPc)
	out += fmt.Sprintf("    %-28s  p95=%4.1f max=%4.1f  p95=%4.1f max=%4.1f\n",
		"Reversal Overshoot (mm)", b.OvershootP95Mm, b.OvershootMaxMm, c.OvershootP95Mm, c.OvershootMaxMm)
	out += fmt.Sprintf("    %-28s  %6.2f%%             %6.2f%%\n",
		"Border-Free Viewport (%)", b.ViewportCoveredPct, c.ViewportCoveredPct)

	if len(r.Comfort.DepthSweep) > 0 {
		out += "\n  Multi-Depth Retinal VOR Error Sweep (p95 arcmin across near -> far objects):\n"
		for _, ds := range r.Comfort.DepthSweep {
			out += fmt.Sprintf("    @ %3.1f m:  Before=%5.1f'  ->  After=%5.2f'  (-%4.1f%%)\n",
				ds.DepthM, ds.BaseP95Arcmin, ds.CurP95Arcmin, ds.ReductionPct)
		}
	}

	if r.Visual != nil {
		v := r.Visual
		status := "PASS"
		if !v.Budget90HzOK {
			status = "WARN"
		}
		out += fmt.Sprintf("\n  Live GPU + VideoToolbox HEVC Replay [%s]:\n", status)
		out += fmt.Sprintf("    Mode / Raster:     %s (%s @ target %d Mbps/eye)\n", v.Mode, v.Raster, v.TargetMbps)
		out += fmt.Sprintf("    Frame Pacing:      %.1f stereo FPS | inter-frame p50=%.2fms p95=%.2fms p99=%.2fms | <=12.5ms: %.1f%%\n",
			v.StereoFPS, v.PacingP50Ms, v.PacingP95Ms, v.PacingP99Ms, v.Within90HzPct)
		out += fmt.Sprintf("    Pipeline Latency:  2-stage GPU+HEVC p50=%.2fms p95=%.2fms\n",
			v.PipelineP50Ms, v.PipelineP95Ms)
		out += fmt.Sprintf("    Visual / HEVC:     actual=%.1f Mbps/eye (%.3f bpp) | delta AU p50=%.1fKB p95=%.1fKB | max IDR=%.1fKB\n",
			v.ActualMbpsEye, v.BitsPerPixel, v.DeltaAUP50KB, v.DeltaAUP95KB, v.MaxIDRKB)
	}
	if len(r.Notes) > 0 {
		out += "\n  Notes:\n"
		for _, note := range r.Notes {
			out += "    - " + note + "\n"
		}
	}
	return out
}
