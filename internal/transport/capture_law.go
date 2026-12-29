package transport

import (
	"math"
	"time"

	"github.com/simnova/open-cloudxr/internal/controller"
)

// CaptureLaw is the single canonical 6-DoF adaptive motion prediction and
// per-axis projective overscan engine shared identically by live streaming
// (Server.handlePose / PrepareStereoPair) and offline/GPU/URL replay
// (opencloudxr replay). Keeping one implementation guarantees zero drift
// between live headset behavior and replay validation.
type CaptureLaw struct {
	hasPose          bool
	prevPoseTime     time.Time
	prevSampleMs     float64
	prevFwd          [3]float64
	prevRight        [3]float64
	prevUp           [3]float64
	prevPos          [3]float64
	smoothedRateDps  float64
	smoothedYawDps   float64 // signed head yaw rate (+right, deg/s)
	smoothedPitchDps float64 // signed head pitch rate (+up, deg/s)
	smoothedRollDps  float64 // head roll rate magnitude (deg/s)
	smoothedYawAcc   float64 // smoothed yaw acceleration magnitude (deg/s^2)
	smoothedPitchAcc float64 // smoothed pitch acceleration magnitude (deg/s^2)
	smoothedVel      [3]float64
	smoothedLatMps   float64
	rttEmaS          float64 // smoothed measured RTT in seconds
	photonAgeS       float64 // fast-attack measured capture-to-draw age in seconds
	heldOx           float64 // instant-rise / smooth-decay overscan X
	heldOy           float64 // instant-rise / smooth-decay overscan Y
}

// CaptureDecision is the output of CaptureLaw.Apply for one stereo eye pair.
type CaptureDecision struct {
	LeftC2W   [16]float32
	LeftProj  [16]float32
	RightC2W  [16]float32
	RightProj [16]float32
	PredShift [3]float32
	Overscan  [2]float32
	ShiftNDC  [2]float32
	LeadSec   float64
	HorizonS  float64
}

// Reset clears all motion derivatives and held overscan (called on reconnect).
func (l *CaptureLaw) Reset() {
	*l = CaptureLaw{}
}

// ObserveRTT updates the smoothed RTT estimate from measured feedback (ms)
// with asymmetric fast-attack (0.45 rising) / slow-release (0.12 falling) so
// CaptureLaw expands overscan immediately at Wi-Fi burst onset.
func (l *CaptureLaw) ObserveRTT(rttMs float64) {
	if rttMs <= 0 || rttMs >= 500 {
		return
	}
	rttS := rttMs / 1000.0
	switch {
	case l.rttEmaS <= 0:
		l.rttEmaS = rttS
	case rttS > l.rttEmaS:
		l.rttEmaS += 0.45 * (rttS - l.rttEmaS)
	default:
		l.rttEmaS += 0.12 * (rttS - l.rttEmaS)
	}
}

// ObservePhotonAge incorporates Quest's real measured age-at-draw (ms) so
// QUIC stream queuing or Wi-Fi stalls immediately widen CaptureLaw's horizon
// even when lightweight UDP RTT probes stay low.
func (l *CaptureLaw) ObservePhotonAge(ageMs float64) {
	if ageMs <= 0 || ageMs >= 500 {
		return
	}
	ageS := ageMs / 1000.0
	if l.photonAgeS <= 0 || ageS > l.photonAgeS {
		l.photonAgeS = 0.60*ageS + 0.40*l.photonAgeS
	} else {
		l.photonAgeS = 0.10*ageS + 0.90*l.photonAgeS
	}
}

// finiteFloat32 reports whether v is neither NaN nor +/-Inf (exponent != all-ones).
func finiteFloat32(v float32) bool {
	return math.Float32bits(v)&0x7f800000 != 0x7f800000
}

// finiteFloat64 reports whether v is neither NaN nor +/-Inf (exponent != all-ones).
func finiteFloat64(v float64) bool {
	return math.Float64bits(v)&0x7ff0000000000000 != 0x7ff0000000000000
}

