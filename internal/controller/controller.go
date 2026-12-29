// controller.go — OPENCLOUDXR-v1 closed-loop self-optimizing controller.
//
// State machine: BOOT_PROBE -> WARMUP -> TRACK <-> STILL, plus RECOVERY,
// THERMAL, LINK_DOWN (Grok R1 Section 3). All time is caller-supplied
// milliseconds (deterministic; tests drive the clock). Actuation planes:
// 90 Hz overscan / STILL / recovery / link-timeout, 10 Hz AIMD rate control.
//
// Exact control laws (bounds in parentheses; Grok R2 refinement):
//
//	Rate/DRL AIMD (10 Hz): B_eye in [8e6, min(25e6[, 35e6 dedicated], 0.33*G_hat)];
//	  while the backoff predicate is actively firing the floor drops to
//	  4e6 (congested hospital Wi-Fi; Phase 7), returning to 8e6 as soon as
//	  the link recovers;
//	  backoff beta=0.85 on loss event / ageAtDraw p95 > 16 ms / gap > 50 ms;
//	  decrease <= 15%/s; increase <= 5%/s; 2 s hold after any decrease;
//	  10 s OSCILLATION_LOCK on >= 3 sign flips in 10 s.
//	  DRL = clamp(250KB, 2MB, max(250KB, B_eye*0.033*2/8)).
//	Overscan (90 Hz, Grok R2 §2 exact projective trig, per-axis):
//	  ax = atan(1/projBase0), ay = atan(1/projBase5) (defaults 1.0 -> 45 deg);
//	  lat = clamp(0.040, 0.080, ema(poseToSubmitMs)/1000);
//	  needX = deg2rad(|yawRate|*lat + 0.5*|yawAccel|*lat^2 + 0.5)
//	          + atan2(|vLat|*lat, 0.45);
//	  needY = deg2rad(|pitchRate|*lat + 0.5*|pitchAccel|*lat^2 + 0.5);
//	  oX_ff = clamp(1.12, 1.45, tan(ax+needX)/tan(ax));
//	  oY_ff = clamp(1.12, 1.40, tan(ay+needY)/tan(ay));
//	  yawAccel/pitchAccel are successive-feedback finite differences;
//	  vLat = 0 on the live path (the sealed 48-byte wire carries no lateral
//	  channel; the term is real only on replay sway segments).
//	  Rise immediate; fall <= 0.01/200 ms toward feedforward, allowed only
//	  while borderFrac(last 90) < 0.005 has held for >= 1 s, never below
//	  feedforward; borderFrac(last 30) > 0.02 -> +0.03 immediately (caps).
//	STILL (Grok R2 §1 alternate-eye still-only MaxAllowedFrameQP pulse):
//	  |omega| < 5 deg/s for >= 500 ms enters STILL (subsumes the 300 ms pulse
//	  dwell, checked explicitly); pulse requires the SKIP condition too.
//	  At most one eye pulsed at a time, eye = pulseSeq % 2, <= 3 frames per
//	  pulse, <= 1 pulse / 500 ms. Start qp = 30, floor 26, steady 51.
//	  On AU: bytes > 300000 -> qp = min(51, qp+4), restore 51, abort, lock
//	  500 ms. bytes < 40000 && artifactVote -> qp = max(26, qp-2) for the
//	  next pulse frame. After 3 frames -> restore 51.
//	  Pair guard: pulseEye + sibling <= 320000 bytes, else drop the fat eye /
//	  hold the previous epoch (gap, no sibling fail-fast on pulse AUs).
//	Recovery: at most one action per 500 ms. Deadline for a recovery AU:
//	  clamp(30,80, 8*auBytes/paceBps*1000+8) ms; fail-fast sibling cancel is
//	  disabled for marked recovery AUs AND pulse AUs, stays ON for steady
//	  P-frames.
//	Thermal: thermalState >= serious for >= 5 s -> THERMAL: step 1 shadow
//	  stride 1->2, step 2 (+5 s) MSAA 4->2, step 3 (+10 s, 1/s) B *= 0.8 to a
//	  6M floor (at most 10 s below the 8M floor, then the run fails). Undo only
//	  after 30 s nominal. No oscillation on fair.
//	Link-down: no feedback for > 200 ms -> LINK_DOWN: oX = 1.45, oY = 1.40,
//	  B increases frozen, hold last good pair; resume -> WARMUP with the
//	  overscan re-warm above, but B preserved at min(current B_eye, BInit)
//	  (clamped) so a backed-off session does not jump to BInit on a link
//	  that just stalled; AIMD then climbs at the normal 5%/s after a fresh
//	  decrease hold. Only first start (ProbeComplete) and a new session
//	  (StartSession) start at BInit.
package controller

import "math"

// Controller states.
type CtrlState int

const (
	StateBootProbe CtrlState = iota
	StateWarmup
	StateTrack
	StateStill
	StateRecovery
	StateThermal
	StateLinkDown
)

// String renders the state name for logs and CONTROLLER-TEST-RESULT.json.
func (s CtrlState) String() string {
	switch s {
	case StateBootProbe:
		return "BOOT_PROBE"
	case StateWarmup:
		return "WARMUP"
	case StateTrack:
		return "TRACK"
	case StateStill:
		return "STILL"
	case StateRecovery:
		return "RECOVERY"
	case StateThermal:
		return "THERMAL"
	case StateLinkDown:
		return "LINK_DOWN"
	default:
		return "UNKNOWN"
	}
}

// ThermalState mirrors NSProcessInfo.processInfo.thermalState exactly:
// Nominal=0, Fair=1, Serious=2, Critical=3.
type ThermalState int

const (
	ThermalNominal  ThermalState = iota // 0
	ThermalFair                         // 1
	ThermalSerious                      // 2
	ThermalCritical                     // 3
)

// String renders the thermal name.
func (t ThermalState) String() string {
	switch t {
	case ThermalNominal:
		return "nominal"
	case ThermalFair:
		return "fair"
	case ThermalSerious:
		return "serious"
	case ThermalCritical:
		return "critical"
	default:
		return "notDetermined"
	}
}

// Capability is the probed hardware/encoder capability profile (hw_probe.m).
// It selects the STILL refresh arm by priority.
type Capability struct {
	BaseFrameQP        bool // P0 preferred: 2 frames at QP=24 then restore
	StillMaxQP         bool // live MaxAllowedFrameQP tighten fallback
	LTR                bool // long-term-reference refresh fallback
	StaggeredIDR       bool // last resort (expected to fail the key-size gate)
	DualEngineParallel bool // dual VTCompressionSession, one engine each
}

