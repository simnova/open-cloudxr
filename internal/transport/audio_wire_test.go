package transport

import (
	"math"
	"testing"
)

func TestAudioQ72AAndQ72MRoundTrip(t *testing.T) {
	var buf [1200]byte
	// 10ms @ 48kHz stereo u-law = 480 * 2 = 960 bytes payload + 16B header = 976B <= 1172B MTU
	var pcm [960]int16
	for i := 0; i < 480; i++ {
		v := int16(math.Sin(2*math.Pi*440*float64(i)/48000.0) * 16000)
		pcm[i*2] = v
		pcm[i*2+1] = -v
	}
	var enc [960]byte
	if got := EncodeMuLawStereo(enc[:], pcm[:]); got != 960 {
		t.Fatalf("EncodeMuLawStereo: got %d want 960", got)
	}
	hdr := AudioHeader{
		Seq:          7,
		RTPTs:        48000,
		Codec:        AudioCodecMuLaw,
		Flags:        AudioFlagStereo | AudioFlagPLCOK,
		SamplesPerCh: 480,
	}
	n, err := EncodeQ72A(&buf, hdr, enc[:])
	if err != nil {
		t.Fatalf("EncodeQ72A: %v", err)
	}
	if n != 976 {
		t.Fatalf("Q72A len=%d want 976", n)
	}
	gotHdr, payload, err := DecodeQ72A(buf[:n])
	if err != nil {
		t.Fatalf("DecodeQ72A: %v", err)
	}
	if gotHdr != hdr || len(payload) != 960 {
		t.Fatalf("Q72A mismatch: hdr=%+v len=%d", gotHdr, len(payload))
	}
	var dec [960]int16
	DecodeMuLawStereo(dec[:], payload)
	// Verify u-law roundtrip stays within standard G.711 quantization tolerance
	for i := 0; i < 960; i++ {
		diff := int(dec[i]) - int(pcm[i])
		if diff < 0 {
			diff = -diff
		}
		if diff > 600 {
			t.Fatalf("u-law sample %d error too large: pcm=%d dec=%d", i, pcm[i], dec[i])
		}
	}

	// Verify Opus Q72M mono microphone uplink roundtrip
	opusPayload := []byte{0xFC, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07}
	micHdr := AudioHeader{
		Seq:          12,
		RTPTs:        96000,
		Codec:        AudioCodecOpus,
		Flags:        AudioFlagVAD,
		SamplesPerCh: 960,
	}
	mn, err := EncodeQ72M(&buf, micHdr, opusPayload)
	if err != nil {
		t.Fatalf("EncodeQ72M: %v", err)
	}
	gotMic, gotOpus, err := DecodeQ72M(buf[:mn])
	if err != nil {
		t.Fatalf("DecodeQ72M: %v", err)
	}
	if gotMic != micHdr || len(gotOpus) != len(opusPayload) {
		t.Fatalf("Q72M mismatch: hdr=%+v len=%d", gotMic, len(gotOpus))
	}

	// Stereo PCM16 10ms (1920B) must be rejected as exceeding MTU
	bigPCM := make([]byte, 1920)
	if _, err := EncodeQ72A(&buf, AudioHeader{
		Seq: 1, Codec: AudioCodecPCM16, Flags: AudioFlagStereo, SamplesPerCh: 480,
	}, bigPCM); err == nil {
		t.Fatal("expected oversized stereo PCM16 10ms datagram to fail MTU check")
	}
}

func BenchmarkEncodeDecodeQ72AMuLaw(b *testing.B) {
	var pcm [960]int16
	var ulaw [960]byte
	var pkt [1200]byte
	hdr := AudioHeader{
		Seq: 1, RTPTs: 480, Codec: AudioCodecMuLaw, Flags: AudioFlagStereo, SamplesPerCh: 480,
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		EncodeMuLawStereo(ulaw[:], pcm[:])
		n, err := EncodeQ72A(&pkt, hdr, ulaw[:])
		if err != nil {
			b.Fatal(err)
		}
		if _, _, err := DecodeQ72A(pkt[:n]); err != nil {
			b.Fatal(err)
		}
	}
}

func TestAudioPCM16RMS(t *testing.T) {
	// Silence must return exactly 0.
	silence := make([]int16, 960)
	if got := PCM16RMS(silence); got != 0 {
		t.Fatalf("PCM16RMS(silence)=%v want 0", got)
	}
	if got := PCM16RMS(nil); got != 0 {
		t.Fatalf("PCM16RMS(nil)=%v want 0", got)
	}

	// Non-silent samples must return a positive value.
	nonSilent := make([]int16, 480)
	for i := range nonSilent {
		nonSilent[i] = int16(math.Sin(2*math.Pi*440*float64(i)/48000.0) * 16000)
	}
	got := PCM16RMS(nonSilent)
	if got <= 0 {
		t.Fatalf("PCM16RMS(non-silent)=%v want > 0", got)
	}
	// A full-scale-ish sine should be in a reasonable range (around 0.35 for -16000..16000 sine).
	if got < 0.1 || got > 1.0 {
		t.Fatalf("PCM16RMS(non-silent)=%v out of expected range", got)
	}
}

