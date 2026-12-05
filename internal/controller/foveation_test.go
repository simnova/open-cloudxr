package controller

import (
	"encoding/hex"
	"math"
	"testing"
)

func TestGazeTrailerLegacyZeroCompatible(t *testing.T) {
	pkt := make([]byte, FeedbackSize)
	pkt[35] = FeedbackVersion
	g, err := DecodeGazeTrailer(pkt)
	if err != nil {
		t.Fatalf("legacy decode failed: %v", err)
	}
	if math.Abs(g.GazeU-0.5) > 1e-9 || math.Abs(g.GazeV-0.5) > 1e-9 || g.GazeConfidence != 0 || g.FoveationK != 0 || g.Tier != 0 || g.Flags != 0 {
		t.Fatalf("unexpected legacy decode: %+v", g)
	}
}

func TestGazeTrailerGoldenParity(t *testing.T) {
	pkt := make([]byte, FeedbackSize)
	pkt[35] = FeedbackVersion
	in := GazeExtension{
		GazeU:          0.68,
		GazeV:          0.38,
		GazeConfidence: 0.945,
		FoveationK:     0.85,
		Tier:           FovTierEyeTracked,
		Flags:          GazeFlagTrackerPresent | GazeFlagValid,
	}
	if err := EncodeGazeTrailer(pkt, in); err != nil {
		t.Fatalf("encode: %v", err)
	}
	// Golden hex checked identically in feedback_gaze.test.mjs:
	// gx = round((0.68-0.5)*20000) = 3600 = 0x0e10 -> 10 0e
	// gy = round((0.38-0.5)*20000) = -2400 = 0xf6a0 -> a0 f6
	// conf = 9450 = 0x24ea -> ea 24
	// k = 850 = 0x0352 -> 52 03
	// tier = 2, flags = 3, rsv = 00 00
	want := "100ea0f6ea24520302030000"
	got := hex.EncodeToString(pkt[36:48])
	if got != want {
		t.Fatalf("golden trailer mismatch: got %s want %s", got, want)
	}
	out, err := DecodeGazeTrailer(pkt)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if math.Abs(out.GazeU-in.GazeU) > 1e-4 || math.Abs(out.GazeV-in.GazeV) > 1e-4 ||
		math.Abs(out.GazeConfidence-in.GazeConfidence) > 1e-4 ||
		math.Abs(out.FoveationK-in.FoveationK) > 1e-3 ||
		out.Tier != in.Tier || out.Flags != in.Flags {
		t.Fatalf("roundtrip mismatch: in=%+v out=%+v", in, out)
	}
}

func TestAdaptiveThreeTierController(t *testing.T) {
	c := NewFovController(DefaultFovConfig())
	// 1. Tier 1 Quest 3 (no eye tracker): ramps smoothly to 0.30 when still, 0.45 on fast pan
	var out FovOutput
	for i := 0; i < 120; i++ {
		out = c.Step(FovInput{NowMs: float64(i) * 11.11, HeadYawDps: 0.5, BitrateMbps: 15.0})
	}
	if out.Tier != FovTierAdaptiveFixed || math.Abs(out.K-0.30) > 0.01 {
		t.Fatalf("expected Tier 1 still k~=0.30, got %+v", out)
	}
	// Fast pan -> ramps to 0.45
	for i := 120; i < 240; i++ {
		out = c.Step(FovInput{NowMs: float64(i) * 11.11, HeadYawDps: 35.0, BitrateMbps: 15.0})
	}
	if out.Tier != FovTierAdaptiveFixed || math.Abs(out.K-0.45) > 0.01 {
		t.Fatalf("expected Tier 1 fast-pan k~=0.45, got %+v", out)
	}

	// 2. Tier 2 Eye-tracked fixation at (0.68, 0.38) -> ramps smoothly to 0.80
	gaze := GazeExtension{GazeU: 0.68, GazeV: 0.38, GazeConfidence: 0.95, Flags: GazeFlagTrackerPresent | GazeFlagValid}
	for i := 240; i < 420; i++ {
		out = c.Step(FovInput{NowMs: float64(i) * 11.11, HeadYawDps: 0.0, BitrateMbps: 15.0, Gaze: gaze})
	}
	if out.Tier != FovTierEyeTracked || math.Abs(out.K-0.80) > 0.02 || math.Abs(out.CenterU-0.68) > 0.01 {
		t.Fatalf("expected Tier 2 fixation k~=0.80 centerU~=0.68, got %+v", out)
	}

	// 3. Sudden saccade jump (0.68 -> 0.30 in 11 ms = ~34 UV/s) -> IMMEDIATE drop to SaccadeSafeK=0.35
	gazeJump := GazeExtension{GazeU: 0.30, GazeV: 0.60, GazeConfidence: 0.95, Flags: GazeFlagTrackerPresent | GazeFlagValid}
	out = c.Step(FovInput{NowMs: 420 * 11.11, HeadYawDps: 0.0, BitrateMbps: 15.0, Gaze: gazeJump})
	if !out.SaccadeGuard || out.K > 0.351 {
		t.Fatalf("expected immediate saccade guard relaxation to <=0.35, got %+v", out)
	}

	// 4. Congestion under eye-tracked fixation -> climbs to 1.00
	for i := 421; i < 720; i++ {
		out = c.Step(FovInput{NowMs: float64(i) * 11.11, HeadYawDps: 0.0, BitrateMbps: 9.5, Gaze: gazeJump})
	}
	if out.Tier != FovTierEyeTracked || math.Abs(out.K-1.00) > 0.02 {
		t.Fatalf("expected Tier 2 congestion k~=1.00, got %+v", out)
	}

	// 5. Gaze confidence lost -> immediate fallback to Tier 1 safe ceiling (<= 0.45)
	gazeLost := GazeExtension{GazeU: 0.30, GazeV: 0.60, GazeConfidence: 0.20, Flags: GazeFlagTrackerPresent}
	out = c.Step(FovInput{NowMs: 720 * 11.11, HeadYawDps: 0.0, BitrateMbps: 15.0, Gaze: gazeLost})
	if out.Tier != FovTierAdaptiveFixed || out.K > 0.451 {
		t.Fatalf("expected immediate fallback to Tier 1 <=0.45 on gaze loss, got %+v", out)
	}

	// 6. ForceUniform -> Tier 0 exact 0.0
	out = c.Step(FovInput{NowMs: 721 * 11.11, ForceUniform: true})
	if out.Tier != FovTierOff || out.K != 0 {
		t.Fatalf("expected Tier 0 k=0, got %+v", out)
	}
}
