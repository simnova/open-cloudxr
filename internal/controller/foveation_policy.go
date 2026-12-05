package controller

import "math"

// Adaptive 3-tier foveated encoding controller (OPENCLOUDXR-FOV-v1).
//
// Tier 0 (OFF):            k = 0.00, center = (0.5, 0.5)
// Tier 1 (ADAPTIVE_FIXED): Quest 3 / no eye tracker -> head-centered (0.5, 0.5),
//                          base k = 0.30, ramps up to 0.45 under fast head pans
//                          (|yawRate| > 15 deg/s) or AIMD bitrate backoff
//                          (bitrateMbps < 12), smooth slew <= 0.25/s to prevent
//                          visible breathing on pancake lenses.
// Tier 2 (EYE_TRACKED):    Quest Pro / Vision Pro / next-gen eye-tracked glasses ->
//                          EMA-filtered live pupil center clamped to [0.20, 0.80],
//                          base k = 0.80 (up to 1.00 under congestion); on saccade
//                          (|dgaze| > 2.0 UV/s ~= 180 deg/s) or confidence drop
//                          (< 0.75), IMMEDIATELY relaxes k -> 0.35 so ~60 ms
//                          motion-to-photon latency never exposes a blurry edge,
//                          then ramps smoothly back after fixation stabilizes.

type FovConfig struct {
	AllowFixed      bool
	AllowEyeTracked bool
	FixedBaseK      float64 // default 0.30
	FixedMaxK       float64 // default 0.45
	EyeBaseK        float64 // default 0.80
	EyeMaxK         float64 // default 1.00
	SaccadeSafeK    float64 // default 0.35
	SaccadeThreshUV float64 // default 2.0 UV/sec (~180 deg/s at 90 deg FOV)
	MinGazeConf     float64 // default 0.75
	MaxSlewUpPerS   float64 // default 0.35 /s
	MaxSlewDownPerS float64 // default 0.25 /s (non-saccade); saccade drop is immediate
}

func DefaultFovConfig() FovConfig {
	return FovConfig{
		AllowFixed:      true,
		AllowEyeTracked: true,
		FixedBaseK:      0.30,
		FixedMaxK:       0.45,
		EyeBaseK:        0.80,
		EyeMaxK:         1.00,
		SaccadeSafeK:    0.35,
		SaccadeThreshUV: 2.0,
		MinGazeConf:     0.75,
		MaxSlewUpPerS:   0.35,
		MaxSlewDownPerS: 0.25,
	}
}

type FovInput struct {
	NowMs        float64
	HeadYawDps   float64
	BitrateMbps  float64 // current AIMD per-eye bitrate (nominal 15)
	ForceUniform bool
	Gaze         GazeExtension
}

type FovOutput struct {
	Tier         uint8
	CenterU      float64
	CenterV      float64
	K            float64
	SaccadeGuard bool
}

type FovController struct {
	cfg           FovConfig
	curK          float64
	curU          float64
	curV          float64
	prevRawU      float64
	prevRawV      float64
	lastMs        float64
	saccadeHoldMs float64
	inited        bool
}

func NewFovController(cfg FovConfig) *FovController {
	return &FovController{
		cfg:  cfg,
		curU: 0.5,
		curV: 0.5,
	}
}

