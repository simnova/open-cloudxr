package audio

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestMicSinkWAVHeaderAndClosePatch(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mic.WAV") // case-insensitive extension
	sink, err := OpenMicSink(path)
	if err != nil {
		t.Fatalf("OpenMicSink: %v", err)
	}
	if !sink.IsWAV() {
		t.Fatal("expected .WAV path to select the WAV container")
	}

	samples := []int16{0, 1, -1, 1234, -1234, 32767, -32768}
	if n, err := sink.WritePCM16(samples); err != nil || n != len(samples) {
		t.Fatalf("WritePCM16 = (%d, %v), want (%d, nil)", n, err, len(samples))
	}
	wantData := len(samples) * 2
	if got := sink.BytesWritten(); got != int64(wantData) {
		t.Fatalf("BytesWritten = %d, want %d", got, wantData)
	}
	if err := sink.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	// Idempotent close, and writes after close fail cleanly.
	if err := sink.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
	if _, err := sink.WritePCM16(samples); err == nil {
		t.Fatal("expected write after Close to fail")
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if len(raw) != micSinkWAVHeaderSize+wantData {
		t.Fatalf("file len = %d, want %d", len(raw), micSinkWAVHeaderSize+wantData)
	}
	if string(raw[0:4]) != "RIFF" || string(raw[8:12]) != "WAVE" || string(raw[36:40]) != "data" {
		t.Fatalf("bad RIFF/WAVE magic: %q", raw[:44])
	}
	if got := binary.LittleEndian.Uint32(raw[4:8]); got != uint32(36+wantData) {
		t.Fatalf("RIFF size = %d, want %d", got, 36+wantData)
	}
	if got := binary.LittleEndian.Uint32(raw[40:44]); got != uint32(wantData) {
		t.Fatalf("data size = %d, want %d", got, wantData)
	}
	if got := binary.LittleEndian.Uint16(raw[20:22]); got != 1 {
		t.Fatalf("audio format = %d, want 1 (PCM)", got)
	}
	if got := binary.LittleEndian.Uint16(raw[22:24]); got != 1 {
		t.Fatalf("channels = %d, want 1", got)
	}
	if got := binary.LittleEndian.Uint32(raw[24:28]); got != MicSinkSampleRate {
		t.Fatalf("sample rate = %d, want %d", got, MicSinkSampleRate)
	}
	if got := binary.LittleEndian.Uint32(raw[28:32]); got != MicSinkSampleRate*2 {
		t.Fatalf("byte rate = %d, want %d", got, MicSinkSampleRate*2)
	}
	if got := binary.LittleEndian.Uint16(raw[34:36]); got != 16 {
		t.Fatalf("bits per sample = %d, want 16", got)
	}

	// Payload must be exact little-endian PCM16 after the header.
	want := make([]byte, wantData)
	for i, s := range samples {
		binary.LittleEndian.PutUint16(want[i*2:i*2+2], uint16(s))
	}
	if !bytes.Equal(raw[micSinkWAVHeaderSize:], want) {
		t.Fatalf("PCM payload mismatch: got %v want %v", raw[44:], want)
	}
}

func TestMicSinkRawPCM16LE(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mic.pcm")
	sink, err := OpenMicSink(path)
	if err != nil {
		t.Fatalf("OpenMicSink: %v", err)
	}
	if sink.IsWAV() {
		t.Fatal("expected non-.wav path to stream raw PCM16LE")
	}
	samples := []int16{100, -100, 32000, -32000}
	if _, err := sink.WritePCM16(samples); err != nil {
		t.Fatalf("WritePCM16: %v", err)
	}
	if err := sink.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if len(raw) != len(samples)*2 {
		t.Fatalf("raw len = %d, want %d (no WAV header)", len(raw), len(samples)*2)
	}
	for i, s := range samples {
		if got := int16(binary.LittleEndian.Uint16(raw[i*2 : i*2+2])); got != s {
			t.Fatalf("sample %d = %d, want %d", i, got, s)
		}
	}
}

func TestMicSinkConcurrentWrites(t *testing.T) {
	path := filepath.Join(t.TempDir(), "concurrent.wav")
	sink, err := OpenMicSink(path)
	if err != nil {
		t.Fatalf("OpenMicSink: %v", err)
	}
	const writers = 8
	const perWriter = 250
	block := make([]int16, 32)
	for i := range block {
		block[i] = int16(i * 17)
	}
	var wg sync.WaitGroup
	for w := 0; w < writers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < perWriter; i++ {
				if _, err := sink.WritePCM16(block); err != nil {
					t.Errorf("concurrent WritePCM16: %v", err)
					return
				}
			}
		}()
	}
	wg.Wait()
	wantData := int64(writers * perWriter * len(block) * 2)
	if got := sink.BytesWritten(); got != wantData {
		t.Fatalf("BytesWritten = %d, want %d", got, wantData)
	}
	if err := sink.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if want := int64(micSinkWAVHeaderSize) + wantData; st.Size() != want {
		t.Fatalf("file size = %d, want %d", st.Size(), want)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if got := binary.LittleEndian.Uint32(raw[40:44]); got != uint32(wantData) {
		t.Fatalf("patched data size = %d, want %d", got, wantData)
	}
}
