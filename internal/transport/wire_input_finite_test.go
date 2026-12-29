package transport

import (
	"encoding/binary"
	"math"
	"testing"
)

// finiteTestInputPacket builds a fully finite Q72I packet with distinctive,
// non-zero values in every hand and teleport field, so tests can tell an
// untouched field apart from a sanitized (zeroed) one.
func finiteTestInputPacket() []byte {
	b := make([]byte, InputLen)
	copy(b[0:4], magicInput[:])
	binary.LittleEndian.PutUint32(b[4:8], 77)
	putFiniteTestF32(b, 8, -1.5)  // TeleX
	putFiniteTestF32(b, 12, 2.25) // TeleZ
	binary.LittleEndian.PutUint32(b[16:20], 1)

	grips := [2][3]float32{{0.25, -0.5, 1.25}, {2.5, -1.25, 0.75}}
	aims := [2][3]float32{{-1, 0.5, 2}, {0.125, -2, 1.5}}
	sticks := [2][2]int8{{64, -32}, {-64, 32}}
	triggers := [2]float32{0.75, 0.375}
	squeezes := [2]float32{0.5, 0.0625}
	for i := 0; i < 2; i++ {
		base := 20 + i*116
		b[base] = byte(i + 1) // Mode
		b[base+1] = byte(sticks[i][0])
		b[base+2] = byte(sticks[i][1])
		b[base+3] = byte(0x03 + i) // Buttons
		for c := 0; c < 3; c++ {
			putFiniteTestF32(b, base+4+c*4, grips[i][c])
			putFiniteTestF32(b, base+16+c*4, aims[i][c])
		}
		putFiniteTestF32(b, base+28, triggers[i])
		putFiniteTestF32(b, base+32, squeezes[i])
		for f := 0; f < 5; f++ {
			for c := 0; c < 4; c++ {
				v := float32(1+f*4+c) * 0.25
				if i == 1 {
					v = -v
				}
				putFiniteTestF32(b, base+36+f*16+c*4, v)
			}
		}
	}
	return b
}

func putFiniteTestF32(b []byte, off int, v float32) {
	binary.LittleEndian.PutUint32(b[off:off+4], math.Float32bits(v))
}

func decodeFiniteTestBaseline(t *testing.T) InputDatagram {
	t.Helper()
	in, err := DecodeInput(finiteTestInputPacket())
	if err != nil {
		t.Fatalf("DecodeInput(finite baseline): %v", err)
	}
	return in
}

func assertFiniteTestAllFinite(t *testing.T, in InputDatagram) {
	t.Helper()
	check := func(name string, v float32) {
		if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
			t.Fatalf("%s is non-finite (%v) in decoded %+v", name, v, in)
		}
	}
	check("TeleX", in.TeleX)
	check("TeleZ", in.TeleZ)
	for i := 0; i < 2; i++ {
		h := &in.Hands[i]
		for c := 0; c < 2; c++ {
			check("Stick", h.Stick[c])
		}
		for c := 0; c < 3; c++ {
			check("Grip", h.Grip[c])
			check("Aim", h.Aim[c])
		}
		check("Trigger", h.Trigger)
		check("Squeeze", h.Squeeze)
		for f := 0; f < 5; f++ {
			for c := 0; c < 4; c++ {
				check("Tips", h.Tips[f][c])
			}
		}
	}
}

