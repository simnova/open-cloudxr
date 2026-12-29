package transport

import (
	"encoding/binary"
	"math"
	"testing"
)

func TestRTTPingValidation(t *testing.T) {
	valid := make([]byte, RTTLen)
	copy(valid[0:4], "Q72T")
	binary.LittleEndian.PutUint32(valid[4:8], 12345)
	binary.LittleEndian.PutUint64(valid[8:16], math.Float64bits(456.25))

	if !IsRTTPing(valid) {
		t.Fatal("IsRTTPing should be true for valid 16-byte Q72T datagram")
	}
	// Payload content beyond magic/length is not inspected.
	zeroPayload := make([]byte, RTTLen)
	copy(zeroPayload[0:4], "Q72T")
	if !IsRTTPing(zeroPayload) {
		t.Fatal("IsRTTPing should be true for Q72T datagram with zero payload")
	}

	cases := []struct {
		name string
		buf  []byte
	}{
		{"nil", nil},
		{"empty", []byte{}},
		{"magic_only", []byte("Q72T")},
		{"short_15", valid[:RTTLen-1]},
		{"long_17", append(append([]byte{}, valid...), 0)},
		{"wrong_magic_last", func() []byte { b := append([]byte{}, valid...); b[3] = 'P'; return b }()},
		{"wrong_magic_first", func() []byte { b := append([]byte{}, valid...); b[0] = 'X'; return b }()},
		{"pose_magic_at_rtt_len", func() []byte { b := append([]byte{}, valid...); copy(b[0:4], "Q72P"); return b }()},
		{"haptic_magic_at_rtt_len", func() []byte { b := append([]byte{}, valid...); copy(b[0:4], "Q72H"); return b }()},
	}
	for _, tc := range cases {
		if IsRTTPing(tc.buf) {
			t.Fatalf("%s: IsRTTPing should be false", tc.name)
		}
	}
}

func TestHapticDownlinkValidation(t *testing.T) {
	raw, err := EncodeQ72H(HapticDatagram{Hand: 1, Intensity: 200, Flags: 1, DurationMs: 45, Seq: 9})
	if err != nil {
		t.Fatalf("EncodeQ72H: %v", err)
	}
	if !IsHapticDownlink(raw[:]) {
		t.Fatal("IsHapticDownlink should be true for valid Q72H datagram")
	}
	// Manual Q72H buffer built only from magic/length is accepted.
	manual := make([]byte, HapticLen)
	copy(manual[0:4], "Q72H")
	if !IsHapticDownlink(manual) {
		t.Fatal("IsHapticDownlink should be true for bare 20-byte Q72H datagram")
	}

	cases := []struct {
		name string
		buf  []byte
	}{
		{"nil", nil},
		{"empty", []byte{}},
		{"magic_only", []byte("Q72H")},
		{"short_19", raw[:HapticLen-1]},
		{"long_21", append(append([]byte{}, raw[:]...), 0)},
		{"rtt_len_16", func() []byte { b := make([]byte, RTTLen); copy(b[0:4], "Q72H"); return b }()},
		{"wrong_magic_last", func() []byte { b := append([]byte{}, raw[:]...); b[3] = 'T'; return b }()},
		{"wrong_magic_first", func() []byte { b := append([]byte{}, raw[:]...); b[0] = 'X'; return b }()},
		{"rtt_magic_at_haptic_len", func() []byte { b := append([]byte{}, raw[:]...); copy(b[0:4], "Q72T"); return b }()},
	}
	for _, tc := range cases {
		if IsHapticDownlink(tc.buf) {
			t.Fatalf("%s: IsHapticDownlink should be false", tc.name)
		}
	}
}