// ObservePose updates 6-DoF linear velocity, signed per-axis yaw/pitch/roll
// rates, and angular acceleration from one incoming left-eye c2w matrix.
// Prefers Quest's monotonic sensor sampleMs delta over host arrival wall time
// to keep Wi-Fi arrival jitter out of velocity estimates.
//
// A pose with any non-finite c2w entry or sampleMs is ignored entirely
// (state unchanged): one bad frame must not permanently poison the smoothed
// derivatives, which have no NaN recovery path without Reset.
func (l *CaptureLaw) ObservePose(c2wL [16]float32, sampleMs float64, now time.Time) {
	if !finiteFloat64(sampleMs) {
		return
	}
	for i := range c2wL {
		if !finiteFloat32(c2wL[i]) {
			return
		}
	}
	fwd := norm3Vec(-float64(c2wL[8]), -float64(c2wL[9]), -float64(c2wL[10]))
	right := norm3Vec(float64(c2wL[0]), float64(c2wL[1]), float64(c2wL[2]))
	up := norm3Vec(float64(c2wL[4]), float64(c2wL[5]), float64(c2wL[6]))
	pos := [3]float64{float64(c2wL[12]), float64(c2wL[13]), float64(c2wL[14])}

	if l.hasPose && !l.prevPoseTime.IsZero() {
		dt := now.Sub(l.prevPoseTime).Seconds()
		if sampleMs > l.prevSampleMs && l.prevSampleMs > 0 {
			sDt := (sampleMs - l.prevSampleMs) / 1000.0
			if sDt > 0.002 && sDt < 0.25 {
				dt = sDt
			}
		}
		if dt > 0.002 && dt < 0.25 {
			dot := clampFloat64(fwd[0]*l.prevFwd[0]+fwd[1]*l.prevFwd[1]+fwd[2]*l.prevFwd[2], -1, 1)
			angDeg := math.Acos(dot) * (180.0 / math.Pi)
			angDps := angDeg / dt

			// Extract signed yaw/pitch via atan2 against previous basis so long Wi-Fi
			// pose gaps (e.g. 140 ms @ 551 deg/s) never saturate asin().
			var yawDps, pitchDps, rollDps float64
			if l.prevRight[0] != 0 || l.prevRight[1] != 0 || l.prevRight[2] != 0 {
				fFwd := fwd[0]*l.prevFwd[0] + fwd[1]*l.prevFwd[1] + fwd[2]*l.prevFwd[2]
				fRight := fwd[0]*l.prevRight[0] + fwd[1]*l.prevRight[1] + fwd[2]*l.prevRight[2]
				fUp := fwd[0]*l.prevUp[0] + fwd[1]*l.prevUp[1] + fwd[2]*l.prevUp[2]
				yawDps = math.Atan2(fRight, math.Max(1e-4, fFwd)) * (180.0 / math.Pi) / dt
				pitchDps = math.Atan2(fUp, math.Max(1e-4, fFwd)) * (180.0 / math.Pi) / dt
				uUp := up[0]*l.prevUp[0] + up[1]*l.prevUp[1] + up[2]*l.prevUp[2]
				uRight := up[0]*l.prevRight[0] + up[1]*l.prevRight[1] + up[2]*l.prevRight[2]
				rollDps = math.Abs(math.Atan2(uRight, math.Max(1e-4, uUp))) * (180.0 / math.Pi) / dt
			}

			if angDps > l.smoothedRateDps {
				l.smoothedRateDps = 0.85*angDps + 0.15*l.smoothedRateDps
			} else {
				l.smoothedRateDps = 0.06*angDps + 0.94*l.smoothedRateDps
			}

			dx := pos[0] - l.prevPos[0]
			dy := pos[1] - l.prevPos[1]
			dz := pos[2] - l.prevPos[2]
			stepDist := math.Sqrt(dx*dx + dy*dy + dz*dz)
			stepMps := stepDist / dt
			// Rate-normalized discontinuity guard: only zero derivatives on true teleports,
			// snap-turns, or tracking resets — never on continuous whip-pans across a Wi-Fi pose gap.
			if stepDist > 0.50 || angDeg > 45.0 || angDps > 850.0 || stepMps > 6.5 {
				// Discrete snap-turn, teleport, or sitting<->standing jump: zero derivatives immediately.
				l.smoothedRateDps = 0
				l.smoothedVel = [3]float64{}
				l.smoothedLatMps = 0
				l.smoothedYawDps = 0
				l.smoothedPitchDps = 0
				l.smoothedRollDps = 0
				l.smoothedYawAcc = 0
				l.smoothedPitchAcc = 0
			} else {
				prevYaw, prevPitch := l.smoothedYawDps, l.smoothedPitchDps
				switch {
				case yawDps*l.smoothedYawDps < 0 && math.Abs(yawDps) > 8.0:
					// Yaw turnaround: follow 85% of the new rate so the frustum
					// reverses with the head instead of braking to a stall.
					l.smoothedYawDps = 0.85 * yawDps
				case math.Abs(yawDps) > math.Abs(l.smoothedYawDps):
					l.smoothedYawDps = 0.80*yawDps + 0.20*l.smoothedYawDps
				default:
					// Same-sign deceleration only.
					l.smoothedYawDps = 0.62*yawDps + 0.38*l.smoothedYawDps
				}
				switch {
				case pitchDps*l.smoothedPitchDps < 0 && math.Abs(pitchDps) > 8.0:
					l.smoothedPitchDps = 0.85 * pitchDps
				case math.Abs(pitchDps) > math.Abs(l.smoothedPitchDps):
					l.smoothedPitchDps = 0.80*pitchDps + 0.20*l.smoothedPitchDps
				default:
					l.smoothedPitchDps = 0.62*pitchDps + 0.38*l.smoothedPitchDps
				}
				if rollDps > l.smoothedRollDps {
					l.smoothedRollDps = 0.80*rollDps + 0.20*l.smoothedRollDps
				} else {
					l.smoothedRollDps = 0.08*rollDps + 0.92*l.smoothedRollDps
				}
				yAcc := math.Min(1200.0, math.Abs(l.smoothedYawDps-prevYaw)/dt)
				pAcc := math.Min(1200.0, math.Abs(l.smoothedPitchDps-prevPitch)/dt)
				l.smoothedYawAcc = 0.35*yAcc + 0.65*l.smoothedYawAcc
				l.smoothedPitchAcc = 0.35*pAcc + 0.65*l.smoothedPitchAcc

				vx, vy, vz := dx/dt, dy/dt, dz/dt
				spd := math.Sqrt(vx*vx + vy*vy + vz*vz)
				const maxVelMps = 2.5
				if spd > maxVelMps {
					sc := maxVelMps / spd
					vx *= sc
					vy *= sc
					vz *= sc
					spd = maxVelMps
				}
				prevSpd := math.Sqrt(l.smoothedVel[0]*l.smoothedVel[0] + l.smoothedVel[1]*l.smoothedVel[1] + l.smoothedVel[2]*l.smoothedVel[2])
				dotV := vx*l.smoothedVel[0] + vy*l.smoothedVel[1] + vz*l.smoothedVel[2]
				if dotV < 0 && spd > 0.04 && prevSpd > 0.04 {
					// Hard sway reversal brake: kill stale velocity immediately even on gentle
					// sinusoidal look-down sway turnarounds so predictions never overshoot.
					l.smoothedVel = [3]float64{0.35 * vx, 0.35 * vy, 0.35 * vz}
				} else {
					alpha := 0.50
					if dotV < 0 {
						alpha = 0.80
					} else if spd < prevSpd {
						alpha = 0.80
					}
					l.smoothedVel[0] = alpha*vx + (1-alpha)*l.smoothedVel[0]
					l.smoothedVel[1] = alpha*vy + (1-alpha)*l.smoothedVel[1]
					l.smoothedVel[2] = alpha*vz + (1-alpha)*l.smoothedVel[2]
				}
				newSpd := math.Sqrt(l.smoothedVel[0]*l.smoothedVel[0] + l.smoothedVel[1]*l.smoothedVel[1] + l.smoothedVel[2]*l.smoothedVel[2])
				if newSpd < 0.015 {
					l.smoothedVel[0] *= 0.5
					l.smoothedVel[1] *= 0.5
					l.smoothedVel[2] *= 0.5
				}
				if spd > l.smoothedLatMps {
					l.smoothedLatMps = 0.70*spd + 0.30*l.smoothedLatMps
				} else {
					l.smoothedLatMps = 0.08*spd + 0.92*l.smoothedLatMps
				}
			}
		} else if dt >= 0.25 {
			l.smoothedRateDps = 0
			l.smoothedVel = [3]float64{}
			l.smoothedLatMps = 0
			l.smoothedYawDps = 0
			l.smoothedPitchDps = 0
			l.smoothedRollDps = 0
			l.smoothedYawAcc = 0
			l.smoothedPitchAcc = 0
		}
	}

	l.prevFwd = fwd
	l.prevRight = right
	l.prevUp = up
	l.prevPos = pos
	l.prevSampleMs = sampleMs
	l.prevPoseTime = now
	l.hasPose = true
}

