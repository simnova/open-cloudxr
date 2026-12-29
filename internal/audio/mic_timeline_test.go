package audio

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func timelinePacket(value int16, n int) []int16 {
	samples := make([]int16, n)
	for i := range samples {
		samples[i] = value
	}
	return samples
}

func openTimelinePCM(t *testing.T) (*MicTimeline, *MicSink, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "mic.pcm")
	sink, err := OpenMicSink(path)
	if err != nil {
		t.Fatalf("OpenMicSink: %v", err)
	}
	if !sink.IsRegularFile() {
		t.Fatal("temp .pcm sink must be a regular file")
	}
	return NewMicTimeline(sink), sink, path
}

func closeAndReadPCM(t *testing.T, sink *MicSink, path string) []int16 {
	t.Helper()
	if err := sink.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if len(raw)%2 != 0 {
		t.Fatalf("PCM file has odd byte length %d", len(raw))
	}
	samples := make([]int16, len(raw)/2)
	for i := range samples {
		samples[i] = int16(binary.LittleEndian.Uint16(raw[i*2 : i*2+2]))
	}
	return samples
}

func assertRegion(t *testing.T, samples []int16, offset, n int, want int16) {
	t.Helper()
	if offset+n > len(samples) {
		t.Fatalf("region [%d:%d] out of range for %d samples", offset, offset+n, len(samples))
	}
	for i := offset; i < offset+n; i++ {
		if samples[i] != want {
			t.Fatalf("sample %d = %d, want %d (region offset %d)", i, samples[i], want, offset)
		}
	}
}

func assertAbsent(t *testing.T, samples []int16, unwanted int16) {
	t.Helper()
	for i, s := range samples {
		if s == unwanted {
			t.Fatalf("sample %d = %d, which must never reach the file", i, unwanted)
		}
	}
}

func writePacket(t *testing.T, tl *MicTimeline, seq, rtpTs uint32, value int16, n int) int {
	t.Helper()
	written, err := tl.Write(seq, rtpTs, timelinePacket(value, n))
	if err != nil {
		t.Fatalf("Write(seq=%d, rtpTs=%d): %v", seq, rtpTs, err)
	}
	return written
}

// Acceptance: 100 packets of 480 samples with 5 missing give exactly
// 48000 samples, zero in the gaps.
func TestMicTimelineFillsLostPacketsToRealTimeLength(t *testing.T) {
	tl, sink, path := openTimelinePCM(t)

	dropped := map[uint32]bool{10: true, 25: true, 26: true, 57: true, 99: true}
	for seq := uint32(1); seq <= 100; seq++ {
		if dropped[seq] {
			continue // lost on Wi-Fi: never reaches the timeline
		}
		if got := writePacket(t, tl, seq, (seq-1)*480, int16(seq), 480); got != 480 {
			t.Fatalf("seq %d: wrote %d samples, want 480", seq, got)
		}
	}

	samples := closeAndReadPCM(t, sink, path)
	if len(samples) != 48000 {
		t.Fatalf("recorded %d samples, want exactly 48000 (100 packets x 480)", len(samples))
	}
	for seq := range dropped {
		assertRegion(t, samples, int(seq-1)*480, 480, 0)
	}
	for _, seq := range []uint32{1, 9, 11, 50, 98, 100} {
		assertRegion(t, samples, int(seq-1)*480, 480, int16(seq))
	}
}

// Acceptance: a 2 s muted period appears as 2 s of zeros; no muted audio
// reaches the file. While muted, server_wt.go/cmd_serve.go drop the packets
// before the sink, so the timeline only sees the RTP jump when speech
// resumes — and fills it with silence.
func TestMicTimelineMutedPeriodIsSilenceAndMutedAudioAbsent(t *testing.T) {
	tl, sink, path := openTimelinePCM(t)

	for seq := uint32(1); seq <= 10; seq++ {
		writePacket(t, tl, seq, (seq-1)*480, int16(100+seq), 480)
	}
	// Muted: packets seq 11..210 (200 x 480 = 96000 samples = 2 s) carry
	// the sentinel value 7777 but are dropped by the mute gate and never
	// passed to the timeline.
	resumeRTP := uint32(210) * 480 // seq 211 starts at sample 100800
	for seq := uint32(211); seq <= 220; seq++ {
		rtp := resumeRTP + (seq-211)*480
		writePacket(t, tl, seq, rtp, int16(200+seq), 480)
	}

	samples := closeAndReadPCM(t, sink, path)
	wantLen := 4800 + 96000 + 4800
	if len(samples) != wantLen {
		t.Fatalf("recorded %d samples, want %d", len(samples), wantLen)
	}
	assertRegion(t, samples, 4800, 96000, 0)
	assertAbsent(t, samples, 7777)
	assertRegion(t, samples, 0, 480, 101)
	assertRegion(t, samples, 4800+96000, 480, 411)
}