// Refresh arms in priority order.
const (
	ArmBaseFrameQP  = "BaseFrameQP"
	ArmStillMaxQP   = "StillMaxQP"
	ArmLTR          = "LTR"
	ArmStaggeredIDR = "StaggeredIDR"
)

// RefreshArm returns the selected STILL refresh arm for cap.
func RefreshArm(cap Capability) string {
	switch {
	case cap.BaseFrameQP:
		return ArmBaseFrameQP
	case cap.StillMaxQP:
		return ArmStillMaxQP
	case cap.LTR:
		return ArmLTR
	default:
		return ArmStaggeredIDR
	}
}

// Control-law constants.
const (
	BFloorDefault     = 8e6  // B_eye floor bit/s/eye (healthy link)
	BFloorCongested   = 4e6  // B_eye floor bit/s/eye while congestion is actively firing
	BCeilDefault      = 25e6 // B_eye ceiling bit/s/eye (shared link)
	BCeilDedicated    = 35e6 // B_eye ceiling bit/s/eye (dedicated link)
	BCeilOperatorMax  = 80e6 // operator ceiling cap bit/s/eye (POST /api/bitrate max)
	BCeilGoodputRatio = 0.33 // B_ceil <= 0.33 * G_hat
	BetaBackoff       = 0.85 // multiplicative backoff factor

	MaxDecreasePerSec = 0.15 // AIMD slope: decrease <= 15%/s
	MaxIncreasePerSec = 0.05 // AIMD slope: increase <= 5%/s
	HoldAfterDecrease = 2000.0
	OscWindowMs       = 10000.0
	OscFlipThreshold  = 3
	OscLockMs         = 10000.0

	WarmupMs           = 2000.0
	LinkDownTimeoutMs  = 200.0
	RecoveryCooldownMs = 500.0

	OFixed = 1.23 // legacy fixed-overscan control for A/B comparison

	// Grok R2 §2 exact projective trig overscan (per-axis).
	OXFloor = 1.12 // overscan-X floor
	OXCap   = 1.45 // overscan-X cap (also LINK_DOWN hold value)
	OYFloor = 1.12 // overscan-Y floor
	OYCap   = 1.40 // overscan-Y cap (also LINK_DOWN hold value)
	// OFallPer200 is the overscan fall rate limit per 200 ms, toward
	// feedforward, gated on a clean long border window (see below).
	OFallPer200  = 0.01
	OBorderBoost = 0.03 // immediate bump on short-window border fraction trip
	// BorderFracShortN/LongN are the short/long border-clamp windows
	// (in feedbacks at 90 Hz); trips and fall gating per Grok R2 §2.
	BorderFracShortN  = 30
	BorderFracLongN   = 90
	BorderShortThresh = 0.02  // frac(last 30) > 0.02 -> +0.03 immediately
	BorderLongThresh  = 0.005 // frac(last 90) < 0.005 sustained -> may fall
	BorderLongHoldMs  = 1000.0
	ProjBase0Default  = 1.0  // default projBase[0] (ax = atan(1/1) = 45 deg)
	ProjBase5Default  = 1.0  // default projBase[5] (ay = atan(1/1) = 45 deg)
	ParallaxDepthM    = 0.45 // reference depth for the lateral parallax term

	StillOmegaThresh  = 5.0   // |omega| < 5 deg/s
	StillEnterMs      = 500.0 // for >= 500 ms (subsumes the 300 ms pulse dwell)
	StillPulseDwellMs = 300.0 // explicit pulse precondition on quiet dwell

	SkipByteRatio    = 0.35 // mean AU bytes < 0.35 * (B/90)/8 for 12 frames
	SkipConsecFrames = 12
	StillMaxQPTrack  = 51 // steady (unconstrained) MaxAllowedFrameQP

	// Grok R2 §1 alternate-eye still-only MaxAllowedFrameQP pulse law.
	StillPulseQPInit     = 30     // starting qp for a new pulse epoch
	StillPulseQPFloor    = 26     // adaptation floor
	StillPulseQPSteady   = 51     // restored value (unconstrained)
	StillPulseMaxFrames  = 3      // <= 3 frames per pulse
	StillPulseCooldownMs = 500.0  // <= 1 pulse / 500 ms (also abort lock)
	StillPulseBigAU      = 300000 // AU bytes > 300KB: qp+4, restore, abort, lock
	StillPulseSmallAU    = 40000  // AU bytes < 40KB + artifact vote: qp-2
	PairCapBytes         = 320000 // pulse eye + sibling guard (drop fat eye)

	ThermalSeriousMs = 5000.0
	ThermalStep2Ms   = 5000.0  // +5 s after entry: MSAA 4->2
	ThermalStep3Ms   = 10000.0 // +10 s after entry: B *= 0.8 per 1 s
	ThermalBStep     = 0.8
	ThermalBFloor    = 6e6
	ThermalUndoMs    = 30000.0 // undo only after 30 s nominal
	BelowFloorMaxMs  = 10000.0 // at most 10 s below B floor, then run fails

	DeadlineMinMs = 30.0
	DeadlineMaxMs = 80.0

	DRLWindowS = 0.033
	DRLMin     = 250000.0
	DRLMax     = 2000000.0
)

// CtrlConfig tunes the controller. Zero values select documented defaults.
type CtrlConfig struct {
	BFloor        float64 // default 8e6
	BInit         float64 // initial/warmup B_eye bit/s/eye (0 -> legacy 15e6)
	BCeilMax      float64 // default 25e6 (35e6 when DedicatedLink)
	DedicatedLink bool    // dedicated 6 GHz link: ceiling up to 35e6
	PaceBps       float64 // QUIC app-limited pace for deadline calc (default 100e6)
	GhatInit      float64 // initial goodput estimate (default 200e6)
	ProjBase0     float64 // raw proj[0] for ax = atan(1/projBase0) (default 1.0)
	ProjBase5     float64 // raw proj[5] for ay = atan(1/projBase5) (default 1.0)
}

