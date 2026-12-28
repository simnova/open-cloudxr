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

func TestFoveationStaleFallbackAndRecovery(t *testing.T) {
	tests := []struct {
		name         string
		staleAfterMs float64
	}{
		{name: "stale_after_200ms", staleAfterMs: 200},
		{name: "stale_after_500ms", staleAfterMs: 500},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cfg := DefaultFovConfig()
			cfg.StaleGazeAfterMs = tt.staleAfterMs
			cfg.GazeResumeDwellMs = 100
			c := NewFovController(cfg)

			gaze := GazeExtension{
				GazeU: 0.72, GazeV: 0.35, GazeConfidence: 0.95,
				Flags: GazeFlagTrackerPresent | GazeFlagValid,
			}

			// Establish fresh Tier 2 tracking.
			var out FovOutput
			for i := 0; i < 240; i++ {
				now := float64(i) * 11.11
				out = c.Step(FovInput{
					NowMs: now, HeadYawDps: 0, BitrateMbps: 15,
					Gaze: gaze, GazeTimestampMs: now,
				})
			}
			if out.Tier != FovTierEyeTracked {
				t.Fatalf("expected Tier 2 before staleness, got %+v", out)
			}
			if math.Abs(out.CenterU-0.72) > 0.05 {
				t.Fatalf("expected center near gaze before staleness, got %+v", out)
			}
			if out.K < 0.70 {
				t.Fatalf("expected high k before staleness, got %+v", out)
			}

			// Gaze goes stale (timestamp stops advancing) while frames continue.
			staleStart := 240 * 11.11
			staleTs := staleStart - 1 // last fresh sample just before staleness window
			for i := 240; i < 360; i++ {
				now := float64(i) * 11.11
				out = c.Step(FovInput{
					NowMs: now, HeadYawDps: 0, BitrateMbps: 15,
					Gaze: gaze, GazeTimestampMs: staleTs,
				})
			}
			if out.Tier != FovTierAdaptiveFixed {
				t.Fatalf("expected fallback tier on stale gaze, got %+v", out)
			}
			if out.K > cfg.FixedMaxK+0.001 {
				t.Fatalf("expected safe widened k on stale gaze, got %+v", out)
			}
			if math.Abs(out.CenterU-0.5) > 0.10 || math.Abs(out.CenterV-0.5) > 0.10 {
				t.Fatalf("expected recenter toward 0.5 on stale gaze, got %+v", out)
			}

			// Fresh gaze resumes at a new position; should recover smoothly.
			resumeStart := 360
			for i := resumeStart; i < resumeStart+240; i++ {
				now := float64(i) * 11.11
				fresh := GazeExtension{
					GazeU: 0.30, GazeV: 0.60, GazeConfidence: 0.95,
					Flags: GazeFlagTrackerPresent | GazeFlagValid,
				}
				out = c.Step(FovInput{
					NowMs: now, HeadYawDps: 0, BitrateMbps: 15,
					Gaze: fresh, GazeTimestampMs: now,
				})
			}
			if out.Tier != FovTierEyeTracked {
				t.Fatalf("expected Tier 2 recovery after fresh gaze, got %+v", out)
			}
			if math.Abs(out.CenterU-0.30) > 0.05 || math.Abs(out.CenterV-0.60) > 0.05 {
				t.Fatalf("expected recovered center near fresh gaze, got %+v", out)
			}
			if out.K < 0.70 {
				t.Fatalf("expected recovered high k after fresh gaze, got %+v", out)
			}
		})
	}
}

