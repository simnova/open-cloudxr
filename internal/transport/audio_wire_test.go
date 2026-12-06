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
