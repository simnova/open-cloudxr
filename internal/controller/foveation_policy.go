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

	// StaleGazeAfterMs marks gaze as stale when NowMs-GazeTimestampMs exceeds it.
	// Zero disables timestamp-based staleness (backward compatible).
	StaleGazeAfterMs float64
	// GazeLostDwellMs requires gaze loss/staleness to persist before falling back.
	GazeLostDwellMs float64
	// GazeResumeDwellMs requires fresh valid gaze to persist before Tier 2 resumes.
	GazeResumeDwellMs float64
	// FallbackSlewDownPerS limits how fast k widens during stale/lost fallback.
	// Zero uses MaxSlewDownPerS.
	FallbackSlewDownPerS float64
	// FastPanOffDps is the hysteresis release threshold for fast-pan boost.
	// Zero defaults to FastPanOnDps (no hysteresis band).
	FastPanOffDps float64
	// CongestionOffMbps is the hysteresis release threshold for congestion boost.
	// Zero defaults to CongestionOnMbps (no hysteresis band).
	CongestionOffMbps float64
	// ConfidenceResume is the minimum confidence to resume/enter Tier 2.
	// Zero uses MinGazeConf.
	ConfidenceResume float64
	// ConfidenceDrop is the confidence below which gaze is considered lost in Tier 2.
	// Zero uses MinGazeConf (no confidence hysteresis band).
	ConfidenceDrop float64
}

func DefaultFovConfig() FovConfig {
	return FovConfig{
		AllowFixed:           true,
		AllowEyeTracked:      true,
		FixedBaseK:           0.30,
		FixedMaxK:            0.45,
		EyeBaseK:             0.80,
		EyeMaxK:              1.00,
		SaccadeSafeK:         0.35,
		SaccadeThreshUV:      2.0,
		MinGazeConf:          0.75,
		MaxSlewUpPerS:        0.35,
		MaxSlewDownPerS:      0.25,
		StaleGazeAfterMs:     500,
		GazeLostDwellMs:      100,
		GazeResumeDwellMs:    150,
		FallbackSlewDownPerS: 0.80,
		FastPanOffDps:        12.0,
		CongestionOffMbps:    13.0,
		ConfidenceResume:     0.75,
		ConfidenceDrop:       0.70,
	}
}

type FovInput struct {
	NowMs           float64
	HeadYawDps      float64
	BitrateMbps     float64 // current AIMD per-eye bitrate (nominal 15)
	ForceUniform    bool
	Gaze            GazeExtension
	GazeTimestampMs float64 // optional; zero means not provided (backward compatible)
}

type FovOutput struct {
	Tier         uint8
	CenterU      float64
	CenterV      float64
	K            float64
	SaccadeGuard bool
}

type FovController struct {
	cfg              FovConfig
	curK             float64
	curU             float64
	curV             float64
	prevRawU         float64
	prevRawV         float64
	lastMs           float64
	saccadeHoldMs    float64
	gazeValidMs      float64
	gazeInvalidMs    float64
	gazeFresh        bool
	fastPanBoost     bool
	congestionBoost  bool
	resumeDwellArmed bool // true after a loss/staleness fallback; gates resume dwell
	inited           bool
}

func NewFovController(cfg FovConfig) *FovController {
	cfg = normalizeFovConfig(cfg)
	return &FovController{
		cfg:  cfg,
		curU: 0.5,
		curV: 0.5,
	}
}