func TestDecodeInputNonFiniteSanitized(t *testing.T) {
	baseline := decodeFiniteTestBaseline(t)
	raw := finiteTestInputPacket()

	badValues := []struct {
		name string
		v    float32
	}{
		{"NaN", float32(math.NaN())},
		{"PosInf", float32(math.Inf(1))},
		{"NegInf", float32(math.Inf(-1))},
	}
	// hand is the affected hand index, or -1 for the teleport fields.
	type field struct {
		name string
		off  int
		hand int
	}
	var fields []field
	fields = append(fields,
		field{"TeleX", 8, -1},
		field{"TeleZ", 12, -1},
	)
	for i := 0; i < 2; i++ {
		base := 20 + i*116
		fields = append(fields,
			field{"Grip0", base + 4, i},
			field{"Aim2", base + 24, i},
			field{"Trigger", base + 28, i},
			field{"Squeeze", base + 32, i},
			field{"Tips00", base + 36, i},
			field{"Tips43", base + 36 + 4*16 + 12, i},
		)
	}

	for _, bad := range badValues {
		for _, f := range fields {
			t.Run(bad.name+"/"+f.name, func(t *testing.T) {
				mut := append([]byte(nil), raw...)
				putFiniteTestF32(mut, f.off, bad.v)

				in, err := DecodeInput(mut)
				if err != nil {
					t.Fatalf("DecodeInput with %s in %s: unexpected error %v", bad.name, f.name, err)
				}
				assertFiniteTestAllFinite(t, in)
				if in.Seq != baseline.Seq {
					t.Fatalf("Seq changed: got %d, want %d", in.Seq, baseline.Seq)
				}
				if f.hand >= 0 {
					if in.Hands[f.hand] != (HandInput{}) {
						t.Fatalf("bad hand %d not reset to zero value: %+v", f.hand, in.Hands[f.hand])
					}
					other := 1 - f.hand
					if in.Hands[other] != baseline.Hands[other] {
						t.Fatalf("hand %d changed though only hand %d was bad:\ngot  %+v\nwant %+v", other, f.hand, in.Hands[other], baseline.Hands[other])
					}
					if in.TeleX != baseline.TeleX || in.TeleZ != baseline.TeleZ || in.TeleActive != baseline.TeleActive {
						t.Fatalf("teleport changed though only hand %d was bad: got (%v,%v,%v), want (%v,%v,%v)",
							f.hand, in.TeleX, in.TeleZ, in.TeleActive, baseline.TeleX, baseline.TeleZ, baseline.TeleActive)
					}
				} else {
					if in.TeleX != 0 || in.TeleZ != 0 || in.TeleActive {
						t.Fatalf("%s bad: teleport not cleared: got (%v,%v,%v)", bad.name, in.TeleX, in.TeleZ, in.TeleActive)
					}
					if in.Hands != baseline.Hands {
						t.Fatalf("hands changed though only teleport was bad:\ngot  %+v\nwant %+v", in.Hands, baseline.Hands)
					}
				}
			})
		}
	}
}

func TestDecodeInputFinitePacketUnchanged(t *testing.T) {
	in := decodeFiniteTestBaseline(t)

	if in.Seq != 77 || in.TeleX != -1.5 || in.TeleZ != 2.25 || !in.TeleActive {
		t.Fatalf("unexpected header: %+v", in)
	}
	left := in.Hands[0]
	if left.Mode != 1 || left.Buttons != 0x03 || left.Grip != [3]float32{0.25, -0.5, 1.25} ||
		left.Aim != [3]float32{-1, 0.5, 2} || left.Trigger != 0.75 || left.Squeeze != 0.5 ||
		left.Tips[0][0] != 0.25 || left.Tips[4][3] != 5 {
		t.Fatalf("unexpected left hand: %+v", left)
	}
	if math.Abs(float64(left.Stick[0])-64.0/127.0) > 1e-6 || math.Abs(float64(left.Stick[1])+32.0/127.0) > 1e-6 {
		t.Fatalf("unexpected left stick: %+v", left.Stick)
	}
	right := in.Hands[1]
	if right.Mode != 2 || right.Buttons != 0x04 || right.Grip != [3]float32{2.5, -1.25, 0.75} ||
		right.Aim != [3]float32{0.125, -2, 1.5} || right.Trigger != 0.375 || right.Squeeze != 0.0625 ||
		right.Tips[0][0] != -0.25 || right.Tips[4][3] != -5 {
		t.Fatalf("unexpected right hand: %+v", right)
	}
}