// RefreshEvent records one STILL pulse-frame actuation (Grok R2 §1:
// alternate-eye still-only MaxAllowedFrameQP pulse; Arm is ArmStillMaxQP).
type RefreshEvent struct {
	AtMs       float64 `json:"atMs"`
	Arm        string  `json:"arm"`
	AUBytes    uint64  `json:"auBytes"`
	BaseQP     int     `json:"baseQP"`     // retained for wire parity (unused, 0)
	MaxQP      int     `json:"maxQP"`      // applied MaxAllowedFrameQP this frame
	PulseEye   int     `json:"pulseEye"`   // 0 = left, 1 = right (pulseSeq % 2)
	PulseFrame int     `json:"pulseFrame"` // 0-based frame within this pulse
	PulseQP    int     `json:"pulseQP"`    // qp applied this frame
}

// RecoveryEvent records one RECOVERY action.
type RecoveryEvent struct {
	AtMs float64 `json:"atMs"`
	Kind string  `json:"kind"` // "LTR" or "StaggeredIDR"
}

// Controller is the OPENCLOUDXR-v1 control plane. It is not safe for
// concurrent use; the 90 Hz feedback path and the 10 Hz rate path share it.
type Controller struct {
	cfg CtrlConfig
	cap Capability

	state    CtrlState
	stateMs  float64
	warmupMs float64

	bEye float64
	gHat float64

	lastTickMs     float64
	lastDecreaseMs float64
	flipTimes      []float64
	lastSign       int
	oscLockUntil   float64
	oscLocks       int
	maxUpPerSec    float64
	maxDownPerSec  float64

	emaLatS float64
	emaInit bool
	oX      float64 // Grok R2 §2 yaw-axis overscan in [1.12, 1.45]
	oY      float64 // Grok R2 §2 pitch-axis overscan in [1.12, 1.40]
	lastOMs float64
	// prevYawRate/prevPitchRate/prevRateMs feed the finite-difference
	// angular-acceleration terms of the R2 trig law.
	prevYawRate   float64
	prevPitchRate float64
	prevRateMs    float64
	// borderHist is the ring of the last BorderFracLongN border-clamp
	// flags driving the R2 short-window boost and long-window fall gate.
	borderHist [90]bool
	borderIdx  int
	borderN    int
	// longCleanSince marks when borderFrac(last 90) < 0.005 began to hold;
	// fall toward feedforward is allowed only after BorderLongHoldMs.
	longCleanSince float64

	stillSince float64
	lowConsec  int
	refreshes  []RefreshEvent
	stillMaxQP int // 51 steady, pulse qp while a pulse is active
	ltrUsable  bool
	// pulseSeq counts started pulses (eye = pulseSeq % 2); pulseQP is the
	// adaptive qp (start 30, floor 26); pulseLockUntil enforces <= 1
	// pulse / 500 ms including abort locks; lastPulseMs is the last start.
	pulseActive    bool
	pulseEye       int
	pulseFrames    int
	pulseQP        int
	pulseSeq       int
	pulseLockUntil float64
	lastPulseMs    float64

	lastFbMs float64
	hasFb    bool
	heldPair bool // hold last good pair (epoch mismatch / link down)

	gaps       int
	recoveries []RecoveryEvent

	// Thermal ladder.
	thermal         ThermalState
	seriousSince    float64
	nominalSince    float64
	prevState       CtrlState
	thermalEntryMs  float64
	shadowStride    int
	msaa            int
	savedB          float64
	thermalStep2    bool
	belowFloorSince float64
	runFailed       bool

	rebuilds int // always 0: no encoder/decoder rebuild during a 120 s gate
}

// NewController builds a controller in BOOT_PROBE with WARMUP defaults
// (B = 15e6, o = 1.23) staged for ProbeComplete.
func NewController(cap Capability, cfg CtrlConfig) *Controller {
	if cfg.BFloor == 0 {
		cfg.BFloor = BFloorDefault
	}
	if cfg.BCeilMax == 0 {
		if cfg.DedicatedLink {
			cfg.BCeilMax = BCeilDedicated
		} else {
			cfg.BCeilMax = BCeilDefault
		}
	}
	if cfg.PaceBps == 0 {
		cfg.PaceBps = 100e6
	}
	if cfg.GhatInit == 0 {
		cfg.GhatInit = 200e6
	}
	if cfg.ProjBase0 == 0 {
		cfg.ProjBase0 = ProjBase0Default
	}
	if cfg.ProjBase5 == 0 {
		cfg.ProjBase5 = ProjBase5Default
	}
	bInit := cfg.BInit
	if bInit <= 0 {
		bInit = 15e6
	}
	bInit = clamp(bInit, math.Min(cfg.BFloor, BFloorCongested), cfg.BCeilMax)
	cfg.BInit = bInit
	return &Controller{
		cfg:             cfg,
		cap:             cap,
		state:           StateBootProbe,
		bEye:            bInit,
		gHat:            cfg.GhatInit,
		lastTickMs:      -1,
		lastDecreaseMs:  -1e18,
		oscLockUntil:    -1,
		oX:              OFixed,
		oY:              OFixed,
		lastOMs:         -1,
		prevRateMs:      -1,
		longCleanSince:  -1,
		stillSince:      -1,
		seriousSince:    -1,
		nominalSince:    -1,
		belowFloorSince: -1,
		stillMaxQP:      StillMaxQPTrack,
		ltrUsable:       cap.LTR,
		pulseEye:        -1,
		pulseQP:         StillPulseQPInit,
		pulseLockUntil:  -1e18,
		lastPulseMs:     -1e18,
		shadowStride:    1,
		msaa:            4,
		savedB:          bInit,
	}
}

func clamp(x, lo, hi float64) float64 {
	if x < lo {
		return lo
	}
	if x > hi {
		return hi
	}
	return x
}

// OverscanNeedXRad is the Grok R2 §2 yaw-axis coverage need in radians:
// deg2rad(|yawRate|*lat + 0.5*|yawAccel|*lat^2 + 0.5) + atan2(|vLat|*lat, 0.45).
func OverscanNeedXRad(yawRateDps, yawAccelDps2, vLatMps, latS float64) float64 {
	return (math.Abs(yawRateDps)*latS+0.5*math.Abs(yawAccelDps2)*latS*latS+0.5)*math.Pi/180 +
		math.Atan2(math.Abs(vLatMps)*latS, ParallaxDepthM)
}

