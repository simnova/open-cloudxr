//go:build darwin

package encoder

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"testing"
	"time"
)

type replayFrame struct {
	I      int     `json:"i"`
	TMs    float64 `json:"tMs"`
	YawDeg float64 `json:"yawDeg"`
	LatM   float64 `json:"latM"`
}

type replayFile struct {
	Frames90Hz []replayFrame `json:"frames90Hz"`
}

func poseForReplay(yawDeg, latM float64, eye int) (c2w, proj [16]float32) {
	rad := yawDeg * math.Pi / 180.0
	c := float32(math.Cos(rad))
	s := float32(math.Sin(rad))
	ipd := float32(-0.032)
	if eye == 1 {
		ipd = 0.032
	}
	c2w = [16]float32{
		c, 0, -s, 0,
		0, 1, 0, 0,
		s, 0, c, 0,
		float32(latM) + c*ipd, 1.60, -s * ipd, 1,
	}
	proj = [16]float32{
		0.85, 0, 0, 0,
		0, 0.85, 0, 0,
		-0.24, -0.19, -1.001, -1.0,
		0, 0, -0.10005, 0,
	}
	if eye == 1 {
		proj[8] = 0.24
	}
	return c2w, proj
}

func percentile(xs []float64, p float64) float64 {
	if len(xs) == 0 {
		return 0
	}
	cp := append([]float64(nil), xs...)
	sort.Float64s(cp)
	idx := int(math.Floor(p * float64(len(cp)-1)))
	if idx < 0 {
		idx = 0
	}
	if idx >= len(cp) {
		idx = len(cp) - 1
	}
	return cp[idx]
}

// TestReplayHeadMovementsBenchmark replays real 90 Hz head-movement traces
// (STILL_HOLD + FAST_PAN + LATERAL_SWAY) through the live Metal 3D demo shader
// and dual Apple Silicon VideoToolbox HEVC encoders comparing uniform (k=0.0)
// vs analytical Möbius foveated rendering (k=0.35).
// Run explicitly with: OPENCLOUDXR_REPLAY_BENCH=1 go test -v -run TestReplayHeadMovementsBenchmark ./internal/encoder
func TestReplayHeadMovementsBenchmark(t *testing.T) {
	if os.Getenv("OPENCLOUDXR_REPLAY_BENCH") != "1" {
		t.Skip("set OPENCLOUDXR_REPLAY_BENCH=1 to run live Apple Silicon Metal+HEVC replay benchmark")
	}

	raw, err := os.ReadFile(filepath.Join("..", "controller", "testdata", "replay-120s.json"))
	if err != nil {
		t.Fatalf("read replay trace: %v", err)
	}
	var rf replayFile
	if unmarshalErr := json.Unmarshal(raw, &rf); unmarshalErr != nil {
		t.Fatalf("parse replay trace: %v", unmarshalErr)
	}

	// Sample 450 frames across STILL_HOLD (0..149), FAST_PAN (2688..2837), and LATERAL_SWAY (3400..3549).
	var sample []replayFrame
	sample = append(sample, rf.Frames90Hz[0:150]...)
	sample = append(sample, rf.Frames90Hz[2688:2838]...)
	sample = append(sample, rf.Frames90Hz[3400:3550]...)

	runArm := func(name string, fovK float32, bitrateMbps int) {
		var mu sync.Mutex
		submitTimes := make(map[uint64]time.Time, len(sample))
		doneCount := make(map[uint64]int, len(sample))
		var e2eMs []float64
		var totalBytes uint64

		cfg := DefaultConfig()
		cfg.Raster = Raster1792x1792
		cfg.BitrateMbpsPerEye = bitrateMbps
		enc, openErr := Open(cfg, func(f EncodedFrame) {
			now := time.Now()
			mu.Lock()
			totalBytes += uint64(len(f.AU))
			doneCount[f.PairID]++
			if doneCount[f.PairID] == 2 {
				if t0, ok := submitTimes[f.PairID]; ok {
					e2eMs = append(e2eMs, float64(now.Sub(t0).Microseconds())/1000.0)
				}
			}
			mu.Unlock()
		})
		if openErr != nil {
			t.Fatalf("%s: encoder.Open: %v", name, openErr)
		}

		ticker := time.NewTicker(time.Second / 90)
		defer ticker.Stop()
		var renderMs []float64
		var dropped int
		for i, fr := range sample {
			<-ticker.C
			pairID := uint64(i + 1)
			lC2W, lProj := poseForReplay(fr.YawDeg, fr.LatM, 0)
			rC2W, rProj := poseForReplay(fr.YawDeg, fr.LatM, 1)
			scene := DemoSceneParams{
				TimeSec:    float32(fr.TMs / 1000.0),
				FovK:       fovK,
				FovCx:      0.5,
				FovCy:      0.5,
				TeleX:      0.2,
				TeleZ:      -2.0,
				TeleActive: i%90 < 45,
				Hands: [2]HandState{
					{Mode: 1, Grip: [3]float32{-0.28, 1.15, -0.45}, Aim: [3]float32{0.08, 0.05, -0.99}, Trigger: 0.3},
					{Mode: 2, Grip: [3]float32{0.28, 1.18, -0.45}, Aim: [3]float32{-0.08, 0.05, -0.99}, Trigger: 0.8,
						Tips: [5][4]float32{
							{0.24, 1.22, -0.49, 1}, {0.26, 1.25, -0.52, 1},
							{0.28, 1.26, -0.53, 1}, {0.30, 1.25, -0.52, 1}, {0.32, 1.23, -0.50, 1},
						}},
				},
			}
			t0 := time.Now()
			mu.Lock()
			submitTimes[pairID] = t0
			mu.Unlock()
			if subErr := enc.SubmitDemoPair(pairID, int64(i)*11111, scene, lC2W, lProj, rC2W, rProj); subErr != nil {
				dropped++
				continue
			}
			renderMs = append(renderMs, float64(time.Since(t0).Microseconds())/1000.0)
		}
		_ = enc.Close()

		mu.Lock()
		mbpsPerEye := (float64(totalBytes) * 8.0 / 2.0) / (float64(len(sample)) / 90.0) / 1e6
		p50R, p95R, p99R := percentile(renderMs, 0.50), percentile(renderMs, 0.95), percentile(renderMs, 0.99)
		p50E, p95E, p99E := percentile(e2eMs, 0.50), percentile(e2eMs, 0.95), percentile(e2eMs, 0.99)
		mu.Unlock()

		t.Logf("[%s] submitted=%d/%d dropped=%d fovK=%.2f | Metal+Submit p50=%.2fms p95=%.2fms p99=%.2fms | Full Render+Encode p50=%.2fms p95=%.2fms p99=%.2fms | %.2f Mbps/eye",
			name, len(renderMs), len(sample), dropped, fovK, p50R, p95R, p99R, p50E, p95E, p99E, mbpsPerEye)
	}

	runArm("Uniform-4xMSAA-45Mbps", 0.0, 45)
	runArm("Foveated-k035-4xMSAA-45Mbps", 0.35, 45)
	runArm("Foveated-k045-4xMSAA-45Mbps", 0.45, 45)
}
