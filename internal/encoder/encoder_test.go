package encoder

import (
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
