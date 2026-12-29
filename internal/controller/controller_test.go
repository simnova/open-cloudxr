// controller_test.go — rigorous Go test suite for OPENCLOUDXR-v1.
//
// Covers Grok R1's 8 invariants as upgraded by Grok R2 (exact projective
// trig overscan oX in [1.12, 1.45] / oY in [1.12, 1.40]; alternate-eye
// still-only MaxAllowedFrameQP pulse law), replays Patrick's real
// replay-120s.json (10,800 frames) through the controller, and emits
// CONTROLLER-TEST-RESULT.json. Run: go vet ./... && go test -race -v ./...
package controller

import (
	"encoding/hex"
	"encoding/json"
	"math"
	"math/rand"
	"os"
	"path/filepath"
	"testing"
)

// ---------------------------------------------------------------- helpers ---

func replayPath(t *testing.T) string {
	t.Helper()
	if p := os.Getenv("REPLAY_120_JSON"); p != "" {
		return p
	}
	return filepath.Join("testdata", "replay-120s.json")
}

type replayPlan struct {
	Regime     string `json:"regime"`
	Frames     int    `json:"frames"`
	StartFrame int    `json:"startFrame"`
}

type replayFrame struct {
	I      int     `json:"i"`
	TMs    float64 `json:"tMs"`
	YawDeg float64 `json:"yawDeg"`
	LatM   float64 `json:"latM"`
}

type replayFile struct {
	RateHz     float64       `json:"rateHz"`
	Plan       []replayPlan  `json:"plan"`
	Frames90Hz []replayFrame `json:"frames90Hz"`
}

func loadReplay(t *testing.T) replayFile {
	t.Helper()
	raw, err := os.ReadFile(replayPath(t))
	if err != nil {
		t.Fatalf("read replay-120s.json: %v", err)
	}
	var rf replayFile
	if err := json.Unmarshal(raw, &rf); err != nil {
		t.Fatalf("parse replay-120s.json: %v", err)
	}
	if len(rf.Frames90Hz) != 10800 {
		t.Fatalf("replay frames = %d, want 10800", len(rf.Frames90Hz))
	}
	return rf
}

func regimeAt(plan []replayPlan, i int) string {
	for _, s := range plan {
		if i >= s.StartFrame && i < s.StartFrame+s.Frames {
			return s.Regime
		}
	}
	return "UNKNOWN"
}

// probeCap builds the Capability this M1 Max probe reported:
// SupportsBaseFrameQP=true, MaxAllowedFrameQP settable, LTR settable,
// staggered fallback, dual-engine parallel on the plain production path.
func probeCap() Capability {
	return Capability{
		BaseFrameQP:        true,
		StillMaxQP:         true,
		LTR:                true,
		StaggeredIDR:       true,
		DualEngineParallel: true,
	}
}

// ------------------------------------------------------- 1. feedback wire ---

func TestFeedbackRoundtrip(t *testing.T) {
	vectors := []Feedback{
		{Seq: 1, CaptureEpochPresented: 100, RttMsX10: 130, AgeAtDrawMsX10: 72,
			DecodeLagMsX10: 80, PoseToSubmitMsX10: 590, YawRateDpsX10: 0,
			PitchRateDpsX10: 0, AUBytesL: 20000, AUBytesR: 20100,
			LossFlags: 0, EyesPresented: 2, Version: 1},
		{Seq: 4294967295, CaptureEpochPresented: 7, RttMsX10: 65535,
			AgeAtDrawMsX10: 65535, DecodeLagMsX10: 65535, PoseToSubmitMsX10: 800,
			YawRateDpsX10: -32768, PitchRateDpsX10: 32767, AUBytesL: 4294967295,
			LtrAckToken: 0xDEADBEEF, LossFlags: 15, EyesPresented: 2,
			StillArtifactVote: 1, Version: 1},
	}
	for i, v := range vectors {
		enc, err := MarshalFeedbackAlloc(v)
		if err != nil {
			t.Fatalf("vec %d marshal: %v", i, err)
		}
		if len(enc) != FeedbackSize {
			t.Fatalf("vec %d len = %d", i, len(enc))
		}
		dec, err := UnmarshalFeedbackAlloc(enc[:])
		if err != nil {
			t.Fatalf("vec %d unmarshal: %v", i, err)
		}
		if dec != v {
			t.Fatalf("vec %d mismatch:\n got %+v\nwant %+v", i, dec, v)
		}
	}
}

func TestFeedbackWireFuzz(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	const iters = 50000
	for i := 0; i < iters; i++ {
		v := Feedback{
			Seq:                   rng.Uint32(),
			CaptureEpochPresented: rng.Uint32(),
			RttMsX10:              uint16(rng.Uint32()),
			AgeAtDrawMsX10:        uint16(rng.Uint32()),
			DecodeLagMsX10:        uint16(rng.Uint32()),
			PoseToSubmitMsX10:     uint16(rng.Uint32()),
			YawRateDpsX10:         int16(rng.Uint32()),
			PitchRateDpsX10:       int16(rng.Uint32()),
			AUBytesL:              rng.Uint32(),
			AUBytesR:              rng.Uint32(),
			LtrAckToken:           rng.Uint32(),
			LossFlags:             uint8(rng.Uint32()),
			EyesPresented:         uint8(rng.Uint32() % 3),
			StillArtifactVote:     uint8(rng.Uint32() % 2),
			Version:               1,
		}
		var enc [FeedbackSize]byte
		if err := MarshalFeedback(&v, enc[:]); err != nil {
			t.Fatalf("iter %d marshal: %v", i, err)
		}
		// Reserved trailer is zeroed by the marshaller.
		for b := 36; b < FeedbackSize; b++ {
			if enc[b] != 0 {
				t.Fatalf("iter %d reserved byte %d = %d", i, b, enc[b])
			}
		}
		var dec Feedback
		if err := UnmarshalFeedback(enc[:], &dec); err != nil {
			t.Fatalf("iter %d unmarshal: %v", i, err)
		}
		if dec != v {
			t.Fatalf("iter %d mismatch", i)
		}
	}
	// Strict validation: bad sizes and bad versions rejected.
	var good [FeedbackSize]byte
	v := Feedback{Seq: 9, Version: 1}
	if err := MarshalFeedback(&v, good[:]); err != nil {
		t.Fatal(err)
	}
	var out Feedback
	long := append(append([]byte(nil), good[:]...), 0x00)
	for _, bad := range [][]byte{good[:47], long, nil, good[:0]} {
		if err := UnmarshalFeedback(bad, &out); err != ErrFeedbackSize {
			t.Fatalf("len %d: got %v, want ErrFeedbackSize", len(bad), err)
		}
	}
	var mut [FeedbackSize]byte
	for _, ver := range []byte{0, 2, 255} {
		mut = good
		mut[35] = ver
		if err := UnmarshalFeedback(mut[:], &out); err != ErrFeedbackVersion {
			t.Fatalf("version %d: got %v", ver, err)
		}
	}
	mutVer := Feedback{Seq: 9, Version: 2}
	if err := MarshalFeedback(&mutVer, good[:]); err != ErrFeedbackVersion {
		t.Fatalf("marshal version 2: got %v", err)
	}
	// Reserved bytes are ignored on decode (forward compatibility).
	mut = good
	for b := 36; b < FeedbackSize; b++ {
		mut[b] = 0xA5
	}
	if err := UnmarshalFeedback(mut[:], &out); err != nil {
		t.Fatalf("reserved-nonzero decode: %v", err)
	}
}

func TestFeedbackZeroAlloc(t *testing.T) {
	v := Feedback{Seq: 42, CaptureEpochPresented: 42, RttMsX10: 100,
		AgeAtDrawMsX10: 160, DecodeLagMsX10: 100, PoseToSubmitMsX10: 400,
		YawRateDpsX10: 2000, PitchRateDpsX10: -500, AUBytesL: 250000,
		AUBytesR: 251000, LtrAckToken: 1234, LossFlags: 8, EyesPresented: 2,
		Version: 1}
	enc, err := MarshalFeedbackAlloc(v)
	if err != nil {
		t.Fatal(err)
	}
	if n := testing.AllocsPerRun(200, func() {
		var buf [FeedbackSize]byte
		_ = MarshalFeedback(&v, buf[:])
	}); n != 0 {
		t.Fatalf("MarshalFeedback allocs = %v, want 0", n)
	}
	if n := testing.AllocsPerRun(200, func() {
		var out Feedback
		_ = UnmarshalFeedback(enc[:], &out)
	}); n != 0 {
		t.Fatalf("UnmarshalFeedback allocs = %v, want 0", n)
	}
}

// TestFeedbackGoldenVectors pins the byte-identical wire encoding shared with
// feedback.mjs (node --test parity). Hex dumped from MarshalFeedback.
func TestFeedbackGoldenVectors(t *testing.T) {
	goldens := map[string]string{
		"V1": "01000000640000008200480050004e0200000000204e0000844e00000000000000020001000000000000000000000000",
		"V2": "ffffffff07000000ffffffffffff20030080ff7fffffffff00000000efbeadde0f020101000000000000000000000000",
		"V3": "2a0000002a0000006400a00064009001d0070cfe90d0030078d40300d204000008020001000000000000000000000000",
		"V4": "28230000282300008200480050004e020500fdff50140000b41400000000000000020101000000000000000000000000",
		"V5": "0903000008030000c800b4009600a80224fa200320bf0200000000000000000006010001000000000000000000000000",
	}
	for _, n := range []string{"V1", "V2", "V3", "V4", "V5"} {
		enc, err := MarshalFeedbackAlloc(goldenVector(n))
		if err != nil {
			t.Fatal(err)
		}
		if got := hex.EncodeToString(enc[:]); got != goldens[n] {
			t.Errorf("%s:\n got %s\nwant %s", n, got, goldens[n])
		}
		raw, err := hex.DecodeString(goldens[n])
		if err != nil || len(raw) != FeedbackSize {
			t.Fatalf("%s bad golden hex", n)
		}
		dec, err := UnmarshalFeedbackAlloc(raw)
		if err != nil {
			t.Fatalf("%s decode: %v", n, err)
		}
		if dec != goldenVector(n) {
			t.Errorf("%s roundtrip mismatch: %+v", n, dec)
		}
	}
}

