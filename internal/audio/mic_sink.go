package audio

import (
	"encoding/binary"
	"errors"
	"github.com/simnova/open-cloudxr/internal/recording"
	"io"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	// MicSinkSampleRate is the fixed rate of the Q72M microphone uplink.
	MicSinkSampleRate    = 48000
	micSinkChannels      = 1
	micSinkBitsPerSample = 16
	micSinkWAVHeaderSize = 44
	// micSinkPatchIntervalBytes is about 1 s of PCM16 audio (48000 samples).
	// WAV sinks refresh their on-disk sizes after this much new audio so a
	// killed server still leaves a playable recording, without patching on
	// every 10 ms packet.
	micSinkPatchIntervalBytes = MicSinkSampleRate * 2
)

// MicSink writes the 48 kHz mono microphone uplink as PCM16LE samples.
//
// When the path ends in ".wav" (case-insensitive) it emits a valid 44-byte
// RIFF/WAVE header on open and patches both the RIFF chunk size and the data
// chunk size on Close and periodically (about each 1 s of audio) during
// WritePCM16, so a recording stays playable if the process is killed. Any
// other path (regular file, FIFO, pipe) receives raw little-endian PCM16 with
// no header. Every method is safe for concurrent use.
type MicSink struct {
	KeptPath     string
	mu           sync.Mutex
	f            *os.File
	path         string
	wav          bool
	regular      bool
	dataBytes    int64
	patchedBytes int64 // dataBytes reflected (or last attempted) in the WAV header
	closed       bool
	scratch      []byte
}

// OpenMicSink creates (or truncates) path and prepares it for 48 kHz mono
// PCM16LE writes. A ".wav" path gets a placeholder RIFF header immediately so
// even a crashed process leaves a structurally valid file.
func OpenMicSink(path string) (*MicSink, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, errors.New("audio: empty mic sink path")
	}
	kept, err := recording.Keep(path)
	if err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, err
	}
	// Voice recordings are owner-only. The create mode above cannot grant
	// group/other access, but an existing regular file keeps its old mode,
	// so tighten it to 0600 before any audio is written. FIFOs, pipes and
	// devices are not regular files and must keep their mode.
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	if info.Mode().IsRegular() {
		if err := f.Chmod(0o600); err != nil {
			_ = f.Close()
			return nil, err
		}
	}
	m := &MicSink{KeptPath: kept, f: f, path: path, wav: strings.HasSuffix(strings.ToLower(path), ".wav"), regular: info.Mode().IsRegular()}
	if m.wav {
		if _, err := f.Write(m.wavHeader(0)); err != nil {
			_ = f.Close()
			return nil, err
		}
	}
	return m, nil
}

// Path returns the destination path passed to OpenMicSink.
func (m *MicSink) Path() string { return m.path }

// IsWAV reports whether this sink writes a RIFF/WAVE container.
func (m *MicSink) IsWAV() bool { return m.wav }

// IsRegularFile reports whether the output opened by OpenMicSink is a
// regular file, as opposed to a FIFO, pipe or device. It is captured at
// open time so later path replacement cannot change it.
func (m *MicSink) IsRegularFile() bool { return m.regular }

// wavHeader builds the canonical 44-byte PCM RIFF/WAVE header for dataLen
// bytes of 48 kHz mono 16-bit audio.
func (m *MicSink) wavHeader(dataLen uint32) []byte {
	h := make([]byte, micSinkWAVHeaderSize)
	blockAlign := uint16(micSinkChannels * micSinkBitsPerSample / 8)
	copy(h[0:4], "RIFF")
	binary.LittleEndian.PutUint32(h[4:8], 36+dataLen)
	copy(h[8:12], "WAVE")
	copy(h[12:16], "fmt ")
	binary.LittleEndian.PutUint32(h[16:20], 16) // fmt chunk size
	binary.LittleEndian.PutUint16(h[20:22], 1)  // PCM
	binary.LittleEndian.PutUint16(h[22:24], micSinkChannels)
	binary.LittleEndian.PutUint32(h[24:28], MicSinkSampleRate)
	binary.LittleEndian.PutUint32(h[28:32], MicSinkSampleRate*uint32(blockAlign))
	binary.LittleEndian.PutUint16(h[32:34], blockAlign)
	binary.LittleEndian.PutUint16(h[34:36], micSinkBitsPerSample)
	copy(h[36:40], "data")
	binary.LittleEndian.PutUint32(h[40:44], dataLen)
	return h
}

