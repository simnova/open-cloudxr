package urlbridge

import "testing"

func TestFoveatedEncodeSize(t *testing.T) {
	for render, want := range map[int]int{2176: 1792, 2048: 1664, 1792: 1472, 1760: 1472, 1680: 1408} {
		if got := FoveatedEncodeSize(render); got != want {
			t.Errorf("FoveatedEncodeSize(%d) = %d, want %d", render, got, want)
		}
	}
}

func TestEncodeSizeDefaultsToEyeSize(t *testing.T) {
	b, err := New(Config{TargetURL: "http://127.0.0.1:1/", EyeWidth: 2176, EyeHeight: 2048})
	if err != nil {
		t.Fatal(err)
	}
	if b.cfg.EncodeWidth != 2176 || b.cfg.EncodeHeight != 2048 {
		t.Errorf("encode size = %dx%d, want the eye size", b.cfg.EncodeWidth, b.cfg.EncodeHeight)
	}
}
