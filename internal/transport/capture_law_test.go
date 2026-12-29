package transport

import (
	"math"
	"testing"
	"time"
)

func makePoseMatrix(x, y, z, yawRad, pitchRad, rollRad float64) [16]float32 {
	cy, sy := math.Cos(yawRad), math.Sin(yawRad)
	cp, sp := math.Cos(pitchRad), math.Sin(pitchRad)
	cr, sr := math.Cos(rollRad), math.Sin(rollRad)
	// R = Ry(yaw) * Rx(pitch) * Rz(roll), column-major.
	r00 := cy*cr + sy*sp*sr
	r10 := cp * sr
	r20 := -sy*cr + cy*sp*sr

	r01 := -cy*sr + sy*sp*cr
	r11 := cp * cr
	r21 := sy*sr + cy*sp*cr

	r02 := sy * cp
	r12 := -sp
	r22 := cy * cp

	return [16]float32{
		float32(r00), float32(r10), float32(r20), 0,
		float32(r01), float32(r11), float32(r21), 0,
		float32(r02), float32(r12), float32(r22), 0,
		float32(x), float32(y), float32(z), 1,
	}
}

func questAsymProj() [16]float32 {
	return [16]float32{
		0.87, 0, 0, 0,
		0, 0.90, 0, 0,
		-0.2425, -0.1932, -1.001, -1.0,
		0, 0, -0.10005, 0,
	}
}