// OverscanNeedYRad is the Grok R2 §2 pitch-axis coverage need in radians:
// deg2rad(|pitchRate|*lat + 0.5*|pitchAccel|*lat^2 + 0.5).
func OverscanNeedYRad(pitchRateDps, pitchAccelDps2, latS float64) float64 {
	return (math.Abs(pitchRateDps)*latS + 0.5*math.Abs(pitchAccelDps2)*latS*latS + 0.5) * math.Pi / 180
}

// OverscanFeedforward is the Grok R2 §2 exact projective feedforward:
// clamp(floor, cap, tan(a+need)/tan(a)) with a = atan(1/projBase).
// Note: needs past the 90°−a pole drive tan negative and clamp to floor
// per the specified formula; on 90 Hz finite-difference accel spikes this
// is at most a single-frame dip (rise is immediate on the next sample,
// and the short-window boost fires on the resulting border flag).
func OverscanFeedforward(projBase, needRad, floor, cap float64) float64 {
	a := math.Atan(1 / projBase)
	if a+needRad >= 1.50 { // guard pi/2 pole: saturate at cap, never wrap negative to floor
		return cap
	}
	return clamp(math.Tan(a+needRad)/math.Tan(a), floor, cap)
}

// relaxOverscan moves cur toward ff: immediate rise, gated limited fall
// (<= OFallPer200 per 200 ms) that never goes below feedforward.
func relaxOverscan(cur, ff, dtMs float64, allowFall bool) float64 {
	if ff >= cur {
		return ff // rise immediate
	}
	if !allowFall {
		return cur // hold while the long border window is dirty
	}
	maxDrop := OFallPer200 * dtMs / 200
	if drop := cur - ff; drop > maxDrop {
		return cur - maxDrop
	}
	return ff
}

// BCeil returns the current bitrate ceiling: min(cfg, 0.33 * G_hat).
func (c *Controller) BCeil() float64 {
	return math.Min(c.cfg.BCeilMax, BCeilGoodputRatio*c.gHat)
}

// State returns the current controller state.
func (c *Controller) State() CtrlState { return c.state }

// BEye returns the current per-eye target bitrate (bit/s).
func (c *Controller) BEye() float64 { return c.bEye }

// Overscan returns the yaw-axis overscan factor (the head-velocity-dominant
// axis; kept for A/B comparability with the legacy fixed-1.23 control).
func (c *Controller) Overscan() float64 { return c.oX }

// OverscanX returns the Grok R2 §2 yaw-axis overscan in [1.12, 1.45].
func (c *Controller) OverscanX() float64 { return c.oX }

// OverscanY returns the Grok R2 §2 pitch-axis overscan in [1.12, 1.40].
func (c *Controller) OverscanY() float64 { return c.oY }

// Gaps returns the count of epoch-mismatch / gap events.
func (c *Controller) Gaps() int { return c.gaps }

// Recoveries returns the recorded recovery actions.
func (c *Controller) Recoveries() []RecoveryEvent { return c.recoveries }

// Refreshes returns the recorded STILL refresh actuations.
func (c *Controller) Refreshes() []RefreshEvent { return c.refreshes }

// OscLocks returns the number of oscillation-lock engagements.
func (c *Controller) OscLocks() int { return c.oscLocks }

// Rebuilds returns encoder/decoder rebuilds (invariant 6: always 0).
func (c *Controller) Rebuilds() int { return c.rebuilds }

// RunFailed reports a fatal invariant breach (B below floor > 10 s).
func (c *Controller) RunFailed() bool { return c.runFailed }

// LastPairHeld reports whether the previous pair is held (mismatch/link-down).
func (c *Controller) LastPairHeld() bool { return c.heldPair }

// StillMaxQP returns the current still-path MaxAllowedFrameQP value:
// 51 steady (unconstrained), the pulse qp while a pulse is active.
func (c *Controller) StillMaxQP() int { return c.stillMaxQP }

// PulseQP returns the adaptive still-pulse qp (start 30, floor 26).
func (c *Controller) PulseQP() int { return c.pulseQP }

// PulseSeq returns the number of still pulses started so far.
func (c *Controller) PulseSeq() int { return c.pulseSeq }

// PulseActive reports whether a still pulse frame is currently applied.
func (c *Controller) PulseActive() bool { return c.pulseActive }

// PulseEye returns the eye of the active pulse (0 = left, 1 = right).
func (c *Controller) PulseEye() int { return c.pulseEye }

// LTRUsable reports whether the LTR arm is still viable.
func (c *Controller) LTRUsable() bool { return c.ltrUsable }

// ShadowStride and MSAA report the thermal-ladder scene settings.
func (c *Controller) ShadowStride() int { return c.shadowStride }
func (c *Controller) MSAA() int         { return c.msaa }

// SlopeAudit returns the maximum observed AIMD slopes (fraction/sec).
func (c *Controller) SlopeAudit() (maxUp, maxDown float64, locks int) {
	return c.maxUpPerSec, c.maxDownPerSec, c.oscLocks
}

// DRLBytes returns the data-rate-limit window for the current B_eye:
// max(250KB, B_eye*0.033*2/8), clamped to [250KB, 2MB].
func (c *Controller) DRLBytes() float64 {
	return clamp(math.Max(DRLMin, c.bEye*DRLWindowS*2/8), DRLMin, DRLMax)
}

// RecoveryDeadlineMs derives the offer-to-FIN deadline for a recovery access
// unit from its byte size: clamp(30, 80, 8*auBytes/paceBps*1000 + 8) ms.
// Non-positive pace falls back to the 80 ms cap.
func RecoveryDeadlineMs(auBytes uint64, paceBps float64) float64 {
	if paceBps <= 0 {
		return DeadlineMaxMs
	}
	return clamp(8*float64(auBytes)/paceBps*1000+8, DeadlineMinMs, DeadlineMaxMs)
}

// RecoveryDeadline uses the controller's configured pace.
func (c *Controller) RecoveryDeadline(auBytes uint64) float64 {
	return RecoveryDeadlineMs(auBytes, c.cfg.PaceBps)
}

// SiblingCancelAllowed reports the fail-fast sibling-cancel policy: disabled
// for marked recovery AUs AND still-pulse AUs, ON for steady P-frames.
func SiblingCancelAllowed(isRecoveryAU bool) bool {
	return SiblingCancelAllowedFor(isRecoveryAU, false)
}