// Acceptance: duplicate and swapped packets do not lengthen the file.
func TestMicTimelineDuplicateAndSwappedPacketsDoNotLengthen(t *testing.T) {
	tl, sink, path := openTimelinePCM(t)

	// seq -> RTP timestamp (480 samples each), value = seq*100.
	steps := []struct {
		seq, rtp uint32
		want     int
	}{
		{1, 0, 480},
		{2, 480, 480},
		{3, 960, 480},
		{3, 960, 0}, // exact duplicate of the last written packet
		{4, 1440, 480},
		{2, 480, 0},    // duplicate of an older packet (late)
		{6, 2400, 480}, // seq 5 not yet arrived: 480-sample gap fill, then seq 6
		{5, 1920, 0},   // swapped late arrival: dropped, replaced by the fill
		{7, 2880, 480},
		{6, 2400, 0}, // late duplicate of seq 6
		{8, 3360, 480},
		{8, 3360, 0}, // exact duplicate of the last written packet
	}
	for _, st := range steps {
		if got := writePacket(t, tl, st.seq, st.rtp, int16(st.seq*100), 480); got != st.want {
			t.Fatalf("seq %d rtp %d: wrote %d samples, want %d", st.seq, st.rtp, got, st.want)
		}
	}

	samples := closeAndReadPCM(t, sink, path)
	if len(samples) != 3840 {
		t.Fatalf("recorded %d samples, want 3840 (8 packets x 480, no lengthening)", len(samples))
	}
	assertRegion(t, samples, 0, 480, 100)
	assertRegion(t, samples, 960, 480, 300)
	assertRegion(t, samples, 1440, 480, 400)
	assertRegion(t, samples, 1920, 480, 0) // seq 5 lost to the swap
	assertRegion(t, samples, 2400, 480, 600)
	assertRegion(t, samples, 2880, 480, 700)
	assertRegion(t, samples, 3360, 480, 800)
}

// A duplicated first packet (seq 1, rtpTs 0) is a retransmit, not a viewer
// restart: it must not be written twice.
func TestMicTimelineDuplicateFirstPacketDropped(t *testing.T) {
	tl, sink, path := openTimelinePCM(t)

	writePacket(t, tl, 1, 0, 42, 480)
	if got := writePacket(t, tl, 1, 0, 42, 480); got != 0 {
		t.Fatalf("duplicate first packet wrote %d samples, want 0", got)
	}
	writePacket(t, tl, 2, 480, 43, 480)

	samples := closeAndReadPCM(t, sink, path)
	if len(samples) != 960 {
		t.Fatalf("recorded %d samples, want 960", len(samples))
	}
	assertRegion(t, samples, 0, 480, 42)
	assertRegion(t, samples, 480, 480, 43)
}

// Acceptance: uint32 RTP wrap re-anchors correctly (a small gap spanning the
// wrap fills 480 zeros, it does not look like a ~12-hour jump).
func TestMicTimelineUint32Wrap(t *testing.T) {
	tl, sink, path := openTimelinePCM(t)

	base := uint32(0xFFFFFF00)
	writePacket(t, tl, 500, base, 111, 480)
	// seq 501 lost; seq 502's timestamp wraps past 2^32.
	writePacket(t, tl, 502, base+960, 222, 480)
	writePacket(t, tl, 503, base+1440, 333, 480)

	samples := closeAndReadPCM(t, sink, path)
	if len(samples) != 1920 {
		t.Fatalf("recorded %d samples, want 1920", len(samples))
	}
	assertRegion(t, samples, 0, 480, 111)
	assertRegion(t, samples, 480, 480, 0) // the wrapped gap
	assertRegion(t, samples, 960, 480, 222)
	assertRegion(t, samples, 1440, 480, 333)
}