func TestCaptureLawLinearReversalBrake(t *testing.T) {
	var law CaptureLaw
	t0 := time.Unix(1000, 0)
	// Move steadily +X at 1.0 m/s for 10 frames (90 Hz).
	for i := 0; i < 10; i++ {
		ts := float64(i) * (1000.0 / 90.0)
		p := makePoseMatrix(float64(i)/90.0, 1.6, 0, 0, 0, 0)
		law.ObservePose(p, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
	}
	if law.SmoothedVel()[0] < 0.7 {
		t.Fatalf("expected positive X velocity > 0.7 m/s, got %.3f", law.SmoothedVel()[0])
	}
	// Sudden reversal (-X at -1.0 m/s): velocity must flip sign immediately on the first reversed sample!
	tsRev := 10.0 * (1000.0 / 90.0)
	pRev := makePoseMatrix(8.0/90.0, 1.6, 0, 0, 0, 0)
	law.ObservePose(pRev, tsRev, t0.Add(time.Duration(tsRev*float64(time.Millisecond))))
	if law.SmoothedVel()[0] >= 0 {
		t.Fatalf("expected reversal brake to flip velocity negative immediately, got %.4f", law.SmoothedVel()[0])
	}
}

func TestCaptureLawAngularReversalBrakeAndRollOverscan(t *testing.T) {
	var law CaptureLaw
	proj := questAsymProj()
	t0 := time.Unix(1000, 0)

	// Pitch steadily up (+180 deg/s) for 8 frames.
	for i := 0; i < 8; i++ {
		ts := float64(i) * (1000.0 / 90.0)
		pitch := float64(i) * (2.0 * math.Pi / 180.0)
		p := makePoseMatrix(0, 1.6, 0, 0, pitch, 0)
		law.ObservePose(p, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
	}
	decUp := law.Apply(makePoseMatrix(0, 1.6, 0, 0, 0.25, 0), proj, makePoseMatrix(0.06, 1.6, 0, 0, 0.25, 0), proj, 0)
	if decUp.ShiftNDC[1] <= 0 {
		t.Fatalf("expected positive pitch directional shift while pitching up, got %.4f", decUp.ShiftNDC[1])
	}

	// Reverse pitch down immediately: ShiftNDC[1] must flip negative on the first reversed frame!
	tsRev := 8.0 * (1000.0 / 90.0)
	pDown := makePoseMatrix(0, 1.6, 0, 0, 5.0*(math.Pi/180.0), 0)
	law.ObservePose(pDown, tsRev, t0.Add(time.Duration(tsRev*float64(time.Millisecond))))
	decDown := law.Apply(pDown, proj, pDown, proj, 0)
	if decDown.ShiftNDC[1] >= 0 {
		t.Fatalf("expected pitch reversal brake to flip ShiftNDC[1] negative, got %.4f", decDown.ShiftNDC[1])
	}

	// Verify head roll expands both X and Y overscan above stationary floor.
	var rollLaw CaptureLaw
	for i := 0; i < 8; i++ {
		ts := float64(i) * (1000.0 / 90.0)
		roll := float64(i) * (1.8 * math.Pi / 180.0) // ~162 deg/s head tilt
		p := makePoseMatrix(0, 1.6, 0, 0, 0, roll)
		rollLaw.ObservePose(p, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
	}
	decRoll := rollLaw.Apply(makePoseMatrix(0, 1.6, 0, 0, 0, 0.2), proj, makePoseMatrix(0.06, 1.6, 0, 0, 0, 0.2), proj, 0)
	if decRoll.Overscan[0] <= 1.22 || decRoll.Overscan[1] <= 1.22 {
		t.Fatalf("expected roll overscan > 1.22 on both axes, got ox=%.3f oy=%.3f", decRoll.Overscan[0], decRoll.Overscan[1])
	}
}

func TestCaptureLawDiscreteJumpZeroesDerivatives(t *testing.T) {
	var law CaptureLaw
	t0 := time.Unix(1000, 0)
	for i := 0; i < 6; i++ {
		ts := float64(i) * (1000.0 / 90.0)
		p := makePoseMatrix(float64(i)*0.015, 1.1, 0, 0, 0, 0)
		law.ObservePose(p, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
	}
	// Sudden sitting->standing / teleport jump of +0.55 m in one frame (> 0.50 m guard).
	tsJump := 6.0 * (1000.0 / 90.0)
	pJump := makePoseMatrix(0.09, 1.65, 0, 0, 0, 0)
	law.ObservePose(pJump, tsJump, t0.Add(time.Duration(tsJump*float64(time.Millisecond))))
	vel := law.SmoothedVel()
	if vel != [3]float64{} {
		t.Fatalf("expected discrete jump to zero velocity, got %+v", vel)
	}
}

func TestCaptureLawSurvives140msGapDuringWhipPan(t *testing.T) {
	var law CaptureLaw
	proj := questAsymProj()
	t0 := time.Unix(1000, 0)
	// Steady 220 deg/s yaw right for 6 frames @ 90 Hz (~2.44 deg/frame).
	const yawRate = 220.0
	for i := 0; i < 6; i++ {
		ts := float64(i) * (1000.0 / 90.0)
		yawRad := -(yawRate * (ts / 1000.0)) * (math.Pi / 180.0)
		p := makePoseMatrix(0, 1.6, 0, yawRad, 0, 0)
		law.ObservePose(p, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
	}
	// Inject a 140 ms Wi-Fi pose gap while continuing at 220 deg/s (~30.8 deg total turn):
	// old 12-deg gate would wipe derivatives to 0; rate-normalized gate must preserve them!
	tsAfter := 5.0*(1000.0/90.0) + 140.0
	yawAfter := -(yawRate * (tsAfter / 1000.0)) * (math.Pi / 180.0)
	pAfter := makePoseMatrix(0, 1.6, 0, yawAfter, 0, 0)
	law.ObservePose(pAfter, tsAfter, t0.Add(time.Duration(tsAfter*float64(time.Millisecond))))
	dec := law.Apply(pAfter, proj, pAfter, proj, 0)
	if dec.ShiftNDC[0] <= 0.02 || dec.Overscan[0] < 1.25 {
		t.Fatalf("expected whip-pan derivatives & shift preserved across 140ms Wi-Fi gap, got ox=%.3f shiftX=%.4f", dec.Overscan[0], dec.ShiftNDC[0])
	}
}

func TestCaptureLawRTTHorizonAndAsymmetricProjInvariance(t *testing.T) {
	var lanLaw, burstLaw CaptureLaw
	proj := questAsymProj()
	lanLaw.ObserveRTT(15.0)
	for i := 0; i < 20; i++ {
		burstLaw.ObserveRTT(105.0)
	}
	decLAN := lanLaw.Apply(makePoseMatrix(0, 1.6, 0, 0, 0, 0), proj, makePoseMatrix(0.06, 1.6, 0, 0, 0, 0), proj, 0)
	decBurst := burstLaw.Apply(makePoseMatrix(0, 1.6, 0, 0, 0, 0), proj, makePoseMatrix(0.06, 1.6, 0, 0, 0, 0), proj, 0)
	if decBurst.HorizonS <= decLAN.HorizonS+0.05 {
		t.Fatalf("expected Wi-Fi burst horizon >> LAN horizon, got LAN=%.3fs burst=%.3fs", decLAN.HorizonS, decBurst.HorizonS)
	}
	// With zero shift, Quest 3 asymmetric P[8]/P[9] must stay invariant.
	scaled := ApplyOverscanShifted(proj, 1.25, 1.20, 0, 0)
	if math.Abs(float64(scaled[8]-proj[8])) > 1e-6 || math.Abs(float64(scaled[9]-proj[9])) > 1e-6 {
		t.Fatalf("expected asymmetric P[8]/P[9] invariant at shift=0, got P[8]=%.4f P[9]=%.4f", scaled[8], scaled[9])
	}
	// Extreme shift must be bounded to +/-0.45 * (os-1)/os.
	clamped := ApplyOverscanShifted(proj, 1.50, 1.40, 9.9, -9.9)
	wantMaxX := 0.45 * (1.50 - 1.0) / 1.50
	wantMaxY := 0.45 * (1.40 - 1.0) / 1.40
	if math.Abs(float64(clamped[8]-proj[8])-wantMaxX) > 1e-4 {
		t.Fatalf("shiftX clamp mismatch: got %.5f want %.5f", clamped[8]-proj[8], wantMaxX)
	}
	if math.Abs(float64(clamped[9]-proj[9])+wantMaxY) > 1e-4 {
		t.Fatalf("shiftY clamp mismatch: got %.5f want %.5f", clamped[9]-proj[9], -wantMaxY)
	}
}

func TestCaptureLawPhotonAgeDrivenWalkPrediction(t *testing.T) {
	var law CaptureLaw
	proj := questAsymProj()
	t0 := time.Unix(1000, 0)
	// Feed realistic Quest measured photon age (48 ms) and smooth 2.2 m/s forward walk (-Z).
	for i := 0; i < 6; i++ {
		law.ObservePhotonAge(48.0)
	}
	for i := 0; i < 10; i++ {
		ts := float64(i) * (1000.0 / 90.0)
		p := makePoseMatrix(0, 1.6, -2.2*(ts/1000.0), 0, 0, 0)
		law.ObservePose(p, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
	}
	dec := law.Apply(makePoseMatrix(0, 1.6, -0.22, 0, 0, 0), proj, makePoseMatrix(0.06, 1.6, -0.22, 0, 0, 0), proj, 0)
	// Lead ~0.72 * 48ms = 34.6ms -> shift ~7.6 cm (must not be clipped at old 6.0 cm ceiling).
	if dec.LeadSec < 0.030 || dec.LeadSec > 0.042 {
		t.Fatalf("expected photon-age-driven lead ~34.6ms, got %.1fms", dec.LeadSec*1000)
	}
	if -dec.PredShift[2] < 0.065 || -dec.PredShift[2] > 0.115 {
		t.Fatalf("expected smooth 2.2 m/s walk shift in [6.5, 11.5] cm, got %.2f cm", -dec.PredShift[2]*100)
	}
}

func TestCaptureLawObservePoseRejectsNonFiniteAndRecovers(t *testing.T) {
	proj := questAsymProj()
	t0 := time.Unix(1000, 0)
	const dtMs = 1000.0 / 90.0

	seededLaw := func() CaptureLaw {
		var law CaptureLaw
		for i := 0; i < 10; i++ {
			ts := float64(i) * dtMs
			p := makePoseMatrix(float64(i)/90.0, 1.6, 0, float64(i)*0.02, 0, 0)
			law.ObservePose(p, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
		}
		return law
	}

	bad32 := []struct {
		name string
		v    float32
	}{
		{"NaN", float32(math.NaN())},
		{"+Inf", float32(math.Inf(1))},
		{"-Inf", float32(math.Inf(-1))},
	}
	// Indexes 0, 8, 12 are the evidence cases; 1, 5, 9, 13, 14, 15 cover the
	// remaining basis/position entries actually read by ObservePose.
	for _, bad := range bad32 {
		for _, idx := range []int{0, 1, 5, 8, 9, 12, 13, 14, 15} {
			law := seededLaw()
			before := law
			p := makePoseMatrix(0.2, 1.6, 0, 0.25, 0, 0)
			p[idx] = bad.v
			ts := 10 * dtMs
			law.ObservePose(p, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
			if law != before {
				t.Fatalf("%s at c2w index %d mutated CaptureLaw state: before=%+v after=%+v", bad.name, idx, before, law)
			}
		}
		// Non-finite sampleMs with an otherwise clean c2w must also be ignored.
		badMs := []float64{math.NaN(), math.Inf(1), math.Inf(-1)}
		if bad.name == "NaN" {
			for _, ms := range badMs {
				law := seededLaw()
				before := law
				p := makePoseMatrix(0.2, 1.6, 0, 0.25, 0, 0)
				ts := 10 * dtMs
				law.ObservePose(p, ms, t0.Add(time.Duration(ts*float64(time.Millisecond))))
				if law != before {
					t.Fatalf("non-finite SampleMs %v mutated CaptureLaw state: before=%+v after=%+v", ms, before, law)
				}
			}
		}
	}

	// A bad pose as the very first pose must leave a fresh law untouched
	// (in particular hasPose stays false).
	{
		var law CaptureLaw
		p := makePoseMatrix(0, 1.6, 0, 0, 0, 0)
		p[0] = float32(math.NaN())
		law.ObservePose(p, 0, t0)
		if law.hasPose {
			t.Fatal("non-finite first pose set hasPose")
		}
		if law != (CaptureLaw{}) {
			t.Fatalf("non-finite first pose mutated fresh CaptureLaw: %+v", law)
		}
	}

	// Recovery (evidence repro): one bad pose (NaN at index 0, 8 or 12), then
	// 380 clean poses with ObservePose+Apply per pose. Apply must stay finite.
	for _, idx := range []int{0, 8, 12} {
		var law CaptureLaw
		bad := makePoseMatrix(0, 1.6, 0, 0, 0, 0)
		bad[idx] = float32(math.NaN())
		law.ObservePose(bad, 0, t0)
		var dec CaptureDecision
		for i := 0; i < 380; i++ {
			ts := float64(i) * dtMs
			p := makePoseMatrix(float64(i)*0.001, 1.6, 0, float64(i)*0.02, 0, 0)
			law.ObservePose(p, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
			dec = law.Apply(p, proj, p, proj, 0)
			for _, v := range []float64{
				float64(dec.Overscan[0]), float64(dec.Overscan[1]),
				float64(dec.ShiftNDC[0]), float64(dec.ShiftNDC[1]),
				float64(dec.PredShift[0]), float64(dec.PredShift[1]), float64(dec.PredShift[2]),
				dec.LeadSec, dec.HorizonS,
			} {
				if math.IsNaN(v) || math.IsInf(v, 0) {
					t.Fatalf("index %d: non-finite Apply output %v at clean pose %d (dec=%+v)", idx, v, i, dec)
				}
			}
		}
		if math.IsNaN(float64(dec.Overscan[0])) || math.IsNaN(float64(dec.ShiftNDC[0])) {
			t.Fatalf("index %d: Apply still NaN after 380 clean poses: %+v", idx, dec)
		}
	}
}

func TestCaptureLawTurnaroundAndSameSignDecel(t *testing.T) {
	var law CaptureLaw
	t0 := time.Unix(2000, 0)
	const dtMs = 1000.0 / 90.0
	// Steady +180 deg/s yaw so the smoothed rate settles on the fast path.
	for i := 0; i < 24; i++ {
		ts := float64(i) * dtMs
		yaw := (180.0 * (ts / 1000.0)) * (math.Pi / 180.0)
		law.ObservePose(makePoseMatrix(0, 1.6, 0, yaw, 0, 0), ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
	}
	settled := law.smoothedYawDps
	// atan2(fRight, fFwd) reports +matrix-yaw as a negative rate.
	if settled > -150 || settled < -190 {
		t.Fatalf("expected settled yaw near -180 dps, got %.2f", settled)
	}

	// Same-sign deceleration to ~-90 deg/s: 0.62*new + 0.38*old.
	iSlow := 24
	tsSlow := float64(iSlow) * dtMs
	yawSlow := (180.0*((float64(iSlow-1)*dtMs)/1000.0) + 90.0*(dtMs/1000.0)) * (math.Pi / 180.0)
	before := law.smoothedYawDps
	law.ObservePose(makePoseMatrix(0, 1.6, 0, yawSlow, 0, 0), tsSlow, t0.Add(time.Duration(tsSlow*float64(time.Millisecond))))
	gotSlow := law.smoothedYawDps
	implied := (gotSlow - 0.38*before) / 0.62
	if implied > -70 || implied < -110 {
		t.Fatalf("expected ~-90 dps same-sign step, implied %.2f (smoothed %.2f -> %.2f)", implied, before, gotSlow)
	}
	oldBlend := 0.28*implied + 0.72*before
	if math.Abs(gotSlow-oldBlend) < 1.0 {
		t.Fatalf("decel still matches retired 0.28/0.72 blend: got %.3f old %.3f", gotSlow, oldBlend)
	}

	// Reverse through zero: smoothed must be 0.85 * the new positive rate (~+153).
	tsRev := tsSlow + dtMs
	yawRev := yawSlow - (180.0*(dtMs/1000.0))*(math.Pi/180.0)
	law.ObservePose(makePoseMatrix(0, 1.6, 0, yawRev, 0, 0), tsRev, t0.Add(time.Duration(tsRev*float64(time.Millisecond))))
	if law.smoothedYawDps <= 0 {
		t.Fatalf("expected yaw reversal to go positive, got %.3f", law.smoothedYawDps)
	}
	// 0.85 * ~+180 = ~+153. The retired 0.55 brake would land near +99.
	if law.smoothedYawDps < 130 || law.smoothedYawDps > 170 {
		t.Fatalf("expected 0.85*newRate yaw reversal near +153 dps, got %.2f", law.smoothedYawDps)
	}
}

// TestCaptureLawSnapTurnAndTeleportDoNotInflateRate covers OUT-STREAM-06: a
// discontinuous pose (snap turn, teleport, or long gap) must not leave a
// stale smoothedRateDps behind, because Apply() feeds max(|yaw|, rate) into
// overscan and one snap would otherwise soften the picture for ~2 s.
func TestCaptureLawSnapTurnAndTeleportDoNotInflateRate(t *testing.T) {
	proj := questAsymProj()
	t0 := time.Unix(1000, 0)
	const dtMs = 1000.0 / 90.0
	const snapYawRad = 30.0 * math.Pi / 180.0

	assertStillFloor := func(t *testing.T, law *CaptureLaw, pose [16]float32, phase string) {
		t.Helper()
		dec := law.Apply(pose, proj, pose, proj, 0)
		if math.Abs(float64(dec.Overscan[0])-1.12) > 1e-4 || math.Abs(float64(dec.Overscan[1])-1.12) > 1e-4 {
			t.Fatalf("%s: expected still-head overscan 1.12/1.12, got %.3f/%.3f (rate %.1f dps)",
				phase, dec.Overscan[0], dec.Overscan[1], law.SmoothedRateDps())
		}
	}
	seedStill := func(t *testing.T) CaptureLaw {
		t.Helper()
		var law CaptureLaw
		for i := 0; i < 10; i++ {
			ts := float64(i) * dtMs
			p := makePoseMatrix(0, 1.6, 0, 0, 0, 0)
			law.ObservePose(p, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
		}
		if law.SmoothedRateDps() != 0 {
			t.Fatalf("still head: expected rate 0, got %.1f dps", law.SmoothedRateDps())
		}
		assertStillFloor(t, &law, makePoseMatrix(0, 1.6, 0, 0, 0, 0), "still head")
		return law
	}

	t.Run("snap turn", func(t *testing.T) {
		law := seedStill(t)
		// One-frame 30 deg yaw step (viewer snap-turn default) at 90 Hz,
		// then still at the new orientation for ~1 s.
		ts := 10 * dtMs
		pSnap := makePoseMatrix(0, 1.6, 0, snapYawRad, 0, 0)
		law.ObservePose(pSnap, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
		if law.SmoothedRateDps() != 0 {
			t.Fatalf("snap turn: expected rate 0 right after the step, got %.1f dps", law.SmoothedRateDps())
		}
		assertStillFloor(t, &law, pSnap, "snap frame")
		for i := 11; i < 101; i++ {
			ts := float64(i) * dtMs
			p := makePoseMatrix(0, 1.6, 0, snapYawRad, 0, 0)
			law.ObservePose(p, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
			if law.SmoothedRateDps() != 0 {
				t.Fatalf("frame %d after snap: expected rate 0, got %.1f dps", i, law.SmoothedRateDps())
			}
			dec := law.Apply(p, proj, p, proj, 0)
			if math.Abs(float64(dec.Overscan[0])-1.12) > 1e-4 || math.Abs(float64(dec.Overscan[1])-1.12) > 1e-4 {
				t.Fatalf("frame %d after snap: expected still-head overscan 1.12/1.12, got %.3f/%.3f", i, dec.Overscan[0], dec.Overscan[1])
			}
		}
	})

	t.Run("teleport jump with yaw step", func(t *testing.T) {
		law := seedStill(t)
		// One-frame 0.55 m jump (over the 0.50 m guard) combined with a yaw step.
		ts := 10 * dtMs
		pJump := makePoseMatrix(0.55, 1.6, 0, snapYawRad, 0, 0)
		law.ObservePose(pJump, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
		if law.SmoothedRateDps() != 0 {
			t.Fatalf("teleport jump: expected rate 0 right after the jump, got %.1f dps", law.SmoothedRateDps())
		}
		assertStillFloor(t, &law, pJump, "jump frame")
		for i := 11; i < 101; i++ {
			ts := float64(i) * dtMs
			p := makePoseMatrix(0.55, 1.6, 0, snapYawRad, 0, 0)
			law.ObservePose(p, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
			if law.SmoothedRateDps() != 0 {
				t.Fatalf("frame %d after jump: expected rate 0, got %.1f dps", i, law.SmoothedRateDps())
			}
			dec := law.Apply(p, proj, p, proj, 0)
			if math.Abs(float64(dec.Overscan[0])-1.12) > 1e-4 || math.Abs(float64(dec.Overscan[1])-1.12) > 1e-4 {
				t.Fatalf("frame %d after jump: expected still-head overscan 1.12/1.12, got %.3f/%.3f", i, dec.Overscan[0], dec.Overscan[1])
			}
		}
	})

	t.Run("pose gap after fast turn", func(t *testing.T) {
		var law CaptureLaw
		// Steady fast yaw so smoothedRateDps is well above zero before the gap.
		const yawRateDps = 300.0
		for i := 0; i < 10; i++ {
			ts := float64(i) * dtMs
			yawRad := yawRateDps * (ts / 1000.0) * (math.Pi / 180.0)
			p := makePoseMatrix(0, 1.6, 0, yawRad, 0, 0)
			law.ObservePose(p, ts, t0.Add(time.Duration(ts*float64(time.Millisecond))))
		}
		if law.SmoothedRateDps() <= 0 {
			t.Fatalf("setup: expected positive rate after fast turn, got %.1f dps", law.SmoothedRateDps())
		}
		// 300 ms pose gap (>= 0.25 s branch): rate must be cleared. Any
		// already-held overscan is allowed to decay normally, so only the
		// rate is asserted here.
		tsAfter := 9*dtMs + 300.0
		yawAfter := yawRateDps * (tsAfter / 1000.0) * (math.Pi / 180.0)
		pAfter := makePoseMatrix(0, 1.6, 0, yawAfter, 0, 0)
		law.ObservePose(pAfter, tsAfter, t0.Add(time.Duration(tsAfter*float64(time.Millisecond))))
		if law.SmoothedRateDps() != 0 {
			t.Fatalf("pose gap: expected rate 0 after >=0.25s gap, got %.1f dps", law.SmoothedRateDps())
		}
	})

	t.Run("no allocation in ObservePose or Apply", func(t *testing.T) {
		law := seedStill(t)
		pose := makePoseMatrix(0, 1.6, 0, 0, 0, 0)
		tsAlloc := 10 * dtMs
		allocs := testing.AllocsPerRun(100, func() {
			tsAlloc += dtMs
			law.ObservePose(pose, tsAlloc, t0.Add(time.Duration(tsAlloc*float64(time.Millisecond))))
			_ = law.Apply(pose, proj, pose, proj, 0)
		})
		if allocs != 0 {
			t.Fatalf("expected 0 allocs in ObservePose+Apply, got %.0f allocs/run", allocs)
		}
	})
}