// Apply computes the predicted capture c2w matrices and adaptively overscanned,
// directionally-shifted capture projection matrices for both eyes.
// poseAgeSec is the elapsed time since the latest pose arrived (0 in replay).
func (l *CaptureLaw) Apply(leftC2W, leftProj, rightC2W, rightProj [16]float32, poseAgeSec float64) CaptureDecision {
	rttS := l.rttEmaS
	if rttS <= 0 {
		rttS = 0.018
	}
	baseLead := clampFloat64(0.5*rttS+0.022, 0.020, 0.056)
	if l.photonAgeS > 0 {
		// Use 84% of measured Quest capture-to-display photon age (backed by the
		// 0.04 m/s reversal brake + 0.80 decel damping) so walking up to close
		// props like the chessboard and swaying feels crisp without overshoot.
		baseLead = clampFloat64(0.84*l.photonAgeS, 0.022, 0.056)
	}
	predMaxShiftM := 0.080
	if baseLead > 0.028 {
		predMaxShiftM = 0.125
	}

	var predShift [3]float32
	if poseAgeSec >= 0 && poseAgeSec < 0.050 {
		fade := 1.0
		if poseAgeSec > 0.025 {
			fade = (0.050 - poseAgeSec) / 0.025
		}
		lead := baseLead * fade
		px := l.smoothedVel[0] * lead
		py := l.smoothedVel[1] * lead
		pz := l.smoothedVel[2] * lead
		pLen := math.Sqrt(px*px + py*py + pz*pz)
		if pLen > predMaxShiftM {
			sc := predMaxShiftM / pLen
			px *= sc
			py *= sc
			pz *= sc
		}
		if pLen > 1e-5 {
			predShift = [3]float32{float32(px), float32(py), float32(pz)}
			leftC2W[12] += predShift[0]
			leftC2W[13] += predShift[1]
			leftC2W[14] += predShift[2]
			rightC2W[12] += predShift[0]
			rightC2W[13] += predShift[1]
			rightC2W[14] += predShift[2]
		}
	}

	projBaseX := math.Abs(float64(leftProj[0]))
	if projBaseX < 0.2 {
		projBaseX = controller.ProjBase0Default
	}
	projBaseY := math.Abs(float64(leftProj[5]))
	if projBaseY < 0.2 {
		projBaseY = controller.ProjBase5Default
	}

	// Full motion-to-photon horizon: max(RTT + 42 ms, measured Quest age-at-draw), bounded to [60, 145] ms.
	latS := clampFloat64(math.Max(0.042+rttS, l.photonAgeS), 0.060, 0.145)
	yawAbs := math.Max(math.Abs(l.smoothedYawDps), l.smoothedRateDps)
	pitchAbsEarly := math.Abs(l.smoothedPitchDps)
	// r08: +11 ms rotational overscan horizon only during fast turns so the
	// trailing edge retains coverage; stationary overscan untouched.
	rotLatS := latS
	if yawAbs > 40.0 || pitchAbsEarly > 40.0 {
		rotLatS = latS + 0.011
	}
	rollRad := math.Min(0.32, l.smoothedRollDps*(math.Pi/180.0)*latS)
	rollScale := 1.0 + 0.75*(math.Cos(rollRad)+math.Sin(rollRad)-1.0)

	// Tangential physical-sway ATW needs modest border margin when swaying near tabletops/floor.
	// Rotational overscan headroom is raised ~11% during fast yaw/pitch turns
	// only (0% when stationary) so oor drops toward <1% without widening
	// stationary overscan; translational predShift/baseLead/predMaxShiftM untouched.
	// Ratchet #43 (r42 1.30x -> 1.55x): multiply only the dynamic (moving)
	// rotational+translational overscan need by 1.55x under the existing 1.80
	// cap. A stationary head (all smoothed rates/lat/roll/vel zero) skips
	// scaling so need and the 1.12 OXFloor/OYFloor sharpness are identical;
	// ff caps below stay at 1.80.
	moving := yawAbs > 0 || pitchAbsEarly > 0 || l.smoothedLatMps > 0 || l.smoothedRollDps > 0 || l.smoothedVel != [3]float64{}
	yawBoost := clampFloat64((yawAbs-25.0)/75.0, 0, 1)
	rotNeedX := controller.OverscanNeedXRad(yawAbs, l.smoothedYawAcc*0.50, 0, rotLatS)
	rotNeedX *= 1.0 + 0.11*yawBoost
	transNeedX := math.Atan2(math.Abs(l.smoothedLatMps*0.35)*latS, controller.ParallaxDepthM)
	needX := rotNeedX + transNeedX
	if moving {
		needX *= 1.72
	}
	ffOx := math.Min(1.80, controller.OverscanFeedforward(projBaseX, needX, controller.OXFloor, 1.75)*rollScale)

	pitchAbs := math.Abs(l.smoothedPitchDps)
	pitchBoost := clampFloat64((pitchAbs-25.0)/75.0, 0, 1)
	rotNeedY := controller.OverscanNeedYRad(pitchAbs, l.smoothedPitchAcc*0.50, rotLatS)
	rotNeedY *= 1.0 + 0.11*pitchBoost
	needY := rotNeedY + math.Atan2(math.Min(0.06, l.smoothedLatMps*latS*0.35), 1.4)
	if moving {
		needY *= 1.72
	}
	oyPitch := controller.OverscanFeedforward(projBaseY, needY, controller.OYFloor, 1.75) * rollScale
	// Horizontal yaw on Quest 3's 54° outer lens edge creates cos(54°)/cos(54°+dyaw) vertical
	// keystone magnification (~0.95x of horizontal overscan expansion at rapid whip-pans).
	oyCoupled := math.Max(controller.OYFloor, math.Min(1.78, 1.0+0.95*(ffOx-1.0)))
	ffOy := math.Min(1.80, math.Max(oyPitch, oyCoupled))
	// Symmetric pitch-keystone coupling onto X for rapid up/down nods.
	oxPitchCoupled := math.Max(controller.OXFloor, math.Min(1.78, 1.0+0.78*(ffOy-1.0)))
	ffOx = math.Min(1.80, math.Max(ffOx, oxPitchCoupled))

	// Instant rise, smooth 0.27/s fall so overscan never drops prematurely during whip-pan tails.
	// Freeze decay while poseAgeSec > 30 ms so a Wi-Fi pose stall never shrinks margin prematurely.
	if ffOx >= l.heldOx || l.heldOx < controller.OXFloor {
		l.heldOx = ffOx
	} else if poseAgeSec <= 0.030 {
		l.heldOx = math.Max(ffOx, l.heldOx-0.003)
	}
	if ffOy >= l.heldOy || l.heldOy < controller.OYFloor {
		l.heldOy = ffOy
	} else if poseAgeSec <= 0.030 {
		l.heldOy = math.Max(ffOy, l.heldOy-0.003)
	}

	osX := float32(l.heldOx)
	osY := float32(l.heldOy)
	shiftX := float32(math.Tan(l.smoothedYawDps*(math.Pi/180.0)*latS*0.95) * projBaseX / l.heldOx)
	shiftY := float32(math.Tan(l.smoothedPitchDps*(math.Pi/180.0)*latS*0.95) * projBaseY / l.heldOy)

	return CaptureDecision{
		LeftC2W:   leftC2W,
		LeftProj:  ApplyOverscanShifted(leftProj, osX, osY, shiftX, shiftY),
		RightC2W:  rightC2W,
		RightProj: ApplyOverscanShifted(rightProj, osX, osY, shiftX, shiftY),
		PredShift: predShift,
		Overscan:  [2]float32{osX, osY},
		ShiftNDC:  [2]float32{shiftX, shiftY},
		LeadSec:   baseLead,
		HorizonS:  latS,
	}
}

