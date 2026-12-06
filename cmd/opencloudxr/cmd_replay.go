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
	SimulatedLatencyMs float64             `json:"simulated_latency_ms"`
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
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return errors.New("usage: opencloudxr replay [flags] <trace.jsonl[.gz]>")
	}
	tracePath := fs.Arg(0)

	meta, samples, err := transport.LoadTrace(tracePath)
	if err != nil {
		return fmt.Errorf("replay: load trace: %w", err)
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

	rep := analyzeTrace(tracePath, meta, replaySamples, *latencyMs, *depthM)
	rep.TargetMode = targetMode
	rep.Normalized = doNormalize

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
		if !vis.Budget90HzOK {
			rep.Notes = append(rep.Notes, fmt.Sprintf("External WebXR URL pacing %.1f FPS (p95 %.2f ms) — scene GPU-bound on host", vis.StereoFPS, vis.PacingP95Ms))
		}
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
		if !vis.Budget90HzOK {
			rep.OK = false
			rep.Notes = append(rep.Notes, fmt.Sprintf("GPU+HEVC pacing p95 %.2f ms / %.1f FPS missed 90 Hz budget", vis.PacingP95Ms, vis.StereoFPS))
		}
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
	rep := ReplayReport{
		TracePath: path,
		Meta:      meta,
		OK:        true,
	}

	// 1. Cadence & motion profile.
	n := len(samples)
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
	// (RTT-aware damped pred + per-axis yaw/pitch/accel directional overscan + 90 Hz planar-parallax).
	var smoothedVel [3]float64
	var smoothedRate, smoothedLat float64
	var smoothedYaw, smoothedPitch, smoothedYawAcc, smoothedPitchAcc float64
	var heldOx, heldOy float64
	rttEmaS := 0.018
	var basePosMm, curPosMm []float64
	var baseRetArcm, curRetArcm []float64
	var baseOverMm, curOverMm []float64
	sweepDepths := []float64{0.8, 1.4, depthM, 5.0}
	sweepBase := make([][]float64, len(sweepDepths))
	sweepCur := make([][]float64, len(sweepDepths))
	var baseCovered, curCovered, evalN int

	for i := 0; i < n; i++ {
		if samples[i].RttMs > 0 && samples[i].RttMs < 500 {
			rttS := float64(samples[i].RttMs) / 1000.0
			rttEmaS += 0.15 * (rttS - rttEmaS)
		}
		if i > 0 {
			dt := sampleDtSec(samples[i-1], samples[i])
			if dt > 0.002 && dt < 0.25 {
				f0 := norm3f(-float64(samples[i-1].C2WL[8]), -float64(samples[i-1].C2WL[9]), -float64(samples[i-1].C2WL[10]))
				f1 := norm3f(-float64(samples[i].C2WL[8]), -float64(samples[i].C2WL[9]), -float64(samples[i].C2WL[10]))
				right := norm3f(float64(samples[i].C2WL[0]), float64(samples[i].C2WL[1]), float64(samples[i].C2WL[2]))
				up := norm3f(float64(samples[i].C2WL[4]), float64(samples[i].C2WL[5]), float64(samples[i].C2WL[6]))
				dot := clampf(f0[0]*f1[0]+f0[1]*f1[1]+f0[2]*f1[2], -1, 1)
				angDeg := math.Acos(dot) * (180.0 / math.Pi)
				angDps := angDeg / dt

				dfx, dfy, dfz := f1[0]-f0[0], f1[1]-f0[1], f1[2]-f0[2]
				yawDps := math.Asin(clampf(dfx*right[0]+dfy*right[1]+dfz*right[2], -1, 1)) * (180.0 / math.Pi) / dt
				pitchDps := math.Asin(clampf(dfx*up[0]+dfy*up[1]+dfz*up[2], -1, 1)) * (180.0 / math.Pi) / dt

				if angDps > smoothedRate {
					smoothedRate = 0.85*angDps + 0.15*smoothedRate
				} else {
					smoothedRate = 0.06*angDps + 0.94*smoothedRate
				}
				dx := float64(samples[i].C2WL[12] - samples[i-1].C2WL[12])
				dy := float64(samples[i].C2WL[13] - samples[i-1].C2WL[13])
				dz := float64(samples[i].C2WL[14] - samples[i-1].C2WL[14])
				step := math.Sqrt(dx*dx + dy*dy + dz*dz)
				if step > 0.12 || angDeg > 12.0 {
					smoothedVel = [3]float64{}
					smoothedLat = 0
					smoothedYaw, smoothedPitch = 0, 0
					smoothedYawAcc, smoothedPitchAcc = 0, 0
				} else {
					prevY, prevP := smoothedYaw, smoothedPitch
					if math.Abs(yawDps) > math.Abs(smoothedYaw) {
						smoothedYaw = 0.80*yawDps + 0.20*smoothedYaw
					} else {
						smoothedYaw = 0.12*yawDps + 0.88*smoothedYaw
					}
					if math.Abs(pitchDps) > math.Abs(smoothedPitch) {
						smoothedPitch = 0.80*pitchDps + 0.20*smoothedPitch
					} else {
						smoothedPitch = 0.12*pitchDps + 0.88*smoothedPitch
					}
					smoothedYawAcc = 0.35*math.Min(1200.0, math.Abs(smoothedYaw-prevY)/dt) + 0.65*smoothedYawAcc
					smoothedPitchAcc = 0.35*math.Min(1200.0, math.Abs(smoothedPitch-prevP)/dt) + 0.65*smoothedPitchAcc

					vx, vy, vz := dx/dt, dy/dt, dz/dt
					spd := math.Sqrt(vx*vx + vy*vy + vz*vz)
					if spd > 2.5 {
						sc := 2.5 / spd
						vx *= sc
						vy *= sc
						vz *= sc
						spd = 2.5
					}
					prevSpd := math.Sqrt(smoothedVel[0]*smoothedVel[0] + smoothedVel[1]*smoothedVel[1] + smoothedVel[2]*smoothedVel[2])
					dotV := vx*smoothedVel[0] + vy*smoothedVel[1] + vz*smoothedVel[2]
					if dotV < 0 && spd > 0.15 && prevSpd > 0.15 {
						smoothedVel = [3]float64{0.45 * vx, 0.45 * vy, 0.45 * vz}
					} else {
						alpha := 0.35
						if dotV < 0 {
							alpha = 0.65
						} else if spd < prevSpd {
							alpha = 0.55
						}
						smoothedVel[0] = alpha*vx + (1-alpha)*smoothedVel[0]
						smoothedVel[1] = alpha*vy + (1-alpha)*smoothedVel[1]
						smoothedVel[2] = alpha*vz + (1-alpha)*smoothedVel[2]
					}
					newSpd := math.Sqrt(smoothedVel[0]*smoothedVel[0] + smoothedVel[1]*smoothedVel[1] + smoothedVel[2]*smoothedVel[2])
					if newSpd < 0.015 {
						smoothedVel[0] *= 0.5
						smoothedVel[1] *= 0.5
						smoothedVel[2] *= 0.5
					}
					if spd > smoothedLat {
						smoothedLat = 0.70*spd + 0.30*smoothedLat
					} else {
						smoothedLat = 0.08*spd + 0.92*smoothedLat
					}
				}
			} else if dt >= 0.25 {
				smoothedVel = [3]float64{}
				smoothedLat = 0
				smoothedYaw, smoothedPitch = 0, 0
				smoothedYawAcc, smoothedPitchAcc = 0, 0
			}
		}

		// Find true recorded future pose at t_i + latencyMs.
		dispC2W, dispProj, ok := samplePoseAtTime(samples, i, samples[i].TMs+latencyMs)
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
			continue
		}

		// --- Baseline: no host prediction, legacy 1.08 rotational-only overscan, rotational-only warp ---
		projBaseX := math.Abs(float64(capProjBase[0]))
		if projBaseX < 0.2 {
			projBaseX = controller.ProjBase0Default
		}
		projBaseY := math.Abs(float64(capProjBase[5]))
		if projBaseY < 0.2 {
			projBaseY = controller.ProjBase5Default
		}
		baseOx := controller.OverscanFeedforward(projBaseX, controller.OverscanNeedXRad(smoothedRate, 0, 0, 0.065), 1.08, controller.OXCap)
		baseOy := math.Max(1.08, math.Min(controller.OYCap, 1.0+0.55*(baseOx-1.0)))
		baseCapProj := scaleProjOverscanShifted(capProjBase, float32(baseOx), float32(baseOy), 0, 0)
		HBase := computeHomographyGo(capC2W, baseCapProj, dispC2W, dispProj, 0) // 0 = rotational-only

		basePosMm = append(basePosMm, trueDist*1000.0)
		baseRetArcm = append(baseRetArcm, retinalErrorArcmin(capC2W, baseCapProj, dispC2W, dispProj, HBase, depthM))
		baseOverMm = append(baseOverMm, 0)
		if homographyCoversGo(HBase) {
			baseCovered++
		}

		// --- Current: RTT-aware damped prediction + per-axis directional overscan + 90 Hz planar-parallax ---
		lead := clampf(0.5*rttEmaS+0.018, 0.016, 0.048)
		predMaxShiftM := 0.06
		if lead > 0.036 {
			predMaxShiftM = 0.085
		}
		px, py, pz := smoothedVel[0]*lead, smoothedVel[1]*lead, smoothedVel[2]*lead
		pLen := math.Sqrt(px*px + py*py + pz*pz)
		if pLen > predMaxShiftM {
			sc := predMaxShiftM / pLen
			px *= sc
			py *= sc
			pz *= sc
		}
		predC2W := capC2W
		predC2W[12] += float32(px)
		predC2W[13] += float32(py)
		predC2W[14] += float32(pz)

		latS := clampf(0.055+0.5*rttEmaS, 0.060, 0.095)
		yawAbs := math.Max(math.Abs(smoothedYaw), smoothedRate)
		vHoriz := math.Hypot(smoothedVel[0], smoothedVel[2])
		vVert := math.Abs(smoothedVel[1])
		parallaxX := math.Atan2(math.Min(0.18, math.Max(vHoriz, smoothedLat)*latS+0.015), 2.2)
		parallaxY := math.Atan2(math.Min(0.18, vVert*latS+0.015), 2.2)
		needX := controller.OverscanNeedXRad(yawAbs, smoothedYawAcc*0.30, smoothedLat*0.55, latS) + parallaxX
		needX += 0.30 * math.Atan2(smoothedLat*latS, 0.85) * math.Min(1.0, yawAbs/120.0)
		ffOx := controller.OverscanFeedforward(projBaseX, needX, controller.OXFloor, 1.55)

		needY := controller.OverscanNeedYRad(math.Abs(smoothedPitch), smoothedPitchAcc*0.30, latS) + parallaxY
		oyPitch := controller.OverscanFeedforward(projBaseY, needY, controller.OYFloor, 1.52)
		oyCoupled := math.Max(controller.OYFloor, math.Min(1.52, 1.0+0.65*(ffOx-1.0)))
		ffOy := math.Max(oyPitch, oyCoupled)

		if ffOx >= heldOx || heldOx < controller.OXFloor {
			heldOx = ffOx
		} else {
			heldOx = math.Max(ffOx, heldOx-0.003)
		}
		if ffOy >= heldOy || heldOy < controller.OYFloor {
			heldOy = ffOy
		} else {
			heldOy = math.Max(ffOy, heldOy-0.003)
		}
		curOx, curOy := heldOx, heldOy

		shiftX := float32(math.Tan(smoothedYaw*(math.Pi/180.0)*latS*0.45) * projBaseX / curOx)
		shiftY := float32(math.Tan(smoothedPitch*(math.Pi/180.0)*latS*0.45) * projBaseY / curOy)
		curCapProj := scaleProjOverscanShifted(capProjBase, float32(curOx), float32(curOy), shiftX, shiftY)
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
		}
		evalN++
	}

	covBase, covCur := 100.0, 100.0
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

	rep.Comfort = ReplayComfort{
		SimulatedLatencyMs: latencyMs,
		ParallaxDepthM:     depthM,
		Baseline:           baseArm,
		Current:            curArm,
		PosLagReductionPct: posRed,
		RetinalReductionPc: retRed,
		DepthSweep:         sweep,
	}

	if curArm.RetinalErrP95Arcm > 5.0 {
		rep.OK = false
		rep.Notes = append(rep.Notes, fmt.Sprintf("planar-parallax retinal error p95 %.2f arcmin > 5.0 arcmin", curArm.RetinalErrP95Arcm))
	}
	if curArm.ViewportCoveredPct < 98.5 {
		rep.Notes = append(rep.Notes, fmt.Sprintf("viewport coverage %.2f%% (< 98.5%%) — check rapid combined sway+whip-pan corners", curArm.ViewportCoveredPct))
	}
	if rep.Cadence.GapP95Ms > 20.0 {
		rep.Notes = append(rep.Notes, fmt.Sprintf("recorded headset pose cadence p95 %.1f ms (> 20 ms) indicates uplink/RAF jitter", rep.Cadence.GapP95Ms))
	}
	return rep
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

	var mu sync.Mutex
	var deltaBytes []float64
	var totalBytes uint64
	var maxIDRBytes int
	pairStart := make(map[uint64]time.Time, count)
	pairDoneCount := make(map[uint64]int, count)
	pairLatMs := make([]float64, 0, count)
	pacingMs := make([]float64, 0, count)
	var lastPairDone time.Time
	var doneWG sync.WaitGroup

	ecfg := encoder.DefaultConfig()
	ecfg.Raster = raster
	ecfg.BitrateMbpsPerEye = bitrateMbps

	enc, err := encoder.Open(ecfg, func(f encoder.EncodedFrame) {
		if f.Status != 0 || len(f.AU) == 0 {
			return
		}
		now := time.Now()
		mu.Lock()
		totalBytes += uint64(len(f.AU))
		if f.IsKey {
			if len(f.AU) > maxIDRBytes {
				maxIDRBytes = len(f.AU)
			}
		} else {
			deltaBytes = append(deltaBytes, float64(len(f.AU))/1024.0)
		}
		pairDoneCount[f.PairID]++
		if pairDoneCount[f.PairID] == 2 {
			if st, ok := pairStart[f.PairID]; ok {
				pairLatMs = append(pairLatMs, float64(now.Sub(st).Microseconds())/1000.0)
				delete(pairStart, f.PairID)
			}
			if !lastPairDone.IsZero() {
				pacingMs = append(pacingMs, float64(now.Sub(lastPairDone).Microseconds())/1000.0)
			}
			lastPairDone = now
			doneWG.Done()
		}
		mu.Unlock()
	})
	if err != nil {
		return nil, err
	}
	defer enc.Close()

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
		doneWG.Add(1)
		mu.Lock()
		pairStart[uint64(i+1)] = time.Now()
		mu.Unlock()
		scene := encoder.DemoSceneParams{TimeSec: float32(i) / 90.0, FovK: 0.40, FovCx: 0.5, FovCy: 0.5}
		if useScene {
			_ = enc.SubmitScenePair(uint64(i+1), int64(i)*11111, scene, s.C2WL, pL, s.C2WR, pR)
		} else {
			_ = enc.SubmitDemoPair(uint64(i+1), int64(i)*11111, scene, s.C2WL, pL, s.C2WR, pR)
		}
		doneWG.Wait()
	}

	// Reset stats after warmup and replay the recorded trajectory at fixed 90 Hz cadence.
	mu.Lock()
	deltaBytes = deltaBytes[:0]
	totalBytes = 0
	maxIDRBytes = 0
	pairLatMs = pairLatMs[:0]
	pacingMs = pacingMs[:0]
	lastPairDone = time.Time{}
	mu.Unlock()

	enc.RequestKeyframe()
	t0 := time.Now()
	const period = time.Second / 90
	nextTick := t0
	var submitted int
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
		pid := uint64(1000 + i)
		doneWG.Add(1)
		mu.Lock()
		pairStart[pid] = time.Now()
		mu.Unlock()
		fovK := s.FovK
		if fovK <= 0 {
			fovK = 0.40
		}
		scene := encoder.DemoSceneParams{TimeSec: float32(s.TMs / 1000.0), FovK: fovK, FovCx: 0.5, FovCy: 0.5}
		var subErr error
		if useScene {
			subErr = enc.SubmitScenePair(pid, int64(i)*11111, scene, s.C2WL, pL, s.C2WR, pR)
		} else {
			subErr = enc.SubmitDemoPair(pid, int64(i)*11111, scene, s.C2WL, pL, s.C2WR, pR)
		}
		if subErr != nil {
			mu.Lock()
			delete(pairStart, pid)
			mu.Unlock()
			doneWG.Done()
		} else {
			submitted++
		}
		nextTick = nextTick.Add(period)
	}
	doneWG.Wait()
	elapsed := time.Since(t0).Seconds()

	mu.Lock()
	defer mu.Unlock()
	return finalizeVisualStats(mode, w, h, bitrateMbps, submitted, elapsed, totalBytes, maxIDRBytes, deltaBytes, pacingMs, pairLatMs), nil
}

