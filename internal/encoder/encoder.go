// Package encoder provides the Apple Silicon dual-eye VideoToolbox HEVC
// hardware encoder and Metal capability prober.
//
// On macOS (darwin), it links directly via CGO against Apple's VideoToolbox,
// Metal, CoreVideo, and IOSurface frameworks with Metal shaders embedded into
// the single executable.
package encoder

import "errors"

// Raster selects one of the native per-eye stereo encode resolutions.
type Raster int

const (
	// Raster1680x1760 is the Quest 3 default native eye raster.
	Raster1680x1760 Raster = 0
	// Raster1792x1792 is the high-sharpness square stereo raster (default).
	Raster1792x1792 Raster = 1
)

// Dimensions returns the width and height in pixels for the raster.
func (r Raster) Dimensions() (width, height int, err error) {
	switch r {
	case Raster1680x1760:
		return 1680, 1760, nil
	case Raster1792x1792:
		return 1792, 1792, nil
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

// Validate checks Config fields before touching hardware.
func (c Config) Validate() error {
	if _, _, err := c.Raster.Dimensions(); err != nil {
		return err
	}
	if c.FPS != 90 {
		return errors.New("encoder: fps must be 90")
	}
	if c.LowLatencyRTVC {
		if c.BitrateMbpsPerEye < 8 || c.BitrateMbpsPerEye > 60 {
			return errors.New("encoder: bitrate_mbps_per_eye must be in [8, 60]")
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
	Eye        int
	PairID     uint64
	PTSMicros  int64
	IsKey      bool
	CodecEpoch uint32
	HVCC       []byte // decoder configuration record (present on key frames)
	AU         []byte // length-prefixed AVCC HEVC access unit
	Status     int    // 0 on success; nonzero on VideoToolbox error or drop
}

// FrameHandler receives completed encoded eye frames from VideoToolbox threads.
// Implementations must be safe for concurrent invocation across eye 0 and eye 1.
type FrameHandler func(EncodedFrame)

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