// SmoothedVel returns the current damped 3D head linear velocity (m/s).
func (l *CaptureLaw) SmoothedVel() [3]float64 { return l.smoothedVel }

// SmoothedRateDps returns the smoothed head angular speed magnitude (deg/s).
func (l *CaptureLaw) SmoothedRateDps() float64 { return l.smoothedRateDps }

// PrevPoseTime returns the host timestamp of the latest observed pose.
func (l *CaptureLaw) PrevPoseTime() time.Time { return l.prevPoseTime }

// SetTestState seeds velocity and timestamp for deterministic unit tests.
func (l *CaptureLaw) SetTestState(vel [3]float64, prevTime time.Time) {
	l.smoothedVel = vel
	l.prevPoseTime = prevTime
	l.hasPose = true
}

// ApplyOverscanShifted scales capture projection tangents by (osX, osY) while
// leaving Quest 3's asymmetric optical center offsets P[8], P[9] invariant
// (giving the wider temporal/lower edges proportionally more nonlinear sec²(a)
// tangent headroom), and adds a bounded directional frustum shift toward turns.
func ApplyOverscanShifted(p [16]float32, osX, osY, shiftX, shiftY float32) [16]float32 {
	if osX > 1.0 {
		p[0] /= osX
		mx := (osX - 1.0) / osX
		maxShiftX := 0.45 * mx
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
		maxShiftY := 0.45 * my
		if shiftY > maxShiftY {
			shiftY = maxShiftY
		} else if shiftY < -maxShiftY {
			shiftY = -maxShiftY
		}
		p[9] += shiftY
	}
	return p
}

func norm3Vec(x, y, z float64) [3]float64 {
	l := math.Sqrt(x*x + y*y + z*z)
	if l < 1e-9 {
		return [3]float64{0, 0, 1}
	}
	return [3]float64{x / l, y / l, z / l}
}

func clampFloat64(v, lo, hi float64) float64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}
