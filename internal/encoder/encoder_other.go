//go:build !darwin

package encoder

// Linux/Windows (!darwin) encoder Session: a thin wrapper around the
// platform-neutral crossSession core (cross_platform.go + ffmpeg_encoder.go).
// Backend auto-detection priority: NVIDIA NVENC (hevc_nvenc) -> Linux VA-API
// (hevc_vaapi) -> Intel QSV (hevc_qsv) -> software libx265 -> pure-Go
// synthetic Annex-B test-double when ffmpeg is unavailable or a detected
// hardware encoder fails to initialise.
//
// There is no GPU scene renderer on !darwin yet, so SubmitDemoPair /
// SubmitScenePair encode the synthetic test pattern (like Darwin's
// SubmitSyntheticPair); LoadScene is unsupported here. The Darwin
// Metal/VideoToolbox backend (encoder_darwin.go) is unaffected.

import (
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
)

// ErrBusy is returned when the encoder drops a pair due to in-flight
// backpressure (latest-frame-wins; never queued).
var ErrBusy = errors.New("encoder: busy (pair dropped)")

// Session owns a live cross-platform dual-eye HEVC encoder session.
type Session struct {
	core *crossSession
}

// Open initializes a cross-platform dual-eye HEVC encoder session, selecting
// the best available backend (NVENC/VA-API/QSV/libx265 via ffmpeg, else the
// synthetic Annex-B test-double).
func Open(cfg Config, onFrame FrameHandler) (*Session, error) {
	core, err := openCrossPlatform(cfg, onFrame)
	if err != nil {
		return nil, err
	}
	return &Session{core: core}, nil
}

func (s *Session) usable() bool { return s != nil && s.core != nil }

// StartupReport describes the selected backend and detection detail.
func (s *Session) StartupReport() string {
	if !s.usable() {
		return ""
	}
	return s.core.startupReport()
}

// IsBusy reports whether a stereo pair is still in flight.
func (s *Session) IsBusy() bool {
	if !s.usable() {
		return false
	}
	return s.core.isBusy()
}

// SubmitSyntheticPair encodes a synthetic stereo test-pattern pair through
// both eyes of the selected backend.
func (s *Session) SubmitSyntheticPair(pairID uint64, ptsMicros int64) error {
	if !s.usable() {
		return ErrUnsupportedPlatform
	}
	return s.core.submitPair(pairID, ptsMicros)
}

// SubmitDemoPair has no GPU renderer on !darwin; the camera/scene arguments
// are accepted for API compatibility and the synthetic test pattern is
// encoded instead (identical admission/frame contract to Darwin).
func (s *Session) SubmitDemoPair(pairID uint64, ptsMicros int64, scene DemoSceneParams,
	leftC2W, leftProj, rightC2W, rightProj [16]float32) error {
	if !s.usable() {
		return ErrUnsupportedPlatform
	}
	return s.core.submitPair(pairID, ptsMicros)
}

// LoadScene is unsupported on !darwin: there is no Metal/Vulkan scene
// renderer in the cross-platform backend yet.
func (s *Session) LoadScene(scenePath string) error {
	if !s.usable() {
		return ErrUnsupportedPlatform
	}
	return fmt.Errorf("%w: .cxrscene rendering requires the macOS Metal backend (darwin); %s/%s has no scene renderer", ErrUnsupportedPlatform, runtime.GOOS, runtime.GOARCH)
}

// LoadSceneWithOptions is unsupported on !darwin for the same reason as LoadScene.
func (s *Session) LoadSceneWithOptions(scenePath string, opts SceneOptions) error {
	if err := opts.Validate(); err != nil {
		return err
	}
	return s.LoadScene(scenePath)
}

// EnableSceneStageTiming is unsupported on !darwin (no scene renderer).
func (s *Session) EnableSceneStageTiming() error {
	return ErrUnsupportedPlatform
}

// SceneStats always reports false on !darwin (no scene renderer).
func (s *Session) SceneStats() (SceneStats, bool) {
	return SceneStats{}, false
}

// CopyLastSceneLuma is unsupported on !darwin (no scene renderer).
func (s *Session) CopyLastSceneLuma(eye int) ([]byte, int, int, error) {
	return nil, 0, 0, ErrUnsupportedPlatform
}

// SubmitScenePair is unsupported on !darwin for the same reason as LoadScene.
func (s *Session) SubmitScenePair(pairID uint64, ptsMicros int64, scene DemoSceneParams,
	leftC2W, leftProj, rightC2W, rightProj [16]float32) error {
	if !s.usable() {
		return ErrUnsupportedPlatform
	}
	return fmt.Errorf("%w: .cxrscene rendering requires the macOS Metal backend (darwin); %s/%s has no scene renderer", ErrUnsupportedPlatform, runtime.GOOS, runtime.GOARCH)
}

// SetBitrateDRL updates the per-eye target bitrate (honoured live by the
// synthetic backend; recorded by the ffmpeg backend).
func (s *Session) SetBitrateDRL(eye, bps, drlBytes int, drlSec float64) error {
	if !s.usable() {
		return ErrUnsupportedPlatform
	}
	return s.core.setBitrateDRL(eye, bps, drlBytes, drlSec)
}

// SetMaxQP updates the per-eye maximum QP ceiling.
func (s *Session) SetMaxQP(eye, maxQP int) error {
	if !s.usable() {
		return ErrUnsupportedPlatform
	}
	return s.core.setMaxQP(eye, maxQP)
}

// RequestKeyframe forces an IDR on the next admitted pair (synthetic backend)
// and bumps the codec epoch.
func (s *Session) RequestKeyframe() {
	if !s.usable() {
		return
	}
	s.core.requestKeyframe()
}

// AckLTRToken is a no-op on !darwin (no VT LTR backend). Returns false so the
// caller can treat it as "not accepted".
func (s *Session) AckLTRToken(eye int, token int64) bool {
	return false
}

// RequestLTRRecovery is a no-op on !darwin. Returns false so the caller falls
// back to RequestKeyframe().
func (s *Session) RequestLTRRecovery(eye int) bool {
	return false
}

// Stats returns a thread-safe snapshot of encoder telemetry.
func (s *Session) Stats() Stats {
	if !s.usable() {
		return Stats{}
	}
	return s.core.stats()
}

// Close drains/releases the backend. It is idempotent.
func (s *Session) Close() error {
	if !s.usable() {
		return nil
	}
	return s.core.close()
}

// ProbeHardware reports the detected cross-platform backend. Unlike the
// Darwin probe it runs no GPU topology benchmark: it only resolves ffmpeg
// and its encoder list (bounded, cached by the OS process table).
func ProbeHardware() (*CapabilityProfile, []byte, error) {
	info := defaultBackendDetector().detect()
	prof := &CapabilityProfile{}
	prof.Device.BrandString = fmt.Sprintf("%s/%s cross-platform (ffmpeg backend: %s)", runtime.GOOS, runtime.GOARCH, info.Backend)
	prof.Device.NCPU = runtime.NumCPU()
	prof.GPU.Present = info.Backend.IsHardware()
	prof.GPU.Name = info.Backend.String()
	prof.HEVC1792.Available = info.Backend.IsHardware() || info.Backend == BackendLibX265
	if prof.HEVC1792.Available {
		prof.HEVC1792.CreateStatus = 0
	} else {
		prof.HEVC1792.CreateStatus = -1
	}
	prof.Topology.Verdict = info.Backend.String()
	prof.Thermal.StateName = "unknown (" + runtime.GOOS + ")"
	data, err := json.Marshal(prof)
	if err != nil {
		return prof, nil, err
	}
	return prof, data, nil
}
