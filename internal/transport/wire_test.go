package transport

import (
	"encoding/binary"
	"math"
	"testing"
)

func TestFrameHeaderEncodeMatchesJSContract(t *testing.T) {
	hdr := FrameHeader{
		PoseSeq:     42,
		PrevEncoded: 0,
		Eye:         1,
		IsKey:       true,
		SampleMs:    123.5,
		Width:       1792,
		Height:      1792,
		HVCCLen:     64,
		AULen:       12000,
		Epoch:       1,
		CamToWorld:  IdentityMat4(),
		Proj:        IdentityMat4(),
	}
	raw, err := hdr.Encode()
	if err != nil {
		t.Fatalf("Encode: %v", err)
	}
	if string(raw[0:4]) != "Q72F" || string(raw[40:44]) != "hvc1" {
		t.Fatalf("bad magic/fourcc: %q / %q", raw[0:4], raw[40:44])
	}
	if binary.LittleEndian.Uint32(raw[4:8]) != 42 || raw[12] != 1 || raw[13] != 1 {
		t.Fatal("header fields mismatch")
	}
	if math.Float64frombits(binary.LittleEndian.Uint64(raw[16:24])) != 123.5 {
		t.Fatal("sampleMs mismatch")
	}
	if binary.LittleEndian.Uint16(raw[24:26]) != 1792 || binary.LittleEndian.Uint16(raw[26:28]) != 1792 {
		t.Fatal("dimensions mismatch")
	}
}

func TestPoseAndRTTDecode(t *testing.T) {
	rtt := make([]byte, RTTLen)
	copy(rtt[0:4], "Q72T")
	if !IsRTTPing(rtt) {
		t.Fatal("expected valid RTT ping")
	}

	pose := make([]byte, PoseLen)
	copy(pose[0:4], "Q72P")
	binary.LittleEndian.PutUint32(pose[4:8], 99)
	binary.LittleEndian.PutUint64(pose[8:16], math.Float64bits(456.25))
	binary.LittleEndian.PutUint32(pose[16:20], PoseFlagIDRRequest)
	p, err := DecodePose(pose)
	if err != nil {
		t.Fatalf("DecodePose: %v", err)
	}
	if p.Seq != 99 || p.SampleMs != 456.25 || p.Flags != PoseFlagIDRRequest {
		t.Fatalf("unexpected pose: %+v", p)
	}
}