func goldenVector(n string) Feedback {
	switch n {
	case "V1":
		return Feedback{Seq: 1, CaptureEpochPresented: 100, RttMsX10: 130,
			AgeAtDrawMsX10: 72, DecodeLagMsX10: 80, PoseToSubmitMsX10: 590,
			AUBytesL: 20000, AUBytesR: 20100, EyesPresented: 2, Version: 1}
	case "V2":
		return Feedback{Seq: 4294967295, CaptureEpochPresented: 7, RttMsX10: 65535,
			AgeAtDrawMsX10: 65535, DecodeLagMsX10: 65535, PoseToSubmitMsX10: 800,
			YawRateDpsX10: -32768, PitchRateDpsX10: 32767, AUBytesL: 4294967295,
			LtrAckToken: 0xDEADBEEF, LossFlags: 15, EyesPresented: 2,
			StillArtifactVote: 1, Version: 1}
	case "V3":
		return Feedback{Seq: 42, CaptureEpochPresented: 42, RttMsX10: 100,
			AgeAtDrawMsX10: 160, DecodeLagMsX10: 100, PoseToSubmitMsX10: 400,
			YawRateDpsX10: 2000, PitchRateDpsX10: -500, AUBytesL: 250000,
			AUBytesR: 251000, LtrAckToken: 1234, LossFlags: 8, EyesPresented: 2,
			Version: 1}
	case "V4":
		return Feedback{Seq: 9000, CaptureEpochPresented: 9000, RttMsX10: 130,
			AgeAtDrawMsX10: 72, DecodeLagMsX10: 80, PoseToSubmitMsX10: 590,
			YawRateDpsX10: 5, PitchRateDpsX10: -3, AUBytesL: 5200, AUBytesR: 5300,
			EyesPresented: 2, StillArtifactVote: 1, Version: 1}
	default: // V5
		return Feedback{Seq: 777, CaptureEpochPresented: 776, RttMsX10: 200,
			AgeAtDrawMsX10: 180, DecodeLagMsX10: 150, PoseToSubmitMsX10: 680,
			YawRateDpsX10: -1500, PitchRateDpsX10: 800, AUBytesL: 180000,
			LossFlags: 6, EyesPresented: 1, Version: 1}
	}
}

// ------------------------------------------------- 2. pure-function laws ---

func TestRecoveryDeadline(t *testing.T) {
	cases := []struct {
		bytes uint64
		pace  float64
		want  float64
	}{
		{0, 100e6, 30},        // 8 ms floor -> 30 ms clamp
		{180000, 100e6, 30},   // 22.4 ms -> 30 ms clamp
		{250000, 100e6, 30},   // exactly 28 ms -> 30 ms clamp
		{1000000, 100e6, 80},  // 88 ms -> 80 ms cap
		{500000, 100e6, 48},   // 8*500000/1e8*1000+8 = 48
		{180000, 65e6, 30.15}, // 8*180000/65e6*1000+8 = 30.153... (approx)
		{1000, 0, 80},         // non-positive pace -> cap
		{1000, -5, 80},        // non-positive pace -> cap
	}
	for _, c := range cases {
		got := RecoveryDeadlineMs(c.bytes, c.pace)
		if math.Abs(got-c.want) > 0.05 {
			t.Errorf("RecoveryDeadlineMs(%d, %g) = %g, want %g", c.bytes, c.pace, got, c.want)
		}
	}
	if SiblingCancelAllowed(true) {
		t.Error("recovery AU must disable fail-fast sibling cancel")
	}
	if !SiblingCancelAllowed(false) {
		t.Error("steady P-frame must keep fail-fast sibling cancel ON")
	}
}

func TestRefreshArmPriority(t *testing.T) {
	if got := RefreshArm(Capability{BaseFrameQP: true, StillMaxQP: true, LTR: true}); got != ArmBaseFrameQP {
		t.Errorf("got %s", got)
	}
	if got := RefreshArm(Capability{StillMaxQP: true, LTR: true}); got != ArmStillMaxQP {
		t.Errorf("got %s", got)
	}
	if got := RefreshArm(Capability{LTR: true}); got != ArmLTR {
		t.Errorf("got %s", got)
	}
	if got := RefreshArm(Capability{}); got != ArmStaggeredIDR {
		t.Errorf("got %s", got)
	}
	if SiblingCancelAllowed(true) {
		t.Error("recovery AU must disable fail-fast sibling cancel")
	}
	if !SiblingCancelAllowed(false) {
		t.Error("steady P-frame must keep fail-fast sibling cancel ON")
	}
	if SiblingCancelAllowedFor(false, true) {
		t.Error("pulse AU must disable fail-fast sibling cancel")
	}
	if !SiblingCancelAllowedFor(false, false) {
		t.Error("steady P-frame must keep fail-fast sibling cancel ON")
	}
}

// stillPulseFeedback builds one 90 Hz STILL feedback with SKIP-small bytes.
func stillPulseFeedback(seq uint32, au uint32, vote uint8) Feedback {
	return Feedback{Seq: seq, Version: 1, PoseToSubmitMsX10: 590,
		AUBytesL: au, AUBytesR: au + 100, StillArtifactVote: vote,
		EyesPresented: 2}
}

// TestStillPulseLaw drives the Grok R2 §1 alternate-eye still-only
// MaxAllowedFrameQP pulse law synthetically: alternation, <= 3 frames,
// <= 1 pulse / 500 ms, qp 30 -> floor 26 adaptation, big-AU abort + lock,
// and the 320 KB pair guard.
func TestStillPulseLaw(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0)
	now := 0.0
	feed := func(fb Feedback) {
		c.OnFeedback(fb, now)
		now += 1000.0 / 90
	}
	// Warm up past WARMUP, then hold still with SKIP-small bytes + vote.
	// 600 frames (6.67 s) admit STILL plus several 500 ms-spaced pulses.
	for i := 0; i < 600; i++ {
		feed(stillPulseFeedback(uint32(i), 5000, 1))
	}
	if c.State() != StateStill {
		t.Fatalf("state = %s, want STILL", c.State())
	}
	if n := len(c.Refreshes()); n == 0 {
		t.Fatal("no pulse frames recorded")
	}
	// Group events into pulses (inter-pulse gap >= 500 ms by construction).
	type pulse struct {
		eye    int
		frames []RefreshEvent
		start  float64
	}
	var pulses []pulse
	for _, r := range c.Refreshes() {
		if len(pulses) == 0 || r.AtMs-pulses[len(pulses)-1].frames[len(pulses[len(pulses)-1].frames)-1].AtMs >= StillPulseCooldownMs-1e-9 {
			pulses = append(pulses, pulse{eye: r.PulseEye, start: r.AtMs})
		}
		p := &pulses[len(pulses)-1]
		p.frames = append(p.frames, r)
		if r.PulseEye != p.eye {
			t.Errorf("pulse mixes eyes %d and %d", p.eye, r.PulseEye)
		}
	}
	if len(pulses) == 0 {
		t.Fatal("no pulses grouped")
	}
	p0 := pulses[0]
	if p0.eye != 0 {
		t.Errorf("first pulse eye = %d, want 0 (pulseSeq %% 2)", p0.eye)
	}
	if len(p0.frames) != StillPulseMaxFrames {
		t.Errorf("first pulse frames = %d, want %d", len(p0.frames), StillPulseMaxFrames)
	}
	// qp adaptation under < 40 KB + vote: applied 30, 28, 26.
	wantQP := []int{30, 28, 26}
	for i, f := range p0.frames {
		if f.Arm != ArmStillMaxQP {
			t.Errorf("frame %d arm = %s, want StillMaxQP", i, f.Arm)
		}
		if f.PulseQP != wantQP[i] || f.PulseFrame != i {
			t.Errorf("frame %d qp=%d idx=%d, want qp=%d idx=%d",
				i, f.PulseQP, f.PulseFrame, wantQP[i], i)
		}
		if f.PulseQP < StillPulseQPFloor || f.PulseQP > StillPulseQPSteady {
			t.Errorf("frame %d qp=%d outside [26, 51]", i, f.PulseQP)
		}
	}
	if c.StillMaxQP() != StillPulseQPSteady {
		t.Errorf("post-pulse StillMaxQP = %d, want 51", c.StillMaxQP())
	}
	// Alternation + <= 1 pulse / 500 ms across the next pulses.
	for k := 1; k < len(pulses); k++ {
		if pulses[k].eye == pulses[k-1].eye {
			t.Errorf("pulses %d/%d share eye %d, want alternation", k-1, k, pulses[k].eye)
		}
		if d := pulses[k].start - pulses[k-1].start; d < StillPulseCooldownMs-1e-9 {
			t.Errorf("pulse spacing %g ms < 500 ms", d)
		}
		if len(pulses[k].frames) > StillPulseMaxFrames {
			t.Errorf("pulse %d frames = %d > 3", k, len(pulses[k].frames))
		}
	}
	// Big-AU abort: 310 KB on an active pulse frame restores 51, locks.
	seq := uint32(100000)
	beforeSeq := c.PulseSeq()
	// Run until a fresh pulse starts (respect the 500 ms lock).
	started := false
	for i := 0; i < 200 && !started; i++ {
		was := c.PulseActive()
		feed(stillPulseFeedback(seq, 5000, 1))
		seq++
		started = c.PulseActive() && !was && c.PulseSeq() > beforeSeq
	}
	if !started {
		t.Fatal("no fresh pulse started for the big-AU probe")
	}
	qpBefore := c.PulseQP()
	eye := c.PulseEye()
	fb := stillPulseFeedback(seq, 5000, 1)
	if eye == 0 {
		fb.AUBytesL = 305000 // eye > 300 KB, pair sum 310.1 KB <= 320 KB
	} else {
		fb.AUBytesR = 305000
	}
	feed(fb)
	seq++
	if c.PulseActive() {
		t.Error("big AU did not abort the pulse")
	}
	if c.StillMaxQP() != StillPulseQPSteady {
		t.Errorf("post-abort StillMaxQP = %d, want 51", c.StillMaxQP())
	}
	if want := int(math.Min(StillPulseQPSteady, float64(qpBefore+4))); c.PulseQP() != want {
		t.Errorf("post-abort qp = %d, want min(51, %d+4) = %d", c.PulseQP(), qpBefore, want)
	}
	lockedAt := now
	for i := 0; i < 20; i++ { // rebuild SKIP inside the lock window
		feed(stillPulseFeedback(seq, 5000, 1))
		seq++
	}
	if c.PulseActive() {
		t.Errorf("pulse restarted %.1f ms after abort, want 500 ms lock", now-lockedAt)
	}
	// Pair guard: eye + sibling > 320 KB drops the fat eye, holds the pair,
	// counts a gap, and never enters RECOVERY fail-fast.
	gapsBefore := c.Gaps()
	for i := 0; i < 200 && !c.PulseActive(); i++ {
		feed(stillPulseFeedback(seq, 5000, 1))
		seq++
	}
	// Hold the start frame, then present the fat pair on the next feedback.
	feed(Feedback{Seq: seq, Version: 1, PoseToSubmitMsX10: 590,
		AUBytesL: 200000, AUBytesR: 200000, StillArtifactVote: 1, EyesPresented: 2})
	if c.PulseActive() {
		t.Error("pair-guard breach did not abort the pulse")
	}
	if !c.LastPairHeld() {
		t.Error("pair-guard breach did not hold the previous pair")
	}
	if c.Gaps() != gapsBefore+1 {
		t.Errorf("gaps = %d, want %d after pair-guard drop", c.Gaps(), gapsBefore+1)
	}
	if c.State() == StateRecovery {
		t.Error("pair-guard drop must not enter RECOVERY fail-fast")
	}
}

