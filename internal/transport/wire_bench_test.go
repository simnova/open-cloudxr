package transport

import (
	"encoding/binary"
	"math"
	"testing"
)

func sampleFrameHeader() FrameHeader {
	return FrameHeader{
		PoseSeq:     1024,
		PrevEncoded: 1023,
		Eye:         0,
		IsKey:       false,
		SampleMs:    11388.88,
		Width:       1792,
		Height:      1792,
		HVCCLen:     0,
		AULen:       21450,
		Epoch:       1,
		CamToWorld:  IdentityMat4(),
		Proj:        IdentityMat4(),
	}
}

func samplePoseBytes() []byte {
	b := make([]byte, PoseLen)
	copy(b[0:4], "Q72P")
	binary.LittleEndian.PutUint32(b[4:8], 42)
	binary.LittleEndian.PutUint64(b[8:16], math.Float64bits(1234.5))
	return b
}

func sampleInputBytes() []byte {
	b := make([]byte, InputLen)
	copy(b[0:4], "Q72I")
	binary.LittleEndian.PutUint32(b[4:8], 42)
	b[20] = 1
	b[136] = 2
	return b
}

func BenchmarkFrameHeaderEncode(b *testing.B) {
	hdr := sampleFrameHeader()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := hdr.Encode(); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkDecodePose(b *testing.B) {
	raw := samplePoseBytes()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := DecodePose(raw); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkDecodeInput(b *testing.B) {
	raw := sampleInputBytes()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := DecodeInput(raw); err != nil {
			b.Fatal(err)
		}
	}
}

func TestWireHotPathZeroAllocs(t *testing.T) {
	hdr := sampleFrameHeader()
	if allocs := testing.AllocsPerRun(1000, func() {
		_, _ = hdr.Encode()
	}); allocs != 0 {
		t.Fatalf("FrameHeader.Encode allocated %.1f times/op, want 0", allocs)
	}

	raw := samplePoseBytes()
	if allocs := testing.AllocsPerRun(1000, func() {
		_, _ = DecodePose(raw)
	}); allocs != 0 {
		t.Fatalf("DecodePose allocated %.1f times/op, want 0", allocs)
	}

	rawIn := sampleInputBytes()
	if allocs := testing.AllocsPerRun(1000, func() {
		_, _ = DecodeInput(rawIn)
	}); allocs != 0 {
		t.Fatalf("DecodeInput allocated %.1f times/op, want 0", allocs)
	}

	rawComb := make([]byte, CombinedLen)
	copy(rawComb[0:4], "Q72X")
	copy(rawComb[4:4+PoseLen], raw)
	copy(rawComb[4+PoseLen:], rawIn)
	if allocs := testing.AllocsPerRun(1000, func() {
		_, _, _ = DecodeCombined(rawComb)
	}); allocs != 0 {
		t.Fatalf("DecodeCombined allocated %.1f times/op, want 0", allocs)
	}
}
