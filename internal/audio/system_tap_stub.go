//go:build !darwin

package audio

import "errors"

// ErrSystemAudioUnsupported is returned on platforms without native system audio tap support.
var ErrSystemAudioUnsupported = errors.New("audio: native --system-audio requires macOS 14.2+ CoreAudio Process Tap")

// SystemTap is a stub on non-macOS hosts.
type SystemTap struct{}

// OpenSystemTap returns ErrSystemAudioUnsupported on non-macOS hosts.
func OpenSystemTap() (*SystemTap, error) {
	return nil, ErrSystemAudioUnsupported
}

// ReadStereo10ms is a no-op on non-macOS hosts.
func (t *SystemTap) ReadStereo10ms(dst *[FrameSamples10ms * 2]int16) bool { return false }

// SampleRate returns 0 on non-macOS hosts.
func (t *SystemTap) SampleRate() int { return 0 }

// Close is a no-op on non-macOS hosts.
func (t *SystemTap) Close() {}
