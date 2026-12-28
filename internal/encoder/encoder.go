// Package encoder provides the Apple Silicon dual-eye VideoToolbox HEVC
// hardware encoder and Metal capability prober.
//
// On macOS (darwin), it links directly via CGO against Apple's VideoToolbox,
// Metal, CoreVideo, and IOSurface frameworks with Metal shaders embedded into
// the single executable.
package encoder

import (
	"errors"
	"fmt"
)

// ErrUnsupportedPlatform is returned on hosts whose native GPU encoder backend
// has not been implemented yet. macOS (Apple Silicon Metal + VideoToolbox) is
// the first production backend in v0.1; Windows (D3D12/NVENC/AMF/QSV) and
// Linux (Vulkan Video/VA-API/NVENC) backends are planned via OS build tags.
var ErrUnsupportedPlatform = errors.New("encoder: native GPU backend not yet implemented for this OS (macOS Apple Silicon supported in v0.1; Windows/Linux planned)")

// Raster selects one of the native per-eye stereo encode resolutions.
type Raster int

const (
	// Raster1680x1760 is the Quest 3 default native eye raster.
	Raster1680x1760 Raster = 0
	// Raster1792x1792 is the balanced high-sharpness square stereo raster.
	Raster1792x1792 Raster = 1
	// Raster2048x2048 is the Quest 3 OpenXR-parity high-resolution square raster.
	Raster2048x2048 Raster = 2
	// Raster2176x2176 is the ultra-sharp supersampled stereo raster.
	Raster2176x2176 Raster = 3
)

// FoveatedEncodeWH is the NV12/HEVC size used when FoveatedEncode is set on
// Raster1792x1792. 1536 is divisible by 64 (NV12 chroma 768x768).
const FoveatedEncodeWH = 1536

// Dimensions returns the width and height in pixels for the raster.
func (r Raster) Dimensions() (width, height int, err error) {
	switch r {
	case Raster1680x1760:
		return 1680, 1760, nil
	case Raster1792x1792:
		return 1792, 1792, nil
	case Raster2048x2048:
		return 2048, 2048, nil
	case Raster2176x2176:
		return 2176, 2176, nil
	default:
		return 0, 0, errors.New("encoder: unsupported raster")
	}
}

// Config configures a dual-eye VideoToolbox HEVC encoder session.
type Config struct {
	Raster            Raster
	BitrateMbpsPerEye int  // 8..60 when LowLatencyRTVC is enabled (default 15)
	FPS               int  // must be 90
	LowLatencyRTVC    bool // use hevc.rtvc + BaseFrameQP still-hold pulses (recommended)
	StillQPPulse      bool // enable alternating-eye still-hold quality refresh
	RealtimeMode      int  // 0 = driver default, 1 = force true, 2 = force false
	// FoveatedEncode decouples the NV12/HEVC size from the Metal raster when
	// Raster is 1792x1792 and foveation is active: the GPU still shades
	// 1792x1792 4x MSAA HDR, and VideoToolbox encodes 1536x1536 (Möbius k
	// applied in the resolve). Other rasters, and foveation off, keep
	// encW == renderW.
	FoveatedEncode bool
	// EnableLTR opts in to VideoToolbox Long-Term Reference recovery (Apple
	// Silicon, low-latency rtvc only). Default false keeps legacy behavior.
	EnableLTR bool
}

// DefaultConfig returns the recommended Apple Silicon hevc.rtvc configuration.
func DefaultConfig() Config {
	return Config{
		Raster:            Raster1792x1792,
		BitrateMbpsPerEye: 15,
		FPS:               90,
		LowLatencyRTVC:    true,
		StillQPPulse:      true,
		RealtimeMode:      0,
	}
}

// EncodeDimensions is the VideoToolbox / Q72S NV12 size. The Metal raster
// stays at Raster.Dimensions(). FoveatedEncode only shrinks 1792x1792.
func (c Config) EncodeDimensions() (width, height int, err error) {
	w, h, err := c.Raster.Dimensions()
	if err != nil {
		return 0, 0, err
	}
	if c.FoveatedEncode && c.Raster == Raster1792x1792 {
		return FoveatedEncodeWH, FoveatedEncodeWH, nil
	}
	return w, h, nil
}

