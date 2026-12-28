//go:build darwin

package encoder

import (
	"encoding/binary"
	"errors"
	"math"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func writeGrabCullScene(t *testing.T, y float32) string {
	t.Helper()
	const rings, segs, radius = 24, 48, 0.06
	center := [3]float32{0, y, -4}
	var verts [][12]float32
	var idx []uint32
	for r := 0; r <= rings; r++ {
		for s := 0; s <= segs; s++ {
			th, ph := math.Pi*float64(r)/rings, 2*math.Pi*float64(s)/segs
			n := [3]float32{float32(math.Sin(th) * math.Cos(ph)), float32(math.Cos(th)), float32(math.Sin(th) * math.Sin(ph))}
			verts = append(verts, [12]float32{
				center[0] + radius*n[0], center[1] + radius*n[1], center[2] + radius*n[2],
				n[0], n[1], n[2], float32(s) / segs, float32(r) / rings, 1, 0, 0, 1,
			})
		}
	}
	for r := uint32(0); r < rings; r++ {
		for s := uint32(0); s < segs; s++ {
			a := r*(segs+1) + s
			b := a + segs + 1
			idx = append(idx, a, a+1, b, a+1, b+1, b)
		}
	}
	type draw struct {
		First, Count uint32
		Mat          int32
		Flags        uint32
		Min, Max     [3]float32
	}
	type material struct {
		Base                       [4]float32
		Metal, Rough, Cut, Emit    float32
		BaseTex, NormTex, MRTex, F int32
	}
	mat := material{Base: [4]float32{0.8, 0.8, 0.8, 1}, Rough: 0.7, BaseTex: -1, NormTex: -1, MRTex: -1}
	path := filepath.Join(t.TempDir(), "grab.cxrscene")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range []any{
		[4]byte{'C', 'X', 'R', 'S'},
		[7]uint32{1, uint32(len(verts)), uint32(len(idx)), 1, 1, 0, 0},
		verts, idx,
		draw{0, uint32(len(idx)), 0, 0,
			[3]float32{center[0] - radius, center[1] - radius, center[2] - radius},
			[3]float32{center[0] + radius, center[1] + radius, center[2] + radius}},
		mat,
	} {
		if err := binary.Write(f, binary.LittleEndian, v); err != nil {
			t.Fatal(err)
		}
	}
	_ = f.Close()
	return path
}

func grabCullTris(t *testing.T, sess *Session, path string, y float32, grab bool) float64 {
	t.Helper()
	if err := sess.LoadScene(path); err != nil {
		t.Fatal(err)
	}
	const near, far = 0.1, 100.0
	proj := [16]float32{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -(far + near) / (far - near), -1, 0, 0, -(2 * far * near) / (far - near), 0}
	eye := func(x float32) [16]float32 { return [16]float32{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 1.6, 0, 1} }
	scene := DemoSceneParams{TimeSec: 1.25, FovCx: 0.5, FovCy: 0.5}
	if grab {
		dy, dz := float64(y-1.6), -2.0
		l := math.Hypot(dy, dz)
		scene.Hands[1] = HandState{Mode: 1, Grip: [3]float32{0, 1.6, -2}, Aim: [3]float32{0, float32(dy / l), float32(dz / l)}, Trigger: 1, Squeeze: 1}
	}
	for i := uint64(1); i <= 4; i++ {
		err := sess.SubmitScenePair(i, int64(i)*11111, scene, eye(-0.032), proj, eye(0.032), proj)
		if err != nil && !errors.Is(err, ErrBusy) {
			t.Fatal(err)
		}
		time.Sleep(11 * time.Millisecond)
	}
	return sceneStats(t, sess).MeanTrisPerPair()
}

// TestSceneGrabLiftKeepsPropInView covers a grabbed prop whose stored box is
// just below the view. pbr_vert lifts it by up to 0.22 m, so culling must test
// the lifted box. Sphere radius 0.06 m at z=-4, camera (0, 1.6, 0) looking -Z,
// 90 degree vertical FOV, right hand at (0, 1.6, -2) aimed at the sphere.
func TestSceneGrabLiftKeepsPropInView(t *testing.T) {
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Skipf("no hardware encoder: %v", err)
	}
	defer func() { _ = sess.Close() }()
	const sphereTris = 4608 // both eyes, 24 rings x 48 segments

	// Already in view: grabbing must not change the submitted count.
	inView := writeGrabCullScene(t, -2.50)
	if got := grabCullTris(t, sess, inView, -2.50, false); got != sphereTris {
		t.Fatalf("ungrabbed sphere at y=-2.50: %v tris/pair, want %v", got, sphereTris)
	}
	if got := grabCullTris(t, sess, inView, -2.50, true); got != sphereTris {
		t.Fatalf("grabbed sphere at y=-2.50: %v tris/pair, want %v", got, sphereTris)
	}

	for _, y := range []float32{-2.56, -2.62} {
		path := writeGrabCullScene(t, y)
		if got := grabCullTris(t, sess, path, y, false); got != 0 {
			t.Fatalf("ungrabbed sphere at y=%v: %v tris/pair, want 0", y, got)
		}
		if got := grabCullTris(t, sess, path, y, true); got != sphereTris {
			t.Fatalf("grabbed sphere at y=%v: %v tris/pair, want %v (lifted into view)", y, got, sphereTris)
		}
	}

	// Lifted by 0.22 m, the box is still below the frustum.
	far := writeGrabCullScene(t, -2.90)
	if got := grabCullTris(t, sess, far, -2.90, false); got != 0 {
		t.Fatalf("ungrabbed sphere at y=-2.90: %v tris/pair, want 0", got)
	}
	if got := grabCullTris(t, sess, far, -2.90, true); got != 0 {
		t.Fatalf("grabbed sphere at y=-2.90: %v tris/pair, want 0 (still outside after lift)", got)
	}
}
