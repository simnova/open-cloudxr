// mic_resample_test.go -- 48k->16k FIR decimation for the mic stream:
// pass/stop-band tone levels, chunk-size invariance, full-scale
// clamping, mute history clearing, and slow-consumer history advance.
package transport

import (
	"bytes"
	"encoding/binary"
	"math"
	"testing"
)

func micResampleDecode(t *testing.T, b []byte) []int16 {
	t.Helper()
	if len(b)%2 != 0 {
		t.Fatalf("PCM16LE chunk has odd byte length %d", len(b))
	}
	out := make([]int16, len(b)/2)
	for i := range out {
		out[i] = int16(binary.LittleEndian.Uint16(b[i*2:]))
	}
	return out
}

func micResampleRMS(samples []int16) float64 {
	var sum float64
	for _, s := range samples {
		sum += float64(s) * float64(s)
	}
	return math.Sqrt(sum / float64(len(samples)))
}

func micResampleTone(freqHz, amp float64, n int) []int16 {
	out := make([]int16, n)
	for i := range out {
		out[i] = int16(math.Round(amp * math.Sin(2*math.Pi*freqHz*float64(i)/float64(micStreamRate48k))))
	}
	return out
}

// micResampleFeedChunks runs the whole input through a fresh decimator
// in chunks of the given size (one chunk when size >= len(input)) and
// returns the concatenated output.
func micResampleFeedChunks(input []int16, chunkSize int) []byte {
	if chunkSize <= 0 || chunkSize > len(input) {
		chunkSize = len(input)
	}
	var d micDecimator
	var out []byte
	for start := 0; start < len(input); start += chunkSize {
		end := start + chunkSize
		if end > len(input) {
			end = len(input)
		}
		out = append(out, d.downsample(input[start:end], false)...)
	}
	return out
}

func TestMicDownsampleCoefficients(t *testing.T) {
	var sum float64
	for i, c := range micDownsampleCoeffs {
		sum += c
		mirror := micDownsampleCoeffs[micDownsampleTaps-1-i]
		if math.Abs(c-mirror) > 1e-12 {
			t.Fatalf("coeffs not symmetric (linear phase): [%d]=%v vs [%d]=%v", i, c, micDownsampleTaps-1-i, mirror)
		}
	}
	if math.Abs(sum-1) > 1e-9 {
		t.Fatalf("DC gain = %v, want 1", sum)
	}
}

// After the filter settles, pass-band tones keep their level (within
// 1 dB) and stop-band tones -- which would alias into the speech band --
// are at least 40 dB down.
func TestMicDownsampleTonePassbandStopband(t *testing.T) {
	const (
		amp    = 12000.0
		n      = 48000 // 1 s at 48 kHz
		settle = 1000  // discard this many 16 kHz outputs (3000 inputs >> 63 taps)
	)
	for _, tc := range []struct {
		freq     float64
		passband bool
	}{
		{1000, true},
		{3000, true},
		{6000, true},
		{10000, false},
		{12000, false},
		{15000, false},
	} {
		input := micResampleTone(tc.freq, amp, n)
		var d micDecimator
		out := micResampleDecode(t, d.downsample(input, false))
		if len(out) <= settle {
			t.Fatalf("%d Hz: only %d outputs, want > %d", int(tc.freq), len(out), settle)
		}
		ratioDB := 20 * math.Log10(micResampleRMS(out[settle:])/micResampleRMS(input))
		if tc.passband {
			if math.Abs(ratioDB) > 1.0 {
				t.Errorf("%d Hz passband = %.2f dB, want within 1 dB", int(tc.freq), ratioDB)
			}
		} else if ratioDB > -40.0 {
			t.Errorf("%d Hz stopband = %.2f dB, want at least 40 dB down", int(tc.freq), ratioDB)
		}
	}
}