// ------------------------------------------------------- 3. invariants 1-8 ---

func TestInvariantEpochMismatch(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0)
	// Matched pair accepted.
	if !c.ObservePair(10, 10, false, false, false, 100) {
		t.Fatal("matched pair rejected")
	}
	if c.LastPairHeld() || c.State() == StateRecovery {
		t.Fatal("matched pair held or entered recovery")
	}
	// Mismatched epoch: hold previous pair, enter RECOVERY, count a gap.
	if c.ObservePair(10, 11, false, false, false, 200) {
		t.Fatal("mismatched pair accepted")
	}
	if !c.LastPairHeld() {
		t.Error("previous pair not held on mismatch")
	}
	if c.State() != StateRecovery {
		t.Errorf("state = %s, want RECOVERY", c.State())
	}
	if c.Gaps() != 1 {
		t.Errorf("gaps = %d, want 1", c.Gaps())
	}
	if len(c.Recoveries()) != 1 {
		t.Fatalf("recoveries = %d, want 1", len(c.Recoveries()))
	}
	// Cooldown: a second mismatch 100 ms later re-enters state but logs no action.
	c.ObservePair(10, 12, false, false, false, 300)
	if len(c.Recoveries()) != 1 {
		t.Errorf("cooldown violated: %d actions", len(c.Recoveries()))
	}
}

func TestInvariantRecoveryKeyness(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0)
	// Invariant 7: recovery AUs may differ in NAL type across eyes, never epoch.
	if !c.ObservePair(20, 20, true, false, true, 100) {
		t.Error("recovery mixed-keyness same-epoch rejected")
	}
	if c.ObservePair(20, 21, true, false, true, 200) {
		t.Error("recovery mixed-keyness cross-epoch accepted")
	}
	// Mixed keyness outside recovery is a mismatch.
	if c.ObservePair(22, 22, true, false, false, 300) {
		t.Error("steady mixed-keyness accepted")
	}
}

func TestInvariantBitFloor(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0)
	// Starve goodput and hammer losses: AIMD may step down to the Phase 7
	// congested floor (4M/eye) but must never cross it and must not fail.
	now := 3000.0
	for i := 0; i < 600; i++ { // 60 s at 10 Hz
		c.Tick10Hz(now, 10e6, 30, 100, true)
		now += 100
	}
	if c.BEye() < BFloorCongested-1e-9 {
		t.Errorf("B = %g below congested floor %g", c.BEye(), BFloorCongested)
	}
	if c.RunFailed() {
		t.Error("run failed without any thermal excursion")
	}
}

func TestInvariantOverscanBounds(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0)
	// Slew yaw 0 -> 400 deg/s -> 0 and hammer border-clamp flags.
	now := 3000.0
	for i := 0; i < 900; i++ {
		var yaw float64
		switch {
		case i < 300:
			yaw = float64(i) * 400 / 300
		case i < 600:
			yaw = 400
		default:
			yaw = 400 - float64(i-600)*400/300
		}
		fb := Feedback{Seq: uint32(i), Version: 1, PoseToSubmitMsX10: 590,
			YawRateDpsX10: int16(yaw * 10)}
		if i%3 == 0 {
			fb.LossFlags |= LossBorderClamp
		}
		c.OnFeedback(fb, now)
		now += 1000.0 / 90
		if oX := c.OverscanX(); oX < OXFloor-1e-9 || oX > OXCap+1e-9 {
			t.Fatalf("frame %d oX = %g outside [1.12, 1.45]", i, oX)
		}
		if oY := c.OverscanY(); oY < OYFloor-1e-9 || oY > OYCap+1e-9 {
			t.Fatalf("frame %d oY = %g outside [1.12, 1.40]", i, oY)
		}
	}
}

// TestTrigOverscanExact pins the Grok R2 §2 exact projective trig law.
func TestTrigOverscanExact(t *testing.T) {
	// Rest, default projBase 1.0 (ax = 45 deg), lat 59 ms:
	// need = deg2rad(0.5) -> tan(45.5°)/tan(45°) = 1.0176 -> floor 1.12.
	if got := OverscanFeedforward(1.0, OverscanNeedXRad(0, 0, 0, 0.059), OXFloor, OXCap); math.Abs(got-1.12) > 1e-9 {
		t.Errorf("rest oX = %g, want floor 1.12", got)
	}
	if got := OverscanFeedforward(1.0, OverscanNeedYRad(0, 0, 0.059), OYFloor, OYCap); math.Abs(got-1.12) > 1e-9 {
		t.Errorf("rest oY = %g, want floor 1.12", got)
	}
	// Doc §2 check: 151 deg/s tail at 68 ms -> ~10.77° need -> capped 1.45.
	need := OverscanNeedXRad(151, 0, 0, 0.068)
	if deg := need * 180 / math.Pi; math.Abs(deg-10.77) > 0.05 {
		t.Errorf("tail need = %.3f deg, want ~10.77", deg)
	}
	if got := OverscanFeedforward(1.0, need, OXFloor, OXCap); math.Abs(got-1.45) > 1e-9 {
		t.Errorf("tail oX = %g, want cap 1.45", got)
	}
	// Doc §2 check: sway p95 0.322 m/s at 0.45 m, 59 ms -> ~2.4° parallax.
	par := math.Atan2(0.322*0.059, 0.45) * 180 / math.Pi
	if math.Abs(par-2.4) > 0.1 {
		t.Errorf("sway parallax = %.3f deg, want ~2.4", par)
	}
	// Y axis never exceeds its 1.40 cap even at 400 deg/s pitch.
	needY := OverscanNeedYRad(400, 0, 0.080)
	if got := OverscanFeedforward(1.0, needY, OYFloor, OYCap); got < OYFloor-1e-9 || got > OYCap+1e-9 {
		t.Errorf("pitch oY = %g outside [1.12, 1.40]", got)
	}
	// X/Y split: yaw-only motion leaves oY at floor while oX rises.
	oX := OverscanFeedforward(1.0, OverscanNeedXRad(60, 0, 0, 0.059), OXFloor, OXCap)
	if oX <= 1.12 {
		t.Errorf("60 deg/s oX = %g, want above floor", oX)
	}
}

func TestInvariantRecoveryCooldown(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0)
	// 10 consecutive error frames (111 ms) may log at most one action.
	now := 3000.0
	for i := 0; i < 10; i++ {
		c.OnFeedback(Feedback{Seq: uint32(i), Version: 1, PoseToSubmitMsX10: 590,
			LossFlags: LossDecoderError}, now)
		now += 1000.0 / 90
	}
	if len(c.Recoveries()) != 1 {
		t.Fatalf("burst logged %d actions, want 1", len(c.Recoveries()))
	}
	// A second burst after the cooldown logs exactly one more.
	now += 600
	for i := 0; i < 5; i++ {
		c.OnFeedback(Feedback{Seq: uint32(100 + i), Version: 1, PoseToSubmitMsX10: 590,
			LossFlags: LossGap50}, now)
		now += 1000.0 / 90
	}
	if len(c.Recoveries()) != 2 {
		t.Fatalf("logged %d actions, want 2", len(c.Recoveries()))
	}
	d := c.Recoveries()[1].AtMs - c.Recoveries()[0].AtMs
	if d < RecoveryCooldownMs-1e-9 {
		t.Errorf("action spacing %g ms < 500 ms", d)
	}
}

