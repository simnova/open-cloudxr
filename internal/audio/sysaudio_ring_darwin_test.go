//go:build darwin

package audio

import (
	"fmt"
	"math"
	"testing"
)

const (
	ringTestMinCap = 1920 // OCXR_RING_MIN_CAP: 40 ms
	ringTestFade   = 96   // OCXR_RING_FADE
)

// ringRig numbers every produced frame so tests can tell exactly which frames
// a read returned. It never opens a real CoreAudio tap.
type ringRig struct {
	sysAudioRing
	next uint32 // number of the next frame to produce
	pcm  [FrameSamples10ms * 2]int16
}

func newRingRig(t *testing.T, start uint32) *ringRig {
	t.Helper()
	g := &ringRig{sysAudioRing: newSysAudioRing(start)}
	t.Cleanup(g.free)
	return g
}

func (g *ringRig) produce(frames int) {
	lr := make([]int16, 0, frames*2)
	for range frames {
		lr = append(lr, int16(g.next), int16(g.next>>16))
		g.next++
	}
	g.pushBurst(lr)
}

func (g *ringRig) frame(i int) uint32 {
	return uint32(uint16(g.pcm[i*2])) | uint32(uint16(g.pcm[i*2+1]))<<16
}

// checkRun fails unless frames [from, 480) of the last read count up from want.
func (g *ringRig) checkRun(t *testing.T, from int, want uint32) {
	t.Helper()
	for i := from; i < FrameSamples10ms; i++ {
		if got := g.frame(i); got != want+uint32(i-from) {
			t.Fatalf("frame %d = %d, want %d", i, got, want+uint32(i-from))
		}
	}
}

func ringTarget(burst int) int { return burst + FrameSamples10ms + 96 }

func ringCap(burst int) int { return max(ringTestMinCap, ringTarget(burst)+burst+240) }

func TestSysAudioRingStartupBacklogSettlesToNewest(t *testing.T) {
	for _, burst := range []int{480, 512, 1024} {
		t.Run(fmt.Sprint(burst), func(t *testing.T) {
			g := newRingRig(t, 0)
			for g.next < 3*48000 {
				g.produce(burst)
			}
			if !g.read10ms(&g.pcm) {
				t.Fatal("underrun on a full ring")
			}
			if got, want := g.backlog(), ringTarget(burst)-FrameSamples10ms; got != want {
				t.Fatalf("backlog after first read = %d, want %d", got, want)
			}
			// Everything after the fade is the newest audio, at the live edge.
			g.checkRun(t, ringTestFade, g.next-uint32(ringTarget(burst))+ringTestFade)
			if g.trims() != 1 {
				t.Fatalf("trims = %d, want 1", g.trims())
			}
		})
	}
}

func TestSysAudioRingStallLeavesNoLastingDelay(t *testing.T) {
	const burst = 480
	g := newRingRig(t, 0)
	g.produce(burst)
	g.produce(burst)
	tick := func() {
		g.produce(burst)
		if !g.read10ms(&g.pcm) {
			t.Fatal("underrun")
		}
	}
	for range 100 {
		tick()
	}
	for range 10 { // 100 ms with no reads
		g.produce(burst)
	}
	tick()
	for range 500 {
		tick()
		if b := g.backlog(); b > ringTarget(burst) {
			t.Fatalf("backlog %d frames after the stall, want <= %d", b, ringTarget(burst))
		}
	}
	if g.trims() != 1 {
		t.Fatalf("trims = %d, want 1", g.trims())
	}
}

