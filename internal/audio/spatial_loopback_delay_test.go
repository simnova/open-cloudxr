package audio

import "testing"

// loopbackDelayQueueLen reports the queued mic sample count under lock.
func loopbackDelayQueueLen(eng *SpatialEngine) int {
	eng.mu.Lock()
	defer eng.mu.Unlock()
	return eng.micCount
}

// loopbackDelayQueuedSamples copies the queued mic samples in play order.
func loopbackDelayQueuedSamples(eng *SpatialEngine) []int16 {
	eng.mu.Lock()
	defer eng.mu.Unlock()
	out := make([]int16, eng.micCount)
	for i := range out {
		out[i] = eng.micRing[(eng.micRead+i)%micRingCap]
	}
	return out
}

func TestLoopbackDelayBurstQueueBounded(t *testing.T) {
	eng := NewSpatialEngine(true)
	var pcm [FrameSamples10ms * 2]int16

	// A 9000-sample burst (e.g. Wi-Fi delivery after a stall) must not leave
	// a multi-hundred-millisecond backlog queued.
	burst := make([]int16, 9000)
	for i := range burst {
		burst[i] = int16(i % 1000)
	}
	eng.PushMicSamples(burst)
	if got := loopbackDelayQueueLen(eng); got > 1920 {
		t.Fatalf("queue after 9000-sample burst = %d samples, want at most 1920 (40 ms)", got)
	}

	// Ten seconds of balanced 480-in/480-out must not retain the burst
	// backlog (160+ ms late before the bound was added).
	packet := make([]int16, FrameSamples10ms)
	for i := range packet {
		packet[i] = 1000
	}
	for block := 0; block < 1000; block++ {
		eng.PushMicSamples(packet)
		eng.MixStereo10ms(&pcm)
	}
	if got := loopbackDelayQueueLen(eng); got > 1920 {
		t.Fatalf("queue after burst + 10 s balanced cycles = %d samples, want at most 1920 (40 ms)", got)
	}
}

func TestLoopbackDelayBurstKeepsNewestMarker(t *testing.T) {
	eng := NewSpatialEngine(true)
	var pcm [FrameSamples10ms * 2]int16

	// Burst of silence/low samples ending with a loud marker packet.
	burst := make([]int16, 9000)
	for i := range burst {
		burst[i] = 100
	}
	for i := 9000 - FrameSamples10ms; i < len(burst); i++ {
		burst[i] = 24000
	}
	eng.PushMicSamples(burst)

	// Run balanced cycles with silent input; the marker (the newest audio)
	// must be played promptly, not after the whole burst drains.
	silence := make([]int16, FrameSamples10ms)
	markerBlock := -1
	for block := 0; block < 6 && markerBlock < 0; block++ {
		eng.PushMicSamples(silence)
		eng.MixStereo10ms(&pcm)
		var sum int64
		for i := 0; i < FrameSamples10ms; i++ {
			sum += int64(pcm[i*2])
		}
		if avg := float64(sum) / FrameSamples10ms; avg > 8000 {
			markerBlock = block
		}
	}
	if markerBlock < 0 {
		t.Fatal("marker at end of burst was not played within 6 blocks (60 ms) of balanced cycles")
	}
	// The retained backlog is at most 20 ms after a trim, so the trailing
	// 10 ms marker must arrive within the first few blocks.
	if markerBlock > 3 {
		t.Fatalf("marker played at block %d, want within 4 blocks (40 ms)", markerBlock)
	}
}

func TestLoopbackDelaySteadyPacketsPreserveSamples(t *testing.T) {
	eng := NewSpatialEngine(true)
	var pcm [FrameSamples10ms * 2]int16

	seq := int16(1)
	nextPacket := func(n int) []int16 {
		p := make([]int16, n)
		for i := range p {
			p[i] = seq
			seq++
		}
		return p
	}
	assertQueued := func(want []int16) {
		t.Helper()
		got := loopbackDelayQueuedSamples(eng)
		if len(got) != len(want) {
			t.Fatalf("queued %d samples, want %d", len(got), len(want))
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("queued sample %d = %d, want %d (samples lost or reordered)", i, got[i], want[i])
			}
		}
	}

	// Steady 480-sample (10 ms) packets: nothing dropped, queue drains fully.
	for iter := 0; iter < 20; iter++ {
		packet := nextPacket(FrameSamples10ms)
		eng.PushMicSamples(packet)
		assertQueued(packet)
		eng.MixStereo10ms(&pcm)
		if got := loopbackDelayQueueLen(eng); got != 0 {
			t.Fatalf("iter %d: queue = %d after mix, want 0", iter, got)
		}
	}

	// Steady 960-sample (20 ms) packets: nothing dropped, queue drains fully.
	for iter := 0; iter < 20; iter++ {
		packet := nextPacket(960)
		eng.PushMicSamples(packet)
		assertQueued(packet)
		eng.MixStereo10ms(&pcm)
		eng.MixStereo10ms(&pcm)
		if got := loopbackDelayQueueLen(eng); got != 0 {
			t.Fatalf("iter %d: queue = %d after mixes, want 0", iter, got)
		}
	}
}

func TestLoopbackDelayPushAndMixZeroAllocs(t *testing.T) {
	eng := NewSpatialEngine(true)
	packet := make([]int16, FrameSamples10ms)
	for i := range packet {
		packet[i] = 2000
	}
	var pcm [FrameSamples10ms * 2]int16

	if allocs := testing.AllocsPerRun(100, func() {
		eng.PushMicSamples(packet)
	}); allocs != 0 {
		t.Fatalf("PushMicSamples allocs/run = %v, want 0", allocs)
	}
	if allocs := testing.AllocsPerRun(100, func() {
		eng.MixStereo10ms(&pcm)
	}); allocs != 0 {
		t.Fatalf("MixStereo10ms allocs/run = %v, want 0", allocs)
	}
}
