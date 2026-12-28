//go:build darwin

package encoder

import (
	"encoding/binary"
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"testing"
)

const lodSphereRings = 192

// lodSceneVariant makes the sphere ineligible for LOD.
type lodSceneVariant struct {
	masked   bool // alpha-tested material
	badBox   bool // vertices outside the draw's AABB
	badIndex bool // an index past the vertex buffer
}

// writeLODTestScene bakes a dense untextured sphere, small enough on screen for
// LOD to apply, plus a two-triangle floor that must never be simplified.
func writeLODTestScene(t *testing.T, variant lodSceneVariant) string {
	t.Helper()
	const rings, segs, radius = lodSphereRings, 2 * lodSphereRings, 0.06
	center := [3]float32{0, 1.6, -4}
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
	sphereIdx := uint32(len(idx))
	base := uint32(len(verts))
	for _, p := range [][2]float32{{-5, 5}, {5, 5}, {5, -10}, {-5, -10}} {
		verts = append(verts, [12]float32{p[0], 0, p[1], 0, 1, 0, 0, 0, 1, 0, 0, 1})
	}
	idx = append(idx, base, base+1, base+2, base, base+2, base+3)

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
	sphereMax := [3]float32{center[0] + radius, center[1] + radius, center[2] + radius}
	if variant.badBox {
		sphereMax[1] = center[1]
	}
	if variant.badIndex {
		idx[0] = uint32(len(verts)) + 1000
	}
	mat := material{Base: [4]float32{0.8, 0.8, 0.8, 1}, Rough: 0.7, BaseTex: -1, NormTex: -1, MRTex: -1}
	if variant.masked {
		mat.F = 1
	}
	path := filepath.Join(t.TempDir(), "lod.cxrscene")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range []any{
		[4]byte{'C', 'X', 'R', 'S'},
		[7]uint32{1, uint32(len(verts)), uint32(len(idx)), 2, 1, 0, 0},
		verts, idx,
		draw{0, sphereIdx, 0, 0,
			[3]float32{center[0] - radius, center[1] - radius, center[2] - radius},
			sphereMax},
		draw{sphereIdx, 6, 0, 0, [3]float32{-5, 0, -10}, [3]float32{5, 0, 5}},
		mat,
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

func TestSceneLODReducesTrianglesWithinError(t *testing.T) {
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Skipf("no hardware encoder: %v", err)
	}
	defer func() { _ = sess.Close() }()
	path := writeLODTestScene(t, lodSceneVariant{})
	render := func(lodPx float64) (lumaPair, SceneStats) {
		t.Helper()
		if err := sess.LoadSceneWithOptions(path, SceneOptions{Upscale: SceneUpscaleConfig{Mode: UpscaleOff}, LODErrorPx: lodPx}); err != nil {
			t.Fatalf("LoadSceneWithOptions(lod %v): %v", lodPx, err)
		}
		luma := renderLuma(t, sess, pitchLevel, 0)
		return luma, sceneStats(t, sess)
	}

	full, fullStats := render(0)
	const fullTris = 2 * (4*lodSphereRings*lodSphereRings + 2) // both eyes, sphere + floor
	if got := fullStats.MeanTrisPerPair(); got != fullTris || fullStats.LODErrorPx != 0 {
		t.Fatalf("full geometry: %v tris/pair, want %v (stats %+v)", got, fullTris, fullStats)
	}
	// The error is far below a pixel here, so every level must be rejected.
	if _, st := render(0.01); st.MeanTrisPerPair() != fullTris {
		t.Fatalf("0.01 px error still simplified: %v tris/pair", st.MeanTrisPerPair())
	}
	prev := float64(fullTris)
	for _, px := range []float64{1, 4} {
		got, st := render(px)
		tris := st.MeanTrisPerPair()
		if tris >= prev || tris <= 4 {
			t.Fatalf("lod %v px: %v tris/pair, want fewer than %v but not zero", px, tris, prev)
		}
		prev = tris
		// Compare only the sphere; the rest of the frame is identical by design.
		crop := image.Rect(got.w/2-32, got.h/2-32, got.w/2+32, got.h/2+32)
		for eye := range got.eye {
			a, b := cropLuma(full.eye[eye], full.w, crop), cropLuma(got.eye[eye], got.w, crop)
			p, s := psnr(a, b), ssim(a, b, crop.Dx(), crop.Dy())
			t.Logf("lod %v px eye %d: %.0f tris/pair PSNR=%.2f dB SSIM=%.4f", px, eye, tris, p, s)
			if px == 1 && (p < 38 || s < 0.98) {
				t.Errorf("lod 1 px eye %d differs too much from full geometry: PSNR %.2f dB SSIM %.4f", eye, p, s)
			}
		}
	}
}

func TestSceneLODSkipsUnsafeDraws(t *testing.T) {
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Skipf("no hardware encoder: %v", err)
	}
	defer func() { _ = sess.Close() }()
	for name, v := range map[string]lodSceneVariant{
		"masked": {masked: true}, "vertices outside box": {badBox: true}, "index out of range": {badIndex: true},
	} {
		opts := SceneOptions{Upscale: SceneUpscaleConfig{Mode: UpscaleOff}, LODErrorPx: MaxLODErrorPx}
		if err := sess.LoadSceneWithOptions(writeLODTestScene(t, v), opts); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if v.badIndex {
			continue // building LODs must not crash; do not send bad indices to the GPU
		}
		renderLuma(t, sess, pitchLevel, 0)
		if got, want := sceneStats(t, sess).MeanTrisPerPair(), float64(2*(4*lodSphereRings*lodSphereRings+2)); got != want {
			t.Errorf("%s: %v tris/pair, want full geometry %v", name, got, want)
		}
	}
}