func TestQ72HRoundTripBoundaryValues(t *testing.T) {
	cases := []struct {
		name string
		in   HapticDatagram
		want HapticDatagram // differs from in only where EncodeQ72H clamps
	}{
		{
			name: "zero_values",
			in:   HapticDatagram{Hand: 0, Intensity: 0, Flags: 0, DurationMs: 0, Seq: 0},
			want: HapticDatagram{Hand: 0, Intensity: 0, Flags: 0, DurationMs: 0, Seq: 0},
		},
		{
			name: "left_max_intensity_duration_seq",
			in:   HapticDatagram{Hand: 0, Intensity: 255, Flags: 3, DurationMs: 4000, Seq: math.MaxUint32},
			want: HapticDatagram{Hand: 0, Intensity: 255, Flags: 3, DurationMs: 4000, Seq: math.MaxUint32},
		},
		{
			name: "right_min_values",
			in:   HapticDatagram{Hand: 1, Intensity: 0, Flags: 0, DurationMs: 0, Seq: 0},
			want: HapticDatagram{Hand: 1, Intensity: 0, Flags: 0, DurationMs: 0, Seq: 0},
		},
		{
			name: "right_max_intensity_duration_seq",
			in:   HapticDatagram{Hand: 1, Intensity: 255, Flags: 255, DurationMs: 4000, Seq: math.MaxUint32},
			want: HapticDatagram{Hand: 1, Intensity: 255, Flags: 255, DurationMs: 4000, Seq: math.MaxUint32},
		},
		{
			name: "duration_just_over_clamped",
			in:   HapticDatagram{Hand: 1, Intensity: 128, Flags: 2, DurationMs: 4001, Seq: 7},
			want: HapticDatagram{Hand: 1, Intensity: 128, Flags: 2, DurationMs: 4000, Seq: 7},
		},
		{
			name: "duration_max_uint32_clamped",
			in:   HapticDatagram{Hand: 0, Intensity: 1, Flags: 1, DurationMs: math.MaxUint32, Seq: math.MaxUint32},
			want: HapticDatagram{Hand: 0, Intensity: 1, Flags: 1, DurationMs: 4000, Seq: math.MaxUint32},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := EncodeQ72H(tc.in)
			if err != nil {
				t.Fatalf("EncodeQ72H: %v", err)
			}
			if string(raw[0:4]) != "Q72H" {
				t.Fatalf("bad magic: %q", raw[0:4])
			}
			if raw[4] != 1 {
				t.Fatalf("version want 1 got %d", raw[4])
			}
			if raw[5] != tc.want.Hand || raw[6] != tc.want.Intensity || raw[7] != tc.want.Flags {
				t.Fatalf("header bytes mismatch: hand=%d intensity=%d flags=%d", raw[5], raw[6], raw[7])
			}
			if got := binary.LittleEndian.Uint32(raw[8:12]); got != tc.want.DurationMs {
				t.Fatalf("duration wire want %d got %d", tc.want.DurationMs, got)
			}
			if got := binary.LittleEndian.Uint32(raw[12:16]); got != tc.want.Seq {
				t.Fatalf("seq wire want %d got %d", tc.want.Seq, got)
			}
			if !IsHapticDownlink(raw[:]) {
				t.Fatal("encoded datagram should satisfy IsHapticDownlink")
			}
			got, err := DecodeQ72H(raw[:])
			if err != nil {
				t.Fatalf("DecodeQ72H: %v", err)
			}
			if got != tc.want {
				t.Fatalf("roundtrip mismatch: got %+v want %+v", got, tc.want)
			}
		})
	}
}

func TestQ72HEncodeRejectsInvalidHand(t *testing.T) {
	for _, hand := range []uint8{2, 3, 255} {
		if _, err := EncodeQ72H(HapticDatagram{Hand: hand, Intensity: 100, DurationMs: 10, Seq: 1}); err == nil {
			t.Fatalf("hand %d: expected encode error", hand)
		}
	}
	// Boundary hands must encode successfully.
	for _, hand := range []uint8{0, 1} {
		if _, err := EncodeQ72H(HapticDatagram{Hand: hand}); err != nil {
			t.Fatalf("hand %d: unexpected encode error: %v", hand, err)
		}
	}
}

func TestQ72HDecodeRejectsInvalidInput(t *testing.T) {
	good, err := EncodeQ72H(HapticDatagram{Hand: 1, Intensity: 200, Flags: 1, DurationMs: 45, Seq: 9})
	if err != nil {
		t.Fatalf("EncodeQ72H: %v", err)
	}
	cases := []struct {
		name string
		buf  []byte
	}{
		{"nil", nil},
		{"empty", []byte{}},
		{"magic_only", []byte("Q72H")},
		{"short_19", good[:HapticLen-1]},
		{"long_21", append(append([]byte{}, good[:]...), 0)},
		{"wrong_magic_last", func() []byte { b := good; b[3] = 'T'; return b[:] }()},
		{"wrong_magic_first", func() []byte { b := good; b[0] = 'X'; return b[:] }()},
		{"bad_version_zero", func() []byte { b := good; b[4] = 0; return b[:] }()},
		{"bad_version_two", func() []byte { b := good; b[4] = 2; return b[:] }()},
		{"bad_hand_two", func() []byte { b := good; b[5] = 2; return b[:] }()},
		{"bad_hand_255", func() []byte { b := good; b[5] = 255; return b[:] }()},
	}
	for _, tc := range cases {
		if _, err := DecodeQ72H(tc.buf); err == nil {
			t.Fatalf("%s: expected DecodeQ72H error", tc.name)
		}
	}
}