// Acceptance: a viewer restart (seq 1, rtpTs 0) re-anchors without filling,
// so the restarted page's first speech lands right after the previous audio.
func TestMicTimelineViewerRestartReanchorsWithoutFill(t *testing.T) {
	tl, sink, path := openTimelinePCM(t)

	for seq := uint32(1); seq <= 5; seq++ {
		writePacket(t, tl, seq, (seq-1)*480, int16(seq*10), 480)
	}
	// New headset page: seq and rtpTs restart from 1 / 0.
	writePacket(t, tl, 1, 0, 999, 480)
	writePacket(t, tl, 2, 480, 888, 480)
	writePacket(t, tl, 3, 960, 777, 480)

	samples := closeAndReadPCM(t, sink, path)
	if len(samples) != 3840 {
		t.Fatalf("recorded %d samples, want 3840 (no fill on restart)", len(samples))
	}
	assertRegion(t, samples, 1920, 480, 50)
	assertRegion(t, samples, 2400, 480, 999)
	assertRegion(t, samples, 2880, 480, 888)
	assertRegion(t, samples, 3360, 480, 777)
}

// A backward jump over 1 s (without seq 1) also re-anchors immediately.
func TestMicTimelineBackwardJumpOverOneSecondReanchors(t *testing.T) {
	tl, sink, path := openTimelinePCM(t)

	writePacket(t, tl, 10, 200000, 100, 480)
	writePacket(t, tl, 11, 200480, 101, 480)
	// Backward jump of 100960 samples (> 1 s), seq does not restart at 1.
	writePacket(t, tl, 999, 100000, 200, 480)
	writePacket(t, tl, 1000, 100480, 201, 480)

	samples := closeAndReadPCM(t, sink, path)
	if len(samples) != 1920 {
		t.Fatalf("recorded %d samples, want 1920 (no fill, no drop on backward jump)", len(samples))
	}
	assertRegion(t, samples, 0, 480, 100)
	assertRegion(t, samples, 480, 480, 101)
	assertRegion(t, samples, 960, 480, 200)
	assertRegion(t, samples, 1440, 480, 201)
}

// After 5 late packets in a row the timeline re-anchors and writes the
// fifth packet; the first four late packets are dropped.
func TestMicTimelineLateStreakReanchorsOnFifthPacket(t *testing.T) {
	tl, sink, path := openTimelinePCM(t)

	writePacket(t, tl, 1, 48000, 100, 480) // expected next RTP = 48480
	late := []struct {
		seq, rtp uint32
		value    int16
		want     int
	}{
		{900, 46080, 201, 0},
		{901, 46320, 202, 0},
		{902, 46560, 203, 0},
		{903, 46800, 204, 0},
		{904, 47040, 205, 240}, // fifth late packet re-anchors and is written
	}
	for _, pkt := range late {
		if got := writePacket(t, tl, pkt.seq, pkt.rtp, pkt.value, 240); got != pkt.want {
			t.Fatalf("seq %d: wrote %d samples, want %d", pkt.seq, got, pkt.want)
		}
	}
	// The new timeline continues on time from the re-anchored packet.
	writePacket(t, tl, 905, 47280, 206, 240)

	samples := closeAndReadPCM(t, sink, path)
	if len(samples) != 960 {
		t.Fatalf("recorded %d samples, want 960", len(samples))
	}
	assertRegion(t, samples, 0, 480, 100)
	assertRegion(t, samples, 480, 240, 205)
	assertRegion(t, samples, 720, 240, 206)
	for _, v := range []int16{201, 202, 203, 204} {
		assertAbsent(t, samples, v)
	}
}

type countingWriter struct {
	total int64
	err   error
}

func (w *countingWriter) WritePCM16(samples []int16) (int, error) {
	if w.err != nil {
		return 0, w.err
	}
	w.total += int64(len(samples))
	return len(samples), nil
}

func (w *countingWriter) SkipSilence(samples int64) error {
	w.total += samples
	return w.err
}