func TestDecodeCombinedBadHandStillDeliversPose(t *testing.T) {
	baselineInput := decodeFiniteTestBaseline(t)

	build := func() []byte {
		comb := make([]byte, CombinedLen)
		copy(comb[0:4], magicCombined[:])
		copy(comb[4:8], magicPose[:])
		binary.LittleEndian.PutUint32(comb[8:12], 555)                       // pose Seq
		binary.LittleEndian.PutUint64(comb[12:20], math.Float64bits(456.25)) // pose SampleMs
		binary.LittleEndian.PutUint32(comb[20:24], PoseFlagIDRRequest)       // pose Flags
		for i := 0; i < 4; i++ {                                             // identity-ish finite mats
			putFiniteTestF32(comb, 28+i*20, 1) // stride 4x4 floats + next mat start
		}
		copy(comb[4+PoseLen:], finiteTestInputPacket())
		return comb
	}
	baselinePose, _, err := DecodeCombined(build())
	if err != nil {
		t.Fatalf("DecodeCombined(clean): %v", err)
	}
	if baselinePose.Seq != 555 {
		t.Fatalf("unexpected baseline pose seq %d", baselinePose.Seq)
	}

	badValues := []struct {
		name string
		v    float32
	}{
		{"NaN", float32(math.NaN())},
		{"PosInf", float32(math.Inf(1))},
		{"NegInf", float32(math.Inf(-1))},
	}
	for _, bad := range badValues {
		for hand := 0; hand < 2; hand++ {
			t.Run(bad.name+"/hand", func(t *testing.T) {
				comb := build()
				off := 4 + PoseLen + 20 + hand*116 + 4 // Grip[0] of that hand
				putFiniteTestF32(comb, off, bad.v)

				pose, in, err := DecodeCombined(comb)
				if err != nil {
					t.Fatalf("DecodeCombined with %s in hand %d: unexpected error %v", bad.name, hand, err)
				}
				if pose != baselinePose {
					t.Fatalf("pose changed:\ngot  %+v\nwant %+v", pose, baselinePose)
				}
				if in.Hands[hand] != (HandInput{}) {
					t.Fatalf("bad hand %d not reset: %+v", hand, in.Hands[hand])
				}
				if in.Hands[1-hand] != baselineInput.Hands[1-hand] {
					t.Fatalf("other hand changed:\ngot  %+v\nwant %+v", in.Hands[1-hand], baselineInput.Hands[1-hand])
				}
				assertFiniteTestAllFinite(t, in)
			})
		}
	}

	// A bad teleport coordinate likewise preserves the pose and both hands.
	t.Run("teleport", func(t *testing.T) {
		comb := build()
		putFiniteTestF32(comb, 4+PoseLen+8, float32(math.Inf(1))) // TeleX
		pose, in, err := DecodeCombined(comb)
		if err != nil {
			t.Fatalf("DecodeCombined with bad TeleX: %v", err)
		}
		if pose != baselinePose {
			t.Fatalf("pose changed:\ngot  %+v\nwant %+v", pose, baselinePose)
		}
		if in.TeleX != 0 || in.TeleZ != 0 || in.TeleActive {
			t.Fatalf("teleport not cleared: (%v,%v,%v)", in.TeleX, in.TeleZ, in.TeleActive)
		}
		if in.Hands != baselineInput.Hands {
			t.Fatalf("hands changed:\ngot  %+v\nwant %+v", in.Hands, baselineInput.Hands)
		}
	})
}

func TestDecodeInputLengthAndMagicStillError(t *testing.T) {
	raw := finiteTestInputPacket()

	short := raw[:InputLen-1]
	if _, err := DecodeInput(short); err == nil {
		t.Fatal("DecodeInput(short): expected error, got nil")
	}
	long := append(append([]byte(nil), raw...), 0)
	if _, err := DecodeInput(long); err == nil {
		t.Fatal("DecodeInput(long): expected error, got nil")
	}
	badMagic := append([]byte(nil), raw...)
	badMagic[0] = 'X'
	if _, err := DecodeInput(badMagic); err == nil {
		t.Fatal("DecodeInput(bad magic): expected error, got nil")
	}
	// A non-finite float does not turn a malformed packet into a success.
	badMagicBadFloat := append([]byte(nil), badMagic...)
	putFiniteTestF32(badMagicBadFloat, 8, float32(math.NaN()))
	if _, err := DecodeInput(badMagicBadFloat); err == nil {
		t.Fatal("DecodeInput(bad magic + NaN): expected error, got nil")
	}

	comb := make([]byte, CombinedLen)
	copy(comb[0:4], magicCombined[:])
	copy(comb[4:4+PoseLen], func() []byte {
		p := make([]byte, PoseLen)
		copy(p[0:4], magicPose[:])
		return p
	}())
	copy(comb[4+PoseLen:], raw)
	if _, _, err := DecodeCombined(comb[:CombinedLen-1]); err == nil {
		t.Fatal("DecodeCombined(short): expected error, got nil")
	}
	badComb := append([]byte(nil), comb...)
	badComb[0] = 'X'
	if _, _, err := DecodeCombined(badComb); err == nil {
		t.Fatal("DecodeCombined(bad magic): expected error, got nil")
	}
}

func TestDecodeInputNonFiniteZeroAllocs(t *testing.T) {
	raw := finiteTestInputPacket()
	putFiniteTestF32(raw, 20+4, float32(math.NaN())) // left Grip[0]
	putFiniteTestF32(raw, 8, float32(math.Inf(-1)))  // TeleX
	if allocs := testing.AllocsPerRun(1000, func() {
		_, _ = DecodeInput(raw)
	}); allocs != 0 {
		t.Fatalf("DecodeInput(bad packet) allocated %.1f times/op, want 0", allocs)
	}
}