func TestAudioMagicIdentification(t *testing.T) {
	makePkt := func(magic [4]byte) []byte {
		b := make([]byte, AudioHdrLen+2)
		copy(b[0:4], magic[:])
		return b
	}

	q72a := makePkt([4]byte{'Q', '7', '2', 'A'})
	q72m := makePkt([4]byte{'Q', '7', '2', 'M'})

	if !IsAudioDownlink(q72a) {
		t.Fatal("IsAudioDownlink should accept Q72A magic")
	}
	if IsAudioDownlink(q72m) {
		t.Fatal("IsAudioDownlink should reject Q72M magic")
	}
	if !IsAudioUplink(q72m) {
		t.Fatal("IsAudioUplink should accept Q72M magic")
	}
	if IsAudioUplink(q72a) {
		t.Fatal("IsAudioUplink should reject Q72A magic")
	}

	// Bad magic.
	bad := makePkt([4]byte{'N', 'O', 'P', 'E'})
	if IsAudioDownlink(bad) || IsAudioUplink(bad) {
		t.Fatal("magic identification should reject unknown magic")
	}

	// Too short.
	if IsAudioDownlink([]byte{'Q', '7', '2', 'A'}) {
		t.Fatal("IsAudioDownlink should reject short buffer")
	}
	if IsAudioUplink([]byte{'Q', '7', '2', 'M'}) {
		t.Fatal("IsAudioUplink should reject short buffer")
	}

	// Too large (> AudioMaxDatagram).
	tooBig := make([]byte, AudioMaxDatagram+1)
	copy(tooBig[0:4], []byte{'Q', '7', '2', 'A'})
	if IsAudioDownlink(tooBig) {
		t.Fatal("IsAudioDownlink should reject oversized buffer")
	}
	copy(tooBig[0:4], []byte{'Q', '7', '2', 'M'})
	if IsAudioUplink(tooBig) {
		t.Fatal("IsAudioUplink should reject oversized buffer")
	}
}

func TestAudioDecodeQ72ARejectsInvalid(t *testing.T) {
	// Short buffer.
	if _, _, err := DecodeQ72A([]byte{1, 2, 3}); err == nil {
		t.Fatal("DecodeQ72A should reject short buffer")
	}

	// Bad magic.
	badMagic := make([]byte, AudioHdrLen+2)
	copy(badMagic[0:4], []byte{'B', 'A', 'D', '!'})
	if _, _, err := DecodeQ72A(badMagic); err == nil {
		t.Fatal("DecodeQ72A should reject bad magic")
	}

	// Invalid payload length: header declares PCM16 mono 480 samples (expects 960B)
	// but provide only 10 bytes of payload.
	badPayload := make([]byte, AudioHdrLen+10)
	copy(badPayload[0:4], []byte{'Q', '7', '2', 'A'})
	// seq = 1
	badPayload[4] = 1
	// codec = PCM16 (0)
	badPayload[12] = AudioCodecPCM16
	// flags = 0 (mono)
	badPayload[13] = 0
	// samplesPerCh = 480 (LE)
	badPayload[14] = 0xE0
	badPayload[15] = 0x01
	if _, _, err := DecodeQ72A(badPayload); err == nil {
		t.Fatal("DecodeQ72A should reject invalid payload length")
	}

	// Zero seq should be rejected.
	zeroSeq := make([]byte, AudioHdrLen+960)
	copy(zeroSeq[0:4], []byte{'Q', '7', '2', 'A'})
	// seq left as 0
	zeroSeq[12] = AudioCodecPCM16
	zeroSeq[13] = 0
	zeroSeq[14] = 0xE0
	zeroSeq[15] = 0x01
	if _, _, err := DecodeQ72A(zeroSeq); err == nil {
		t.Fatal("DecodeQ72A should reject seq=0")
	}

	// Unknown codec with a plausible size should also be rejected.
	unknownCodec := make([]byte, AudioHdrLen+480)
	copy(unknownCodec[0:4], []byte{'Q', '7', '2', 'A'})
	unknownCodec[4] = 1
	unknownCodec[12] = 99
	unknownCodec[13] = 0
	unknownCodec[14] = 0xE0
	unknownCodec[15] = 0x01
	if _, _, err := DecodeQ72A(unknownCodec); err == nil {
		t.Fatal("DecodeQ72A should reject unknown codec")
	}
}