// SiblingCancelAllowedFor extends the policy to still-pulse AUs: neither
// recovery nor pulse AUs may fail-fast their sibling.
func SiblingCancelAllowedFor(isRecoveryAU, isPulseAU bool) bool {
	return !isRecoveryAU && !isPulseAU
}

// ProbeComplete transitions BOOT_PROBE -> WARMUP (B = 15e6, o = 1.23).
// First start of a session begins at BInit; a same-session LINK_DOWN
// re-warm does not (see OnFeedback).
func (c *Controller) ProbeComplete(nowMs float64) {
	if c.state != StateBootProbe {
		return
	}
	c.enterWarmup(nowMs, c.cfg.BInit)
}

// enterWarmup enters WARMUP at the caller-chosen bEye (clamped to
// [min(BFloor, BFloorCongested), BCeilMax] as before) and resets the
// overscan re-warm state. ProbeComplete passes BInit; the LINK_DOWN exit
// passes min(current B_eye, BInit) so a backed-off rate survives a stall.
func (c *Controller) enterWarmup(nowMs, bEye float64) {
	c.state = StateWarmup
	c.stateMs = nowMs
	c.warmupMs = nowMs
	c.bEye = clamp(bEye, math.Min(c.cfg.BFloor, BFloorCongested), c.cfg.BCeilMax)
	c.oX = OFixed
	c.oY = OFixed
	c.lastOMs = nowMs // hold WARMUP o=1.23: zero fall budget on the next sample
	c.stillSince = -1
	c.lowConsec = 0
	c.endPulse()
}

// NoteAlive refreshes link liveness from 90 Hz headset poses without altering B or overscan,
// preventing transient feedback gaps (e.g. URL hot-switch) from falsely entering LINK_DOWN.
func (c *Controller) NoteAlive(nowMs float64) {
	if c.hasFb {
		c.lastFbMs = nowMs
	}
}

// SetTargetBitrate updates the operator-configured per-eye bitrate ceiling and active target.
// bps is sanitized to [BFloorCongested, BCeilOperatorMax]: zero, negative and
// NaN become BFloorCongested, +Inf becomes BCeilOperatorMax. The sanitized
// value sets BCeilMax, BInit and the live B_eye whether raising or lowering,
// so a lowered ceiling sticks (the lower bound is the congested floor so an
// operator can select 4 Mbps/eye on a congested hospital Wi-Fi link).
func (c *Controller) SetTargetBitrate(bps float64) {
	if math.IsNaN(bps) || bps < BFloorCongested {
		bps = BFloorCongested
	} else if bps > BCeilOperatorMax {
		bps = BCeilOperatorMax
	}
	c.cfg.BCeilMax = bps
	c.cfg.BInit = bps
	c.bEye = bps
}

// LowerBitrate lowers the live B_eye to bps (never below BFloorCongested),
// leaving the ceiling alone so AIMD recovers from there at its normal slope
// after the usual hold. It never raises B_eye.
func (c *Controller) LowerBitrate(bps, nowMs float64) {
	if bps = math.Max(bps, BFloorCongested); bps < c.bEye {
		c.bEye = bps
		c.lastDecreaseMs = nowMs
	}
}

// StartSession restarts rate control for a new headset session: B_eye returns
// to BInit, and the previous link's decrease hold and oscillation lock are
// dropped so the new link can back off immediately. This differs from a
// same-session LINK_DOWN re-warm, which preserves min(current B_eye, BInit):
// a new session has no backed-off rate worth inheriting from the old link.
// Overscan and controller state are left alone.
func (c *Controller) StartSession() {
	c.bEye = c.cfg.BInit
	c.lastTickMs = -1
	c.lastDecreaseMs = -1e18
	c.flipTimes = nil
	c.lastSign = 0
	c.oscLockUntil = -1
	c.belowFloorSince = -1
}

func (c *Controller) enterState(s CtrlState, nowMs float64) {
	c.state = s
	c.stateMs = nowMs
}

// checkLink enters LINK_DOWN when feedback is older than 200 ms.
func (c *Controller) checkLink(nowMs float64) {
	if c.state == StateBootProbe || c.state == StateLinkDown {
		return
	}
	if c.hasFb && nowMs-c.lastFbMs > LinkDownTimeoutMs {
		c.prevState = c.state
		c.enterState(StateLinkDown, nowMs)
		c.oX = OXCap
		c.oY = OYCap
		c.heldPair = true
		c.endPulse()
	}
}

