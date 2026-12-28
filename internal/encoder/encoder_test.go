package encoder

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/simnova/open-cloudxr/internal/encoder/shaders"
)

func TestDefaultConfigValid(t *testing.T) {
	cfg := DefaultConfig()
	if err := cfg.Validate(); err != nil {
		t.Fatalf("DefaultConfig() invalid: %v", err)
	}
	w, h, err := cfg.Raster.Dimensions()
	if err != nil || w != 1792 || h != 1792 {
		t.Fatalf("Dimensions = (%d,%d,%v), want (1792,1792,nil)", w, h, err)
	}
}

func TestConfigValidationRejectsBadInputs(t *testing.T) {
	bad := DefaultConfig()
	bad.FPS = 60
	if err := bad.Validate(); err == nil {
		t.Fatal("expected error for fps=60")
	}

	bad = DefaultConfig()
	bad.BitrateMbpsPerEye = 4
	if err := bad.Validate(); err == nil {
		t.Fatal("expected error for bitrate=4")
	}

	bad = DefaultConfig()
	bad.Raster = Raster(99)
	if err := bad.Validate(); err == nil {
		t.Fatal("expected error for unknown raster")
	}
}

func TestEmbeddedShadersPresent(t *testing.T) {
	if len(shaders.BGRANV12) == 0 || !strings.Contains(string(shaders.BGRANV12), "kernel void") {
		t.Fatal("embedded bgra_nv12.metal missing kernel")
	}
	if len(shaders.FoveatedBGRANV12) == 0 || !strings.Contains(string(shaders.FoveatedBGRANV12), "kernel void") {
		t.Fatal("embedded foveated_bgra_nv12.metal missing kernel")
	}
}

func TestSceneStatsMeans(t *testing.T) {
	if (SceneStats{GPUEye0SumMs: 5}).MeanGPUPairMs() != 0 {
		t.Fatal("mean with zero pairs must be 0")
	}
	warm := SceneStats{RenderedPairs: 2, GPUEye0SumMs: 100, GPUEye1SumMs: 10}
	end := SceneStats{RenderedPairs: 6, GPUEye0SumMs: 112, GPUEye1SumMs: 18}
	d := end.Since(warm)
	if d.RenderedPairs != 4 || d.MeanGPUEye0Ms() != 3 || d.MeanGPUEye1Ms() != 2 || d.MeanGPUPairMs() != 5 {
		t.Fatalf("unexpected warmup-relative stats: %+v", d)
	}
	b, err := json.Marshal(end)
	if err != nil || !strings.Contains(string(b), `"gpu_eye0_sum_ms":112`) {
		t.Fatalf("json = %s, %v", b, err)
	}
}