// Charts and signs are flat textured quads; LOD must leave them bit-identical.
func TestSceneLODKeepsFlatSurfaces(t *testing.T) {
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Skipf("no hardware encoder: %v", err)
	}
	defer func() { _ = sess.Close() }()
	path := writeLODTestScene(t, lodSceneVariant{})
	var full lumaPair
	for _, px := range []float64{0, MaxLODErrorPx} {
		if err := sess.LoadSceneWithOptions(path, SceneOptions{Upscale: SceneUpscaleConfig{Mode: UpscaleOff}, LODErrorPx: px}); err != nil {
			t.Fatalf("LoadSceneWithOptions(lod %v): %v", px, err)
		}
		// Looking down, only the floor is in view.
		got := renderLuma(t, sess, -1.4, 0)
		if tris := sceneStats(t, sess).MeanTrisPerPair(); tris != 4 {
			t.Fatalf("lod %v: %v tris/pair in view, want the 4 floor triangles", px, tris)
		}
		if px == 0 {
			full = got
			continue
		}
		for eye := range got.eye {
			if n := diffBytes(full.eye[eye], got.eye[eye]); n != 0 {
				t.Errorf("eye %d: LOD changed %d luma bytes of a flat surface", eye, n)
			}
		}
	}
}

func TestSceneOptionsValidateLOD(t *testing.T) {
	for _, px := range []float64{0, 1, MaxLODErrorPx} {
		if err := (SceneOptions{Upscale: SceneUpscaleConfig{Mode: UpscaleOff}, LODErrorPx: px}).Validate(); err != nil {
			t.Errorf("Validate(%v) = %v", px, err)
		}
	}
	for _, px := range []float64{-1, MaxLODErrorPx + 1, math.NaN(), math.Inf(1)} {
		if err := (SceneOptions{Upscale: SceneUpscaleConfig{Mode: UpscaleOff}, LODErrorPx: px}).Validate(); err == nil {
			t.Errorf("Validate(%v) accepted", px)
		}
	}
}

// TestSceneLODQuality compares LOD and spatial upscaling with native frames of
// the full 4.76M-triangle scene. Measurement only; set OPENCLOUDXR_PROFILE_SCENE
// to run it and OPENCLOUDXR_PROFILE_OUT to a directory to also save crops.
func TestSceneLODQuality(t *testing.T) {
	path := os.Getenv("OPENCLOUDXR_PROFILE_SCENE")
	if path == "" {
		t.Skip("set OPENCLOUDXR_PROFILE_SCENE to a .cxrscene to compare")
	}
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = sess.Close() }()
	off := SceneUpscaleConfig{Mode: UpscaleOff}
	var native lumaPair
	for _, tc := range []struct {
		name string
		opts SceneOptions
	}{
		{"native", SceneOptions{Upscale: off}},
		{"native-repeat", SceneOptions{Upscale: off}},
		{"lod-0.5px", SceneOptions{Upscale: off, LODErrorPx: 0.5}},
		{"lod-1px", SceneOptions{Upscale: off, LODErrorPx: 1}},
		{"lod-2px", SceneOptions{Upscale: off, LODErrorPx: 2}},
		{"spatial-0.67", SceneOptions{Upscale: SceneUpscaleConfig{Mode: UpscaleSpatial, RenderScale: 0.67}}},
	} {
		if err := sess.LoadSceneWithOptions(path, tc.opts); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		got := renderLuma(t, sess, -0.35, 0.35)
		if native.w == 0 {
			native = got
		}
		// The nearest chessboard, where the simplified meshes are.
		crop := image.Rect(got.w*3/10, got.h*3/10, got.w*7/10, got.h*7/10)
		a, b := cropLuma(native.eye[0], native.w, crop), cropLuma(got.eye[0], got.w, crop)
		cw, ch := crop.Dx(), crop.Dy()
		t.Logf("%-13s full frame PSNR=%.2f dB SSIM=%.4f | center crop PSNR=%.2f dB SSIM=%.4f edges=%.3f",
			tc.name, psnr(native.eye[0], got.eye[0]), ssim(native.eye[0], got.eye[0], got.w, got.h),
			psnr(a, b), ssim(a, b, cw, ch), sobelEnergy(b, cw, ch)/sobelEnergy(a, cw, ch))
		if dir := os.Getenv("OPENCLOUDXR_PROFILE_OUT"); dir != "" {
			writeLumaPNG(t, filepath.Join(dir, tc.name+".png"), b, cw, ch)
		}
	}
}

func cropLuma(p []byte, w int, r image.Rectangle) []byte {
	out := make([]byte, 0, r.Dx()*r.Dy())
	for y := r.Min.Y; y < r.Max.Y; y++ {
		out = append(out, p[y*w+r.Min.X:y*w+r.Max.X]...)
	}
	return out
}

// writeLumaPNG flips vertically: NV12 row 0 is the bottom of the view.
func writeLumaPNG(t *testing.T, path string, p []byte, w, h int) {
	t.Helper()
	img := image.NewGray(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetGray(x, h-1-y, color.Gray{Y: p[y*w+x]})
		}
	}
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(f, img); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}
