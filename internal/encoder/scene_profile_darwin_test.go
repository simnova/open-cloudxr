//go:build darwin

package encoder

import (
	"bytes"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// profileMode is how TestSceneStageProfile feeds pairs to the GPU.
type profileMode struct {
	name   string
	encode bool
	paced  bool
}

// TestSceneStageProfile prints where scene GPU time goes. It is a measurement,
// not a check, so it only runs on request:
//
//	OPENCLOUDXR_PROFILE_SCENE=/path/to/x.cxrscene go test -run TestSceneStageProfile -v ./internal/encoder
//
// Compare GPU work with mode=render: it skips the encoder, so the GPU stays busy
// and its clock stays high. In the other modes the clock drops as work drops,
// which hides savings. The resolve does the same work in every case, so its time
// shows whether two runs had the same clock.
//
// Optional: OPENCLOUDXR_PROFILE_ROUNDS (default 3), and comma-separated subsets
// in OPENCLOUDXR_PROFILE_MODES and OPENCLOUDXR_PROFILE_CASES.
func TestSceneStageProfile(t *testing.T) {
	path := profileScenePath(t)
	rounds := 3
	if v, err := strconv.Atoi(os.Getenv("OPENCLOUDXR_PROFILE_ROUNDS")); err == nil && v > 0 {
		rounds = v
	}
	modes := []profileMode{
		{"paced", true, true},
		{"unpaced", true, false},
		{"render", false, false},
	}
	cases := []struct {
		name string
		opts SceneOptions
	}{
		{"native", SceneOptions{}},
		{"lod-0.5px", SceneOptions{LODErrorPx: 0.5}},
		{"lod-1px", SceneOptions{LODErrorPx: 1}},
		{"lod-2px", SceneOptions{LODErrorPx: 2}},
	}
	// Interleave the cases so drifting machine load does not favor one of them.
	for round := 1; round <= rounds; round++ {
		for _, mode := range modes {
			if !profileSelected("OPENCLOUDXR_PROFILE_MODES", mode.name) {
				continue
			}
			for _, tc := range cases {
				if !profileSelected("OPENCLOUDXR_PROFILE_CASES", tc.name) {
					continue
				}
				st, latencyP50, latencyP95 := profileScene(t, path, tc.opts, mode)
				n := float64(st.RenderedPairs)
				t.Logf("round=%d mode=%-7s %-9s sum=%6.2f wall=%6.2f | vertex=%6.3f fragment=%6.3f resolve=%6.3f ms/pair | latency p50=%6.2f p95=%6.2f ms | %.2fM tris/pair, LOD build %.0f ms",
					round, mode.name, tc.name, st.MeanGPUPairMs(), st.MeanGPUPairWallMs(),
					st.StageVertexSumMs/n, st.StageFragmentSumMs/n, st.StageResolveSumMs/n, latencyP50, latencyP95, st.MeanTrisPerPair()/1e6, st.LODBuildMs)
			}
		}
	}
}

func profileScenePath(t *testing.T) string {
	t.Helper()
	path := os.Getenv("OPENCLOUDXR_PROFILE_SCENE")
	if path == "" {
		t.Skip("set OPENCLOUDXR_PROFILE_SCENE to a .cxrscene to profile")
	}
	return path
}

func profileSelected(env, name string) bool {
	v := os.Getenv(env)
	return v == "" || slices.Contains(strings.Split(v, ","), name)
}

// openProfileScene loads path the way serve does: full raster, foveated encode.
func openProfileScene(t *testing.T, path string, opts SceneOptions, onFrame func(EncodedFrame)) *Session {
	t.Helper()
	cfg := DefaultConfig()
	cfg.FoveatedEncode = true
	sess, err := Open(cfg, onFrame)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = sess.Close() })
	if err := sess.LoadSceneWithOptions(path, opts); err != nil {
		t.Fatalf("LoadSceneWithOptions: %v", err)
	}
	return sess
}

var profileProj = [16]float32{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -(100 + 0.1) / (100 - 0.1), -1, 0, 0, -(2 * 100 * 0.1) / (100 - 0.1), 0}

// profileEyes returns both eye poses for a head at z looking along yaw.
func profileEyes(yaw, z float64) (left, right [16]float32) {
	cy, sy := float32(math.Cos(yaw)), float32(math.Sin(yaw))
	eye := func(x float32) [16]float32 {
		return [16]float32{cy, 0, -sy, 0, 0, 1, 0, 0, sy, 0, cy, 0, x * cy, 1.6, float32(z) - x*sy, 1}
	}
	return eye(-0.032), eye(0.032)
}