// replayThroughURL replays a normalized 90 Hz 6-DoF trace through ANY external
// WebXR URL via headless Chromium + urlbridge + VideoToolbox HEVC and scores
// real stereo FPS, pacing, pipeline latency, and HEVC quality identically.
func replayThroughURL(samples []transport.TraceSample, rawURL string, w, h, bitrateMbps, maxFrames int) (*ReplayVisual, error) {
	count := len(samples)
	if maxFrames > 0 && count > maxFrames {
		count = maxFrames
	}

	var mu sync.Mutex
	var deltaBytes []float64
	var totalBytes uint64
	var maxIDRBytes int
	pairStart := make(map[uint64]time.Time, count)
	pairDoneCount := make(map[uint64]int, count)
	pairLatMs := make([]float64, 0, count)
	pacingMs := make([]float64, 0, count)
	var lastPairDone time.Time
	var warmupPairs int
	var completedPairs int
	measuring := false

	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn}))
	bridge, err := urlbridge.New(urlbridge.Config{
		TargetURL:         rawURL,
		EyeWidth:          w,
		EyeHeight:         h,
		BitrateMbpsPerEye: bitrateMbps,
		AutoEnterVR:       true,
		Logger:            logger,
		OnFrame: func(f encoder.EncodedFrame) {
			if f.Status != 0 || len(f.AU) == 0 {
				return
			}
			now := time.Now()
			mu.Lock()
			if !measuring {
				pairDoneCount[f.PairID]++
				if pairDoneCount[f.PairID] == 2 {
					warmupPairs++
				}
			} else {
				totalBytes += uint64(len(f.AU))
				if f.IsKey {
					if len(f.AU) > maxIDRBytes {
						maxIDRBytes = len(f.AU)
					}
				} else {
					deltaBytes = append(deltaBytes, float64(len(f.AU))/1024.0)
				}
				pairDoneCount[f.PairID]++
				if pairDoneCount[f.PairID] == 2 {
					completedPairs++
					if st, ok := pairStart[f.PairID]; ok {
						pairLatMs = append(pairLatMs, float64(now.Sub(st).Microseconds())/1000.0)
						delete(pairStart, f.PairID)
					}
					if !lastPairDone.IsZero() {
						pacingMs = append(pacingMs, float64(now.Sub(lastPairDone).Microseconds())/1000.0)
					}
					lastPairDone = now
				}
			}
			mu.Unlock()
		},
	})
	if err != nil {
		return nil, err
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	defer ln.Close()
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
		mu.Lock()
		wp := warmupPairs
		mu.Unlock()
		if wp >= 20 {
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

	mu.Lock()
	clear(pairDoneCount)
	measuring = true
	mu.Unlock()
	bridge.RequestIDR()

	t0 := time.Now()
	const period = time.Second / 90
	nextTick := t0
	for i := 0; i < count; i++ {
		if wait := time.Until(nextTick); wait > 0 {
			time.Sleep(wait)
		}
		s := samples[i]
		pL, pR := s.ProjL, s.ProjR
		if pL[0] == 0 {
			pL = defaultSymProj()
			pR = pL
		}
		pid := uint64(2000 + i)
		mu.Lock()
		pairStart[pid] = time.Now()
		mu.Unlock()
		bridge.PushPose(pid, uint32(2000+i), s.C2WL, pL, s.C2WR, pR, &zeroHands)
		nextTick = nextTick.Add(period)
	}
	time.Sleep(150 * time.Millisecond)
	elapsed := time.Since(t0).Seconds()

	mu.Lock()
	defer mu.Unlock()
	return finalizeVisualStats(rawURL, w, h, bitrateMbps, completedPairs, elapsed, totalBytes, maxIDRBytes, deltaBytes, pacingMs, pairLatMs), nil
}

func finalizeVisualStats(mode string, w, h, bitrateMbps, completed int, elapsed float64, totalBytes uint64, maxIDRBytes int, deltaBytes, pacingMs, pairLatMs []float64) *ReplayVisual {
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

func retinalErrorArcmin(capC2W, capProj, curC2W, curProj [16]float32, H [9]float64, depthM float64) float64 {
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
	hx := H[0]*curCenterNdcX + H[3]*curCenterNdcY + H[6]
	hy := H[1]*curCenterNdcX + H[4]*curCenterNdcY + H[7]
	hw := H[2]*curCenterNdcX + H[5]*curCenterNdcY + H[8]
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

func homographyCoversGo(H [9]float64) bool {
	corners := [4][2]float64{{-1, -1}, {1, -1}, {-1, 1}, {1, 1}}
	for _, c := range corners {
		x := H[0]*c[0] + H[3]*c[1] + H[6]
		y := H[1]*c[0] + H[4]*c[1] + H[7]
		w := H[2]*c[0] + H[5]*c[1] + H[8]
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

func scaleProjOverscanShifted(p [16]float32, osX, osY, shiftX, shiftY float32) [16]float32 {
	if osX > 1.0 {
		p[0] /= osX
		mx := (osX - 1.0) / osX
		maxShiftX := 0.28 * mx
		if shiftX > maxShiftX {
			shiftX = maxShiftX
		} else if shiftX < -maxShiftX {
			shiftX = -maxShiftX
		}
		p[8] += shiftX
	}
	if osY > 1.0 {
		p[5] /= osY
		my := (osY - 1.0) / osY
		maxShiftY := 0.28 * my
		if shiftY > maxShiftY {
			shiftY = maxShiftY
		} else if shiftY < -maxShiftY {
			shiftY = -maxShiftY
		}
		p[9] += shiftY
	}
	return p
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
	out += fmt.Sprintf("  Closed-Loop Comfort @ %.0f ms MTP Latency (ref plane %.1f m, %d evaluated pairs):\n",
		r.Comfort.SimulatedLatencyMs, r.Comfort.ParallaxDepthM, c.EvaluatedPairs)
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