func TestFoveationHysteresisAntiOscillation(t *testing.T) {
	tests := []struct {
		name     string
		confSeq  []float64
		wantTier uint8
		minTier2 int
		maxDrops int
	}{
		{
			name: "confidence_jitter_around_threshold",
			// Oscillates around 0.75 but stays above drop threshold (0.70) once in Tier 2.
			confSeq:  []float64{0.95, 0.95, 0.95, 0.74, 0.76, 0.73, 0.77, 0.72, 0.76, 0.74, 0.76, 0.73},
			wantTier: FovTierEyeTracked,
			minTier2: 8,
			maxDrops: 1,
		},
		{
			name:     "sustained_low_confidence_drops",
			confSeq:  []float64{0.95, 0.95, 0.95, 0.60, 0.60, 0.60, 0.60, 0.60, 0.60, 0.60, 0.60, 0.60, 0.60, 0.60, 0.60, 0.60},
			wantTier: FovTierAdaptiveFixed,
			minTier2: 2,
			maxDrops: 99,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cfg := DefaultFovConfig()
			cfg.GazeResumeDwellMs = 0
			cfg.GazeLostDwellMs = 100
			c := NewFovController(cfg)

			// Prime into Tier 2.
			for i := 0; i < 60; i++ {
				c.Step(FovInput{
					NowMs: float64(i) * 11.11, BitrateMbps: 15,
					Gaze: GazeExtension{GazeU: 0.6, GazeV: 0.4, GazeConfidence: 0.95, Flags: GazeFlagTrackerPresent | GazeFlagValid},
				})
			}

			tier2Count := 0
			drops := 0
			prevTier := FovTierEyeTracked
			var out FovOutput
			for i, conf := range tt.confSeq {
				out = c.Step(FovInput{
					NowMs: float64(60+i) * 11.11, BitrateMbps: 15,
					Gaze: GazeExtension{GazeU: 0.6, GazeV: 0.4, GazeConfidence: conf, Flags: GazeFlagTrackerPresent | GazeFlagValid},
				})
				if out.Tier == FovTierEyeTracked {
					tier2Count++
				}
				if prevTier == FovTierEyeTracked && out.Tier != FovTierEyeTracked {
					drops++
				}
				prevTier = out.Tier
			}
			if out.Tier != tt.wantTier {
				t.Fatalf("final tier=%d want %d (out=%+v)", out.Tier, tt.wantTier, out)
			}
			if tier2Count < tt.minTier2 {
				t.Fatalf("tier2Count=%d want >= %d", tier2Count, tt.minTier2)
			}
			if drops > tt.maxDrops {
				t.Fatalf("drops=%d want <= %d (oscillation)", drops, tt.maxDrops)
			}
		})
	}
}

func TestFoveationDefaultSafety(t *testing.T) {
	// Zero-value config must be safe (no panic, sane output).
	c := NewFovController(FovConfig{})
	out := c.Step(FovInput{})
	if out.CenterU < 0 || out.CenterU > 1 || out.CenterV < 0 || out.CenterV > 1 {
		t.Fatalf("center out of range: %+v", out)
	}
	if out.K < 0 || out.K > 1.5 {
		t.Fatalf("k out of range: %+v", out)
	}
	// DefaultFovConfig also safe.
	c2 := NewFovController(DefaultFovConfig())
	out2 := c2.Step(FovInput{NowMs: 1, Gaze: GazeExtension{GazeU: 0.5, GazeV: 0.5}})
	if out2.CenterU < 0 || out2.CenterU > 1 || out2.K < 0 {
		t.Fatalf("default config unsafe output: %+v", out2)
	}
}

func TestFoveationConcurrentRace(t *testing.T) {
	const goroutines = 8
	const iters = 500
	done := make(chan struct{}, goroutines)
	for g := 0; g < goroutines; g++ {
		g := g
		go func() {
			cfg := DefaultFovConfig()
			cfg.StaleGazeAfterMs = 100
			cfg.GazeLostDwellMs = 50
			cfg.GazeResumeDwellMs = 50
			c := NewFovController(cfg)
			for i := 0; i < iters; i++ {
				now := float64(g*iters+i) * 11.0
				conf := 0.95
				if i%17 == 0 {
					conf = 0.2
				}
				ts := now
				if i%29 == 0 {
					ts = now - 1000 // stale
				}
				out := c.Step(FovInput{
					NowMs: now, HeadYawDps: float64(i%30 - 15), BitrateMbps: 14,
					Gaze:            GazeExtension{GazeU: 0.3 + 0.01*float64(i%40), GazeV: 0.4, GazeConfidence: conf, Flags: GazeFlagTrackerPresent | GazeFlagValid},
					GazeTimestampMs: ts,
				})
				if out.K < 0 || out.K > 1.5 || out.CenterU < 0 || out.CenterU > 1 || out.CenterV < 0 || out.CenterV > 1 {
					t.Errorf("invalid output: %+v", out)
					break
				}
			}
			done <- struct{}{}
		}()
	}
	for i := 0; i < goroutines; i++ {
		<-done
	}
}