// Validate checks Config fields before touching hardware.
func (c Config) Validate() error {
	if _, _, err := c.EncodeDimensions(); err != nil {
		return err
	}
	if c.FPS != 90 {
		return errors.New("encoder: fps must be 90")
	}
	if c.LowLatencyRTVC {
		if c.BitrateMbpsPerEye < 8 || c.BitrateMbpsPerEye > 100 {
			return errors.New("encoder: bitrate_mbps_per_eye must be in [8, 100]")
		}
	} else if c.BitrateMbpsPerEye < 25 || c.BitrateMbpsPerEye > 30 {
		return errors.New("encoder: non-rtvc bitrate_mbps_per_eye must be in [25, 30]")
	}
	if c.RealtimeMode < 0 || c.RealtimeMode > 2 {
		return errors.New("encoder: realtime_mode must be 0, 1, or 2")
	}
	return nil
}

// EncodedFrame is delivered to FrameHandler when VideoToolbox finishes an eye frame.
type EncodedFrame struct {
	Eye          int
	PairID       uint64
	PTSMicros    int64
	IsKey        bool
	CodecEpoch   uint32
	HVCC         []byte // decoder configuration record (present on key frames)
	AU           []byte // length-prefixed AVCC HEVC access unit
	TopDown      bool   // true when encoded row 0 is top of image (e.g. Chromium --url bridge)
	Status       int    // 0 on success; nonzero on VideoToolbox error or drop
	HasLTRToken  bool   // true when LTRToken carries a valid VT acknowledgment token
	LTRToken     int64  // VT RequireLTRAcknowledgementToken value; meaningful only when HasLTRToken is true
	IsLTRRefresh bool   // true when this frame was encoded with ForceLTRRefresh
}

// FrameHandler receives completed encoded eye frames from VideoToolbox threads.
// Implementations must be safe for concurrent invocation across eye 0 and eye 1.
type FrameHandler func(EncodedFrame)

// HandState describes one live 6-DoF WebXR controller or articulated hand in world space.
type HandState struct {
	Mode    int           // 0 = inactive, 1 = controller, 2 = hand
	Grip    [3]float32    // world palm/grip position
	Aim     [3]float32    // world unit aim direction
	Trigger float32       // 0..1 trigger or pinch strength
	Squeeze float32       // 0..1 grip squeeze
	Stick   [2]float32    // thumbstick X, Y in [-1, 1]
	Buttons uint8         // Touch v3 button bitmask (stick/X-A/Y-B pressed+touched)
	Tips    [5][4]float32 // thumb, index, middle, ring, pinky -> (x, y, z, valid)
}

// DemoSceneParams drives the built-in 6-DoF Metal 3D stereo VR demo shader.
type DemoSceneParams struct {
	TimeSec    float32
	FovK       float32 // 0 = uniform, 0.35 = Quest 3 Tier-1 analytical Möbius foveation
	FovCx      float32 // default 0.5
	FovCy      float32 // default 0.5
	TeleX      float32
	TeleZ      float32
	TeleActive bool
	Hands      [2]HandState // 0 = left, 1 = right
}

// UpscaleMode selects the optional .cxrscene render upscaler.
type UpscaleMode string

const (
	// UpscaleOff renders natively at the full raster (default).
	UpscaleOff UpscaleMode = "off"
	// UpscaleSpatial renders at a reduced size and upscales with Apple MetalFX.
	UpscaleSpatial UpscaleMode = "spatial"
)

// ParseUpscaleMode parses an --upscale value ("off" or "spatial").
func ParseUpscaleMode(s string) (UpscaleMode, error) {
	switch m := UpscaleMode(s); m {
	case UpscaleOff, UpscaleSpatial:
		return m, nil
	default:
		return "", fmt.Errorf("encoder: unknown upscale mode %q (expected off or spatial)", s)
	}
}

// SceneUpscaleConfig configures optional MetalFX upscaling for a .cxrscene.
type SceneUpscaleConfig struct {
	Mode          UpscaleMode
	RenderScale   float64 // 0 = mode default (1.0 off, 0.67 spatial), else [0.5, 1.0]; ignored when off
	ForceFallback bool    // force the native fallback path (tests)
}

