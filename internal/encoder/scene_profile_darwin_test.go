//go:build darwin

package encoder

import (
	"errors"
	"math"
	"os"
	"strconv"
	"testing"
	"time"
)

// TestSceneStageProfile prints where scene GPU time goes at several render
// scales. It is a measurement, not a check, so it only runs on request:
//
//	OPENCLOUDXR_PROFILE_SCENE=/path/to/x.cxrscene go test -run TestSceneStageProfile -v ./internal/encoder
func TestSceneStageProfile(t *testing.T) {
	path := os.Getenv("OPENCLOUDXR_PROFILE_SCENE")
	if path == "" {
		t.Skip("set OPENCLOUDXR_PROFILE_SCENE to a .cxrscene to profile")
	}
	rounds := 3
	if v, err := strconv.Atoi(os.Getenv("OPENCLOUDXR_PROFILE_ROUNDS")); err == nil && v > 0 {
		rounds = v
	}
	cases := []struct {
		name string
		opts SceneOptions
	}{
		{"native", SceneOptions{Upscale: SceneUpscaleConfig{Mode: UpscaleOff}}},
		{"lod-0.5px", SceneOptions{Upscale: SceneUpscaleConfig{Mode: UpscaleOff}, LODErrorPx: 0.5}},
		{"lod-1px", SceneOptions{Upscale: SceneUpscaleConfig{Mode: UpscaleOff}, LODErrorPx: 1}},
		{"lod-2px", SceneOptions{Upscale: SceneUpscaleConfig{Mode: UpscaleOff}, LODErrorPx: 2}},
		{"spatial-0.67", SceneOptions{Upscale: SceneUpscaleConfig{Mode: UpscaleSpatial, RenderScale: 0.67}}},
	}
	// Interleave the cases so drifting machine load does not favor one of them.
	for round := 1; round <= rounds; round++ {
		for _, paced := range []bool{true, false} {
			for _, tc := range cases {
				st := profileScene(t, path, tc.opts, paced)
				n := float64(st.RenderedPairs)
				t.Logf("round=%d paced=%-5v %-13s sum=%6.2f wall=%6.2f | vertex=%6.2f fragment=%5.2f upscale=%5.2f resolve=%5.2f ms/pair | %.2fM tris/pair, LOD build %.0f ms",
					round, paced, tc.name, st.MeanGPUPairMs(), st.MeanGPUPairWallMs(),
					st.StageVertexSumMs/n, st.StageFragmentSumMs/n, st.StageUpscaleSumMs/n, st.StageResolveSumMs/n, st.MeanTrisPerPair()/1e6, st.LODBuildMs)
			}
		}
	}
}

func profileScene(t *testing.T, path string, opts SceneOptions, paced bool) SceneStats {
	t.Helper()
	sess, err := Open(DefaultConfig(), func(EncodedFrame) {})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = sess.Close() }()
	if err := sess.LoadSceneWithOptions(path, opts); err != nil {
		t.Fatalf("LoadSceneWithOptions: %v", err)
	}
	if err := sess.EnableSceneStageTiming(); err != nil {
		t.Skipf("stage timing: %v", err)
	}
	const near, far = 0.1, 100.0
	proj := [16]float32{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -(far + near) / (far - near), -1, 0, 0, -(2 * far * near) / (far - near), 0}
	const warmup, frames = 30, 150
	var before SceneStats
	next := time.Now()
	for i := 0; i < warmup+frames; i++ {
		if i == warmup {
			before, _ = sess.SceneStats()
		}
		tSec := float64(i) / 90
		yaw := 0.15 * math.Sin(tSec*0.8)
		cy, sy := float32(math.Cos(yaw)), float32(math.Sin(yaw))
		eye := func(x float32) [16]float32 {
			return [16]float32{cy, 0, -sy, 0, 0, 1, 0, 0, sy, 0, cy, 0, x * cy, 1.6, -x * sy, 1}
		}
		scene := DemoSceneParams{TimeSec: float32(tSec), FovCx: 0.5, FovCy: 0.5}
		if err := sess.SubmitScenePair(uint64(i+1), int64(i)*11111, scene, eye(-0.032), proj, eye(0.032), proj); err != nil && !errors.Is(err, ErrBusy) {
			t.Fatalf("SubmitScenePair: %v", err)
		}
		if paced {
			next = next.Add(time.Second / 90)
			time.Sleep(time.Until(next))
		}
	}
	after, _ := sess.SceneStats()
	return after.Since(before)
}
