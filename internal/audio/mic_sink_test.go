package audio

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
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
	n, err := sink.WritePCM16(samples)
	if err != nil || n != len(samples) {
		t.Fatalf("WritePCM16 = (%d, %v), want (%d, nil)", n, err, len(samples))
	}
	wantData := len(samples) * 2
	if got := sink.BytesWritten(); got != int64(wantData) {
		t.Fatalf("BytesWritten = %d, want %d", got, wantData)
	}
	if err = sink.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	// Idempotent close, and writes after close fail cleanly.
	if err = sink.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
	if _, err = sink.WritePCM16(samples); err == nil {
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
	if _, err = sink.WritePCM16(samples); err != nil {
		t.Fatalf("WritePCM16: %v", err)
	}
	if err = sink.Close(); err != nil {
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
				if _, werr := sink.WritePCM16(block); werr != nil {
					t.Errorf("concurrent WritePCM16: %v", werr)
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
	if err = sink.Close(); err != nil {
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

func TestMicSinkSamplesAndDuration(t *testing.T) {
	// Raw PCM path
	rawPath := filepath.Join(t.TempDir(), "mic.pcm")
	raw, err := OpenMicSink(rawPath)
	if err != nil {
		t.Fatalf("OpenMicSink(raw): %v", err)
	}
	if got := raw.SamplesWritten(); got != 0 {
		t.Fatalf("initial SamplesWritten = %d, want 0", got)
	}
	if got := raw.Duration(); got != 0 {
		t.Fatalf("initial Duration = %v, want 0", got)
	}

	samples := []int16{1, -2, 3, -4, 5}
	n, err := raw.WritePCM16(samples)
	if err != nil || n != len(samples) {
		t.Fatalf("WritePCM16 = (%d, %v), want (%d, nil)", n, err, len(samples))
	}
	if got := raw.BytesWritten(); got != int64(len(samples)*2) {
		t.Fatalf("BytesWritten = %d, want %d", got, len(samples)*2)
	}
	if got := raw.SamplesWritten(); got != int64(len(samples)) {
		t.Fatalf("SamplesWritten = %d, want %d", got, len(samples))
	}
	wantDur := time.Duration(len(samples)) * time.Second / MicSinkSampleRate
	if got := raw.Duration(); got != wantDur {
		t.Fatalf("Duration = %v, want %v", got, wantDur)
	}
	if err = raw.Close(); err != nil {
		t.Fatalf("Close(raw): %v", err)
	}

	// WAV path: header must not count toward samples/bytes/duration.
	wavPath := filepath.Join(t.TempDir(), "mic.wav")
	wav, err := OpenMicSink(wavPath)
	if err != nil {
		t.Fatalf("OpenMicSink(wav): %v", err)
	}
	if got := wav.BytesWritten(); got != 0 {
		t.Fatalf("initial wav BytesWritten = %d, want 0", got)
	}
	if got := wav.SamplesWritten(); got != 0 {
		t.Fatalf("initial wav SamplesWritten = %d, want 0", got)
	}
	if got := wav.Duration(); got != 0 {
		t.Fatalf("initial wav Duration = %v, want 0", got)
	}
	if _, err = wav.WritePCM16(samples); err != nil {
		t.Fatalf("WritePCM16(wav): %v", err)
	}
	if _, err = wav.WritePCM16(samples); err != nil {
		t.Fatalf("WritePCM16(wav) second: %v", err)
	}
	wantSamples := int64(len(samples) * 2)
	if got := wav.SamplesWritten(); got != wantSamples {
		t.Fatalf("wav SamplesWritten = %d, want %d", got, wantSamples)
	}
	if got := wav.BytesWritten(); got != wantSamples*2 {
		t.Fatalf("wav BytesWritten = %d, want %d", got, wantSamples*2)
	}
	wantDur = time.Duration(wantSamples) * time.Second / MicSinkSampleRate
	if got := wav.Duration(); got != wantDur {
		t.Fatalf("wav Duration = %v, want %v", got, wantDur)
	}
	if err = wav.Close(); err != nil {
		t.Fatalf("Close(wav): %v", err)
	}
}

func TestMicSinkEmptyWAVHasValidHeader(t *testing.T) {
	path := filepath.Join(t.TempDir(), "empty.wav")
	sink, err := OpenMicSink(path)
	if err != nil {
		t.Fatalf("OpenMicSink: %v", err)
	}
	if got := sink.BytesWritten(); got != 0 {
		t.Fatalf("BytesWritten = %d, want 0", got)
	}
	if got := sink.SamplesWritten(); got != 0 {
		t.Fatalf("SamplesWritten = %d, want 0", got)
	}
	if got := sink.Duration(); got != 0 {
		t.Fatalf("Duration = %v, want 0", got)
	}
	if err = sink.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if len(raw) != micSinkWAVHeaderSize {
		t.Fatalf("file len = %d, want %d", len(raw), micSinkWAVHeaderSize)
	}
	if string(raw[0:4]) != "RIFF" || string(raw[8:12]) != "WAVE" || string(raw[36:40]) != "data" {
		t.Fatalf("bad RIFF/WAVE magic: %q", raw[:16])
	}
	if got := binary.LittleEndian.Uint32(raw[4:8]); got != 36 {
		t.Fatalf("RIFF size = %d, want 36", got)
	}
	if got := binary.LittleEndian.Uint32(raw[40:44]); got != 0 {
		t.Fatalf("data size = %d, want 0", got)
	}
	if got := binary.LittleEndian.Uint16(raw[22:24]); got != 1 {
		t.Fatalf("channels = %d, want 1", got)
	}
	if got := binary.LittleEndian.Uint32(raw[24:28]); got != MicSinkSampleRate {
		t.Fatalf("sample rate = %d, want %d", got, MicSinkSampleRate)
	}
}

func TestMicSinkWAVHeaderPatchedBeforeClose(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mic.wav")
	sink, err := OpenMicSink(path)
	if err != nil {
		t.Fatalf("OpenMicSink: %v", err)
	}

	// Stream 2.5 s as 10 ms packets, as the live uplink does.
	const packetSamples = MicSinkSampleRate / 100 // 10 ms
	const packets = 250                           // 2.5 s
	chunk := make([]int16, packetSamples)
	for i := range chunk {
		chunk[i] = int16(i)
	}
	for p := 0; p < packets; p++ {
		if n, werr := sink.WritePCM16(chunk); werr != nil || n != packetSamples {
			t.Fatalf("WritePCM16 packet %d = (%d, %v), want (%d, nil)", p, n, werr, packetSamples)
		}
	}
	wantData := int64(packets * packetSamples * 2)
	if got := sink.BytesWritten(); got != wantData {
		t.Fatalf("BytesWritten = %d, want %d", got, wantData)
	}

	// Read the file before Close(), as a player would after a SIGKILL:
	// both sizes must already describe all but at most the last ~1 s of
	// audio, and never more bytes than the file holds.
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile before Close: %v", err)
	}
	if int64(len(raw)) != micSinkWAVHeaderSize+wantData {
		t.Fatalf("file len before Close = %d, want %d", len(raw), micSinkWAVHeaderSize+wantData)
	}
	riffSize := int64(binary.LittleEndian.Uint32(raw[4:8]))
	dataSize := int64(binary.LittleEndian.Uint32(raw[40:44]))
	if riffSize != 36+dataSize {
		t.Fatalf("RIFF size before Close = %d, want 36+dataSize (%d)", riffSize, 36+dataSize)
	}
	if dataSize > wantData {
		t.Fatalf("data size before Close = %d, exceeds audio bytes in file %d", dataSize, wantData)
	}
	if lag := wantData - dataSize; lag > micSinkPatchIntervalBytes {
		t.Fatalf("data size before Close lags audio by %d bytes, want at most %d (dataSize=%d, audio=%d)",
			lag, micSinkPatchIntervalBytes, dataSize, wantData)
	}
	if dataSize == 0 {
		t.Fatal("data size before Close = 0, periodic patch never happened")
	}

	// Close() still writes exact final sizes.
	if err = sink.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	raw, err = os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile after Close: %v", err)
	}
	if got := int64(binary.LittleEndian.Uint32(raw[40:44])); got != wantData {
		t.Fatalf("data size after Close = %d, want %d", got, wantData)
	}
	if got := int64(binary.LittleEndian.Uint32(raw[4:8])); got != 36+wantData {
		t.Fatalf("RIFF size after Close = %d, want %d", got, 36+wantData)
	}
}

func TestMicSinkRawNoPatchBeforeClose(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mic.pcm")
	sink, err := OpenMicSink(path)
	if err != nil {
		t.Fatalf("OpenMicSink: %v", err)
	}
	if sink.IsWAV() {
		t.Fatal("expected non-.wav path to stream raw PCM16LE")
	}

	// Write more than the WAV patch interval (2 s): a raw sink must get no
	// header and no WriteAt patches at offsets 4/40.
	const totalSamples = 2 * MicSinkSampleRate
	samples := make([]int16, totalSamples)
	for i := range samples {
		samples[i] = int16(i%30000 - 15000)
	}
	for written := 0; written < totalSamples; written += 480 {
		if _, werr := sink.WritePCM16(samples[written : written+480]); werr != nil {
			t.Fatalf("WritePCM16 at %d: %v", written, werr)
		}
	}
	wantData := int64(totalSamples * 2)

	want := make([]byte, wantData)
	for i, s := range samples {
		binary.LittleEndian.PutUint16(want[i*2:i*2+2], uint16(s))
	}

	// Before Close() the file must be exactly the raw samples.
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile before Close: %v", err)
	}
	if !bytes.Equal(raw, want) {
		t.Fatalf("raw payload before Close mismatch: len = %d, want %d (no WAV header, no patches)", len(raw), len(want))
	}

	if err = sink.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	raw, err = os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile after Close: %v", err)
	}
	if !bytes.Equal(raw, want) {
		t.Fatalf("raw payload after Close mismatch: len = %d, want %d", len(raw), len(want))
	}
}