// Validate checks the upscale mode and render scale.
func (c SceneUpscaleConfig) Validate() error {
	if _, err := ParseUpscaleMode(string(c.Mode)); err != nil {
		return err
	}
	// Written as a negated range so NaN is rejected too.
	if c.RenderScale != 0 && !(c.RenderScale >= 0.5 && c.RenderScale <= 1.0) {
		return fmt.Errorf("encoder: render scale must be 0 (default) or in [0.5, 1.0], got %v", c.RenderScale)
	}
	return nil
}

// SceneOptions configures how a .cxrscene is rendered. The zero value is native
// resolution with full geometry.
type SceneOptions struct {
	Upscale SceneUpscaleConfig
	// LODErrorPx > 0 lets dense opaque meshes use simplified geometry whose
	// vertices move at most about this many render pixels. 0 = full geometry.
	LODErrorPx float64
}

// MaxLODErrorPx bounds SceneOptions.LODErrorPx; more is visibly wrong.
const MaxLODErrorPx = 8

// Validate checks the upscaling config and the LOD error.
func (o SceneOptions) Validate() error {
	if err := o.Upscale.Validate(); err != nil {
		return err
	}
	// Written as a negated range so NaN is rejected too.
	if !(o.LODErrorPx >= 0 && o.LODErrorPx <= MaxLODErrorPx) {
		return fmt.Errorf("encoder: LOD error must be in [0, %d] pixels, got %v", MaxLODErrorPx, o.LODErrorPx)
	}
	return nil
}

// SceneStats snapshots .cxrscene renderer dimensions, upscaling state, and
// per-eye GPU timing. Each eye's GPU time covers render, optional upscale, and
// NV12 resolve; eye 0 of the first pair also includes the shadow map build.
type SceneStats struct {
	UpscaleMode   UpscaleMode `json:"upscale_mode"`
	UpscaleActive bool        `json:"upscale_active"`
	FallbackUsed  bool        `json:"fallback_used"`
	InternalW     int         `json:"internal_w"`
	InternalH     int         `json:"internal_h"`
	OutputW       int         `json:"output_w"`
	OutputH       int         `json:"output_h"`
	EncW          int         `json:"enc_w"`
	EncH          int         `json:"enc_h"`
	RenderedPairs uint64      `json:"rendered_pairs"`
	GPUEye0LastMs float64     `json:"gpu_eye0_last_ms"`
	GPUEye1LastMs float64     `json:"gpu_eye1_last_ms"`
	GPUEye0SumMs  float64     `json:"gpu_eye0_sum_ms"`
	GPUEye1SumMs  float64     `json:"gpu_eye1_sum_ms"`

	// First GPU start to last GPU end; less than eye0+eye1 when the eyes overlap.
	GPUPairWallSumMs float64 `json:"gpu_pair_wall_sum_ms"`

	// Per-stage sums over both eyes, only with EnableSceneStageTiming.
	StageTiming        bool    `json:"stage_timing"`
	StageVertexSumMs   float64 `json:"stage_vertex_sum_ms"`
	StageFragmentSumMs float64 `json:"stage_fragment_sum_ms"`
	StageUpscaleSumMs  float64 `json:"stage_upscale_sum_ms"`
	StageResolveSumMs  float64 `json:"stage_resolve_sum_ms"`

	LODErrorPx    float64 `json:"lod_error_px"` // 0 = off
	LODBuildMs    float64 `json:"lod_build_ms"`
	SubmittedTris uint64  `json:"submitted_tris"` // both eyes, all pairs
}

// MeanGPUEye0Ms is the mean left-eye GPU time per rendered pair.
func (s SceneStats) MeanGPUEye0Ms() float64 { return s.perPair(s.GPUEye0SumMs) }

// MeanGPUEye1Ms is the mean right-eye GPU time per rendered pair.
func (s SceneStats) MeanGPUEye1Ms() float64 { return s.perPair(s.GPUEye1SumMs) }

// MeanGPUPairMs is the mean summed GPU time of both eyes per rendered pair.
func (s SceneStats) MeanGPUPairMs() float64 { return s.perPair(s.GPUEye0SumMs + s.GPUEye1SumMs) }

// MeanGPUPairWallMs is the mean GPU time from the pair's first start to last end.
func (s SceneStats) MeanGPUPairWallMs() float64 { return s.perPair(s.GPUPairWallSumMs) }

