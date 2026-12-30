//go:build darwin

package encoder

import (
	"encoding/binary"
	"math"
	"math/rand/v2"
	"os"
	"path/filepath"
	"testing"
)

// writeDetailScene bakes a wall in front of the viewer whose shading changes
// every few pixels.
func writeDetailScene(t *testing.T) string {
	t.Helper()
	const n, half, z = 256, 0.55, -1
	rng := rand.New(rand.NewPCG(1, 2)) //nolint:gosec // fixed test pattern
	var verts [][12]float32
	var idx []uint32
	for r := range n {
		for c := range n {
			nx, ny := rng.Float64()*1.6-0.8, rng.Float64()*1.6-0.8
			l := math.Sqrt(nx*nx + ny*ny + 1)
			verts = append(verts, [12]float32{
				float32(half * (2*float64(c)/(n-1) - 1)), float32(1.6 + half*(2*float64(r)/(n-1)-1)), z,
				float32(nx / l), float32(ny / l), float32(1 / l), 0, 0, 1, 0, 0, 1,
			})
			if r+1 < n && c+1 < n {
				a := uint32(r*n + c)
				idx = append(idx, a, a+1, a+n, a+1, a+n+1, a+n)
			}
		}
	}
	return writePlainScene(t, 0.7, [6]float32{-half, 1.6 - half, z - 0.01, half, 1.6 + half, z + 0.01}, verts, idx)
}

// writePlainScene bakes one untextured light-grey mesh.
func writePlainScene(t *testing.T, roughness float32, bounds [6]float32, verts [][12]float32, idx []uint32) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "plain.cxrscene")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range []any{
		[4]byte{'C', 'X', 'R', 'S'},
		[7]uint32{1, uint32(len(verts)), uint32(len(idx)), 1, 1, 0, 0},
		verts, idx,
		[4]uint32{0, uint32(len(idx)), 0, 0}, bounds,
		[8]float32{0.8, 0.8, 0.8, 1, 0, roughness, 0, 0}, [4]int32{-1, -1, -1, 0},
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

// The resolve shader sharpens in 16x16 blocks. Pixels on a block's edge must be
// sharpened as much as those inside it, or fine detail shows a grid.
func TestSceneSharpensBlockEdges(t *testing.T) {
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Skipf("no hardware encoder: %v", err)
	}
	defer func() { _ = sess.Close() }()
	if err := sess.LoadScene(writeDetailScene(t)); err != nil {
		t.Fatal(err)
	}
	img := renderLuma(t, sess, pitchLevel, 0)
	luma := img.eye[0]
	var sum, count [2]float64 // block edge, block interior
	for y := img.h * 3 / 10; y < img.h*7/10; y++ {
		for x := img.w * 3 / 10; x < img.w*7/10; x++ {
			i, kind := y*img.w+x, 1
			if x%16 == 0 || x%16 == 15 || y%16 == 0 || y%16 == 15 {
				kind = 0
			}
			around := int(luma[i-1]) + int(luma[i+1]) + int(luma[i-img.w]) + int(luma[i+img.w])
			sum[kind] += math.Abs(float64(4*int(luma[i]) - around))
			count[kind]++
		}
	}
	edge, inner := sum[0]/count[0], sum[1]/count[1]
	t.Logf("local contrast: block edge %.2f, interior %.2f", edge, inner)
	if inner < 5 {
		t.Fatal("the test wall has too little detail to measure sharpening")
	}
	if edge < 0.92*inner {
		t.Errorf("block edges have %.0f%% of the interior's local contrast, want at least 92%%", 100*edge/inner)
	}
}