// An hour of silence must cost no more than a short gap: it is skipped in the
// file, not written, and the WAV sizes still cover it.
func TestMicTimelineHourLongGapInWAV(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mic.wav")
	sink, err := OpenMicSink(path)
	if err != nil {
		t.Fatalf("OpenMicSink: %v", err)
	}
	tl := NewMicTimeline(sink)
	writePacket(t, tl, 1, 0, 10, 480)
	writePacket(t, tl, 2, 480+micTimelineMaxFillSamples, 20, 480)
	if got := cap(sink.scratch); got > 960 {
		t.Fatalf("sink encoded %d bytes at once: the gap was written, not skipped", got)
	}
	if err = sink.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	f, err := os.Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer func() { _ = f.Close() }()
	wantData := int64(480+micTimelineMaxFillSamples+480) * 2
	if info, err := f.Stat(); err != nil || info.Size() != 44+wantData {
		t.Fatalf("file size = %v (%v), want %d", info.Size(), err, 44+wantData)
	}
	at := func(offset int64) int16 {
		var b [2]byte
		if _, err := f.ReadAt(b[:], 44+offset*2); err != nil {
			t.Fatalf("ReadAt sample %d: %v", offset, err)
		}
		return int16(binary.LittleEndian.Uint16(b[:]))
	}
	for offset, want := range map[int64]int16{
		479: 10, 480: 0, 480 + micTimelineMaxFillSamples/2: 0, 479 + micTimelineMaxFillSamples: 0, 480 + micTimelineMaxFillSamples: 20,
	} {
		if got := at(offset); got != want {
			t.Fatalf("sample %d = %d, want %d", offset, got, want)
		}
	}
	var size [4]byte
	if _, err := f.ReadAt(size[:], 40); err != nil || int64(binary.LittleEndian.Uint32(size[:])) != wantData {
		t.Fatalf("WAV data size = %d (%v), want %d", binary.LittleEndian.Uint32(size[:]), err, wantData)
	}
}

// Acceptance: a forward jump over the one-hour cap re-anchors without
// filling; a jump of exactly the cap still fills.
func TestMicTimelineOverCapJumpReanchors(t *testing.T) {
	w := &countingWriter{}
	tl := newMicTimeline(w, true)

	writePacket(t, tl, 1, 0, 10, 480)
	overCapRTP := uint32(480 + micTimelineMaxFillSamples + 480)
	writePacket(t, tl, 2, overCapRTP, 20, 480)
	if w.total != 960 {
		t.Fatalf("after over-cap jump wrote %d samples, want 960 (re-anchor, no fill)", w.total)
	}

	// Exactly at the cap from the new anchor: fills.
	exactCapRTP := overCapRTP + 480 + micTimelineMaxFillSamples
	writePacket(t, tl, 3, exactCapRTP, 30, 480)
	want := int64(960 + micTimelineMaxFillSamples + 480)
	if w.total != want {
		t.Fatalf("after exact-cap jump wrote %d samples, want %d", w.total, want)
	}
}

func TestMicTimelineEmptyPacketIsNoop(t *testing.T) {
	tl, sink, path := openTimelinePCM(t)

	if got, err := tl.Write(7, 12345, nil); got != 0 || err != nil {
		t.Fatalf("empty Write = (%d, %v), want (0, nil)", got, err)
	}
	writePacket(t, tl, 1, 0, 55, 480)

	samples := closeAndReadPCM(t, sink, path)
	if len(samples) != 480 {
		t.Fatalf("recorded %d samples, want 480", len(samples))
	}
}

func TestMicTimelineConcurrentDuplicateFirstPacket(t *testing.T) {
	tl, sink, path := openTimelinePCM(t)

	const writers = 16
	var wg sync.WaitGroup
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := tl.Write(1, 0, timelinePacket(42, 480)); err != nil {
				t.Errorf("concurrent Write: %v", err)
			}
		}()
	}
	wg.Wait()

	samples := closeAndReadPCM(t, sink, path)
	if len(samples) != 480 {
		t.Fatalf("recorded %d samples, want exactly one 480-sample packet", len(samples))
	}
	assertRegion(t, samples, 0, 480, 42)
}