// Runs 480-frame reads against each callback size at every relative phase,
// starting from a trim, which leaves the least headroom on both sides.
func TestSysAudioRingSteadyAndBurstyAreLossless(t *testing.T) {
	for _, pattern := range [][]int{{480}, {512}, {1024}, {512, 1024}, {558}, {2048}, {4096}, {4459}, {12288}} {
		t.Run(fmt.Sprint(pattern), func(t *testing.T) {
			t.Parallel()
			biggest := 0
			for _, b := range pattern {
				biggest = max(biggest, b)
			}
			for phase := 0; phase <= pattern[0]; phase += max(16, biggest/64) {
				g := newRingRig(t, 0)
				for g.next < 48000 {
					g.produce(biggest)
				}
				if !g.read10ms(&g.pcm) {
					t.Fatal("underrun on a full ring")
				}
				want := g.frame(FrameSamples10ms-1) + 1
				due, k := phase, 0 // time of the next callback, in frames
				for now := FrameSamples10ms; now < 2*48000; now += FrameSamples10ms {
					for due <= now {
						g.produce(pattern[k%len(pattern)])
						k++
						due += pattern[k%len(pattern)]
					}
					if b := g.backlog(); b > ringCap(biggest) {
						t.Fatalf("phase %d: backlog %d above cap", phase, b)
					}
					if !g.read10ms(&g.pcm) {
						t.Fatalf("phase %d: underrun at %d", phase, now)
					}
					g.checkRun(t, 0, want)
					want += FrameSamples10ms
				}
				if g.trims() != 1 {
					t.Fatalf("phase %d: trims = %d, want only the initial one", phase, g.trims())
				}
			}
		})
	}
}

func TestSysAudioRingIndexWraparound(t *testing.T) {
	t.Run("steady", func(t *testing.T) {
		g := newRingRig(t, math.MaxUint32-1000)
		g.produce(480)
		for i := range uint32(20) {
			g.produce(480)
			if !g.read10ms(&g.pcm) {
				t.Fatal("underrun")
			}
			g.checkRun(t, 0, i*480)
		}
		if g.trims() != 0 {
			t.Fatalf("trims = %d, want 0", g.trims())
		}
	})
	t.Run("trim", func(t *testing.T) {
		// The write index has wrapped to 300 and the trim point has not.
		g := newRingRig(t, math.MaxUint32-4499)
		for range 10 {
			g.produce(480)
		}
		if !g.read10ms(&g.pcm) {
			t.Fatal("underrun")
		}
		g.checkRun(t, ringTestFade, g.next-uint32(ringTarget(480))+ringTestFade)
		if g.trims() != 1 {
			t.Fatalf("trims = %d, want 1", g.trims())
		}
	})
}

func TestSysAudioRingUnderrunZeroPads(t *testing.T) {
	g := newRingRig(t, 0)
	g.next = 1
	g.produce(100)
	for i := range g.pcm {
		g.pcm[i] = -1
	}
	if g.read10ms(&g.pcm) {
		t.Fatal("partial read reported as full")
	}
	for i := range FrameSamples10ms {
		want := uint32(0)
		if i < 100 {
			want = uint32(i + 1)
		}
		if got := g.frame(i); got != want {
			t.Fatalf("frame %d = %d, want %d", i, got, want)
		}
	}
	if g.read10ms(&g.pcm) || g.backlog() != 0 {
		t.Fatal("empty read reported as full")
	}
}

func TestSysAudioRingTrimDoesNotClick(t *testing.T) {
	g := newRingRig(t, 0)
	level := func(v int16, frames int) {
		lr := make([]int16, frames*2)
		for i := range lr {
			lr[i] = v
		}
		g.pushBurst(lr)
	}
	level(-20000, 480)
	g.read10ms(&g.pcm)
	for range 20 {
		level(20000, 480)
	}
	g.read10ms(&g.pcm)
	if g.trims() != 1 {
		t.Fatalf("trims = %d, want 1", g.trims())
	}
	prev := int32(-20000)
	for i := range FrameSamples10ms {
		v := int32(g.pcm[i*2])
		if step := v - prev; step < 0 || step > 40000/ringTestFade+1 {
			t.Fatalf("step of %d at frame %d", step, i)
		}
		prev = v
	}
	if prev != 20000 {
		t.Fatalf("settled at %d, want 20000", prev)
	}
}