// MeanTrisPerPair is the mean scene triangles submitted for both eyes together.
func (s SceneStats) MeanTrisPerPair() float64 { return s.perPair(float64(s.SubmittedTris)) }

func (s SceneStats) perPair(sum float64) float64 {
	if s.RenderedPairs == 0 {
		return 0
	}
	return sum / float64(s.RenderedPairs)
}

// Since returns s with pair count and GPU sums relative to an earlier snapshot
// of the same scene, so means can exclude warmup frames.
func (s SceneStats) Since(earlier SceneStats) SceneStats {
	s.RenderedPairs -= earlier.RenderedPairs
	s.GPUEye0SumMs -= earlier.GPUEye0SumMs
	s.GPUEye1SumMs -= earlier.GPUEye1SumMs
	s.GPUPairWallSumMs -= earlier.GPUPairWallSumMs
	s.StageVertexSumMs -= earlier.StageVertexSumMs
	s.StageFragmentSumMs -= earlier.StageFragmentSumMs
	s.StageUpscaleSumMs -= earlier.StageUpscaleSumMs
	s.StageResolveSumMs -= earlier.StageResolveSumMs
	s.SubmittedTris -= earlier.SubmittedTris
	return s
}

// Stats snapshots monotonic encoder counters.
type Stats struct {
	AdmittedPairs uint64
	DroppedPairs  uint64
	AdmittedEye   [2]uint64
	CompletedEye  [2]uint64
	KeyEye        [2]uint64
	DroppedEye    [2]uint64
	BytesEye      [2]uint64
	Epoch         uint32
	Bad           bool
	Error         string
}

// VTPropertyResult is the status/value pair returned by VTSessionCopyProperty.
type VTPropertyResult struct {
	Status int `json:"status"`
	Value  any `json:"value"`
}

// BoolValue interprets Value as a boolean (accepting JSON bool or nonzero number).
func (r VTPropertyResult) BoolValue() bool {
	if r.Status != 0 || r.Value == nil {
		return false
	}
	switch v := r.Value.(type) {
	case bool:
		return v
	case float64:
		return v != 0
	default:
		return false
	}
}

// CapabilityProfile is the structured output of ProbeHardware().
type CapabilityProfile struct {
	Device struct {
		BrandString string `json:"brand_string"`
		NCPU        int    `json:"ncpu"`
		PerfCores   *int   `json:"perflevel0_physicalcpu"`
		EffCores    *int   `json:"perflevel1_physicalcpu"`
		MemSizeGB   uint64 `json:"memsize_gb"`
	} `json:"device"`
	GPU struct {
		Present       bool   `json:"present"`
		Name          string `json:"name"`
		CoreCount     *int   `json:"gpuCoreCount"`
		AppleFamily   int    `json:"appleFamily"`
		UnifiedMemory bool   `json:"hasUnifiedMemory"`
	} `json:"gpu"`
	HEVC1792 struct {
		Available           bool             `json:"available"`
		CreateStatus        int              `json:"create_status"`
		SupportsBaseFrameQP VTPropertyResult `json:"supportsBaseFrameQP"`
		MaxAllowedFrameQPSt int              `json:"maxAllowedFrameQP_set28_status"`
		EnableLTRStatus     int              `json:"enableLTR_setTrue_status"`
	} `json:"hevc1792"`
	Topology struct {
		Verdict string `json:"verdict"`
		LLRC    struct {
			Verdict     string  `json:"verdict"`
			SoloP50Ms   float64 `json:"solo_p50_ms"`
			DualS1P50Ms float64 `json:"dual_first_p50_ms"`
			DualS2P50Ms float64 `json:"dual_second_p50_ms"`
		} `json:"llrc"`
		Plain struct {
			Verdict     string  `json:"verdict"`
			SoloP50Ms   float64 `json:"solo_p50_ms"`
			DualS1P50Ms float64 `json:"dual_first_p50_ms"`
			DualS2P50Ms float64 `json:"dual_second_p50_ms"`
		} `json:"plain"`
	} `json:"topology"`
	Thermal struct {
		State     int    `json:"state"`
		StateName string `json:"stateName"`
	} `json:"thermal"`
}
