// mic_resample.go -- 48 kHz -> 16 kHz decimation for the mic stream
// (GET /api/mic/stream?rate=16000) used by speech-to-text.
//
// A plain 3-sample average is a very weak low-pass filter: energy above
// the 8 kHz Nyquist limit of the 16 kHz stream (the "s"/"sh"/"f" band)
// folds back into the speech band almost undiminished. Instead this file
// applies a fixed linear-phase FIR low-pass filter at 48 kHz and keeps
// every third filtered sample. The filter runs causally sample-by-sample,
// so the emitted sample count per chunk is exactly the historical
// floor((carry+input)/3) and the output is independent of chunk sizes.
package transport

import (
	"encoding/binary"
	"math"
)

// The decimation FIR: 63 taps, Kaiser window (beta 5.65, a ~60 dB
// stop-band design), 8 kHz cutoff, DC gain normalized to 1. With an odd
// tap count the filter is symmetric (linear phase) with a group delay of
// (63-1)/2 = 31 samples at 48 kHz (~0.65 ms).
const (
	micDownsampleTaps       = 63
	micDownsampleCutoffHz   = 8000.0
	micDownsampleKaiserBeta = 5.65
)

// micDownsampleCoeffs is computed once at package init (no per-subscriber
// or per-chunk work, no new dependency).
var micDownsampleCoeffs = computeMicDownsampleCoeffs()

func computeMicDownsampleCoeffs() [micDownsampleTaps]float64 {
	var coeffs [micDownsampleTaps]float64
	center := float64(micDownsampleTaps-1) / 2
	rate := float64(micStreamRate48k)
	i0Beta := micBesselI0(micDownsampleKaiserBeta)
	var sum float64
	for n := range coeffs {
		offset := float64(n) - center
		var ideal float64
		if offset == 0 {
			ideal = 2 * micDownsampleCutoffHz / rate
		} else {
			// Windowed-sinc ideal low-pass:
			// sin(2*pi*fc/fs*offset) / (pi*offset).
			ideal = math.Sin(2*math.Pi*micDownsampleCutoffHz/rate*offset) / (math.Pi * offset)
		}
		scaled := offset / center // -1..1 across the taps
		windowArg := 1 - scaled*scaled
		if windowArg < 0 {
			windowArg = 0
		}
		window := micBesselI0(micDownsampleKaiserBeta*math.Sqrt(windowArg)) / i0Beta
		coeffs[n] = ideal * window
		sum += coeffs[n]
	}
	for i := range coeffs {
		coeffs[i] /= sum // DC gain exactly 1
	}
	return coeffs
}

// micBesselI0 evaluates the modified Bessel function I0(x) by its
// power series sum_k ((x/2)^(2k)) / (k!^2), via the term recurrence.
func micBesselI0(x float64) float64 {
	quarter := (x / 2) * (x / 2)
	sum := 1.0
	term := 1.0
	for k := 1; k <= 100; k++ {
		term *= quarter / float64(k*k)
		sum += term
		if term <= sum*1e-16 {
			break
		}
	}
	return sum
}

// micDecimator is the per-subscriber 48 kHz -> 16 kHz state. It is
// guarded exclusively by micStreamHub.mu (via the subscriber that owns
// it): HTTP handlers only ever read the encoded channel, never this.
type micDecimator struct {
	// hist is a ring buffer of the most recent input samples (zero
	// before the first ones arrive, and after a mute clears it).
	// pos is the next write index.
	hist [micDownsampleTaps]int16
	pos  int
	// carry counts the input samples consumed since the last emitted
	// 16 kHz sample (0..2), so a chunk of n samples emits exactly
	// floor((carry+n)/3) samples, as before.
	carry int
}

// clampRoundedInt16 rounds to nearest and clamps into the int16 range, so
// full-scale input can never wrap around.
func clampRoundedInt16(v float64) int16 {
	rounded := math.Round(v)
	if rounded > 32767 {
		return 32767
	}
	if rounded < -32768 {
		return -32768
	}
	return int16(rounded)
}

// push consumes one 48 kHz sample into the filter history and reports
// whether a decimated (every-third) output sample is due, with its
// filtered value. The convolution uses the newest sample first; the
// coefficients are symmetric, so orientation does not affect the result.
func (d *micDecimator) push(sample int16) (int16, bool) {
	d.hist[d.pos] = sample
	d.pos++
	if d.pos == micDownsampleTaps {
		d.pos = 0
	}
	d.carry++
	if d.carry < 3 {
		return 0, false
	}
	d.carry = 0
	var acc float64
	idx := d.pos - 1
	if idx < 0 {
		idx = micDownsampleTaps - 1
	}
	for k := 0; k < micDownsampleTaps; k++ {
		acc += micDownsampleCoeffs[k] * float64(d.hist[idx])
		idx--
		if idx < 0 {
			idx = micDownsampleTaps - 1
		}
	}
	return clampRoundedInt16(acc), true
}

// downsample encodes one 48 kHz frame to 16 kHz PCM16LE. Sample-by-sample
// processing makes the output identical for any chunking of the same
// audio, and the state (history + carry) advances even when the caller
// drops the chunk for a slow consumer, keeping the 48k->16k timeline
// aligned regardless of drops.
//
// Muted frames emit pure silence of the matching sample count and clear
// the filter history, so no pre-mute sample can contribute to a muted
// chunk or to any chunk after the mute.
func (d *micDecimator) downsample(pcm48k []int16, muted bool) []byte {
	if muted {
		total := d.carry + len(pcm48k)
		d.carry = total % 3
		d.hist = [micDownsampleTaps]int16{}
		d.pos = 0
		outN := total / 3
		if outN == 0 {
			return nil
		}
		return make([]byte, outN*2) // all-zero silence
	}

	total := d.carry + len(pcm48k)
	outN := total / 3
	if outN == 0 {
		// Whole frame is carry (< 3 samples since the last output).
		for _, s := range pcm48k {
			_, _ = d.push(s)
		}
		return nil
	}

	out := make([]byte, outN*2)
	outIdx := 0
	for _, s := range pcm48k {
		if v, ok := d.push(s); ok {
			binary.LittleEndian.PutUint16(out[outIdx*2:], uint16(v))
			outIdx++
		}
	}
	return out
}