func profileScene(t *testing.T, path string, opts SceneOptions, mode profileMode) (st SceneStats, p50Ms, p95Ms float64) {
	t.Helper()
	// Latency runs from submit until both eyes are encoded, or until both are
	// rendered when the mode does not encode.
	const warmup, frames = 30, 150
	var mu sync.Mutex
	started := make([]time.Time, warmup+frames+1)
	eyesDone := make([]int, warmup+frames+1)
	latencyMs := make([]float64, 0, frames)
	eyeDone := func(pair uint64) {
		mu.Lock()
		defer mu.Unlock()
		if eyesDone[pair]++; eyesDone[pair] == 2 && pair > warmup {
			latencyMs = append(latencyMs, float64(time.Since(started[pair]).Microseconds())/1000)
		}
	}
	sess := openProfileScene(t, path, opts, func(f EncodedFrame) {
		if f.Status == 0 {
			eyeDone(f.PairID)
		}
	})
	defer func() { _ = sess.Close() }()
	if err := sess.EnableSceneStageTiming(); err != nil {
		t.Skipf("stage timing: %v", err)
	}
	var before SceneStats
	next := time.Now()
	for i := 0; i < warmup+frames; i++ {
		if i == warmup {
			before, _ = sess.SceneStats()
		}
		tSec := float64(i) / 90
		left, right := profileEyes(0.15*math.Sin(tSec*0.8), 0)
		scene := DemoSceneParams{TimeSec: float32(tSec), FovK: 0.35, FovCx: 0.5, FovCy: 0.5}
		mu.Lock()
		started[i+1] = time.Now()
		mu.Unlock()
		if err := sess.renderScenePair(mode.encode, uint64(i+1), int64(i)*11111, scene, left, profileProj, right, profileProj); err != nil && !errors.Is(err, ErrBusy) {
			t.Fatalf("renderScenePair: %v", err)
		}
		if !mode.encode {
			eyeDone(uint64(i + 1))
			eyeDone(uint64(i + 1))
		}
		if mode.paced {
			next = next.Add(time.Second / 90)
			time.Sleep(time.Until(next))
		}
	}
	after, _ := sess.SceneStats()
	_ = sess.Close() // delivers the last frames
	mu.Lock()
	defer mu.Unlock()
	if len(latencyMs) == 0 {
		t.Fatal("no pair completed")
	}
	slices.Sort(latencyMs)
	return after.Since(before), latencyMs[len(latencyMs)/2], latencyMs[len(latencyMs)*95/100]
}

// TestSceneLumaAgainstReference checks that a renderer change leaves the picture
// alone. Run it once on the old code to write reference frames, then on the new
// code to compare. It reports the worst 32x32 tile, because a ruined label
// disappears in a whole-frame average:
//
//	OPENCLOUDXR_PROFILE_SCENE=x.cxrscene OPENCLOUDXR_LUMA_REF=dir go test -run TestSceneLumaAgainstReference -v ./internal/encoder
func TestSceneLumaAgainstReference(t *testing.T) {
	path := profileScenePath(t)
	dir := os.Getenv("OPENCLOUDXR_LUMA_REF")
	if dir == "" {
		t.Skip("set OPENCLOUDXR_LUMA_REF to a directory of reference frames")
	}
	lod, _ := strconv.ParseFloat(os.Getenv("OPENCLOUDXR_LUMA_LOD_PX"), 64)
	sess := openProfileScene(t, path, SceneOptions{LODErrorPx: lod}, func(EncodedFrame) {})
	for i, pose := range []struct{ yaw, z float64 }{{0, 0}, {0.6, 0}, {-0.6, -1}, {math.Pi, 0}, {0, -1.6}, {1.6, 2}} {
		left, right := profileEyes(pose.yaw, pose.z)
		scene := DemoSceneParams{TimeSec: float32(i) + 0.5, FovK: 0.35, FovCx: 0.5, FovCy: 0.5}
		if err := sess.renderScenePair(false, uint64(i+1), int64(i)*11111, scene, left, profileProj, right, profileProj); err != nil {
			t.Fatalf("renderScenePair: %v", err)
		}
		for eye := range 2 {
			got, w, h, err := sess.CopyLastSceneLuma(eye)
			if err != nil {
				t.Fatalf("CopyLastSceneLuma: %v", err)
			}
			name := filepath.Join(dir, fmt.Sprintf("pose%d-eye%d-%dx%d.y", i, eye, w, h))
			ref, err := os.ReadFile(name)
			if errors.Is(err, os.ErrNotExist) {
				if err = os.WriteFile(name, got, 0o600); err != nil {
					t.Fatal(err)
				}
				t.Logf("wrote %s", filepath.Base(name))
				continue
			}
			if err != nil {
				t.Fatal(err)
			}
			if bytes.Equal(ref, got) {
				t.Logf("pose=%d eye=%d identical", i, eye)
				continue
			}
			worst, at := worstTilePSNR(ref, got, w, h)
			t.Logf("pose=%d eye=%d frame=%.1f dB worst tile=%.1f dB at %v", i, eye, psnr(ref, got), worst, at)
			if out := os.Getenv("OPENCLOUDXR_LUMA_OUT"); out != "" {
				if err = os.WriteFile(filepath.Join(out, filepath.Base(name)), got, 0o600); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
}

// worstTilePSNR returns the lowest PSNR of any 32x32 tile and its top-left corner.
func worstTilePSNR(a, b []byte, w, h int) (worst float64, at [2]int) {
	const n = 32
	worst = math.Inf(1)
	for ty := 0; ty+n <= h; ty += n {
		for tx := 0; tx+n <= w; tx += n {
			var sum float64
			for y := ty; y < ty+n; y++ {
				for x := tx; x < tx+n; x++ {
					d := float64(a[y*w+x]) - float64(b[y*w+x])
					sum += d * d
				}
			}
			if v := 10 * math.Log10(255*255/(sum/(n*n))); v < worst {
				worst, at = v, [2]int{tx, ty}
			}
		}
	}
	return worst, at
}
