//go:build !darwin

package encoder

import "errors"

// ErrBusy is returned when the encoder drops a pair due to in-flight backpressure.
var ErrBusy = errors.New("encoder: busy (pair dropped)")

type Session struct{}

func Open(cfg Config, onFrame FrameHandler) (*Session, error) {
	return nil, ErrUnsupportedPlatform
}

func (s *Session) StartupReport() string { return "" }
func (s *Session) IsBusy() bool          { return false }
func (s *Session) SubmitSyntheticPair(pairID uint64, ptsMicros int64) error {
	return ErrUnsupportedPlatform
}
func (s *Session) SubmitDemoPair(pairID uint64, ptsMicros int64, scene DemoSceneParams,
	leftC2W, leftProj, rightC2W, rightProj [16]float32) error {
	return ErrUnsupportedPlatform
}
func (s *Session) LoadScene(scenePath string) error {
	return ErrUnsupportedPlatform
}
func (s *Session) SubmitScenePair(pairID uint64, ptsMicros int64, scene DemoSceneParams,
	leftC2W, leftProj, rightC2W, rightProj [16]float32) error {
	return ErrUnsupportedPlatform
}
func (s *Session) SetBitrateDRL(eye, bps, drlBytes int, drlSec float64) error {
	return ErrUnsupportedPlatform
}
func (s *Session) SetMaxQP(eye, maxQP int) error { return ErrUnsupportedPlatform }
func (s *Session) RequestKeyframe()              {}
func (s *Session) Stats() Stats                  { return Stats{} }
func (s *Session) Close() error                  { return nil }

func ProbeHardware() (*CapabilityProfile, []byte, error) {
	return nil, nil, ErrUnsupportedPlatform
}