// OnFeedback ingests one 90 Hz feedback datagram at nowMs and actuates the
// overscan, STILL/SKIP-lock, RECOVERY, and link-down paths.
func (c *Controller) OnFeedback(fb Feedback, nowMs float64) {
	if c.state == StateBootProbe {
		return
	}
	// Link-down exit takes precedence: any fresh datagram re-warms.
	// Same session, so preserve the backed-off rate: resume at
	// min(current B_eye, BInit) (clamped in enterWarmup) instead of
	// jumping back to BInit on a link that just stalled; AIMD climbs
	// back at its normal 5%/s. A session already at BInit resumes at
	// BInit. Overscan re-warm is unchanged.
	if c.state == StateLinkDown {
		resumeB := math.Min(c.bEye, c.cfg.BInit)
		c.enterWarmup(nowMs, resumeB)
		// Fresh decrease hold: >200 ms of silence is itself congestion
		// evidence, so do not probe upward immediately on resume; the
		// usual HoldAfterDecrease pause applies, then the 5%/s slope.
		c.lastDecreaseMs = nowMs
	}
	c.hasFb = true
	c.lastFbMs = nowMs
	c.checkLink(nowMs)

	if c.state == StateWarmup && nowMs-c.warmupMs >= WarmupMs {
		c.enterState(StateTrack, nowMs)
	}

	yaw := float64(fb.YawRateDpsX10) / 10
	pitch := float64(fb.PitchRateDpsX10) / 10
	omega := math.Hypot(yaw, pitch)

	// EMA of pose-to-submit latency in seconds (X10 fixed point: ms =
	// X10/10, s = X10/10000) feeding the lookahead.
	sample := float64(fb.PoseToSubmitMsX10) / 10000
	if !c.emaInit {
		c.emaLatS = sample
		c.emaInit = true
	} else {
		c.emaLatS += 0.1 * (sample - c.emaLatS)
	}
	// Finite-difference angular accelerations for the R2 trig law.
	var yawAccel, pitchAccel float64
	if c.prevRateMs >= 0 {
		if dts := (nowMs - c.prevRateMs) / 1000; dts > 0 {
			yawAccel = (yaw - c.prevYawRate) / dts
			pitchAccel = (pitch - c.prevPitchRate) / dts
		}
	}
	c.prevYawRate, c.prevPitchRate, c.prevRateMs = yaw, pitch, nowMs

	// Grok R2 §2 exact projective trig overscan (per-axis feedforward).
	// vLat = 0 on the live path: the sealed 48-byte wire carries no lateral
	// channel (the term is real only on replay sway segments).
	lat := clamp(c.emaLatS, 0.040, 0.080)
	oXff := OverscanFeedforward(c.cfg.ProjBase0,
		OverscanNeedXRad(yaw, yawAccel, 0, lat), OXFloor, OXCap)
	oYff := OverscanFeedforward(c.cfg.ProjBase5,
		OverscanNeedYRad(pitch, pitchAccel, lat), OYFloor, OYCap)
	// Empirical Quest 3 wide-FOV yaw-keystone coupling: yaw rotation dilates vertical
	// corner projection (~0.55*(oX-1)), preventing V-only border clamps on pure yaw pans.
	if ky := clamp(1.0+0.55*(oXff-1.0), OYFloor, OYCap); ky > oYff {
		oYff = ky
	}
	if c.lastOMs < 0 {
		c.oX, c.oY = oXff, oYff // first sample: feedforward by definition
	} else {
		dtO := nowMs - c.lastOMs
		if dtO < 0 {
			dtO = 0
		}
		allowFall := c.borderFallAllowed(nowMs)
		c.oX = relaxOverscan(c.oX, oXff, dtO, allowFall)
		c.oY = relaxOverscan(c.oY, oYff, dtO, allowFall)
	}
	c.lastOMs = nowMs
	// Border-clamp history + R2 short-window boost: borderFrac(last 30) >
	// 0.02 -> oX += 0.03, oY += 0.03 immediately (clamped to caps).
	c.pushBorder(fb.LossFlags&LossBorderClamp != 0)
	if c.state != StateLinkDown && c.borderFrac(BorderFracShortN) > BorderShortThresh {
		c.oX = math.Min(OXCap, c.oX+OBorderBoost)
		c.oY = math.Min(OYCap, c.oY+OBorderBoost)
	}
	c.oX = clamp(c.oX, OXFloor, OXCap)
	c.oY = clamp(c.oY, OYFloor, OYCap)

	// Deferred paths pause while THERMAL owns the host.
	if c.state == StateThermal {
		return
	}

	// STILL detector: |omega| < 5 deg/s for >= 500 ms.
	if omega < StillOmegaThresh {
		if c.stillSince < 0 {
			c.stillSince = nowMs
		}
		if c.state == StateTrack && nowMs-c.stillSince >= StillEnterMs {
			c.enterState(StateStill, nowMs)
		}
	} else {
		c.stillSince = -1
		if c.state == StateStill {
			c.enterState(StateTrack, nowMs)
			c.stillMaxQP = StillMaxQPTrack // relax on TRACK
			c.endPulse()
		}
	}

	// SKIP-lock byte detector: mean AU bytes < 0.35 * (B/90)/8.
	meanAU := (float64(fb.AUBytesL) + float64(fb.AUBytesR)) / 2
	skipThresh := SkipByteRatio * (c.bEye / 90) / 8
	if meanAU < skipThresh {
		c.lowConsec++
	} else {
		c.lowConsec = 0
	}

	// STILL pulse actuator (Grok R2 §1): at most one eye at a time,
	// eye = pulseSeq % 2, <= 3 frames per pulse, <= 1 pulse / 500 ms, only
	// after >= 300 ms quiet (subsumed by the 500 ms STILL entry, checked
	// explicitly) plus the SKIP condition and the artifact vote.
	if !c.pulseActive && c.state == StateStill && fb.StillArtifactVote == 1 &&
		c.lowConsec >= SkipConsecFrames &&
		c.stillSince >= 0 && nowMs-c.stillSince >= StillPulseDwellMs &&
		nowMs >= c.pulseLockUntil {
		c.startPulse(nowMs)
	}
	if c.pulseActive {
		c.stepPulse(nowMs, fb)
	}

	// RECOVERY triggers: decoder error, gap > 50, incomplete AU.
	if fb.LossFlags&(LossDecoderError|LossGap50|LossIncompleteAU) != 0 {
		if c.state != StateRecovery {
			c.enterState(StateRecovery, nowMs)
		}
		c.recordRecovery(nowMs)
	} else if c.state == StateRecovery {
		if c.stillSince >= 0 && nowMs-c.stillSince >= StillEnterMs {
			c.enterState(StateStill, nowMs)
		} else {
			c.enterState(StateTrack, nowMs)
		}
	}
}

// pushBorder records one border-clamp flag in the R2 history ring.
func (c *Controller) pushBorder(flag bool) {
	c.borderHist[c.borderIdx%BorderFracLongN] = flag
	c.borderIdx++
	if c.borderN < BorderFracLongN {
		c.borderN++
	}
}

// borderFrac returns the fraction of set flags over the last n feedbacks
// (n <= BorderFracLongN); short history is padded with clean frames.
func (c *Controller) borderFrac(n int) float64 {
	if n > BorderFracLongN {
		n = BorderFracLongN
	}
	set := 0
	for i := 0; i < n; i++ {
		idx := (c.borderIdx - 1 - i) % BorderFracLongN
		if idx < 0 {
			idx += BorderFracLongN
		}
		if i < c.borderN && c.borderHist[idx] {
			set++
		}
	}
	return float64(set) / float64(n)
}

// borderFallAllowed reports whether the long border window has been clean
// (frac(last 90) < 0.005) for at least BorderLongHoldMs, gating overscan
// fall toward feedforward.
func (c *Controller) borderFallAllowed(nowMs float64) bool {
	if c.borderFrac(BorderFracLongN) >= BorderLongThresh {
		c.longCleanSince = -1
		return false
	}
	if c.longCleanSince < 0 {
		c.longCleanSince = nowMs
	}
	return nowMs-c.longCleanSince >= BorderLongHoldMs
}

// startPulse opens one still pulse on eye = pulseSeq % 2 at the current
// adaptive qp. The first evaluation happens on the next feedback.
func (c *Controller) startPulse(nowMs float64) {
	c.pulseActive = true
	c.pulseEye = c.pulseSeq % 2
	c.pulseFrames = 0
	c.stillMaxQP = c.pulseQP
	c.lastPulseMs = nowMs
}