// The same audio fed as one long buffer or in 1/2/7/240/480-sample
// chunks must produce identical output, with the historical
// floor(total/3) sample count.
func TestMicDownsampleChunkInvariance(t *testing.T) {
	// Deterministic varied signal (two tones + amplitude wobble), length
	// not divisible by 3 so carry counts are exercised too.
	const n = 4099
	input := make([]int16, n)
	for i := range input {
		v := 8000*math.Sin(2*math.Pi*440*float64(i)/48000) +
			5000*math.Sin(2*math.Pi*2900*float64(i)/48000+0.7) +
			1500*math.Sin(2*math.Pi*37*float64(i)/48000)
		input[i] = int16(math.Round(v))
	}
	want := micResampleFeedChunks(input, n) // one long buffer
	if got, wantSamples := len(want)/2, n/3; got != wantSamples {
		t.Fatalf("long buffer emitted %d samples, want %d", got, wantSamples)
	}
	for _, chunk := range []int{1, 2, 7, 240, 480} {
		got := micResampleFeedChunks(input, chunk)
		if !bytes.Equal(got, want) {
			t.Fatalf("chunk size %d output differs from long buffer (%d vs %d bytes)", chunk, len(got), len(want))
		}
	}
}

// Full-scale input settles at full scale (never wraps), including an
// adversarial window aligned with the coefficient signs whose unclamped
// sum would exceed the int16 range.
func TestMicDownsampleFullScaleNoWrap(t *testing.T) {
	for _, level := range []int16{32767, -32768} {
		input := make([]int16, 4800)
		for i := range input {
			input[i] = level
		}
		out := micResampleDecode(t, micResampleFeedChunks(input, len(input)))
		for i, s := range out[len(out)-10:] {
			if s != level {
				t.Fatalf("constant %d settled sample[%d] = %d, want %d", level, len(out)-10+i, s, level)
			}
		}
	}

	// One 63-sample window whose signs align with the coefficients
	// (newest-first) maximizes the accumulator magnitude.
	input := make([]int16, micDownsampleTaps)
	for pos := range input {
		k := micDownsampleTaps - 1 - pos // coefficient index for this sample at the final output
		if micDownsampleCoeffs[k] >= 0 {
			input[pos] = 32767
		} else {
			input[pos] = -32768
		}
	}
	out := micResampleDecode(t, micResampleFeedChunks(input, len(input)))
	if last := out[len(out)-1]; last != 32767 {
		t.Fatalf("sign-aligned full-scale output = %d, want clamped 32767 (no wrap)", last)
	}
	if got := clampRoundedInt16(1e9); got != 32767 {
		t.Fatalf("clamp(1e9) = %d, want 32767", got)
	}
	if got := clampRoundedInt16(-1e9); got != -32768 {
		t.Fatalf("clamp(-1e9) = %d, want -32768", got)
	}
}

// A muted chunk is all zeros and clears the filter history: audio fed
// after the mute produces exactly what a fresh decimator (same phase)
// would produce from the post-mute audio alone.
func TestMicDownsampleMuteClearsHistory(t *testing.T) {
	var d micDecimator
	loud := make([]int16, 480)
	for i := range loud {
		loud[i] = 9000
	}
	_ = d.downsample(loud, false) // settle at 9000

	// Muted: values are ignored garbage; output is pure silence and the
	// count follows floor((carry+input)/3) (480 is a multiple of 3).
	garbage := make([]int16, 480)
	for i := range garbage {
		garbage[i] = 20000
	}
	for i, s := range micResampleDecode(t, d.downsample(garbage, true)) {
		if s != 0 {
			t.Fatalf("muted sample[%d] = %d, want 0 (no pre-mute leak)", i, s)
		}
	}

	// Post-mute audio through the muted decimator must match a fresh
	// decimator exactly (lengths are multiples of 3, so phases align).
	post := micResampleTone(1000, 5000, 4800)
	var fresh micDecimator
	want := fresh.downsample(post, false)
	if got := d.downsample(post, false); !bytes.Equal(got, want) {
		t.Fatalf("post-mute output differs from fresh decimator (history not cleared?)")
	}

	// Carry-phase mute: 2 live samples, a muted chunk, then live audio.
	// The muted output is still pure silence of the count-advanced size,
	// and the first live output carries no pre-mute tail.
	var d2 micDecimator
	if out := d2.downsample([]int16{9000, 9000}, false); len(out) != 0 {
		t.Fatalf("2 samples emitted %d bytes, want 0", len(out))
	}
	muted := micResampleDecode(t, d2.downsample([]int16{1111, 2222, 3333, 4444, 5555, 6666}, true))
	if len(muted) != 2 || muted[0] != 0 || muted[1] != 0 {
		t.Fatalf("muted carry output = %v, want [0 0]", muted)
	}
	first := micResampleDecode(t, d2.downsample([]int16{3000, 3000, 3000}, false))
	if len(first) != 1 {
		t.Fatalf("post-mute outputs = %v, want exactly 1 (count/phase preserved)", first)
	}
	// Only the edge tap's contribution of one 3000 sample: a leaked
	// 9000 pre-mute tail would make this orders of magnitude larger.
	if first[0] < -10 || first[0] > 10 {
		t.Fatalf("first post-mute sample = %d, want near 0 (history cleared)", first[0])
	}
}