func normalizeFovConfig(cfg FovConfig) FovConfig {
	if cfg == (FovConfig{}) {
		return DefaultFovConfig()
	}
	def := DefaultFovConfig()
	// Default only newly added fields. Preserve existing field values (including
	// explicit zeros) to avoid changing meaning for existing callers.
	// StaleGazeAfterMs: 0 means disabled (backward compat). Leave as-is.
	if cfg.GazeLostDwellMs == 0 {
		cfg.GazeLostDwellMs = def.GazeLostDwellMs
	}
	if cfg.GazeResumeDwellMs == 0 {
		cfg.GazeResumeDwellMs = def.GazeResumeDwellMs
	}
	if cfg.FallbackSlewDownPerS == 0 {
		cfg.FallbackSlewDownPerS = def.FallbackSlewDownPerS
	}
	if cfg.FastPanOffDps == 0 {
		cfg.FastPanOffDps = def.FastPanOffDps
	}
	if cfg.CongestionOffMbps == 0 {
		cfg.CongestionOffMbps = def.CongestionOffMbps
	}
	if cfg.ConfidenceResume == 0 {
		cfg.ConfidenceResume = def.ConfidenceResume
	}
	if cfg.ConfidenceDrop == 0 {
		cfg.ConfidenceDrop = def.ConfidenceDrop
	}
	return cfg
}