// endPulse closes any active pulse and restores the steady unconstrained
// cap of 51 without consuming a pulse sequence number.
func (c *Controller) endPulse() {
	if c.pulseActive {
		c.pulseActive = false
		c.pulseEye = -1
		c.pulseFrames = 0
		c.stillMaxQP = StillPulseQPSteady
	}
}

// finishPulse closes a completed or aborted pulse: restore 51, advance the
// eye alternation, and lock the next start for StillPulseCooldownMs.
func (c *Controller) finishPulse(nowMs float64) {
	c.pulseActive = false
	c.pulseEye = -1
	c.pulseFrames = 0
	c.stillMaxQP = StillPulseQPSteady
	c.pulseSeq++
	c.pulseLockUntil = nowMs + StillPulseCooldownMs
}

// stepPulse evaluates one pulse frame against its presented access unit.
// Pair guard first: pulse eye + sibling > 320000 drops the fat eye and
// holds the previous epoch (a gap, never a sibling fail-fast). Then the
// QP law: > 300000 restores 51, aborts and locks; < 40000 with the artifact
// vote steps qp down toward 26 for the next frame; after 3 frames the cap
// restores to 51.
func (c *Controller) stepPulse(nowMs float64, fb Feedback) {
	var eyeBytes, sibBytes uint64
	if c.pulseEye == 0 {
		eyeBytes, sibBytes = uint64(fb.AUBytesL), uint64(fb.AUBytesR)
	} else {
		eyeBytes, sibBytes = uint64(fb.AUBytesR), uint64(fb.AUBytesL)
	}
	if eyeBytes+sibBytes > PairCapBytes {
		// Drop the fat eye: hold the previous epoch, count the gap, abort
		// the pulse. No RECOVERY entry, no sibling fail-fast.
		c.finishPulse(nowMs)
		c.heldPair = true
		c.gaps++
		return
	}
	if eyeBytes > StillPulseBigAU {
		c.pulseQP = int(math.Min(StillPulseQPSteady, float64(c.pulseQP+4)))
		c.finishPulse(nowMs)
		return
	}
	applied := c.pulseQP
	if eyeBytes < StillPulseSmallAU && fb.StillArtifactVote == 1 {
		c.pulseQP = int(math.Max(StillPulseQPFloor, float64(c.pulseQP-2)))
	}
	c.pulseFrames++
	c.stillMaxQP = applied
	c.refreshes = append(c.refreshes, RefreshEvent{
		AtMs:       nowMs,
		Arm:        ArmStillMaxQP,
		AUBytes:    eyeBytes,
		MaxQP:      applied,
		PulseEye:   c.pulseEye,
		PulseFrame: c.pulseFrames - 1,
		PulseQP:    applied,
	})
	if c.pulseFrames >= StillPulseMaxFrames {
		c.finishPulse(nowMs)
		return
	}
	c.stillMaxQP = c.pulseQP
}

// lastRecoveryMs returns the last recovery action time.
func (c *Controller) lastRecoveryMs() float64 {
	if len(c.recoveries) == 0 {
		return -1e18
	}
	return c.recoveries[len(c.recoveries)-1].AtMs
}

// recordRecovery logs one recovery action (gated to one per 500 ms).
func (c *Controller) recordRecovery(nowMs float64) {
	if nowMs-c.lastRecoveryMs() < RecoveryCooldownMs {
		return
	}
	kind := ArmStaggeredIDR
	if c.cap.LTR && c.ltrUsable {
		kind = ArmLTR
	}
	c.recoveries = append(c.recoveries, RecoveryEvent{AtMs: nowMs, Kind: kind})
}

// ObservePair enforces invariants 1 and 7 on one presented stereo pair.
// Mismatched epochs hold the previous pair, enter RECOVERY, and count as a
// gap. Recovery AUs may differ in NAL type (keyness) across eyes; they may
// not differ in epoch. Mixed keyness outside recovery is a mismatch.
func (c *Controller) ObservePair(epochL, epochR uint32, keyL, keyR, isRecovery bool, nowMs float64) bool {
	if c.state == StateBootProbe {
		return false
	}
	if epochL != epochR {
		c.heldPair = true
		c.gaps++
		if c.state != StateThermal && c.state != StateLinkDown {
			if c.state != StateRecovery {
				c.enterState(StateRecovery, nowMs)
			}
			c.recordRecovery(nowMs)
		}
		return false
	}
	if keyL != keyR && !isRecovery {
		c.heldPair = true
		c.gaps++
		if c.state != StateThermal && c.state != StateLinkDown {
			if c.state != StateRecovery {
				c.enterState(StateRecovery, nowMs)
			}
			c.recordRecovery(nowMs)
		}
		return false
	}
	c.heldPair = false
	return true
}

