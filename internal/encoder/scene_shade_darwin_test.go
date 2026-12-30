//go:build darwin

package encoder

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
)

// writeClosedRoomScene bakes a plain room with a roof, so every wall is in
// shadow. The walls run from the floor to 6 m.
func writeClosedRoomScene(t *testing.T) string {
	t.Helper()
	const s, top = float32(4), float32(6)
	var verts [][12]float32
	var idx []uint32
	quad := func(n [3]float32, p ...[3]float32) {
		a := uint32(len(verts))
		for _, q := range p {
			verts = append(verts, [12]float32{q[0], q[1], q[2], n[0], n[1], n[2], 0, 0, 1, 0, 0, 1})
		}
		idx = append(idx, a, a+1, a+2, a, a+2, a+3)
	}
	quad([3]float32{0, 0, 1}, [3]float32{-s, 0, -s}, [3]float32{s, 0, -s}, [3]float32{s, top, -s}, [3]float32{-s, top, -s})
	quad([3]float32{0, 0, -1}, [3]float32{s, 0, s}, [3]float32{-s, 0, s}, [3]float32{-s, top, s}, [3]float32{s, top, s})
	quad([3]float32{1, 0, 0}, [3]float32{-s, 0, s}, [3]float32{-s, 0, -s}, [3]float32{-s, top, -s}, [3]float32{-s, top, s})
	quad([3]float32{-1, 0, 0}, [3]float32{s, 0, -s}, [3]float32{s, 0, s}, [3]float32{s, top, s}, [3]float32{s, top, -s})
	quad([3]float32{0, -1, 0}, [3]float32{-s, top, -s}, [3]float32{s, top, -s}, [3]float32{s, top, s}, [3]float32{-s, top, s})
	path := filepath.Join(t.TempDir(), "room.cxrscene")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range []any{
		[4]byte{'C', 'X', 'R', 'S'},
		[7]uint32{1, uint32(len(verts)), uint32(len(idx)), 1, 1, 0, 0},
		verts, idx,
		[4]uint32{0, uint32(len(idx)), 0, 0}, [6]float32{-s, 0, -s, s, top, s},
		[8]float32{0.8, 0.8, 0.8, 1, 0, 0.9, 0, 0}, [4]int32{-1, -1, -1, 0},
	} {
		if err := binary.Write(f, binary.LittleEndian, v); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return path
}

// A plain wall in shadow must not change brightness abruptly at any height.
func TestSceneShadedWallHasNoBrightnessLine(t *testing.T) {
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Skipf("no hardware encoder: %v", err)
	}
	defer func() { _ = sess.Close() }()
	if err := sess.LoadScene(writeClosedRoomScene(t)); err != nil {
		t.Fatal(err)
	}
	img := renderLuma(t, sess, pitchLevel, 0)
	const band = 6
	mean := func(y0 int) float64 { // average of band rows across the middle of the wall
		var sum, n float64
		for y := y0; y < y0+band; y++ {
			for x := img.w * 45 / 100; x < img.w*55/100; x++ {
				sum += float64(img.eye[0][y*img.w+x]) - 16
				n++
			}
		}
		return sum / n
	}
	worst, at := 1.0, 0
	for y := img.h * 2 / 5; y < img.h*3/4; y++ { // above the floor line, past 2.5 m
		a, b := mean(y-band), mean(y)
		if a < 5 || b < 5 {
			t.Fatalf("row %d is black; the wall is not in view", y)
		}
		if r := max(a/b, b/a); r > worst {
			worst, at = r, y
		}
	}
	t.Logf("largest step between neighbouring bands: %.1f%% at row %d of %d", 100*(worst-1), at, img.h)
	if worst > 1.04 {
		t.Errorf("the wall's brightness jumps %.0f%% at row %d", 100*(worst-1), at)
	}
}
