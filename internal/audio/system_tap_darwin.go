//go:build darwin

package audio

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Foundation -framework CoreAudio -framework AudioToolbox -framework CoreFoundation
#include <stdint.h>
#include <stddef.h>
int ocxr_sysaudio_open(char* errBuf, size_t errCap);
int ocxr_sysaudio_read_10ms(int16_t* dst960);
void ocxr_sysaudio_close(void);
int ocxr_sysaudio_samplerate(void);
*/
import "C"
import (
	"errors"
	"unsafe"
)

// SystemTap captures live macOS desktop stereo audio via CoreAudio Process Tap
// (macOS 14.2+) and outputs 10 ms 48 kHz interleaved PCM16 blocks with zero
// third-party virtual audio drivers.
type SystemTap struct{}

// OpenSystemTap starts a global macOS 14.2+ CoreAudio Process Tap.
func OpenSystemTap() (*SystemTap, error) {
	var buf [512]byte
	rc := C.ocxr_sysaudio_open((*C.char)(unsafe.Pointer(&buf[0])), C.size_t(len(buf)))
	if rc != 0 {
		return nil, errors.New("audio: " + C.GoString((*C.char)(unsafe.Pointer(&buf[0]))))
	}
	return &SystemTap{}, nil
}

// ReadStereo10ms reads 480 stereo frames (960 interleaved int16 samples = 10 ms
// at 48 kHz) into dst. Returns true when a full live frame was read (false when
// zero-padded due to silence/underrun). A backlog left by startup or a host stall
// is skipped so playout stays near live; sysaudio_ring.h documents the bound.
func (t *SystemTap) ReadStereo10ms(dst *[FrameSamples10ms * 2]int16) bool {
	if t == nil {
		return false
	}
	return C.ocxr_sysaudio_read_10ms((*C.int16_t)(unsafe.Pointer(&dst[0]))) == 0
}

// SampleRate returns the output sample rate (48000 Hz) while active, or 0 if closed.
func (t *SystemTap) SampleRate() int {
	if t == nil {
		return 0
	}
	return int(C.ocxr_sysaudio_samplerate())
}

// Close stops the IOProc and destroys the private aggregate device and process tap.
func (t *SystemTap) Close() {
	if t != nil {
		C.ocxr_sysaudio_close()
	}
}