// Tick10Hz actuates the AIMD rate/DRL loop. lossEvent covers decoder-error /
// incomplete-AU flags; ageP95Ms is the ageAtDraw p95; gapMs the worst recent
// gap. A missing datagram is NOT a loss event (invariant 8): callers pass no
// event and the hold/cooldown logic coasts.
func (c *Controller) Tick10Hz(nowMs, gHat, ageP95Ms, gapMs float64, lossEvent bool) {
	if c.state == StateBootProbe {
		return
	}
	c.checkLink(nowMs)
	c.gHat = gHat
	if c.state == StateWarmup && nowMs-c.warmupMs >= WarmupMs {
		c.enterState(StateTrack, nowMs)
	}
	dt := 0.1
	if c.lastTickMs >= 0 {
		dt = (nowMs - c.lastTickMs) / 1000
		if dt <= 0 {
			dt = 0.1
		}
		if dt > 1 {
			dt = 1
		}
	}
	c.lastTickMs = nowMs

	if c.state == StateLinkDown {
		return // frozen: no B motion while the link is down
	}

	backoff := lossEvent || ageP95Ms > 16 || gapMs > 50
	ceil := c.BCeil()
	locked := nowMs < c.oscLockUntil
	old := c.bEye
	newB := old

	// AIMD floor: the configured healthy floor normally. ONLY while the
	// backoff/congestion predicate is actively firing may AIMD step down to
	// BFloorCongested (4 Mbps/eye ~= 8 Mbps stereo + audio), so a congested
	// hospital Wi-Fi link can reach a stable operating point instead of being
	// pinned at 8 Mbps/eye where the loss storm only deepens. As soon as the
	// link recovers this returns to BFloorDefault and healthy operation is
	// bit-for-bit identical to before.
	floor := c.cfg.BFloor
	if backoff && c.state != StateThermal && floor > BFloorCongested {
		floor = BFloorCongested
	}

	switch {
	case locked:
		// OSCILLATION_LOCK: no B motion for 10 s.
	case backoff:
		target := BetaBackoff * old
		maxDrop := MaxDecreasePerSec * old * dt
		if nb := old - maxDrop; nb > target {
			newB = nb // glide toward beta*B at the 15%/s slope
		} else {
			newB = target
		}
		if newB < old {
			c.lastDecreaseMs = nowMs
		}
	default:
		if c.state == StateThermal {
			break // THERMAL suppresses increases; step 3 scales down separately
		}
		if nowMs-c.lastDecreaseMs < HoldAfterDecrease {
			break // 2 s hold after any decrease
		}
		if old < ceil {
			maxUp := MaxIncreasePerSec * old * dt
			if nb := old + maxUp; nb > ceil {
				newB = ceil
			} else {
				newB = nb
			}
		}
	}

	// Thermal step 3: after +10 s in THERMAL while the host still reads
	// serious-or-worse, glide B down at an equivalent 0.8x per second
	// (per-tick exponential, slope-audit safe) to the 6M emergency floor.
	if c.state == StateThermal && c.thermal >= ThermalSerious &&
		nowMs-c.thermalEntryMs >= ThermalStep3Ms {
		if sb := c.bEye * math.Pow(ThermalBStep, dt); sb < newB {
			newB = sb
		}
		if thermalFloor := math.Min(ThermalBFloor, c.cfg.BCeilMax); newB < thermalFloor {
			newB = thermalFloor
		}
	}

	// Absolute floor: AIMD never commands below the active floor (the
	// congested floor while backoff fires, the configured floor otherwise);
	// only the thermal ladder may dip toward 6M, tracked against the 10 s
	// budget. Only decreases are clamped: when B is still below a recovered
	// floor, AIMD ramps up at the normal 5%/s slope instead of snapping.
	if c.state != StateThermal && newB < floor && newB < old {
		newB = floor
	}

	c.applyB(old, newB, dt, nowMs)

	// Invariant 2 accounting: below-floor time is capped at 10 s. Outside
	// THERMAL the Phase 7 congested floor is a legitimate operating point
	// (the clamp above already bounds B), so only thermal excursions below
	// the configured floor count toward the budget; otherwise a link that
	// legitimately backed off to 4M would "fail" while AIMD ramps back up.
	acctFloor := c.cfg.BFloor
	if c.state != StateThermal {
		acctFloor = math.Min(acctFloor, BFloorCongested)
	}
	acctFloor = math.Min(acctFloor, c.cfg.BCeilMax)
	if c.bEye < acctFloor-1e-9 {
		if c.belowFloorSince < 0 {
			c.belowFloorSince = nowMs
		} else if nowMs-c.belowFloorSince > BelowFloorMaxMs {
			c.runFailed = true
		}
	} else {
		c.belowFloorSince = -1
	}
}

// applyB commits one AIMD step with oscillation tracking and slope audit.
func (c *Controller) applyB(old, newB, dt, nowMs float64) {
	if dt <= 0 {
		dt = 0.1
	}
	delta := newB - old
	sign := 0
	if delta > 0 {
		sign = 1
		c.maxUpPerSec = math.Max(c.maxUpPerSec, (delta/old)/dt)
	} else if delta < 0 {
		sign = -1
		c.maxDownPerSec = math.Max(c.maxDownPerSec, (-delta/old)/dt)
	}
	if sign != 0 {
		if c.lastSign != 0 && sign != c.lastSign {
			c.flipTimes = append(c.flipTimes, nowMs)
		}
		c.lastSign = sign
		// Prune flips outside the 10 s window; >= 3 flips lock for 10 s.
		kept := c.flipTimes[:0]
		for _, t := range c.flipTimes {
			if nowMs-t <= OscWindowMs {
				kept = append(kept, t)
			}
		}
		c.flipTimes = kept
		if len(c.flipTimes) >= OscFlipThreshold {
			c.oscLockUntil = nowMs + OscLockMs
			c.oscLocks++
			c.flipTimes = nil
			c.lastSign = 0
		}
	}
	c.bEye = newB
}

// ObserveThermal drives the thermal ladder. Serious-or-worse sustained for
// 5 s enters THERMAL (step 1: shadow stride 1->2); +5 s applies step 2
// (MSAA 4->2); step 3 scales B in Tick10Hz. Only 30 s at nominal undoes the
// ladder and returns to TRACK. Fair is neutral: it breaks the serious run
// without starting the nominal timer.
func (c *Controller) ObserveThermal(ts ThermalState, nowMs float64) {
	c.thermal = ts
	switch {
	case ts >= ThermalSerious:
		c.nominalSince = -1
		if c.seriousSince < 0 {
			c.seriousSince = nowMs
		}
		if c.state != StateThermal && c.state != StateBootProbe &&
			c.state != StateLinkDown &&
			nowMs-c.seriousSince >= ThermalSeriousMs {
			c.prevState = c.state
			c.enterState(StateThermal, nowMs)
			c.thermalEntryMs = nowMs
			c.savedB = c.bEye
			c.shadowStride = 2 // step 1
			c.thermalStep2 = false
		}
		if c.state == StateThermal && !c.thermalStep2 &&
			nowMs-c.thermalEntryMs >= ThermalStep2Ms {
			c.msaa = 2 // step 2
			c.thermalStep2 = true
		}
	case ts == ThermalNominal:
		c.seriousSince = -1
		if c.nominalSince < 0 {
			c.nominalSince = nowMs
		}
		if c.state == StateThermal && nowMs-c.nominalSince >= ThermalUndoMs {
			c.shadowStride = 1
			c.msaa = 4
			c.bEye = math.Min(math.Max(c.savedB, c.cfg.BFloor), c.cfg.BCeilMax)
			c.belowFloorSince = -1
			c.nominalSince = -1
			c.enterState(StateTrack, nowMs)
		}
	default: // fair: neutral, breaks the serious run
		c.seriousSince = -1
	}
}