func TestSlopeLimitsAndOscillationLock(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0)
	now := 3000.0
	// Alternating regime to force sign flips: loss, clean(+2.1s), loss, clean.
	type step struct {
		dt   float64
		loss bool
	}
	seq := []step{{0, true}, {2100, false}, {300, true}, {2100, false}, {300, true}, {2100, false}}
	for _, s := range seq {
		now += s.dt
		c.Tick10Hz(now, 200e6, 7, 0, s.loss)
	}
	up, down, locks := c.SlopeAudit()
	if up > MaxIncreasePerSec+1e-9 {
		t.Errorf("increase slope %g/s exceeds 5%%/s", up)
	}
	if down > MaxDecreasePerSec+1e-9 {
		t.Errorf("decrease slope %g/s exceeds 15%%/s", down)
	}
	if locks != 1 {
		t.Fatalf("oscillation locks = %d, want 1", locks)
	}
	// B frozen while locked.
	frozen := c.BEye()
	for i := 0; i < 50; i++ {
		now += 100
		c.Tick10Hz(now, 200e6, 50, 100, true) // would back off if not locked
		if c.BEye() != frozen {
			t.Fatalf("B moved during OSCILLATION_LOCK: %g -> %g", frozen, c.BEye())
		}
	}
}

func TestInvariantNoRebuild(t *testing.T) {
	rf := loadReplay(t)
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0)
	now := 0.0
	for i := range rf.Frames90Hz {
		f := rf.Frames90Hz[i]
		var yaw float64
		if i > 0 {
			yaw = (f.YawDeg - rf.Frames90Hz[i-1].YawDeg) * 90
		}
		c.OnFeedback(Feedback{Seq: uint32(i), Version: 1, PoseToSubmitMsX10: 590,
			YawRateDpsX10: int16(math.Round(yaw * 10))}, now)
		now += 1000.0 / 90
	}
	if c.Rebuilds() != 0 {
		t.Errorf("rebuilds = %d", c.Rebuilds())
	}
}

func TestInvariantMissingDatagramNotLoss(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0)
	now := 3000.0
	for i := 0; i < 9; i++ {
		c.OnFeedback(Feedback{Seq: uint32(i), Version: 1, PoseToSubmitMsX10: 590}, now)
		now += 1000.0 / 90
	}
	before := c.BEye()
	// Border-clamp alone is an overscan signal, never a backoff event:
	// B exactly unchanged (OnFeedback never moves B) and o boosted.
	oBefore := c.Overscan()
	c.OnFeedback(Feedback{Seq: 99, Version: 1, PoseToSubmitMsX10: 590,
		LossFlags: LossBorderClamp}, now+1000.0/90)
	if c.BEye() != before {
		t.Errorf("B backed off on borderClamp-only: %g -> %g", before, c.BEye())
	}
	if c.Overscan() < oBefore {
		t.Error("border-clamp flag did not boost overscan")
	}
	// 150 ms of silence (< 200 ms link timeout): no backoff, no RECOVERY,
	// no LINK_DOWN. B may only rise toward the ceiling on clean ticks.
	c.Tick10Hz(now+150, 200e6, 7, 0, false)
	if c.BEye() < before {
		t.Errorf("B backed off on missing datagrams: %g -> %g", before, c.BEye())
	}
	if c.State() == StateRecovery || c.State() == StateLinkDown {
		t.Errorf("state = %s on mere silence", c.State())
	}
}

// ------------------------------------------------------- 4. thermal/link ---

func TestThermalLadder(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0) // t=0, WARMUP
	now := 0.0
	tick := func() {
		now += 100
		c.Tick10Hz(now, 200e6, 7, 0, false)
	}
	// 2.5 s nominal (completes the 2 s warmup), then serious from t=2500.
	for i := 0; i < 25; i++ {
		c.ObserveThermal(ThermalNominal, now)
		tick()
	}
	if c.State() != StateTrack {
		t.Fatalf("state = %s, want TRACK after warmup", c.State())
	}
	for ; now < 2500; tick() {
		c.ObserveThermal(ThermalNominal, now)
	}
	for ; now <= 7600; tick() {
		c.ObserveThermal(ThermalSerious, now)
	}
	if c.State() != StateThermal {
		t.Fatalf("state = %s at +5 s serious, want THERMAL", c.State())
	}
	if c.ShadowStride() != 2 {
		t.Errorf("shadow stride = %d, want 2 (step 1)", c.ShadowStride())
	}
	for ; now <= 12700; tick() {
		c.ObserveThermal(ThermalSerious, now)
	}
	if c.MSAA() != 2 {
		t.Errorf("MSAA = %d, want 2 (step 2)", c.MSAA())
	}
	bAtStep2 := c.BEye()
	// Step 3 from entry+10 s: exponential 0.8x/s glide to the 6M floor.
	for ; now <= 27000; tick() {
		c.ObserveThermal(ThermalCritical, now)
	}
	if c.BEye() >= bAtStep2 {
		t.Errorf("step 3 did not scale B: %g -> %g", bAtStep2, c.BEye())
	}
	if c.BEye() < 6e6-1e-9 {
		t.Errorf("B = %g broke the 6M emergency floor", c.BEye())
	}
	below := c.BEye() < BFloorDefault
	t.Logf("B after step-3 = %g (below 8M floor: %v)", c.BEye(), below)
	// Keep critical past the 10 s below-floor budget -> run fails.
	for ; now <= 46000; tick() {
		c.ObserveThermal(ThermalCritical, now)
	}
	if !c.RunFailed() {
		t.Error("run should fail after >10 s below the 8M floor")
	}
	// 30 s nominal undoes the ladder and returns to TRACK.
	for ; now < 77000; tick() {
		c.ObserveThermal(ThermalNominal, now)
	}
	if c.State() != StateTrack {
		t.Errorf("state = %s, want TRACK after 30 s nominal", c.State())
	}
	if c.ShadowStride() != 1 || c.MSAA() != 4 {
		t.Errorf("ladder not undone: stride=%d msaa=%d", c.ShadowStride(), c.MSAA())
	}
}

func TestLinkDownHoldAndRewarm(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0)
	now := 3000.0
	for i := 0; i < 10; i++ {
		c.OnFeedback(Feedback{Seq: uint32(i), Version: 1, PoseToSubmitMsX10: 590}, now)
		now += 1000.0 / 90
	}
	before := c.BEye()
	// Silence > 200 ms trips LINK_DOWN on the next tick.
	c.Tick10Hz(now+250, 200e6, 7, 0, false)
	if c.State() != StateLinkDown {
		t.Fatalf("state = %s, want LINK_DOWN", c.State())
	}
	if c.OverscanX() != OXCap {
		t.Errorf("oX = %g, want 1.45 hold", c.OverscanX())
	}
	if c.OverscanY() != OYCap {
		t.Errorf("oY = %g, want 1.40 hold", c.OverscanY())
	}
	if !c.LastPairHeld() {
		t.Error("last good pair not held")
	}
	for i := 0; i < 20; i++ { // B increases frozen while down
		c.Tick10Hz(now+350+float64(i)*100, 200e6, 7, 0, false)
	}
	if c.BEye() != before {
		t.Errorf("B moved while link down: %g -> %g", before, c.BEye())
	}
	// Fresh feedback re-warms.
	c.OnFeedback(Feedback{Seq: 99, Version: 1, PoseToSubmitMsX10: 590}, now+2500)
	if c.State() != StateWarmup {
		t.Fatalf("state = %s, want WARMUP after resume", c.State())
	}
	if c.BEye() != 15e6 || c.Overscan() != OFixed {
		t.Errorf("rewarm defaults: B=%g o=%g", c.BEye(), c.Overscan())
	}
}

