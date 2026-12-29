// Package audio provides a zero-dependency, zero-allocation 48 kHz binaural
// spatial audio engine for opencloudxr's native 3D scenes, plus an optional
// Quest 3 microphone loopback monitor buffer.
package audio

import (
	"math"
	"sync"
)

const (
	// SampleRate is the native WebXR/Opus audio sample rate (48 kHz).
	SampleRate = 48000
	// FrameSamples10ms is 10 ms per channel at 48 kHz (480 stereo frames = 960 u-law bytes).
	FrameSamples10ms = 480

	maxITDDelay = 64
	reverbLenL  = 1187 // prime lengths (~24.7 ms / 26.3 ms) for smooth stone courtyard tail
	reverbLenR  = 1261
	micRingCap  = 8192

	// Loopback backlog bounds at 48 kHz: a burst or stall must not leave the
	// monitor tens of milliseconds late, since balanced push/mix rates would
	// otherwise never drain it. Past the high-water mark the oldest samples
	// are dropped down to the target, keeping the newest audio.
	micLoopbackHighWaterSamples = 1920 // 40 ms
	micLoopbackTargetSamples    = 960  // 20 ms
)

// TorchEmitter is one 3D spatialized fire/torch voice in world space.
type TorchEmitter struct {
	Pos       [3]float32
	Gain      float32
	lfoPhase  float32
	lfoStep   float32
	rng       uint32
	brown     float32
	crackle   float32
	delayHist [maxITDDelay]float32
	delayIdx  int
}

// ChimeVoice is a spatialized harmonic interaction chime (teleport / trigger / grab).
type ChimeVoice struct {
	Active bool
	Pos    [3]float32
	Sample int
	Length int
	BaseHz float32
	Gain   float32
}

// SpatialEngine renders 48 kHz stereo binaural audio with ITD/ILD spatialization,
// denormal-flushed courtyard comb reverb, interaction chimes, and optional
// microphone loopback monitoring with zero heap allocations on the render path.
type SpatialEngine struct {
	mu sync.Mutex

	listenerPos   [3]float32
	listenerRight [3]float32
	listenerFwd   [3]float32

	torches [6]TorchEmitter
	chimes  [4]ChimeVoice

	reverbL  [reverbLenL]float32
	reverbR  [reverbLenR]float32
	revIdxL  int
	revIdxR  int
	ambPhase float32

	// Optional Quest 3 mic loopback ring buffer (enabled via --audio-loopback)
	loopbackOn bool
	micRing    [micRingCap]int16
	micRead    int
	micWrite   int
	micCount   int
}

// NewSpatialEngine initializes the 6 Sponza courtyard colonnade torches and
// standing listener orientation.
func NewSpatialEngine(loopback bool) *SpatialEngine {
	e := &SpatialEngine{
		listenerPos:   [3]float32{0, 1.6, 0},
		listenerRight: [3]float32{1, 0, 0},
		listenerFwd:   [3]float32{0, 0, -1},
		loopbackOn:    loopback,
	}
	coords := [6][3]float32{
		{-3.4, 2.2, -1.5},
		{3.4, 2.2, -1.5},
		{-3.4, 2.2, -6.5},
		{3.4, 2.2, -6.5},
		{-3.4, 2.2, 3.5},
		{3.4, 2.2, 3.5},
	}
	lfoHz := [6]float32{7.3, 8.9, 10.1, 11.4, 8.1, 12.2}
	for i := range e.torches {
		e.torches[i] = TorchEmitter{
			Pos:      coords[i],
			Gain:     0.22,
			lfoPhase: float32(i) * 1.1,
			lfoStep:  2 * math.Pi * lfoHz[i] / SampleRate,
			rng:      uint32(0x13579BDF + i*0x01010101),
		}
	}
	return e
}

// SetListenerFromC2W extracts the listener's world position, right vector, and
// forward vector from a column-major 4x4 camera-to-world matrix.
func (e *SpatialEngine) SetListenerFromC2W(c2w [16]float32) {
	e.mu.Lock()
	e.listenerRight = [3]float32{c2w[0], c2w[1], c2w[2]}
	e.listenerFwd = [3]float32{-c2w[8], -c2w[9], -c2w[10]}
	e.listenerPos = [3]float32{c2w[12], c2w[13], c2w[14]}
	e.mu.Unlock()
}

