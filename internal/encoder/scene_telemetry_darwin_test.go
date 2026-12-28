//go:build darwin

package encoder

import (
	"errors"
	"math"
	"os"
	"testing"
	"time"
)

// sceneTestAsset is a large local asset; tests skip where it is absent (CI).
const sceneTestAsset = "/Users/patrick/.gemini/antigravity/scratch/opencloudxr-assets/sponza_chess_1x.cxrscene"

func openSceneTestSession(t *testing.T) *Session {
	t.Helper()
	if _, err := os.Stat(sceneTestAsset); err != nil {
		t.Skipf("scene asset unavailable: %v", err)
	}
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = sess.Close() })
	return sess
}

type lumaPair struct {
	eye  [2][]byte
	w, h int
}

// Test camera pitches in radians at the scene's standing origin.
const (
	pitchLevel = 0.0
	// Looking up at the arcade and sky. Unlike most poses, native frames repeat
	// bit for bit here.
	pitchRepeatable = 1.2
)

// renderLuma submits a few pairs at one fixed pose and time, then reads back
// both luma planes. Identical inputs give identical dither.
func renderLuma(t *testing.T, sess *Session, pitch float64, fovK float32) lumaPair {
	t.Helper()
	const near, far = 0.1, 100.0
	proj := [16]float32{
		1, 0, 0, 0,
		0, 1, 0, 0,
		0, 0, -(far + near) / (far - near), -1,
		0, 0, -(2 * far * near) / (far - near), 0,
	}
	sp, cp := float32(math.Sin(pitch)), float32(math.Cos(pitch))
	eyeMat := func(x float32) [16]float32 {
		return [16]float32{1, 0, 0, 0, 0, cp, sp, 0, 0, -sp, cp, 0, x, 1.6, 0, 1}
	}
	scene := DemoSceneParams{TimeSec: 1.25, FovK: fovK, FovCx: 0.5, FovCy: 0.5}
	for i := uint64(1); i <= 4; i++ {
		// ErrBusy only drops the encode; the pair has still been rendered.
		err := sess.SubmitScenePair(i, int64(i)*11111, scene, eyeMat(-0.032), proj, eyeMat(0.032), proj)
		if err != nil && !errors.Is(err, ErrBusy) {
			t.Fatalf("SubmitScenePair: %v", err)
		}
		time.Sleep(11 * time.Millisecond)
	}
	var out lumaPair
	for eye := range out.eye {
		luma, w, h, err := sess.CopyLastSceneLuma(eye)
		if err != nil {
			t.Fatalf("CopyLastSceneLuma(%d): %v", eye, err)
		}
		if len(luma) != w*h {
			t.Fatalf("eye %d luma is %d bytes for %dx%d", eye, len(luma), w, h)
		}
		out.eye[eye], out.w, out.h = luma, w, h
	}
	return out
}

func sceneStats(t *testing.T, sess *Session) SceneStats {
	t.Helper()
	st, ok := sess.SceneStats()
	if !ok {
		t.Fatal("SceneStats unavailable with a loaded scene")
	}
	return st
}

func diffBytes(a, b []byte) int {
	n := 0
	for i := range a {
		if a[i] != b[i] {
			n++
		}
	}
	return n
}

func psnr(a, b []byte) float64 {
	var sse float64
	for i := range a {
		d := float64(a[i]) - float64(b[i])
		sse += d * d
	}
	if sse == 0 {
		return math.Inf(1)
	}
	return 10 * math.Log10(255*255*float64(len(a))/sse)
}

// ssim is the mean SSIM over 8x8 windows with a stride of 4.
func ssim(a, b []byte, w, h int) float64 {
	const win, c1, c2 = 8, (0.01 * 255) * (0.01 * 255), (0.03 * 255) * (0.03 * 255)
	const n = float64(win * win)
	var sum float64
	var count int
	for y := 0; y+win <= h; y += win / 2 {
		for x := 0; x+win <= w; x += win / 2 {
			var sa, sb, saa, sbb, sab float64
			for j := y; j < y+win; j++ {
				for i := j*w + x; i < j*w+x+win; i++ {
					va, vb := float64(a[i]), float64(b[i])
					sa += va
					sb += vb
					saa += va * va
					sbb += vb * vb
					sab += va * vb
				}
			}
			ma, mb := sa/n, sb/n
			va, vb, cov := saa/n-ma*ma, sbb/n-mb*mb, sab/n-ma*mb
			sum += (2*ma*mb + c1) * (2*cov + c2) / ((ma*ma + mb*mb + c1) * (va + vb + c2))
			count++
		}
	}
	return sum / float64(count)
}

// sobelEnergy is the total Sobel gradient magnitude of a luma plane.
func sobelEnergy(p []byte, w, h int) float64 {
	var sum float64
	at := func(x, y int) float64 { return float64(p[y*w+x]) }
	for y := 1; y < h-1; y++ {
		for x := 1; x < w-1; x++ {
			gx := at(x+1, y-1) + 2*at(x+1, y) + at(x+1, y+1) - at(x-1, y-1) - 2*at(x-1, y) - at(x-1, y+1)
			gy := at(x-1, y+1) + 2*at(x, y+1) + at(x+1, y+1) - at(x-1, y-1) - 2*at(x, y-1) - at(x+1, y-1)
			sum += math.Hypot(gx, gy)
		}
	}
	return sum
}

func TestSceneTelemetryAndLumaCapture(t *testing.T) {
	sess := openSceneTestSession(t)
	if _, ok := sess.SceneStats(); ok {
		t.Fatal("SceneStats must report false before a scene is loaded")
	}
	if err := sess.LoadSceneWithOptions(sceneTestAsset, SceneOptions{}); err != nil {
		t.Fatalf("LoadSceneWithOptions: %v", err)
	}
	if _, _, _, err := sess.CopyLastSceneLuma(0); err == nil {
		t.Fatal("CopyLastSceneLuma must fail before the first frame")
	}
	native := renderLuma(t, sess, pitchRepeatable, 0.35)
	control := renderLuma(t, sess, pitchRepeatable, 0.35)
	for eye := range native.eye {
		if n := diffBytes(native.eye[eye], control.eye[eye]); n != 0 {
			t.Fatalf("eye %d: native rendering is not repeatable at this pose (%d bytes differ)", eye, n)
		}
	}
	if diffBytes(native.eye[0], native.eye[1]) == 0 {
		t.Fatal("both eyes are identical")
	}
	st := sceneStats(t, sess)
	if st.InternalW != 1792 || st.InternalH != 1792 || st.OutputW != 1792 || st.OutputH != 1792 ||
		st.EncW != native.w || st.EncH != native.h || st.LODErrorPx != 0 {
		t.Fatalf("unexpected scene stats: %+v", st)
	}
	if st.RenderedPairs == 0 || st.GPUEye0LastMs <= 0 || st.GPUEye1LastMs <= 0 || st.GPUEye0SumMs <= 0 || st.GPUEye1SumMs <= 0 {
		t.Fatalf("missing GPU timings: %+v", st)
	}
}