func (c *FovController) Step(in FovInput) FovOutput {
	if !c.inited {
		c.inited = true
		c.lastMs = in.NowMs
		c.curU, c.curV = 0.5, 0.5
		c.prevRawU, c.prevRawV = in.Gaze.GazeU, in.Gaze.GazeV
	}
	rawDtMs := in.NowMs - c.lastMs
	if rawDtMs < 0 {
		rawDtMs = 0
	}
	dtS := rawDtMs / 1000.0
	if dtS > 0.25 {
		dtS = 0.25
	}
	stepGapStale := c.cfg.StaleGazeAfterMs > 0 && rawDtMs > c.cfg.StaleGazeAfterMs
	c.lastMs = in.NowMs
	dtMs := dtS * 1000.0

	if in.ForceUniform {
		c.curK = 0
		c.curU, c.curV = 0.5, 0.5
		c.gazeFresh = false
		c.gazeValidMs = 0
		c.gazeInvalidMs = 0
		c.saccadeHoldMs = 0
		c.resumeDwellArmed = true
		return FovOutput{Tier: FovTierOff, CenterU: 0.5, CenterV: 0.5, K: 0}
	}

	hasTracker := (in.Gaze.Flags & GazeFlagTrackerPresent) != 0
	flagsValid := (in.Gaze.Flags & GazeFlagValid) != 0
	stale := stepGapStale
	if !stale && c.cfg.StaleGazeAfterMs > 0 && in.GazeTimestampMs > 0 {
		stale = in.NowMs-in.GazeTimestampMs > c.cfg.StaleGazeAfterMs
	}
	conf := in.Gaze.GazeConfidence
	hardLost := !hasTracker || !flagsValid || stale
	rawValidForResume := !hardLost && conf >= c.cfg.ConfidenceResume
	rawValidForHold := !hardLost && conf >= c.cfg.ConfidenceDrop

	if stepGapStale {
		// Feedback gap (no Step calls during dropout): treat as stale/lost now,
		// require resume dwell before returning to Tier 2.
		c.gazeFresh = false
		c.gazeValidMs = 0
		c.gazeInvalidMs = 0
		c.saccadeHoldMs = 0
		c.resumeDwellArmed = true
	} else {
		// Dwell/hysteresis: hard loss/staleness drops immediately (safe), while
		// borderline confidence jitter around thresholds is damped by dwell.
		if c.gazeFresh {
			switch {
			case rawValidForHold:
				c.gazeInvalidMs = 0
				c.gazeValidMs += dtMs
			case hardLost:
				c.gazeFresh = false
				c.gazeValidMs = 0
				c.gazeInvalidMs = 0
				c.saccadeHoldMs = 0
				c.resumeDwellArmed = true
			default:
				// Borderline: valid flag present but confidence in hysteresis gap.
				c.gazeValidMs = 0
				c.gazeInvalidMs += dtMs
				if c.cfg.GazeLostDwellMs <= 0 || c.gazeInvalidMs >= c.cfg.GazeLostDwellMs {
					c.gazeFresh = false
					c.gazeInvalidMs = 0
					c.resumeDwellArmed = true
				}
			}
		} else {
			switch {
			case rawValidForResume:
				c.gazeInvalidMs = 0
				if !c.resumeDwellArmed {
					// Initial acquisition: engage immediately (no startup dwell).
					c.gazeFresh = true
					c.gazeValidMs = 0
				} else {
					c.gazeValidMs += dtMs
					if c.cfg.GazeResumeDwellMs <= 0 || c.gazeValidMs >= c.cfg.GazeResumeDwellMs {
						c.gazeFresh = true
						c.gazeValidMs = 0
					}
				}
			case hardLost:
				c.gazeValidMs = 0
				c.gazeInvalidMs = 0
				// Still no valid gaze; keep existing arming state.
			default:
				// Borderline confidence: don't accumulate resume dwell.
				c.gazeValidMs = 0
				c.gazeInvalidMs += dtMs
			}
		}
	}

	// Congestion/fast-pan hysteresis bands.
	if c.congestionBoost {
		if !(in.BitrateMbps > 0 && in.BitrateMbps < c.cfg.CongestionOffMbps) {
			c.congestionBoost = false
		}
	} else {
		if in.BitrateMbps > 0 && in.BitrateMbps < 12.0 {
			c.congestionBoost = true
		}
	}
	if c.fastPanBoost {
		if math.Abs(in.HeadYawDps) <= c.cfg.FastPanOffDps {
			c.fastPanBoost = false
		}
	} else {
		if math.Abs(in.HeadYawDps) > 15.0 {
			c.fastPanBoost = true
		}
	}

	// Tier 2: Eye-tracked dynamic foveation (only when gaze is fresh after dwell).
	if c.cfg.AllowEyeTracked && c.gazeFresh {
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
			c.saccadeHoldMs -= dtMs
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
		if c.congestionBoost {
			targetK = c.cfg.EyeMaxK
		}
		c.curK = c.slew(c.curK, targetK, dtS)
		return FovOutput{
			Tier: FovTierEyeTracked, CenterU: c.curU, CenterV: c.curV,
			K: c.curK, SaccadeGuard: false,
		}
	}

	// Fallback: gaze missing/invalid/stale, or eye tracking not allowed.
	// Smoothly recenter to safe wide/centered clinical zone and widen foveation.
	c.prevRawU, c.prevRawV = in.Gaze.GazeU, in.Gaze.GazeV
	c.saccadeHoldMs = 0
	c.curU = 0.8*c.curU + 0.2*0.5
	c.curV = 0.8*c.curV + 0.2*0.5

	// Tier 1: Adaptive Fixed Foveated Encoding (Quest 3 / fallback when gaze lost)
	if c.cfg.AllowFixed {
		targetK := c.cfg.FixedBaseK
		if c.fastPanBoost || c.congestionBoost {
			targetK = c.cfg.FixedMaxK
		}
		// Fall back from Tier 2 / stale off-center high-detail state.
		// Immediate safety ceiling prevents keeping a stale off-center high-detail spot,
		// then widen smoothly toward target.
		if c.curK > c.cfg.FixedMaxK {
			c.curK = c.cfg.FixedMaxK
		}
		if c.curK > targetK {
			c.curK = c.slewDown(c.curK, targetK, dtS, c.cfg.FallbackSlewDownPerS)
		} else {
			c.curK = c.slew(c.curK, targetK, dtS)
		}
		return FovOutput{
			Tier: FovTierAdaptiveFixed, CenterU: c.curU, CenterV: c.curV,
			K: c.curK, SaccadeGuard: false,
		}
	}

	// No fixed tier allowed: keep previous immediate uniform output.
	c.curK = 0
	c.curU, c.curV = 0.5, 0.5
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

func (c *FovController) slewDown(cur, target, dtS, ratePerS float64) float64 {
	if ratePerS <= 0 {
		ratePerS = c.cfg.MaxSlewDownPerS
	}
	step := ratePerS * dtS
	if cur-target > step {
		return cur - step
	}
	return target
}