// A short Wi-Fi stall inside one session must not undo AIMD backoff: with
// BInit and the ceiling both at 24 Mbps, a congested link backed off to
// 4 Mbps/eye resumes at 4 Mbps (overscan still re-warms) and only climbs
// back at the normal 5%/s slope after the decrease hold.
func TestLinkDownResumePreservesBackedOffRate(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{BInit: 24e6, BCeilMax: 24e6})
	c.ProbeComplete(0)
	if got := c.BEye(); got != 24e6 {
		t.Fatalf("after ProbeComplete BEye = %g, want BInit 24e6", got)
	}
	now := 3000.0
	for i := 0; i < 10; i++ {
		c.OnFeedback(Feedback{Seq: uint32(i), Version: 1, PoseToSubmitMsX10: 590}, now)
		now += 1000.0 / 90
	}
	// Congested link (poses still flowing, so no LINK_DOWN): back off
	// to the 4 Mbps/eye congested floor.
	for i := 0; i < 600 && c.BEye() > BFloorCongested; i++ {
		now += 100
		c.NoteAlive(now)
		c.Tick10Hz(now, 200e6, 18, 0, true)
		if got := c.BEye(); got < BFloorCongested-1e-9 {
			t.Fatalf("backoff tick %d: B = %g below congested floor", i, got)
		}
	}
	if got := c.BEye(); got != BFloorCongested {
		t.Fatalf("setup: backed-off B = %g, want %g", got, BFloorCongested)
	}
	// Stall: poses and feedback both stop for > 200 ms, then stay down
	// long enough that the pre-stall decrease hold has expired. B is
	// frozen while LINK_DOWN.
	c.Tick10Hz(now+250, 200e6, 7, 0, false)
	if c.State() != StateLinkDown {
		t.Fatalf("state = %s, want LINK_DOWN", c.State())
	}
	cur := now + 250
	for i := 0; i < 30; i++ {
		cur += 100
		c.Tick10Hz(cur, 200e6, 7, 0, false)
		if got := c.BEye(); got != BFloorCongested {
			t.Fatalf("down tick %d: B = %g, want frozen %g", i, got, BFloorCongested)
		}
	}
	// Resume in the same session: B stays at the backed-off rate, not
	// BInit, while the overscan re-warm still applies.
	resumeMs := cur + 100
	c.OnFeedback(Feedback{Seq: 99, Version: 1, PoseToSubmitMsX10: 590}, resumeMs)
	if c.State() != StateWarmup {
		t.Fatalf("state = %s, want WARMUP after resume", c.State())
	}
	if got := c.BEye(); got != BFloorCongested {
		t.Fatalf("resume BEye = %g, want backed-off %g, not BInit", got, BFloorCongested)
	}
	if c.Overscan() != OFixed {
		t.Errorf("resume overscan = %g, want re-warm %g", c.Overscan(), OFixed)
	}
	if c.lastDecreaseMs != resumeMs {
		t.Errorf("lastDecreaseMs = %g, want fresh decrease hold at resume %g", c.lastDecreaseMs, resumeMs)
	}
	// Clean ticks (poses flowing again): no upward probing during the
	// hold, then rises no faster than the 5%/s AIMD slope, never above
	// the ceiling.
	prev := c.BEye()
	for i := 1; i <= 200; i++ {
		tickAt := resumeMs + float64(i)*100
		c.NoteAlive(tickAt)
		c.Tick10Hz(tickAt, 200e6, 7, 0, false)
		got := c.BEye()
		if i < 20 && got != BFloorCongested {
			t.Fatalf("hold tick %d: B = %g, want %g during decrease hold", i, got, BFloorCongested)
		}
		if got < prev-1e-9 {
			t.Fatalf("clean tick %d: B fell %g -> %g", i, prev, got)
		}
		if limit := prev*(1+MaxIncreasePerSec*0.1) + 1; got > limit {
			t.Fatalf("tick %d jumped %g -> %g, want at most %g (5%%/s)", i, prev, got, limit)
		}
		if got > c.BCeil()+1e-9 {
			t.Fatalf("tick %d: B = %g exceeds ceiling %g", i, got, c.BCeil())
		}
		prev = got
	}
	if prev <= BFloorCongested {
		t.Error("B never rose after the decrease hold")
	}
	up, _, _ := c.SlopeAudit()
	if up > MaxIncreasePerSec+1e-9 {
		t.Errorf("increase slope %g/s exceeds 5%%/s", up)
	}
}

// A session that was at BInit before the stall resumes at BInit.
func TestLinkDownResumeAtBInitKeepsBInit(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{BInit: 24e6, BCeilMax: 24e6})
	c.ProbeComplete(0)
	now := 3000.0
	for i := 0; i < 10; i++ {
		c.OnFeedback(Feedback{Seq: uint32(i), Version: 1, PoseToSubmitMsX10: 590}, now)
		now += 1000.0 / 90
	}
	if got := c.BEye(); got != 24e6 {
		t.Fatalf("before stall BEye = %g, want BInit 24e6", got)
	}
	c.Tick10Hz(now+250, 200e6, 7, 0, false)
	if c.State() != StateLinkDown {
		t.Fatalf("state = %s, want LINK_DOWN", c.State())
	}
	cur := now + 250
	for i := 0; i < 10; i++ {
		cur += 100
		c.Tick10Hz(cur, 200e6, 7, 0, false)
	}
	resumeMs := cur + 100
	c.OnFeedback(Feedback{Seq: 99, Version: 1, PoseToSubmitMsX10: 590}, resumeMs)
	if c.State() != StateWarmup {
		t.Fatalf("state = %s, want WARMUP after resume", c.State())
	}
	if got := c.BEye(); got != 24e6 {
		t.Errorf("resume BEye = %g, want BInit 24e6", got)
	}
	if c.Overscan() != OFixed {
		t.Errorf("resume overscan = %g, want re-warm %g", c.Overscan(), OFixed)
	}
	for i := 1; i <= 50; i++ {
		tickAt := resumeMs + float64(i)*100
		c.NoteAlive(tickAt)
		c.Tick10Hz(tickAt, 200e6, 7, 0, false)
		if got := c.BEye(); got != 24e6 {
			t.Fatalf("post-resume tick %d: B = %g, want 24e6", i, got)
		}
	}
}

// ------------------------------------------------- 5. congestion 65 Mbps ---

func TestCongestionBackoffAndRecovery(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0)
	now := 3000.0
	peak := 0.0
	for i := 0; i < 100; i++ { // climb toward the 25M ceiling
		c.Tick10Hz(now, 200e6, 7, 0, false)
		now += 100
		peak = math.Max(peak, c.BEye())
	}
	// 65 Mbps shared link: ceiling becomes min(25M, 0.33*65M) = 21.45M.
	c.Tick10Hz(now, 65e6, 7, 0, false)
	if ceil := c.BCeil(); math.Abs(ceil-0.33*65e6) > 1 {
		t.Fatalf("65 Mbps ceiling = %g, want 21450000", ceil)
	}
	preWindow := c.BEye()
	floor := c.BEye()
	// Sustained pressure: loss events + age p95 over 16 ms.
	for i := 0; i < 130; i++ {
		c.Tick10Hz(now, 65e6, 18, 0, i%3 == 0)
		now += 100
		floor = math.Min(floor, c.BEye())
	}
	if floor >= preWindow {
		t.Errorf("no backoff under pressure: %g -> min %g", preWindow, floor)
	}
	if floor < BFloorCongested-1e-9 {
		t.Errorf("floor breached: %g", floor)
	}
	// Recovery: clean feedback restores upward motion at <= 5%/s.
	rec0 := c.BEye()
	for i := 0; i < 100; i++ {
		c.Tick10Hz(now, 200e6, 7, 0, false)
		now += 100
	}
	if c.BEye() <= rec0 {
		t.Errorf("no recovery: %g -> %g", rec0, c.BEye())
	}
	up, down, _ := c.SlopeAudit()
	if up > MaxIncreasePerSec+1e-9 || down > MaxDecreasePerSec+1e-9 {
		t.Errorf("slope breach: up=%g down=%g", up, down)
	}
}

// ------------------------------------------------------ 6. full replay ---

// Phase 7 (Wave 2): a clean 15 Mbps/eye stream must behave exactly as before
// (zero change to healthy-link behavior).
func TestPhase7HealthyStreamHoldsBitrate(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{BInit: 15e6, BCeilMax: 15e6})
	c.ProbeComplete(0)
	now := 3000.0
	for i := 0; i < 300; i++ { // 30 s of clean 10 Hz rate ticks
		c.Tick10Hz(now, 200e6, 7.2, 0, false)
		now += 100
		if got := c.BEye(); math.Abs(got-15e6) > 1e-6 {
			t.Fatalf("clean tick %d: B = %g, want 15e6 (healthy behavior must be identical)", i, got)
		}
	}
	if c.State() != StateTrack {
		t.Errorf("state = %s, want TRACK", c.State())
	}
	if c.RunFailed() {
		t.Error("clean stream marked failed")
	}
}

// Phase 7 (Wave 2): a persistently congested/lossy stream steps smoothly down
// to the 4 Mbps/eye congested floor without tripping the below-floor run-fail
// invariant, then recovers above the 8 Mbps/eye healthy floor once the link
// clears.
func TestPhase7CongestedStepsDownToCongestedFloor(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0)
	now := 3000.0
	for i := 0; i < 100; i++ { // clean prelude: climb on a healthy link
		c.Tick10Hz(now, 200e6, 7, 0, false)
		now += 100
	}
	if start := c.BEye(); start <= BFloorDefault {
		t.Fatalf("clean prelude B = %g, want above %g", start, BFloorDefault)
	}
	reached := -1
	for i := 0; i < 600; i++ { // 60 s sustained loss + age p95 > 16 ms
		c.Tick10Hz(now, 200e6, 18, 0, true)
		now += 100
		if c.BEye() < BFloorCongested-1e-9 {
			t.Fatalf("tick %d: B = %g below congested floor %g", i, c.BEye(), BFloorCongested)
		}
		if reached < 0 && c.BEye() <= BFloorCongested+1e-6 {
			reached = i
		}
	}
	if reached < 0 {
		t.Fatalf("never reached the congested floor: B = %g", c.BEye())
	}
	if reached < 10 {
		t.Errorf("stepped to the floor in %d ticks, want a smooth multi-second glide", reached)
	}
	if c.BEye() < BFloorCongested-1e-9 || c.BEye() > BFloorCongested+1e-6 {
		t.Errorf("B = %g, want pinned at %g", c.BEye(), BFloorCongested)
	}
	if c.RunFailed() {
		t.Error("congested run failed prematurely (below-floor budget must not trip)")
	}
	// Recovery: clean ticks ramp B back above the 8 Mbps healthy floor.
	for i := 0; i < 200; i++ { // 20 s clean
		c.Tick10Hz(now, 200e6, 7, 0, false)
		now += 100
	}
	if c.BEye() <= BFloorDefault {
		t.Errorf("did not recover above %g: B = %g", BFloorDefault, c.BEye())
	}
	up, down, _ := c.SlopeAudit()
	if up > MaxIncreasePerSec+1e-9 || down > MaxDecreasePerSec+1e-9 {
		t.Errorf("slope breach: up=%g down=%g", up, down)
	}
}