func TestFoveationFeedbackGapFallback(t *testing.T) {
	// Production path has no GazeTimestampMs; a gap between Step calls means
	// feedback stopped. The first sample after such a gap must fall back (not
	// keep stale off-center Tier 2) and then require resume dwell.
	cfg := DefaultFovConfig()
	cfg.StaleGazeAfterMs = 500
	cfg.GazeResumeDwellMs = 150
	c := NewFovController(cfg)

	gaze := GazeExtension{
		GazeU: 0.70, GazeV: 0.30, GazeConfidence: 0.95,
		Flags: GazeFlagTrackerPresent | GazeFlagValid,
	}

	var out FovOutput
	for i := 0; i < 240; i++ {
		out = c.Step(FovInput{NowMs: float64(i) * 11.11, BitrateMbps: 15.0, Gaze: gaze})
	}
	if out.Tier != FovTierEyeTracked || math.Abs(out.CenterU-0.70) > 0.05 {
		t.Fatalf("expected established Tier 2 near gaze before gap, got %+v", out)
	}

	// 2s feedback gap: next call has valid gaze but no timestamp.
	out = c.Step(FovInput{NowMs: 240*11.11 + 2000, BitrateMbps: 15.0, Gaze: gaze})
	if out.Tier != FovTierAdaptiveFixed {
		t.Fatalf("expected fallback tier on feedback gap, got %+v", out)
	}
	if out.K > cfg.FixedMaxK+0.001 {
		t.Fatalf("expected safe widened k on feedback gap, got k=%v", out.K)
	}
	// Must not keep the stale off-center Tier 2 spot; should move toward center.
	if out.CenterU >= 0.70 {
		t.Fatalf("expected center to move toward 0.5 on gap (not stale hold), got %+v", out)
	}

	// Immediate next fresh samples must NOT jump straight back to Tier 2; dwell required.
	resumeStart := 240*11.11 + 2000
	for i := 1; i <= 5; i++ { // ~55ms, below 150ms dwell
		out = c.Step(FovInput{NowMs: resumeStart + float64(i)*11.11, BitrateMbps: 15.0, Gaze: gaze})
		if out.Tier == FovTierEyeTracked {
			t.Fatalf("Tier 2 resumed too early after gap at step %d: %+v", i, out)
		}
	}

	// After resume dwell, Tier 2 should recover.
	for i := 6; i < 120; i++ {
		out = c.Step(FovInput{NowMs: resumeStart + float64(i)*11.11, BitrateMbps: 15.0, Gaze: gaze})
	}
	if out.Tier != FovTierEyeTracked {
		t.Fatalf("expected Tier 2 recovery after dwell, got %+v", out)
	}
	if math.Abs(out.CenterU-0.70) > 0.05 {
		t.Fatalf("expected recovered center near gaze, got %+v", out)
	}
}

func TestFoveationImmediateTier2AcquisitionAtStartup(t *testing.T) {
	// Initial valid gaze should engage Tier 2 immediately (no resume dwell),
	// while resume dwell still applies after a real fallback.
	cfg := DefaultFovConfig()
	cfg.GazeResumeDwellMs = 150
	c := NewFovController(cfg)

	gaze := GazeExtension{
		GazeU: 0.68, GazeV: 0.38, GazeConfidence: 0.95,
		Flags: GazeFlagTrackerPresent | GazeFlagValid,
	}
	// First sample: should acquire Tier 2 immediately (no resume dwell).
	out := c.Step(FovInput{NowMs: 0, BitrateMbps: 15.0, Gaze: gaze})
	if out.Tier != FovTierEyeTracked {
		t.Fatalf("expected immediate Tier 2 on initial valid gaze, got %+v", out)
	}
	// Center slews smoothly from default 0.5 toward gaze on first sample.
	if out.CenterU <= 0.5 || out.CenterU > 0.68 {
		t.Fatalf("expected center to move toward gaze on startup, got %+v", out)
	}
	// Confirm no startup dwell delay: within a few frames Tier 2 remains active.
	for i := 1; i < 5; i++ {
		out = c.Step(FovInput{NowMs: float64(i) * 11.11, BitrateMbps: 15.0, Gaze: gaze})
		if out.Tier != FovTierEyeTracked {
			t.Fatalf("expected Tier 2 to remain active at startup frame %d, got %+v", i, out)
		}
	}

	// Establish stable Tier 2, then force a staleness fallback.
	for i := 1; i < 120; i++ {
		out = c.Step(FovInput{NowMs: float64(i) * 11.11, BitrateMbps: 15.0, Gaze: gaze, GazeTimestampMs: float64(i) * 11.11})
	}
	if out.Tier != FovTierEyeTracked {
		t.Fatalf("expected Tier 2 before fallback, got %+v", out)
	}
	staleTs := 119 * 11.11
	for i := 120; i < 200; i++ {
		out = c.Step(FovInput{NowMs: float64(i) * 11.11, BitrateMbps: 15.0, Gaze: gaze, GazeTimestampMs: staleTs})
	}
	if out.Tier != FovTierAdaptiveFixed {
		t.Fatalf("expected fallback after staleness, got %+v", out)
	}

	// After fallback, resume dwell must apply (not immediate).
	resumeBase := 200 * 11.11
	out = c.Step(FovInput{NowMs: resumeBase + 11.11, BitrateMbps: 15.0, Gaze: gaze, GazeTimestampMs: resumeBase + 11.11})
	if out.Tier == FovTierEyeTracked {
		t.Fatalf("expected resume dwell after fallback, got immediate Tier 2: %+v", out)
	}
	for i := 2; i < 60; i++ {
		out = c.Step(FovInput{NowMs: resumeBase + float64(i)*11.11, BitrateMbps: 15.0, Gaze: gaze, GazeTimestampMs: resumeBase + float64(i)*11.11})
	}
	if out.Tier != FovTierEyeTracked {
		t.Fatalf("expected Tier 2 after resume dwell, got %+v", out)
	}
}