func TestAudioDecodeQ72MRejectsInvalid(t *testing.T) {
	// Short buffer.
	if _, _, err := DecodeQ72M([]byte{0x00}); err == nil {
		t.Fatal("DecodeQ72M should reject short buffer")
	}

	// Bad magic (Q72A is not a valid uplink).
	wrongMagic := make([]byte, AudioHdrLen+960)
	copy(wrongMagic[0:4], []byte{'Q', '7', '2', 'A'})
	wrongMagic[4] = 1
	wrongMagic[12] = AudioCodecOpus
	wrongMagic[13] = 0
	wrongMagic[14] = 0xC0 // 960 LE
	wrongMagic[15] = 0x03
	if _, _, err := DecodeQ72M(wrongMagic); err == nil {
		t.Fatal("DecodeQ72M should reject bad magic (Q72A)")
	}

	// Invalid payload length: declares mu-law mono 480 samples (expects 480B) but gives 100B.
	badPayload := make([]byte, AudioHdrLen+100)
	copy(badPayload[0:4], []byte{'Q', '7', '2', 'M'})
	badPayload[4] = 1
	badPayload[12] = AudioCodecMuLaw
	badPayload[13] = 0
	badPayload[14] = 0xE0
	badPayload[15] = 0x01 // 480
	if _, _, err := DecodeQ72M(badPayload); err == nil {
		t.Fatal("DecodeQ72M should reject invalid payload length")
	}

	// Stereo flag on uplink must be rejected.
	stereo := make([]byte, AudioHdrLen+960)
	copy(stereo[0:4], []byte{'Q', '7', '2', 'M'})
	stereo[4] = 1
	stereo[12] = AudioCodecMuLaw
	stereo[13] = AudioFlagStereo
	stereo[14] = 0xE0
	stereo[15] = 0x01 // 480 samples * 2 channels = 960B
	if _, _, err := DecodeQ72M(stereo); err == nil {
		t.Fatal("DecodeQ72M should reject stereo uplink")
	}

	// Zero seq rejected.
	zeroSeq := make([]byte, AudioHdrLen+480)
	copy(zeroSeq[0:4], []byte{'Q', '7', '2', 'M'})
	// seq = 0
	zeroSeq[12] = AudioCodecMuLaw
	zeroSeq[13] = 0
	zeroSeq[14] = 0xE0
	zeroSeq[15] = 0x01
	if _, _, err := DecodeQ72M(zeroSeq); err == nil {
		t.Fatal("DecodeQ72M should reject seq=0")
	}
}

func TestAudioMuLawRoundTripSilenceAndSign(t *testing.T) {
	// Silence should round-trip to silence (exactly zero after decode of encoded zero).
	silenceEnc := LinearToMuLaw(0)
	silenceDec := MuLawToLinear(silenceEnc)
	if silenceDec != 0 {
		t.Fatalf("silence round-trip: got %d want 0 (encoded=0x%02x)", silenceDec, silenceEnc)
	}

	// Representative values: preserve sign and stay within G.711 quantization tolerance.
	// (Values chosen so magnitude is outside the mu-law zero quantization bin.)
	cases := []int16{-32000, -16000, -4000, -100, -16, 16, 100, 4000, 16000, 32000}
	for _, v := range cases {
		enc := LinearToMuLaw(v)
		dec := MuLawToLinear(enc)
		// Sign preservation (zero is handled above).
		if (v > 0 && dec <= 0) || (v < 0 && dec >= 0) {
			t.Fatalf("sign not preserved for %d: enc=0x%02x dec=%d", v, enc, dec)
		}
		diff := int(dec) - int(v)
		if diff < 0 {
			diff = -diff
		}
		// G.711 u-law quantization error grows with magnitude; 12.5% + small bias is safe bound.
		limit := int(math.Abs(float64(v))*0.125) + 128
		if diff > limit {
			t.Fatalf("round-trip error too large for %d: dec=%d diff=%d limit=%d", v, dec, diff, limit)
		}
	}
}

func TestAudioMuLawStereoRoundTrip(t *testing.T) {
	const samplesPerCh = 480
	const channels = 2
	const n = samplesPerCh * channels

	pcm := make([]int16, n)
	for i := 0; i < samplesPerCh; i++ {
		// L: 440Hz, R: 220Hz with opposite phase to exercise sign/magnitude across channels.
		l := int16(math.Sin(2*math.Pi*440*float64(i)/48000.0) * 16000)
		r := int16(math.Sin(2*math.Pi*220*float64(i)/48000.0) * -12000)
		pcm[i*2] = l
		pcm[i*2+1] = r
	}

	enc := make([]byte, n)
	gotEnc := EncodeMuLawStereo(enc, pcm)
	if gotEnc != n {
		t.Fatalf("EncodeMuLawStereo count=%d want %d", gotEnc, n)
	}

	dec := make([]int16, n)
	gotDec := DecodeMuLawStereo(dec, enc)
	if gotDec != n {
		t.Fatalf("DecodeMuLawStereo count=%d want %d", gotDec, n)
	}

	// Bounded error per sample (G.711 quantization tolerance).
	for i := 0; i < n; i++ {
		diff := int(dec[i]) - int(pcm[i])
		if diff < 0 {
			diff = -diff
		}
		if diff > 600 {
			t.Fatalf("sample %d error too large: pcm=%d dec=%d diff=%d", i, pcm[i], dec[i], diff)
		}
	}

	// Silence round-trip through stereo encode/decode preserves silence.
	silentPCM := make([]int16, n)
	silentEnc := make([]byte, n)
	silentDec := make([]int16, n)
	EncodeMuLawStereo(silentEnc, silentPCM)
	DecodeMuLawStereo(silentDec, silentEnc)
	for i, v := range silentDec {
		if v != 0 {
			t.Fatalf("silent stereo sample %d=%d want 0", i, v)
		}
	}
}