// ------------------------------------------------------ 6. full replay ---

var emitResult = map[string]any{}

func TestReplay120s(t *testing.T) {
	rf := loadReplay(t)
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0)

	const evalLatS = 0.068 // worn p95 pose-to-submit: CP5 border conditions
	fixedO := OFixed
	var (
		now           = 0.0
		stillOXsum    float64
		stillOYsum    float64
		stillOframes  int
		fixedClamps   int
		adaptClamps   int
		fixedStill    int
		adaptStill    int
		fastPanFrames int
		minB          = math.MaxFloat64
		maxB          = 0.0
		everOXCap     bool
		seenThermal   bool
		restoredTrack bool
		preWindowB    float64
		windowMinB    = math.MaxFloat64
		postWindowB   float64
		oBoundsBad    int
	)
	// Corpus-derived channels for the R2 trig counterfactual: yaw rate,
	// its finite-difference acceleration, and lateral velocity.
	n := len(rf.Frames90Hz)
	yawRate := make([]float64, n)
	for i := range rf.Frames90Hz {
		if i > 0 {
			yawRate[i] = (rf.Frames90Hz[i].YawDeg - rf.Frames90Hz[i-1].YawDeg) * 90
		}
	}
	for i, f := range rf.Frames90Hz {
		var yawAccel, vLat float64
		if i > 0 {
			yawAccel = (yawRate[i] - yawRate[i-1]) * 90
			vLat = (f.LatM - rf.Frames90Hz[i-1].LatM) * 90
		}
		// Unclamped physical requirement at worn-p95 latency (pitch
		// channel absent from corpus, so the Y axis never binds here).
		ax := math.Atan(1 / ProjBase0Default)
		reqRaw := math.Tan(ax+OverscanNeedXRad(yawRate[i], yawAccel, vLat, evalLatS)) / math.Tan(ax)
		regime := regimeAt(rf.Plan, i)

		fb := Feedback{
			Seq:               uint32(i),
			Version:           1,
			RttMsX10:          130,
			AgeAtDrawMsX10:    72,
			DecodeLagMsX10:    80,
			PoseToSubmitMsX10: uint16(590 + ((i * 7) % 13) - 6),
			YawRateDpsX10:     int16(math.Round(yawRate[i] * 10)),
		}
		// AU-byte model keyed to the live target: still scenes go SKIP-small.
		base := (c.BEye() / 90) / 8
		factor := 0.9
		switch regime {
		case "STILL_HOLD":
			factor = 0.25
			fb.StillArtifactVote = 1
		case "SLOW_INSPECT":
			factor = 0.8
		case "FAST_PAN":
			factor = 1.4
		case "LATERAL_SWAY":
			factor = 0.9
		}
		au := base * factor * (1 + float64((i*13)%7)*0.01)
		fb.AUBytesL = uint32(au)
		fb.AUBytesR = uint32(au * 1.01)
		fb.EyesPresented = 2
		// Closed-loop border flag: the Quest sees the controller's own
		// yaw-axis overscan against the unclamped requirement.
		if c.OverscanX() < reqRaw && i > 0 {
			fb.LossFlags |= LossBorderClamp
		}
		// 65 Mbps pressure window: frames 4000-5200.
		inWindow := i >= 4000 && i < 5200
		if inWindow && i%27 == 0 {
			fb.LossFlags |= LossGap50
		}
		c.OnFeedback(fb, now)
		// Stereo epoch identity every frame (matched: no injected mismatch).
		epoch := uint32(1000 + i/90)
		c.ObservePair(epoch, epoch, false, false, false, now)

		// 10 Hz rate loop.
		if i%9 == 0 {
			gHat := 200e6
			age := 7.2
			loss := false
			if inWindow {
				gHat = 65e6
				age = 18.0
				// Loss event if any gap/error flag arrived in this window.
				loss = true
			}
			// Thermal episode: serious frames 7000-7600, else nominal.
			if i >= 7000 && i < 7600 {
				c.ObserveThermal(ThermalSerious, now)
			} else {
				c.ObserveThermal(ThermalNominal, now)
			}
			c.Tick10Hz(now, gHat, age, 0, loss)
			if i == 3996 {
				preWindowB = c.BEye()
			}
			if inWindow {
				windowMinB = math.Min(windowMinB, c.BEye())
			}
			if i == 5202 {
				postWindowB = c.BEye()
			}
		}

		oX, oY := c.OverscanX(), c.OverscanY()
		if oX < OXFloor-1e-9 || oX > OXCap+1e-9 || oY < OYFloor-1e-9 || oY > OYCap+1e-9 {
			oBoundsBad++
		}
		if oX >= OXCap-1e-9 {
			everOXCap = true
		}
		if regime == "STILL_HOLD" {
			stillOXsum += oX
			stillOYsum += oY
			stillOframes++
			if reqRaw > fixedO {
				fixedStill++
			}
			if reqRaw > oX {
				adaptStill++
			}
		}
		if regime == "FAST_PAN" {
			fastPanFrames++
			if reqRaw > fixedO {
				fixedClamps++
			}
			if reqRaw > oX {
				adaptClamps++
			}
		}
		minB = math.Min(minB, c.BEye())
		maxB = math.Max(maxB, c.BEye())
		if c.State() == StateThermal {
			seenThermal = true
		}
		if i > 8000 && c.State() == StateTrack {
			restoredTrack = restoredTrack || seenThermal
		}
		now += 1000.0 / 90
	}

	meanOX := stillOXsum / float64(stillOframes)
	meanOY := stillOYsum / float64(stillOframes)
	t.Logf("STILL mean oX=%.4f oY=%.4f (R2 floors 1.12/1.12; quality comes from the QP pulse)",
		meanOX, meanOY)
	t.Logf("FAST_PAN frames=%d fixed-1.23 clamps=%d (%.2f%%) adaptive clamps=%d (%.2f%%)",
		fastPanFrames, fixedClamps, 100*float64(fixedClamps)/float64(fastPanFrames),
		adaptClamps, 100*float64(adaptClamps)/float64(fastPanFrames))
	t.Logf("STILL bin: fixed-1.23 clamps=%d adaptive clamps=%d", fixedStill, adaptStill)
	t.Logf("B: min=%.3g max=%.3g preWindow=%.3g windowMin=%.3g",
		minB, maxB, preWindowB, windowMinB)
	t.Logf("oscLocks=%d recoveries=%d pulseFrames=%d everOXCap=%v thermal=%v restored=%v oBoundsBad=%d",
		c.OscLocks(), len(c.Recoveries()), len(c.Refreshes()), everOXCap, seenThermal, restoredTrack, oBoundsBad)

	// Grok R2 §2 pass conditions: lower the >15 deg/s clamp rate without
	// raising the still-bin rate (no PPD-gain gate; +dB comes from the QP
	// pulse, overscan only holds coverage).
	if fixedClamps == 0 {
		t.Error("vacuous border test: fixed 1.23 never clamped on FAST_PAN")
	}
	if float64(adaptClamps) > 0.70*float64(fixedClamps) {
		t.Errorf("adaptive FAST_PAN clamps %d exceed 0.70x fixed-1.23 %d", adaptClamps, fixedClamps)
	}
	if adaptStill > fixedStill {
		t.Errorf("adaptive still-bin clamps %d exceed fixed-1.23 %d", adaptStill, fixedStill)
	}
	if c.OscLocks() != 0 {
		t.Errorf("oscillation lock false trips: %d", c.OscLocks())
	}
	if oBoundsBad != 0 {
		t.Errorf("overscan out of bounds on %d frames", oBoundsBad)
	}
	if minB < BFloorCongested-1e-9 {
		t.Errorf("B floor breached: min %g", minB)
	}
	if c.RunFailed() {
		t.Error("run marked failed")
	}
	if c.Rebuilds() != 0 {
		t.Errorf("rebuilds = %d", c.Rebuilds())
	}
	if !seenThermal {
		t.Error("thermal episode never entered THERMAL")
	}
	if !restoredTrack {
		t.Error("thermal ladder did not restore TRACK by end of replay")
	}
	if windowMinB >= preWindowB {
		t.Errorf("no congestion backoff: pre=%g windowMin=%g", preWindowB, windowMinB)
	}
	// STILL pulse audit: group events into pulses, check the R2 §1 law.
	refs := c.Refreshes()
	if len(refs) == 0 {
		t.Error("no still pulses across 120 s")
	}
	type pulse struct {
		eye    int
		start  float64
		frames []RefreshEvent
	}
	var pulses []pulse
	for j, r := range refs {
		if r.Arm != ArmStillMaxQP {
			t.Errorf("pulse frame %d arm = %s, want StillMaxQP", j, r.Arm)
		}
		if r.PulseQP < StillPulseQPFloor || r.PulseQP > StillPulseQPSteady {
			t.Errorf("pulse frame %d qp = %d outside [26, 51]", j, r.PulseQP)
		}
		if r.PulseEye != 0 && r.PulseEye != 1 {
			t.Errorf("pulse frame %d eye = %d, want 0/1", j, r.PulseEye)
		}
		fr := int(math.Round(r.AtMs / (1000.0 / 90)))
		if fr < 0 || fr >= len(rf.Frames90Hz) {
			t.Errorf("pulse frame %d atMs %g out of range", j, r.AtMs)
			continue
		}
		if regimeAt(rf.Plan, fr) != "STILL_HOLD" {
			t.Errorf("pulse frame %d at frame %d regime %s, want STILL_HOLD",
				j, fr, regimeAt(rf.Plan, fr))
		}
		if len(pulses) == 0 || r.AtMs-pulses[len(pulses)-1].frames[len(pulses[len(pulses)-1].frames)-1].AtMs >= StillPulseCooldownMs-1e-9 {
			pulses = append(pulses, pulse{eye: r.PulseEye, start: r.AtMs})
		}
		p := &pulses[len(pulses)-1]
		if r.PulseEye != p.eye {
			t.Errorf("pulse mixes eyes %d and %d", p.eye, r.PulseEye)
		}
		p.frames = append(p.frames, r)
	}
	for k, p := range pulses {
		if len(p.frames) > StillPulseMaxFrames {
			t.Errorf("pulse %d frames = %d > 3", k, len(p.frames))
		}
		if k > 0 {
			if p.eye == pulses[k-1].eye {
				t.Errorf("pulses %d/%d share eye %d, want alternation", k-1, k, p.eye)
			}
			if d := p.start - pulses[k-1].start; d < StillPulseCooldownMs-1e-9 {
				t.Errorf("pulse spacing %g ms < 500 ms", d)
			}
		}
	}
	up, down, _ := c.SlopeAudit()
	if up > MaxIncreasePerSec+1e-9 || down > MaxDecreasePerSec+1e-9 {
		t.Errorf("replay slope breach: up=%g down=%g", up, down)
	}

	emitResult["replay"] = map[string]any{
		"frames": len(rf.Frames90Hz), "rateHz": 90,
		"stillMeanOX": meanOX, "stillMeanOY": meanOY,
		"fastPanFrames":  fastPanFrames,
		"fixed123Clamps": fixedClamps, "adaptiveClamps": adaptClamps,
		"stillBinFixed": fixedStill, "stillBinAdapt": adaptStill,
		"oscillationLocks": c.OscLocks(), "recoveries": len(c.Recoveries()),
		"pulseCount": len(pulses), "pulseFrames": len(refs),
		"minB": minB, "maxB": maxB,
		"preWindowB": preWindowB, "windowMinB": windowMinB,
		"maxUpPerSec": up, "maxDownPerSec": down,
		"thermalEntered": seenThermal, "thermalRestored": restoredTrack,
		"everOverscanCap": everOXCap,
	}
	t.Logf("postWindowB=%.3g", postWindowB)
	_ = postWindowB
}