func TestFoveationAllowFixedFalseLostGazeImmediateUniform(t *testing.T) {
	// When fixed foveation is not allowed, lost gaze must return immediate
	// uniform output (legacy behavior), not a slewed/widening intermediate.
	cfg := DefaultFovConfig()
	cfg.AllowFixed = false
	cfg.AllowEyeTracked = true
	c := NewFovController(cfg)

	gaze := GazeExtension{
		GazeU: 0.72, GazeV: 0.35, GazeConfidence: 0.95,
		Flags: GazeFlagTrackerPresent | GazeFlagValid,
	}
	var out FovOutput
	for i := 0; i < 240; i++ {
		out = c.Step(FovInput{NowMs: float64(i) * 11.11, BitrateMbps: 15.0, Gaze: gaze, GazeTimestampMs: float64(i) * 11.11})
	}
	if out.Tier != FovTierEyeTracked || out.K < 0.7 {
		t.Fatalf("expected Tier 2 established before loss, got %+v", out)
	}

	// Lose gaze (invalid confidence/flags) while timestamps continue.
	lost := GazeExtension{GazeU: 0.72, GazeV: 0.35, GazeConfidence: 0.2, Flags: GazeFlagTrackerPresent}
	out = c.Step(FovInput{NowMs: 240 * 11.11, BitrateMbps: 15.0, Gaze: lost, GazeTimestampMs: 240 * 11.11})
	if out.Tier != FovTierOff || out.K != 0 || out.CenterU != 0.5 || out.CenterV != 0.5 {
		t.Fatalf("expected immediate uniform on lost gaze when AllowFixed=false, got %+v", out)
	}
}

func TestNormalizeFovConfigPreservesExistingZeroFields(t *testing.T) {
	// Explicit zero values in a non-zero config must not be overwritten for
	// existing fields (directive: avoid changing meaning for existing callers).
	cfg := FovConfig{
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
		MaxSlewDownPerS: 0, // explicit zero: must be preserved
		// new fields left zero -> defaulted
	}
	n := normalizeFovConfig(cfg)
	if n.MaxSlewDownPerS != 0 {
		t.Fatalf("expected MaxSlewDownPerS preserved as 0, got %v", n.MaxSlewDownPerS)
	}
	if n.GazeLostDwellMs == 0 || n.GazeResumeDwellMs == 0 || n.FallbackSlewDownPerS == 0 {
		t.Fatalf("expected new fields defaulted, got %+v", n)
	}
	// Fully zero config still safe/defaulted.
	z := normalizeFovConfig(FovConfig{})
	if z.MaxSlewDownPerS == 0 || z.MaxSlewUpPerS == 0 {
		t.Fatalf("expected zero-value config to receive safe defaults, got %+v", z)
	}
}
