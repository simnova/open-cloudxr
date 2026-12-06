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

	// Verify TopDown flag sets bit 1 without disturbing IsKey (bit 0).
	hdr.TopDown = true
	rawTD, err := hdr.Encode()
	if err != nil {
		t.Fatalf("Encode TopDown: %v", err)
	}
	if rawTD[13] != 3 {
		t.Fatalf("expected flags=3 (IsKey|TopDown), got %d", rawTD[13])
	}
	hdr.IsKey = false
	hdr.HVCCLen = 0
	rawTDDelta, err := hdr.Encode()
	if err != nil {
		t.Fatalf("Encode TopDown delta: %v", err)
	}
	if rawTDDelta[13] != 2 {
		t.Fatalf("expected flags=2 (TopDown only), got %d", rawTDDelta[13])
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

func TestDecodeInputMatchesJSContract(t *testing.T) {
	raw := make([]byte, InputLen)
	copy(raw[0:4], "Q72I")
	binary.LittleEndian.PutUint32(raw[4:8], 77)
	binary.LittleEndian.PutUint32(raw[8:12], math.Float32bits(-1.5))
	binary.LittleEndian.PutUint32(raw[12:16], math.Float32bits(2.25))
	binary.LittleEndian.PutUint32(raw[16:20], 1)

	// Left controller (offset 20) with Touch v3 stick + button bits in pad bytes 1..3
	raw[20] = 1
	raw[21] = 0xC0            // int8(-64) -> stickX ~ -0.504
	raw[22] = byte(int8(127)) // stickY = 1.0
	raw[23] = 0x03            // thumbstick click + X pressed
	binary.LittleEndian.PutUint32(raw[24:28], math.Float32bits(-0.3))
	binary.LittleEndian.PutUint32(raw[48:52], math.Float32bits(0.75))

	// Right articulated hand (offset 136)
	raw[136] = 2
	binary.LittleEndian.PutUint32(raw[136+36:136+40], math.Float32bits(0.25))
	binary.LittleEndian.PutUint32(raw[136+48:136+52], math.Float32bits(1.0))

	in, err := DecodeInput(raw)
	if err != nil {
		t.Fatalf("DecodeInput: %v", err)
	}
	if in.Seq != 77 || in.TeleX != -1.5 || in.TeleZ != 2.25 || !in.TeleActive {
		t.Fatalf("unexpected header: %+v", in)
	}
	if in.Hands[0].Mode != 1 || in.Hands[0].Grip[0] != -0.3 || in.Hands[0].Trigger != 0.75 || in.Hands[0].Buttons != 0x03 {
		t.Fatalf("unexpected left hand: %+v", in.Hands[0])
	}
	if math.Abs(float64(in.Hands[0].Stick[0])+64.0/127.0) > 1e-4 || math.Abs(float64(in.Hands[0].Stick[1])-1.0) > 1e-4 {
		t.Fatalf("unexpected left stick: %+v", in.Hands[0].Stick)
	}
	if in.Hands[1].Mode != 2 || in.Hands[1].Tips[0][0] != 0.25 || in.Hands[1].Tips[0][3] != 1.0 {
		t.Fatalf("unexpected right hand: %+v", in.Hands[1])
	}

	// Verify 20-byte Q72H haptic pulse roundtrip.
	hRaw, err := EncodeQ72H(HapticDatagram{Hand: 1, Intensity: 200, Flags: 1, DurationMs: 45, Seq: 9})
	if err != nil {
		t.Fatalf("EncodeQ72H: %v", err)
	}
	hGot, err := DecodeQ72H(hRaw[:])
	if err != nil {
		t.Fatalf("DecodeQ72H: %v", err)
	}
	if hGot.Hand != 1 || hGot.Intensity != 200 || hGot.DurationMs != 45 || hGot.Seq != 9 {
		t.Fatalf("unexpected haptic decode: %+v", hGot)
	}

	// Verify 536-byte atomic Q72X combined datagram roundtrip.
	comb := make([]byte, CombinedLen)
	copy(comb[0:4], "Q72X")
	copy(comb[4:8], "Q72P")
	binary.LittleEndian.PutUint32(comb[8:12], 555)
	copy(comb[4+PoseLen:], raw)
	cp, ci, err := DecodeCombined(comb)
	if err != nil {
		t.Fatalf("DecodeCombined: %v", err)
	}
	if cp.Seq != 555 || ci.Seq != 77 || !ci.TeleActive {
		t.Fatalf("unexpected combined decode: pose=%+v in=%+v", cp, ci)
	}
}