func TestBInitHoldAndNoteAlive(t *testing.T) {
	c := NewController(Capability{DualEngineParallel: true, BaseFrameQP: true, StillMaxQP: true}, CtrlConfig{
		BInit:    24e6,
		BCeilMax: 24e6,
	})
	c.ProbeComplete(0)
	if got := c.BEye(); got != 24e6 {
		t.Fatalf("after ProbeComplete BEye = %g, want 24e6", got)
	}
	// Clean 13 ms LAN feedback at 10 Hz for 3 seconds must hold 24 Mbps and reach TRACK.
	for i := 1; i <= 30; i++ {
		now := float64(i) * 100.0
		c.OnFeedback(Feedback{Seq: uint32(i), RttMsX10: 130, AgeAtDrawMsX10: 130, EyesPresented: 3, Version: FeedbackVersion}, now)
		c.Tick10Hz(now, 200e6, 13.0, 0, false)
	}
	if got := c.BEye(); got != 24e6 {
		t.Fatalf("clean 13ms LAN stream BEye = %g, want 24e6", got)
	}
	if c.State() != StateTrack && c.State() != StateStill {
		t.Fatalf("expected TRACK/STILL after 3s clean stream, got %s", c.State())
	}
	// Active 90 Hz poses calling NoteAlive prevent false LINK_DOWN during brief feedback pause (e.g. URL hot-switch).
	for i := 31; i <= 40; i++ {
		now := float64(i) * 100.0
		c.NoteAlive(now)
		c.Tick10Hz(now, 200e6, 13.0, 0, false)
	}
	if c.State() == StateLinkDown {
		t.Fatalf("NoteAlive should prevent false LINK_DOWN while poses flow")
	}
	// Operator SetTargetBitrate sticks.
	c.SetTargetBitrate(32e6)
	c.Tick10Hz(4100.0, 200e6, 12.0, 0, false)
	if got := c.BEye(); got != 32e6 {
		t.Fatalf("after SetTargetBitrate(32e6) BEye = %g, want 32e6", got)
	}
}

func TestSetTargetBitrateLowerSticks(t *testing.T) {
	cases := []struct {
		name   string
		target float64
	}{
		{"10e6", 10e6},
		{"4e6_below_bfloor", 4e6},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := NewController(probeCap(), CtrlConfig{BInit: 24e6, BCeilMax: 24e6})
			c.ProbeComplete(0)
			if got := c.BEye(); got != 24e6 {
				t.Fatalf("after ProbeComplete BEye = %g, want 24e6", got)
			}
			c.SetTargetBitrate(tc.target)
			now := 3000.0
			for i := 0; i < 600; i++ {
				c.Tick10Hz(now, 200e6, 7, 0, false)
				now += 100
				if got := c.BEye(); got > tc.target+1e-9 {
					t.Fatalf("tick %d: B = %g exceeds lowered ceiling %g", i, got, tc.target)
				}
			}
			if got := c.BEye(); math.Abs(got-tc.target) > 1e-6 {
				t.Errorf("after 600 clean ticks B = %g, want %g", got, tc.target)
			}
			if got := c.BCeil(); math.Abs(got-tc.target) > 1e-6 {
				t.Errorf("BCeil = %g, want %g", got, tc.target)
			}
			if c.RunFailed() {
				t.Error("clean run at lowered ceiling marked failed")
			}
		})
	}
}

func TestSetTargetBitrateLowerCongestionRecovers(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{BInit: 24e6, BCeilMax: 24e6})
	c.ProbeComplete(0)
	c.SetTargetBitrate(12e6)
	now := 3000.0
	// Congest until B is clearly below the lowered 12e6 ceiling.
	for i := 0; i < 600 && c.BEye() >= 6e6; i++ {
		c.Tick10Hz(now, 200e6, 18, 0, true)
		now += 100
		if got := c.BEye(); got < BFloorCongested-1e-9 {
			t.Fatalf("congestion tick %d: B = %g below congested floor %g", i, got, BFloorCongested)
		}
		if got := c.BEye(); got > 12e6+1e-9 {
			t.Fatalf("congestion tick %d: B = %g exceeds lowered ceiling 12e6", i, got)
		}
	}
	if got := c.BEye(); got >= 12e6 {
		t.Fatalf("congestion did not back off below 12e6: B = %g", got)
	}
	// Clean ticks must recover to, but never above, the lowered ceiling.
	for i := 0; i < 800; i++ {
		c.Tick10Hz(now, 200e6, 7, 0, false)
		now += 100
		if got := c.BEye(); got > 12e6+1e-9 {
			t.Fatalf("recovery tick %d: B = %g exceeds lowered ceiling 12e6", i, got)
		}
	}
	if got := c.BEye(); math.Abs(got-12e6) > 1e-6 {
		t.Errorf("after recovery B = %g, want 12e6", got)
	}
	if got := c.BCeil(); math.Abs(got-12e6) > 1e-6 {
		t.Errorf("BCeil = %g, want 12e6", got)
	}
	up, down, _ := c.SlopeAudit()
	if up > MaxIncreasePerSec+1e-9 {
		t.Errorf("increase slope %g/s exceeds 5%%/s", up)
	}
	if down > MaxDecreasePerSec+1e-9 {
		t.Errorf("decrease slope %g/s exceeds 15%%/s", down)
	}
}

func TestSetTargetBitrateRaise(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{BInit: 10e6, BCeilMax: 10e6})
	c.ProbeComplete(0)
	c.SetTargetBitrate(30e6)
	if got := c.BCeil(); math.Abs(got-30e6) > 1e-9 {
		t.Fatalf("after raise BCeil = %g, want 30e6", got)
	}
	now := 3000.0
	// Back off under congestion below the old 10e6 ceiling.
	for i := 0; i < 600 && c.BEye() >= 10e6; i++ {
		c.Tick10Hz(now, 200e6, 18, 0, true)
		now += 100
		if got := c.BEye(); got < BFloorCongested-1e-9 {
			t.Fatalf("congestion tick %d: B = %g below congested floor %g", i, got, BFloorCongested)
		}
		if got := c.BEye(); got > 30e6+1e-9 {
			t.Fatalf("congestion tick %d: B = %g exceeds raised ceiling 30e6", i, got)
		}
	}
	if got := c.BEye(); got >= 10e6 {
		t.Fatalf("congestion did not back off below old ceiling 10e6: B = %g", got)
	}
	// Clean ticks ramp above the old ceiling and up to exactly 30e6.
	sawAboveOld := false
	for i := 0; i < 1000; i++ {
		c.Tick10Hz(now, 200e6, 7, 0, false)
		now += 100
		got := c.BEye()
		if got > 30e6+1e-9 {
			t.Fatalf("recovery tick %d: B = %g exceeds raised ceiling 30e6", i, got)
		}
		if got > 10e6 {
			sawAboveOld = true
		}
	}
	if !sawAboveOld {
		t.Error("clean ticks never ramped above the old 10e6 ceiling")
	}
	if got := c.BEye(); math.Abs(got-30e6) > 1e-6 {
		t.Errorf("after recovery B = %g, want 30e6", got)
	}
	if got := c.BCeil(); math.Abs(got-30e6) > 1e-6 {
		t.Errorf("BCeil = %g, want 30e6", got)
	}
}