// When a slow 16 kHz subscriber drops chunks, its decimator state must
// keep advancing: after draining, the next chunk it receives equals the
// healthy subscriber's chunk and the uninterrupted reference output.
func TestMicStream16kSlowConsumerHistoryAdvances(t *testing.T) {
	hub := newMicStreamHub()
	defer hub.Close()
	slow, err := hub.Subscribe(micStreamRate16k)
	if err != nil {
		t.Fatalf("Subscribe slow: %v", err)
	}
	fast, err := hub.Subscribe(micStreamRate16k)
	if err != nil {
		t.Fatalf("Subscribe fast: %v", err)
	}
	defer hub.Unsubscribe(fast)

	const (
		chunkSamples = 240
		numChunks    = 80 // 80 attempts, channel cap 32 -> slow drops 48
	)
	// One continuous deterministic signal, published in 240-sample chunks.
	total := make([]int16, 0, (numChunks+1)*chunkSamples)
	for i := 0; i < (numChunks+1)*chunkSamples; i++ {
		v := 9000*math.Sin(2*math.Pi*440*float64(i)/48000) +
			4000*math.Sin(2*math.Pi*1800*float64(i)/48000+1.3)
		total = append(total, int16(math.Round(v)))
	}

	var fastOut []byte
	for c := 0; c < numChunks; c++ {
		hub.Publish(total[c*chunkSamples:(c+1)*chunkSamples], false)
		select {
		case chunk := <-fast.Chan():
			fastOut = append(fastOut, chunk...)
		default:
			t.Fatalf("fast subscriber missed chunk %d", c)
		}
	}
	if got := hub.DroppedChunks(); got < numChunks-micStreamSubscriberChanCap {
		t.Fatalf("dropped = %d, want at least %d (slow overflow)", got, numChunks-micStreamSubscriberChanCap)
	}

	// Drain (and discard) the slow subscriber's buffered chunks.
	drainedChunks := 0
drain:
	for {
		select {
		case <-slow.Chan():
			drainedChunks++
		default:
			break drain
		}
	}
	if drainedChunks != micStreamSubscriberChanCap {
		t.Fatalf("drained %d buffered chunks, want cap %d", drainedChunks, micStreamSubscriberChanCap)
	}

	// Probe chunk: both subscribers must receive the identical chunk,
	// matching the uninterrupted reference decimator.
	probe := total[numChunks*chunkSamples:]
	hub.Publish(probe, false)
	var fastProbe, slowProbe []byte
	select {
	case fastProbe = <-fast.Chan():
	default:
		t.Fatal("fast subscriber missed probe chunk")
	}
	select {
	case slowProbe = <-slow.Chan():
	default:
		t.Fatal("slow subscriber missed probe chunk after drain")
	}
	if !bytes.Equal(slowProbe, fastProbe) {
		t.Fatalf("slow probe differs from fast probe (history did not advance through drops)")
	}
	hub.Unsubscribe(slow)
	if want := micResampleFeedChunks(total, len(total)); !bytes.Equal(append(fastOut, fastProbe...), want) {
		t.Fatal("fast subscriber output differs from uninterrupted reference decimator")
	}
}