// TriggerChime fires a short spatialized harmonic bell at worldPos.
// kind=0: teleport chime (880 Hz), kind=1: trigger/grab chime (587 Hz).
func (e *SpatialEngine) TriggerChime(worldPos [3]float32, kind int) {
	baseHz := float32(880.0)
	if kind == 1 {
		baseHz = 587.33
	}
	e.mu.Lock()
	slot := 0
	for i := range e.chimes {
		if !e.chimes[i].Active {
			slot = i
			break
		}
	}
	e.chimes[slot] = ChimeVoice{
		Active: true,
		Pos:    worldPos,
		Sample: 0,
		Length: SampleRate * 3 / 10, // 300 ms
		BaseHz: baseHz,
		Gain:   0.35,
	}
	e.mu.Unlock()
}

// PushMicSamples appends decoded mono 48 kHz Quest 3 microphone samples into the
// loopback monitor ring when loopback monitoring is enabled.
func (e *SpatialEngine) PushMicSamples(mono []int16) {
	e.mu.Lock()
	if !e.loopbackOn {
		e.mu.Unlock()
		return
	}
	for _, s := range mono {
		if e.micCount >= micRingCap {
			e.micRead = (e.micRead + 1) % micRingCap
			e.micCount--
		}
		e.micRing[e.micWrite] = s
		e.micWrite = (e.micWrite + 1) % micRingCap
		e.micCount++
	}
	e.trimMicLoopbackBacklogLocked()
	e.mu.Unlock()
}

// trimMicLoopbackBacklogLocked drops the oldest queued mic samples down to
// micLoopbackTargetSamples when the backlog exceeds the high-water mark, so
// mic monitoring latency stays bounded after a burst. The newest samples are
// kept. The caller must hold e.mu.
func (e *SpatialEngine) trimMicLoopbackBacklogLocked() {
	if e.micCount <= micLoopbackHighWaterSamples {
		return
	}
	drop := e.micCount - micLoopbackTargetSamples
	e.micRead = (e.micRead + drop) % micRingCap
	e.micCount = micLoopbackTargetSamples
}