func TestSetTargetBitrateClamps(t *testing.T) {
	cases := []struct {
		name string
		in   float64
		want float64
	}{
		{"zero", 0, 4e6},
		{"negative", -5e6, 4e6},
		{"nan", math.NaN(), 4e6},
		{"below_floor", 1e6, 4e6},
		{"pos_inf", math.Inf(1), 80e6},
		{"above_max", 200e6, 80e6},
		{"at_floor", 4e6, 4e6},
		{"at_max", 80e6, 80e6},
		{"mid", 15e6, 15e6},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c := NewController(probeCap(), CtrlConfig{BInit: 15e6, BCeilMax: 25e6, GhatInit: 1e9})
			c.ProbeComplete(0)
			c.SetTargetBitrate(tc.in)
			if got := c.BEye(); got != tc.want {
				t.Errorf("SetTargetBitrate(%g): BEye = %g, want %g", tc.in, got, tc.want)
			}
			if got := c.BCeil(); got != tc.want {
				t.Errorf("SetTargetBitrate(%g): BCeil = %g, want %g", tc.in, got, tc.want)
			}
		})
	}
}

func TestSetTargetBitrateLowerSurvivesRewarm(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{BInit: 24e6, BCeilMax: 24e6})
	c.ProbeComplete(0)
	c.SetTargetBitrate(10e6)
	now := 3000.0
	for i := 0; i < 10; i++ {
		c.OnFeedback(Feedback{Seq: uint32(i), Version: 1, PoseToSubmitMsX10: 590}, now)
		now += 1000.0 / 90
	}
	if got := c.BEye(); got != 10e6 {
		t.Fatalf("before link down BEye = %g, want 10e6", got)
	}
	// Silence > 200 ms trips LINK_DOWN on the next tick.
	c.Tick10Hz(now+250, 200e6, 7, 0, false)
	if c.State() != StateLinkDown {
		t.Fatalf("state = %s, want LINK_DOWN", c.State())
	}
	for i := 0; i < 20; i++ { // B frozen while down
		c.Tick10Hz(now+350+float64(i)*100, 200e6, 7, 0, false)
		if got := c.BEye(); got != 10e6 {
			t.Fatalf("down tick %d: B = %g, want frozen 10e6", i, got)
		}
	}
	// Fresh feedback re-warms at the lowered target and never exceeds it.
	resumeMs := now + 2500
	c.OnFeedback(Feedback{Seq: 99, Version: 1, PoseToSubmitMsX10: 590}, resumeMs)
	if c.State() != StateWarmup {
		t.Fatalf("state = %s, want WARMUP after resume", c.State())
	}
	if got := c.BEye(); got != 10e6 {
		t.Fatalf("rewarm BEye = %g, want 10e6", got)
	}
	for i := 1; i <= 600; i++ {
		tickAt := resumeMs + float64(i)*100
		c.NoteAlive(tickAt)
		c.Tick10Hz(tickAt, 200e6, 7, 0, false)
		if got := c.BEye(); got > 10e6+1e-9 {
			t.Fatalf("rewarm tick %d: B = %g exceeds lowered ceiling 10e6", i, got)
		}
	}
	if got := c.BEye(); math.Abs(got-10e6) > 1e-6 {
		t.Errorf("after rewarm ticks B = %g, want 10e6", got)
	}
	if got := c.BCeil(); math.Abs(got-10e6) > 1e-6 {
		t.Errorf("BCeil = %g, want 10e6", got)
	}
}

func TestSetTargetBitrateLowerDuringThermal(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{})
	c.ProbeComplete(0)
	now := 3000.0
	// Serious sustained for 5 s enters THERMAL (see TestThermalLadder).
	for now <= 8100 {
		c.ObserveThermal(ThermalSerious, now)
		c.Tick10Hz(now, 200e6, 7, 0, false)
		now += 100
	}
	if c.State() != StateThermal {
		t.Fatalf("state = %s at +5 s serious, want THERMAL", c.State())
	}
	// Operator lowers the ceiling below BFloor and ThermalBFloor mid-THERMAL.
	c.SetTargetBitrate(4e6)
	if got := c.BEye(); got != 4e6 {
		t.Fatalf("after lowering in THERMAL BEye = %g, want 4e6", got)
	}
	// Critical ticks past step 3 (entry + 10 s) and past the 10 s
	// below-floor budget: step 3 clamps to min(6e6, ceiling) = 4e6, so
	// B stays at the ceiling and the run must not fail.
	for now <= 31000 {
		c.ObserveThermal(ThermalCritical, now)
		c.Tick10Hz(now, 200e6, 7, 0, false)
		if got := c.BEye(); got > 4e6+1e-9 {
			t.Fatalf("thermal tick at %g ms: B = %g exceeds lowered ceiling 4e6", now, got)
		}
		now += 100
	}
	if got := c.BEye(); math.Abs(got-4e6) > 1e-6 {
		t.Errorf("after thermal step 3 B = %g, want 4e6", got)
	}
	if c.RunFailed() {
		t.Error("run failed while B held at the operator ceiling 4e6 in THERMAL")
	}
	// 30+ s nominal undoes the ladder to TRACK with B <= 4e6.
	nominalStart := now
	for now <= nominalStart+32000 {
		c.ObserveThermal(ThermalNominal, now)
		c.Tick10Hz(now, 200e6, 7, 0, false)
		if got := c.BEye(); got > 4e6+1e-9 {
			t.Fatalf("nominal tick at %g ms: B = %g exceeds lowered ceiling 4e6", now, got)
		}
		now += 100
	}
	if c.State() != StateTrack {
		t.Errorf("state = %s, want TRACK after 30 s nominal", c.State())
	}
	if got := c.BEye(); math.Abs(got-4e6) > 1e-6 {
		t.Errorf("after nominal undo B = %g, want 4e6", got)
	}
	if c.RunFailed() {
		t.Error("run failed after nominal undo at the operator ceiling")
	}
}

// ------------------------------------------------- 7. result emission ---

func TestFinalEmitResult(t *testing.T) {
	emitResult["invariants"] = map[string]any{
		"1_epochIdentity":           "ObservePair mismatch holds pair, RECOVERY, gap; cooldown 500ms",
		"2_bitrateFloor":            "B>=8e6 healthy; >=4e6 while congested (Phase 7); below-floor budget 10s then RunFailed (thermal)",
		"3_overscanBounds":          "R2 trig: oX in [1.12,1.45], oY in [1.12,1.40]; rise immediate, fall <=0.01/200ms on clean long window; LINK_DOWN holds 1.45/1.40",
		"3b_stillPulse":             "alt-eye still-only MaxAllowedFrameQP pulse: 1 eye, <=3 frames, <=1/500ms, qp 30..26, steady 51; big-AU abort+lock; 320KB pair guard, no pulse sibling fail-fast",
		"4_recoveryCooldown":        "one action per 500ms per session",
		"5_slopeAndOscillationLock": "down<=15%/s up<=5%/s; >=3 flips/10s locks 10s; B frozen in lock",
		"6_noRebuild":               "Rebuilds()==0 across 120s gate",
		"7_recoveryKeyness":         "recovery may differ NAL type, never epoch",
		"8_missingDatagramNotLoss":  "silence coasts; borderClamp-only never backs off",
	}
	emitResult["wire"] = map[string]any{
		"size": 48, "version": 1, "littleEndian": true,
		"reservedTrailerBytes": 12, "jsParity": "feedback.mjs node --test",
	}
	emitResult["controller"] = map[string]any{
		"states": "BOOT_PROBE WARMUP TRACK STILL RECOVERY THERMAL LINK_DOWN",
		"rateHz": 90, "aimdHz": 10, "beta": BetaBackoff,
		"bFloor": BFloorDefault, "bFloorCongested": BFloorCongested, "bCeil": BCeilDefault,
		"bCeilDedicated": BCeilDedicated, "drlWindowS": DRLWindowS,
		"overscan": "GrokR2-trig oX[1.12,1.45] oY[1.12,1.40]",
		"still":    "alt-eye MaxAllowedFrameQP pulse qp30/floor26/steady51 pairCap320KB",
	}
	out, err := json.MarshalIndent(emitResult, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := os.Getenv("CONTROLLER_RESULT_OUT")
	if path == "" {
		path = filepath.Join(t.TempDir(), "CONTROLLER-TEST-RESULT.json")
	}
	if err := os.WriteFile(path, append(out, '\n'), 0644); err != nil {
		t.Fatal(err)
	}
	t.Logf("wrote %s (%d bytes)", path, len(out))
}

// A new session starts at BInit and can back off at once, even if the previous
// link had left an oscillation lock behind.
func TestStartSessionClearsPreviousLink(t *testing.T) {
	c := NewController(probeCap(), CtrlConfig{BInit: 24e6, BCeilMax: 24e6})
	c.ProbeComplete(0)
	now := 0.0
	tick := func(loss bool) {
		now += 100
		c.Tick10Hz(now, 200e6, 0, 0, loss)
	}
	for i := 0; i < 400 && c.oscLockUntil < now; i++ {
		tick(i%22 == 0) // one loss, then just past the 2 s hold
	}
	if c.oscLockUntil < now {
		t.Fatal("setup never reached OSCILLATION_LOCK")
	}
	c.StartSession()
	if got := c.BEye(); got != 24e6 {
		t.Fatalf("B = %g, want BInit", got)
	}
	tick(true)
	if got, want := c.BEye(), 24e6*(1-MaxDecreasePerSec*0.1); math.Abs(got-want) > 1 {
		t.Fatalf("first loss tick B = %g, want %g", got, want)
	}
}
