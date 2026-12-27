package transport

import (
	"encoding/binary"
	"testing"
)

func TestQ72LRoundTrip(t *testing.T) {
	in := LTRDatagram{Eye: 1, Flags: LTRFlagAck, Token: 0x1122334455667788}
	raw, err := EncodeQ72L(in)
	if err != nil {
		t.Fatalf("EncodeQ72L: %v", err)
	}
	if string(raw[0:4]) != "Q72L" {
		t.Fatalf("bad magic: %q", raw[0:4])
	}
	if raw[4] != 1 || raw[5] != LTRFlagAck || raw[6] != 0 || raw[7] != 0 {
		t.Fatalf("unexpected header bytes: %v", raw[:8])
	}
	if got := binary.LittleEndian.Uint64(raw[8:16]); got != in.Token {
		t.Fatalf("token mismatch: got %#x want %#x", got, in.Token)
	}
	out, err := DecodeQ72L(raw[:])
	if err != nil {
		t.Fatalf("DecodeQ72L: %v", err)
	}
	if out != in {
		t.Fatalf("roundtrip mismatch: got %+v want %+v", out, in)
	}
}

func TestQ72LValidationErrors(t *testing.T) {
	good, err := EncodeQ72L(LTRDatagram{Eye: 0, Flags: LTRFlagAck, Token: 42})
	if err != nil {
		t.Fatalf("EncodeQ72L: %v", err)
	}
	cases := []struct {
		name string
		buf  []byte
	}{
		{"short", good[:15]},
		{"bad_magic", func() []byte { b := good; b[0] = 'X'; return b[:] }()},
		{"bad_eye", func() []byte { b := good; b[4] = 2; return b[:] }()},
		{"reserved_nonzero", func() []byte { b := good; b[6] = 1; return b[:] }()},
	}
	for _, tc := range cases {
		if _, err := DecodeQ72L(tc.buf); err == nil {
			t.Fatalf("%s: expected error", tc.name)
		}
	}
	if _, err := EncodeQ72L(LTRDatagram{Eye: 2}); err == nil {
		t.Fatal("expected encode error for bad eye")
	}
	if !IsLTRDatagram(good[:]) {
		t.Fatal("IsLTRDatagram should be true for valid datagram")
	}
	if IsLTRDatagram(good[:15]) {
		t.Fatal("IsLTRDatagram should be false for short buffer")
	}
}

func TestFrameHeaderLTRFlagsAndTokenEncoding(t *testing.T) {
	base := FrameHeader{
		PoseSeq:    7,
		Eye:        0,
		IsKey:      false,
		SampleMs:   1.5,
		Width:      1792,
		Height:     1792,
		HVCCLen:    0,
		AULen:      100,
		Epoch:      1,
		CamToWorld: IdentityMat4(),
		Proj:       IdentityMat4(),
	}

	// Default (no LTR fields): bit-for-bit same as legacy expectations.
	raw0, err := base.Encode()
	if err != nil {
		t.Fatalf("Encode default: %v", err)
	}
	if raw0[13] != 0 {
		t.Fatalf("default flags want 0 got %d", raw0[13])
	}
	if got := binary.LittleEndian.Uint32(raw0[44:48]); got != 0 {
		t.Fatalf("default reserved2/token want 0 got %d", got)
	}
	// Legacy key+topdown still only sets bits 0-1.
	legacy := base
	legacy.IsKey = true
	legacy.HVCCLen = 64
	legacy.TopDown = true
	rawLegacy, err := legacy.Encode()
	if err != nil {
		t.Fatalf("Encode legacy: %v", err)
	}
	if rawLegacy[13] != 3 {
		t.Fatalf("legacy flags want 3 got %d", rawLegacy[13])
	}
	if got := binary.LittleEndian.Uint32(rawLegacy[44:48]); got != 0 {
		t.Fatalf("legacy reserved2 want 0 got %d", got)
	}

	// LTR refresh flag (bit 2) only.
	ltr := base
	ltr.IsLTRRefresh = true
	rawLTR, err := ltr.Encode()
	if err != nil {
		t.Fatalf("Encode LTR refresh: %v", err)
	}
	if rawLTR[13] != 4 {
		t.Fatalf("LTR refresh flags want 4 got %d", rawLTR[13])
	}
	if got := binary.LittleEndian.Uint32(rawLTR[44:48]); got != 0 {
		t.Fatalf("LTR refresh without token must leave reserved2 zero, got %d", got)
	}

	// Token present (bit 3) + token value.
	tok := base
	tok.HasLTRToken = true
	tok.LTRToken = 0xDEADBEEF
	rawTok, err := tok.Encode()
	if err != nil {
		t.Fatalf("Encode token: %v", err)
	}
	if rawTok[13] != 8 {
		t.Fatalf("token flags want 8 got %d", rawTok[13])
	}
	if got := binary.LittleEndian.Uint32(rawTok[44:48]); got != 0xDEADBEEF {
		t.Fatalf("token mismatch: got %#x want %#x", got, uint32(0xDEADBEEF))
	}

	// All bits set.
	all := base
	all.IsKey = true
	all.HVCCLen = 64
	all.TopDown = true
	all.IsLTRRefresh = true
	all.HasLTRToken = true
	all.LTRToken = 123
	rawAll, err := all.Encode()
	if err != nil {
		t.Fatalf("Encode all flags: %v", err)
	}
	if rawAll[13] != 0x0F {
		t.Fatalf("all flags want 15 got %d", rawAll[13])
	}
	if got := binary.LittleEndian.Uint32(rawAll[44:48]); got != 123 {
		t.Fatalf("all-flags token mismatch: got %d", got)
	}
	// Sanity: other fields unchanged.
	if rawAll[12] != 0 || binary.LittleEndian.Uint32(rawAll[4:8]) != 7 {
		t.Fatalf("header fields corrupted: eye=%d poseSeq=%d", rawAll[12], binary.LittleEndian.Uint32(rawAll[4:8]))
	}
}
