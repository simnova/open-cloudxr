package controller

import "testing"

func sampleFeedback() Feedback {
	return Feedback{
		Seq:                   420,
		CaptureEpochPresented: 420,
		RttMsX10:              130,
		AgeAtDrawMsX10:        72,
		DecodeLagMsX10:        80,
		PoseToSubmitMsX10:     590,
		YawRateDpsX10:         250,
		PitchRateDpsX10:       -40,
		AUBytesL:              20400,
		AUBytesR:              20600,
		EyesPresented:         2,
		Version:               FeedbackVersion,
	}
}

func BenchmarkFeedbackMarshalUnmarshal(b *testing.B) {
	fb := sampleFeedback()
	var buf [FeedbackSize]byte
	var out Feedback
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := MarshalFeedback(&fb, buf[:]); err != nil {
			b.Fatal(err)
		}
		if err := UnmarshalFeedback(buf[:], &out); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkGazeTrailerAndFovStep(b *testing.B) {
	fb := sampleFeedback()
	var buf [FeedbackSize]byte
	_ = MarshalFeedback(&fb, buf[:])
	g := GazeExtension{
		GazeU:          0.62,
		GazeV:          0.44,
		GazeConfidence: 0.95,
		FoveationK:     0.80,
		Tier:           FovTierEyeTracked,
		Flags:          GazeFlagTrackerPresent | GazeFlagValid,
	}
	_ = EncodeGazeTrailer(buf[:], g)

	fov := NewFovController(DefaultFovConfig())
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		decoded, err := DecodeGazeTrailer(buf[:])
		if err != nil {
			b.Fatal(err)
		}
		_ = fov.Step(FovInput{
			NowMs:       float64(i) * 11.11,
			HeadYawDps:  25.0,
			BitrateMbps: 15.0,
			Gaze:        decoded,
		})
	}
}

func TestControllerHotPathZeroAllocs(t *testing.T) {
	fb := sampleFeedback()
	var buf [FeedbackSize]byte
	var out Feedback
	if allocs := testing.AllocsPerRun(1000, func() {
		_ = MarshalFeedback(&fb, buf[:])
		_ = UnmarshalFeedback(buf[:], &out)
	}); allocs != 0 {
		t.Fatalf("Feedback marshal/unmarshal allocated %.1f times/op, want 0", allocs)
	}

	g := GazeExtension{GazeU: 0.55, GazeV: 0.48, GazeConfidence: 0.92, FoveationK: 0.80, Tier: FovTierEyeTracked, Flags: GazeFlagTrackerPresent | GazeFlagValid}
	_ = EncodeGazeTrailer(buf[:], g)
	fov := NewFovController(DefaultFovConfig())
	// Warm first step so initial state is populated.
	_ = fov.Step(FovInput{NowMs: 0, HeadYawDps: 10, BitrateMbps: 15, Gaze: g})

	tick := 1
	if allocs := testing.AllocsPerRun(1000, func() {
		tick++
		dg, _ := DecodeGazeTrailer(buf[:])
		_ = fov.Step(FovInput{NowMs: float64(tick) * 11.11, HeadYawDps: 10, BitrateMbps: 15, Gaze: dg})
	}); allocs != 0 {
		t.Fatalf("Gaze decode + FovController.Step allocated %.1f times/op, want 0", allocs)
	}
}
