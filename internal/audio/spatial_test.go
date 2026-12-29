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

func TestSpatialEngineLoopbackDisabledPushDoesNotAffectMix(t *testing.T) {
	c2w := [16]float32{
		1, 0, 0, 0,
		0, 1, 0, 0,
		0, 0, 1, 0,
		1.0, 1.6, -2.0, 1,
	}

	baseline := NewSpatialEngine(false)
	baseline.SetListenerFromC2W(c2w)

	pushed := NewSpatialEngine(false)
	pushed.SetListenerFromC2W(c2w)

	// Push loud mic samples into the loopback-disabled engine. This must be a no-op.
	mic := make([]int16, FrameSamples10ms*4)
	for i := range mic {
		mic[i] = 20000
	}
	pushed.PushMicSamples(mic)

	pushed.mu.Lock()
	micCount := pushed.micCount
	pushed.mu.Unlock()
	if micCount != 0 {
		t.Fatalf("expected no buffered mic samples when loopback is disabled, got micCount=%d", micCount)
	}

	var want, got [FrameSamples10ms * 2]int16
	for block := 0; block < 8; block++ {
		// Interleave pushes to prove repeated pushes also have no effect.
		pushed.PushMicSamples(mic)
		baseline.MixStereo10ms(&want)
		pushed.MixStereo10ms(&got)
		if got != want {
			for i := range want {
				if got[i] != want[i] {
					t.Fatalf("block %d sample %d: mix changed after PushMicSamples with loopback disabled: got=%d want=%d", block, i, got[i], want[i])
				}
			}
		}
	}

	pushed.mu.Lock()
	micCountAfter := pushed.micCount
	pushed.mu.Unlock()
	if micCountAfter != 0 {
		t.Fatalf("expected micCount to remain 0 after mixes with loopback disabled, got %d", micCountAfter)
	}
}

func TestSpatialEngineTriggerChimeReusesSlotWhenFull(t *testing.T) {
	eng := NewSpatialEngine(false)

	positions := [5][3]float32{
		{-1, 1.0, -1},
		{1, 1.2, -2},
		{-2, 1.4, -3},
		{2, 1.6, -4},
		{3, 1.8, -5}, // 5th trigger: should reuse slot 0
	}
	kinds := [5]int{0, 1, 0, 1, 1}

	for i := 0; i < 5; i++ {
		eng.TriggerChime(positions[i], kinds[i])
	}

	eng.mu.Lock()
	defer eng.mu.Unlock()

	for i := range eng.chimes {
		if !eng.chimes[i].Active {
			t.Fatalf("expected chime slot %d to remain active after 5th trigger reused a slot", i)
		}
		if eng.chimes[i].Sample != 0 {
			t.Fatalf("expected chime slot %d sample counter to be reset on (re)trigger, got %d", i, eng.chimes[i].Sample)
		}
		if eng.chimes[i].Length != SampleRate*3/10 {
			t.Fatalf("expected chime slot %d length %d, got %d", i, SampleRate*3/10, eng.chimes[i].Length)
		}
	}

	// Slot 0 was the first inactive slot when full, so the 5th trigger must have reused it.
	if eng.chimes[0].Pos != positions[4] {
		t.Fatalf("expected slot 0 to be reused with 5th trigger position %+v, got %+v", positions[4], eng.chimes[0].Pos)
	}
	if eng.chimes[0].BaseHz != 587.33 {
		t.Fatalf("expected slot 0 to be reused with 5th trigger baseHz 587.33 (kind=1), got %v", eng.chimes[0].BaseHz)
	}
	// Other slots should remain the originally triggered voices.
	if eng.chimes[1].Pos != positions[1] || eng.chimes[1].BaseHz != 587.33 {
		t.Fatalf("expected slot 1 to remain original trigger, got pos=%+v baseHz=%v", eng.chimes[1].Pos, eng.chimes[1].BaseHz)
	}
	if eng.chimes[2].Pos != positions[2] || eng.chimes[2].BaseHz != 880.0 {
		t.Fatalf("expected slot 2 to remain original trigger, got pos=%+v baseHz=%v", eng.chimes[2].Pos, eng.chimes[2].BaseHz)
	}
	if eng.chimes[3].Pos != positions[3] || eng.chimes[3].BaseHz != 587.33 {
		t.Fatalf("expected slot 3 to remain original trigger, got pos=%+v baseHz=%v", eng.chimes[3].Pos, eng.chimes[3].BaseHz)
	}
}

func TestSpatialEngineMixStereo10msDeterministicNonSilent(t *testing.T) {
	c2w := [16]float32{
		1, 0, 0, 0,
		0, 1, 0, 0,
		0, 0, 1, 0,
		0, 1.6, 0, 1,
	}

	makePCM := func() [FrameSamples10ms * 2]int16 {
		eng := NewSpatialEngine(false)
		eng.SetListenerFromC2W(c2w)
		eng.TriggerChime([3]float32{1.5, 1.6, -2.0}, 0)
		var pcm [FrameSamples10ms * 2]int16
		eng.MixStereo10ms(&pcm)
		return pcm
	}

	a := makePCM()
	b := makePCM()
	if a != b {
		for i := range a {
			if a[i] != b[i] {
				t.Fatalf("expected deterministic output at sample %d: first=%d second=%d", i, a[i], b[i])
			}
		}
	}

	var nonZero, sumL, sumR int
	for i := 0; i < FrameSamples10ms; i++ {
		l := int(a[i*2])
		r := int(a[i*2+1])
		if l != 0 || r != 0 {
			nonZero++
		}
		if l < 0 {
			sumL -= l
		} else {
			sumL += l
		}
		if r < 0 {
			sumR -= r
		} else {
			sumR += r
		}
	}
	if nonZero == 0 {
		t.Fatal("expected non-silent stereo output, got all zeros")
	}
	if sumL == 0 || sumR == 0 {
		t.Fatalf("expected both channels to have non-zero energy, got sumL=%d sumR=%d", sumL, sumR)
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
