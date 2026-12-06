package audio

import (
	"math"
	"testing"
)

func TestSpatialEngineITDILDChimeAndLoopback(t *testing.T) {
	eng := NewSpatialEngine(true)
	// Place listener close to the right-side torches so Right channel is louder than Left
	c2w := [16]float32{
		1, 0, 0, 0,
		0, 1, 0, 0,
		0, 0, 1, 0,
		3.5, 2.2, 2.8, 1,
	}
	eng.SetListenerFromC2W(c2w)
	eng.TriggerChime([3]float32{4.5, 2.2, 2.8}, 0)

	var pcm [FrameSamples10ms * 2]int16
	var sumL, sumR float64
	for block := 0; block < 5; block++ {
		eng.MixStereo10ms(&pcm)
		for i := 0; i < FrameSamples10ms; i++ {
			sumL += math.Abs(float64(pcm[i*2]))
			sumR += math.Abs(float64(pcm[i*2+1]))
		}
	}
	if sumR <= sumL {
		t.Fatalf("expected right channel louder when listener is beside right torches: sumL=%.1f sumR=%.1f", sumL, sumR)
	}

	// Verify microphone loopback mixes into output cleanly
	mic := make([]int16, FrameSamples10ms)
	for i := range mic {
		mic[i] = 12000
	}
	eng.PushMicSamples(mic)
	eng.MixStereo10ms(&pcm)
	var avg float64
	for i := 0; i < FrameSamples10ms; i++ {
		avg += float64(pcm[i*2])
	}
	avg /= FrameSamples10ms
	if avg < 2000 {
		t.Fatalf("expected positive mic loopback bias in output, got avg=%.1f", avg)
	}
}

func BenchmarkSpatialEngineMix10ms(b *testing.B) {
	eng := NewSpatialEngine(false)
	var pcm [FrameSamples10ms * 2]int16
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		eng.MixStereo10ms(&pcm)
	}
}