func (c *FovController) Step(in FovInput) FovOutput {
	if !c.inited {
		c.inited = true
		c.lastMs = in.NowMs
		c.curU, c.curV = 0.5, 0.5
		c.prevRawU, c.prevRawV = in.Gaze.GazeU, in.Gaze.GazeV
	}
	dtS := (in.NowMs - c.lastMs) / 1000.0
	if dtS < 0 {
		dtS = 0
	}
	if dtS > 0.25 {
		dtS = 0.25
	}
	c.lastMs = in.NowMs

	if in.ForceUniform {
		c.curK = 0
		c.curU, c.curV = 0.5, 0.5
		return FovOutput{Tier: FovTierOff, CenterU: 0.5, CenterV: 0.5, K: 0}
	}

	hasTracker := (in.Gaze.Flags & GazeFlagTrackerPresent) != 0
	gazeValid := (in.Gaze.Flags&GazeFlagValid) != 0 && in.Gaze.GazeConfidence >= c.cfg.MinGazeConf
	congestion := in.BitrateMbps > 0 && in.BitrateMbps < 12.0
	fastPan := math.Abs(in.HeadYawDps) > 15.0

	// Tier 2: Eye-tracked dynamic foveation
	if c.cfg.AllowEyeTracked && hasTracker && gazeValid {
		// Detect saccade via client flag or UV velocity
		saccade := (in.Gaze.Flags & GazeFlagSaccade) != 0
		if dtS > 1e-4 {
			vel := math.Hypot(in.Gaze.GazeU-c.prevRawU, in.Gaze.GazeV-c.prevRawV) / dtS
			if vel > c.cfg.SaccadeThreshUV {
				saccade = true
			}
		}
		c.prevRawU, c.prevRawV = in.Gaze.GazeU, in.Gaze.GazeV

		// Smooth gaze center (fast tracking alpha=0.55, clamped safely inside [0.20, 0.80])
		tu := clampF(in.Gaze.GazeU, 0.20, 0.80)
		tv := clampF(in.Gaze.GazeV, 0.20, 0.80)
		c.curU = 0.45*c.curU + 0.55*tu
		c.curV = 0.45*c.curV + 0.55*tv

		if saccade {
			c.saccadeHoldMs = 120.0 // hold wide safe fovea across ~2x motion-to-photon latency
		} else if c.saccadeHoldMs > 0 {
			c.saccadeHoldMs -= dtS * 1000.0
			if c.saccadeHoldMs < 0 {
				c.saccadeHoldMs = 0
			}
		}

		if c.saccadeHoldMs > 0 {
			// Immediate downward relaxation for saccade safety
			if c.curK > c.cfg.SaccadeSafeK {
				c.curK = c.cfg.SaccadeSafeK
			}
			return FovOutput{
				Tier: FovTierEyeTracked, CenterU: c.curU, CenterV: c.curV,
				K: c.curK, SaccadeGuard: true,
			}
		}

		targetK := c.cfg.EyeBaseK
		if congestion {
			targetK = c.cfg.EyeMaxK
		}
		c.curK = c.slew(c.curK, targetK, dtS)
		return FovOutput{
			Tier: FovTierEyeTracked, CenterU: c.curU, CenterV: c.curV,
			K: c.curK, SaccadeGuard: false,
		}
	}

	// Tier 1: Adaptive Fixed Foveated Encoding (Quest 3 / fallback when gaze lost)
	if c.cfg.AllowFixed {
		// Recenter smoothly toward (0.5, 0.5)
		c.curU = 0.8*c.curU + 0.2*0.5
		c.curV = 0.8*c.curV + 0.2*0.5
		targetK := c.cfg.FixedBaseK
		if fastPan || congestion {
			targetK = c.cfg.FixedMaxK
		}
		// If dropping from Tier 2 (high k) because gaze confidence was lost, relax immediately to safe ceiling
		if c.curK > c.cfg.FixedMaxK {
			c.curK = c.cfg.FixedMaxK
		} else {
			c.curK = c.slew(c.curK, targetK, dtS)
		}
		return FovOutput{
			Tier: FovTierAdaptiveFixed, CenterU: c.curU, CenterV: c.curV,
			K: c.curK, SaccadeGuard: false,
		}
	}

	c.curK = 0
	return FovOutput{Tier: FovTierOff, CenterU: 0.5, CenterV: 0.5, K: 0}
}

func (c *FovController) slew(cur, target, dtS float64) float64 {
	if target > cur {
		step := c.cfg.MaxSlewUpPerS * dtS
		if target-cur > step {
			return cur + step
		}
		return target
	}
	step := c.cfg.MaxSlewDownPerS * dtS
	if cur-target > step {
		return cur - step
	}
	return target
}