// MixStereo10ms renders exactly 480 interleaved stereo PCM16 frames (960 int16s)
// into dst with zero heap allocations.
func (e *SpatialEngine) MixStereo10ms(dst *[FrameSamples10ms * 2]int16) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.trimMicLoopbackBacklogLocked()

	lPos := e.listenerPos
	lRight := e.listenerRight

	// Precompute per-torch spatialization parameters once per 10 ms block.
	var gainL, gainR [6]float32
	var delayL, delayR [6]float32
	for i := range e.torches {
		dx := e.torches[i].Pos[0] - lPos[0]
		dy := e.torches[i].Pos[1] - lPos[1]
		dz := e.torches[i].Pos[2] - lPos[2]
		distSq := dx*dx + dy*dy + dz*dz
		dist := float32(math.Sqrt(float64(distSq)))
		if dist < 0.25 {
			dist = 0.25
		}
		atten := e.torches[i].Gain / (1.0 + 0.20*distSq)
		az := (dx*lRight[0] + dy*lRight[1] + dz*lRight[2]) / dist
		if az < -1 {
			az = -1
		} else if az > 1 {
			az = 1
		}
		// ILD: stronger on near ear, gentle head-shadow attenuation on far ear
		gainL[i] = atten * (1.0 - 0.38*az)
		gainR[i] = atten * (1.0 + 0.38*az)
		// ITD: up to 0.65 ms (~31.2 samples at 48 kHz) delay on far ear
		itd := float32(31.2) * az
		if itd >= 0 {
			delayL[i] = itd
			delayR[i] = 0
		} else {
			delayL[i] = 0
			delayR[i] = -itd
		}
	}

	const twoPiOverSR = float32(2.0 * math.Pi / SampleRate)
	for s := 0; s < FrameSamples10ms; s++ {
		var dryL, dryR float32

		// Subtle warm courtyard air/stone drone (-38 dB)
		e.ambPhase += twoPiOverSR * 68.0
		if e.ambPhase > 2*math.Pi {
			e.ambPhase -= 2 * math.Pi
		}
		air := float32(math.Sin(float64(e.ambPhase))) * 0.012
		dryL += air
		dryR += air * 0.96

		// 6 spatialized flickering torches with ITD fractional delay lines
		for i := range e.torches {
			t := &e.torches[i]
			// xorshift32 white noise in [-1, 1]
			x := t.rng
			x ^= x << 13
			x ^= x >> 17
			x ^= x << 5
			t.rng = x
			white := (float32(int32(x)) * (1.0 / 2147483648.0))

			// Brown flame roar + occasional bright crackle impulse
			t.brown = t.brown*0.97 + white*0.03
			if (x & 0x3FF) == 0 {
				t.crackle += white * 0.45
			}
			t.crackle *= 0.92
			if t.crackle > -1e-18 && t.crackle < 1e-18 {
				t.crackle = 0
			}

			t.lfoPhase += t.lfoStep
			if t.lfoPhase > 2*math.Pi {
				t.lfoPhase -= 2 * math.Pi
			}
			flicker := 0.78 + 0.22*float32(math.Sin(float64(t.lfoPhase)))
			voice := (t.brown*2.4 + t.crackle*0.55) * flicker

			idx := t.delayIdx
			t.delayHist[idx] = voice
			t.delayIdx = (idx + 1) & (maxITDDelay - 1)

			dryL += readFracDelay(&t.delayHist, idx, delayL[i]) * gainL[i]
			dryR += readFracDelay(&t.delayHist, idx, delayR[i]) * gainR[i]
		}

		// Spatialized harmonic chimes (teleport / trigger / grab)
		for i := range e.chimes {
			c := &e.chimes[i]
			if !c.Active {
				continue
			}
			tf := float32(c.Sample) / SampleRate
			env1 := float32(math.Exp(float64(-tf * 12.0)))
			env2 := float32(math.Exp(float64(-tf * 18.0)))
			sig := float32(math.Sin(float64(2*math.Pi*c.BaseHz*tf)))*env1 +
				0.55*float32(math.Sin(float64(2*math.Pi*c.BaseHz*1.5*tf)))*env2 +
				0.28*float32(math.Sin(float64(2*math.Pi*c.BaseHz*2.0*tf)))*env2
			sig *= c.Gain

			dx := c.Pos[0] - lPos[0]
			dy := c.Pos[1] - lPos[1]
			dz := c.Pos[2] - lPos[2]
			dist := float32(math.Sqrt(float64(dx*dx + dy*dy + dz*dz)))
			if dist < 0.5 {
				dist = 0.5
			}
			az := (dx*lRight[0] + dy*lRight[1] + dz*lRight[2]) / dist
			if az < -1 {
				az = -1
			} else if az > 1 {
				az = 1
			}
			atten := 1.0 / (1.0 + 0.08*dist*dist)
			dryL += sig * atten * (1.0 - 0.35*az)
			dryR += sig * atten * (1.0 + 0.35*az)

			c.Sample++
			if c.Sample >= c.Length {
				c.Active = false
			}
		}

		// Optional Quest 3 microphone loopback monitor (subtle stereo mix)
		if e.loopbackOn && e.micCount > 0 {
			m := float32(e.micRing[e.micRead]) * (1.0 / 32768.0) * 0.75
			e.micRead = (e.micRead + 1) % micRingCap
			e.micCount--
			dryL += m
			dryR += m
		}

		// Warm stone courtyard stereo comb reverb with denormal flushing
		rl := e.reverbL[e.revIdxL]
		rr := e.reverbR[e.revIdxR]
		mono := 0.5 * (dryL + dryR)
		nextL := mono + rl*0.36
		nextR := mono + rr*0.36
		if nextL > -1e-18 && nextL < 1e-18 {
			nextL = 0
		}
		if nextR > -1e-18 && nextR < 1e-18 {
			nextR = 0
		}
		e.reverbL[e.revIdxL] = nextL
		e.reverbR[e.revIdxR] = nextR
		e.revIdxL++
		if e.revIdxL >= reverbLenL {
			e.revIdxL = 0
		}
		e.revIdxR++
		if e.revIdxR >= reverbLenR {
			e.revIdxR = 0
		}

		outL := softClip(dryL*0.84 + rl*0.16)
		outR := softClip(dryR*0.84 + rr*0.16)
		dst[s*2] = int16(outL * 32767.0)
		dst[s*2+1] = int16(outR * 32767.0)
	}
}

func readFracDelay(buf *[maxITDDelay]float32, writeIdx int, delay float32) float32 {
	i0 := int(delay)
	frac := delay - float32(i0)
	p0 := (writeIdx - i0) & (maxITDDelay - 1)
	p1 := (p0 - 1) & (maxITDDelay - 1)
	return buf[p0]*(1.0-frac) + buf[p1]*frac
}

func softClip(x float32) float32 {
	if x > 0.95 {
		return 0.95 + 0.05*float32(math.Tanh(float64((x-0.95)*4.0)))
	}
	if x < -0.95 {
		return -0.95 + 0.05*float32(math.Tanh(float64((x+0.95)*4.0)))
	}
	return x
}