// patchWAVSizesLocked refreshes the RIFF size (offset 4) and data size
// (offset 40) to describe m.dataBytes. The caller must hold m.mu. It returns
// the first patch error encountered, if any.
func (m *MicSink) patchWAVSizesLocked() error {
	if !m.wav || m.f == nil {
		return nil
	}
	m.patchedBytes = m.dataBytes
	var firstErr error
	var size [4]byte
	binary.LittleEndian.PutUint32(size[:], uint32(36+m.dataBytes))
	if _, err := m.f.WriteAt(size[:], 4); err != nil {
		firstErr = err
	}
	binary.LittleEndian.PutUint32(size[:], uint32(m.dataBytes))
	if _, err := m.f.WriteAt(size[:], 40); err != nil && firstErr == nil {
		firstErr = err
	}
	return firstErr
}

// WritePCM16 appends mono int16 samples as little-endian PCM16. It returns the
// number of samples written. A closed sink returns os.ErrClosed.
func (m *MicSink) WritePCM16(samples []int16) (int, error) {
	if len(samples) == 0 {
		return 0, nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || m.f == nil {
		return 0, os.ErrClosed
	}
	need := len(samples) * 2
	if cap(m.scratch) < need {
		m.scratch = make([]byte, need)
	}
	buf := m.scratch[:need]
	for i, s := range samples {
		binary.LittleEndian.PutUint16(buf[i*2:i*2+2], uint16(s))
	}
	n, err := m.f.Write(buf)
	if n > 0 {
		m.dataBytes += int64(n)
	}
	if err != nil {
		return n / 2, err
	}
	if m.wav && m.dataBytes-m.patchedBytes >= micSinkPatchIntervalBytes {
		// Best-effort periodic patch: a failure here must not drop the
		// audio just written or fail this sample write. The attempt
		// still advances patchedBytes, so a persistently failing sink
		// is retried on the next ~1 s boundary, not every packet.
		_ = m.patchWAVSizesLocked()
	}
	return len(samples), nil
}

// SkipSilence adds samples of silence by moving ahead in the file. The gap
// reads back as zeros, and the cost does not depend on its length, so a long
// mute or a bogus timestamp cannot hold up the caller. The next write makes the
// gap part of the file. Only regular files support it.
func (m *MicSink) SkipSilence(samples int64) error {
	if samples <= 0 {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed || m.f == nil {
		return os.ErrClosed
	}
	if !m.regular {
		return errors.New("audio: silence can be skipped only in a regular file")
	}
	if _, err := m.f.Seek(samples*2, io.SeekCurrent); err != nil {
		return err
	}
	m.dataBytes += samples * 2
	return nil
}

// BytesWritten returns the number of PCM data bytes written so far (the WAV
// header is never included).
func (m *MicSink) BytesWritten() int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.dataBytes
}

// SamplesWritten returns the number of PCM16 samples written so far (the WAV
// header is never included).
func (m *MicSink) SamplesWritten() int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.dataBytes / 2
}

// Duration returns the playback duration of the PCM data written so far,
// based on 48 kHz mono PCM16 samples (the WAV header is never included).
func (m *MicSink) Duration() time.Duration {
	m.mu.Lock()
	defer m.mu.Unlock()
	return time.Duration(m.dataBytes/2) * time.Second / MicSinkSampleRate
}

// Close patches the WAV sizes (when applicable), closes the file, and makes
// further writes return os.ErrClosed. It is idempotent.
func (m *MicSink) Close() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil
	}
	m.closed = true
	if m.f == nil {
		return nil
	}
	var firstErr error
	if m.wav {
		firstErr = m.patchWAVSizesLocked()
	}
	if err := m.f.Close(); err != nil && firstErr == nil {
		firstErr = err
	}
	m.f = nil
	return firstErr
}
