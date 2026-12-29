package encoder

// Cross-platform encoder tests. This file is intentionally UNTAGGED so that
// `go test -race ./internal/encoder/...` on Darwin exercises the same
// backend-selection, FFmpeg argument-building and synthetic Annex-B logic
// that Linux/Windows run. No GPU/Metal code is touched.

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// --- (a) backend priority detection ---

func TestSelectBackendPriority(t *testing.T) {
	cases := []struct {
		name  string
		avail map[string]bool
		want  Backend
	}{
		{"all present picks nvenc", map[string]bool{"hevc_nvenc": true, "hevc_vaapi": true, "hevc_qsv": true, "libx265": true}, BackendNVENC},
		{"no nvenc picks vaapi over qsv", map[string]bool{"hevc_vaapi": true, "hevc_qsv": true, "libx265": true}, BackendVAAPI},
		{"no nvenc/vaapi picks qsv over libx265", map[string]bool{"hevc_qsv": true, "libx265": true}, BackendQSV},
		{"only libx265 picks software x265", map[string]bool{"libx265": true}, BackendLibX265},
		{"empty falls back to synthetic software", map[string]bool{}, BackendSoftware},
		{"nil falls back to synthetic software", nil, BackendSoftware},
		{"unrelated encoders fall back to software", map[string]bool{"libx264": true, "aac": true}, BackendSoftware},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := SelectBackend(tc.avail); got != tc.want {
				t.Fatalf("SelectBackend(%v) = %v, want %v", tc.avail, got, tc.want)
			}
		})
	}
}

const sampleFFmpegEncoders = `Encoders:
 V..... = Video
 A..... = Audio
 ------
 V....D libx265              libx265 H.265 / HEVC (codec hevc)
 V....D hevc_nvenc           NVIDIA NVENC H.265 encoder (codec hevc)
 V....D hevc_vaapi           VA-API H.265 encoder (codec hevc)
 VF.... hevc_qsv             Intel Quick Sync Video H.265 encoder (codec hevc)
 A..... aac                   AAC (Advanced Audio Coding)
`

func TestParseFFmpegEncoders(t *testing.T) {
	set := ParseFFmpegEncoders(sampleFFmpegEncoders)
	for _, want := range []string{"libx265", "hevc_nvenc", "hevc_vaapi", "hevc_qsv", "aac"} {
		if !set[want] {
			t.Fatalf("ParseFFmpegEncoders missing %q in %v", want, set)
		}
	}
	if got := SelectBackend(set); got != BackendNVENC {
		t.Fatalf("SelectBackend(parsed sample) = %v, want nvenc", got)
	}
	if got := SelectBackend(ParseFFmpegEncoders("")); got != BackendSoftware {
		t.Fatalf("SelectBackend(empty) = %v, want software", got)
	}
}

func TestDetectBackendWithMocks(t *testing.T) {
	// ffmpeg present, vaapi+qsv+libx265 available -> VAAPI wins, path kept.
	det := backendDetector{
		lookPath: func(string) (string, error) { return "/usr/bin/ffmpeg", nil },
		listEncoders: func(string) (map[string]bool, error) {
			return map[string]bool{"hevc_vaapi": true, "hevc_qsv": true, "libx265": true}, nil
		},
	}
	info := det.detect()
	if info.Backend != BackendVAAPI || info.FFmpegPath != "/usr/bin/ffmpeg" {
		t.Fatalf("detect() = %+v, want VAAPI @ /usr/bin/ffmpeg", info)
	}

	// ffmpeg missing -> synthetic software.
	detMissing := backendDetector{
		lookPath: func(string) (string, error) { return "", errors.New("executable file not found in $PATH") },
	}
	if info := detMissing.detect(); info.Backend != BackendSoftware {
		t.Fatalf("detect(no ffmpeg) = %v, want BackendSoftware", info.Backend)
	}

	// ffmpeg present but enumeration fails -> synthetic software.
	detErr := backendDetector{
		lookPath: func(string) (string, error) { return "/usr/bin/ffmpeg", nil },
		listEncoders: func(string) (map[string]bool, error) {
			return nil, errors.New("boom")
		},
	}
	if info := detErr.detect(); info.Backend != BackendSoftware {
		t.Fatalf("detect(enum error) = %v, want BackendSoftware", info.Backend)
	}
}

// --- (b) FFmpeg low-latency argument construction ---

func argValue(args []string, key string) (string, bool) {
	// Last occurrence wins so output options (e.g. `-f hevc`) are found even
	// when the same flag also appears on the input side (`-f rawvideo`).
	for i := len(args) - 2; i >= 0; i-- {
		if args[i] == key {
			return args[i+1], true
		}
	}
	return "", false
}

func hasArgPair(args []string, key, val string) bool {
	v, ok := argValue(args, key)
	return ok && v == val
}

func TestFFmpegArgsPerBackend(t *testing.T) {
	cfg := DefaultConfig() // 1792x1792, 15 Mbps/eye, 90 fps
	w, h := 1792, 1792

	cases := []struct {
		name    string
		backend Backend
		enc     string
		extra   [][2]string // required flag/value pairs beyond the common set
	}{
		{"nvenc", BackendNVENC, "hevc_nvenc", [][2]string{{"-preset", "p1"}, {"-tune", "ll"}}},
		{"vaapi", BackendVAAPI, "hevc_vaapi", [][2]string{{"-vaapi_device", "/dev/dri/renderD128"}}},
		{"qsv", BackendQSV, "hevc_qsv", nil},
		{"libx265", BackendLibX265, "libx265", [][2]string{{"-preset", "ultrafast"}, {"-tune", "zerolatency"}}},
		{"software builds libx265 args", BackendSoftware, "libx265", [][2]string{{"-preset", "ultrafast"}, {"-tune", "zerolatency"}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			args := FFmpegArgs(cfg, tc.backend, w, h)
			joined := strings.Join(args, " ")

			// Common low-latency HEVC contract for every backend.
			for _, kv := range [][2]string{
				{"-c:v", tc.enc},
				{"-b:v", "15M"},
				{"-maxrate", "15M"},
				{"-bufsize", "15M"},
				{"-framerate", "90"},
				{"-g", "90"},          // 1 s IDR interval at 90 fps
				{"-keyint_min", "90"}, //
				{"-f", "hevc"},        // Annex-B elementary stream
				{"-pixel_format", "nv12"},
				{"-video_size", "1792x1792"},
			} {
				if !hasArgPair(args, kv[0], kv[1]) {
					t.Fatalf("args missing %s %s\nargs: %s", kv[0], kv[1], joined)
				}
			}
			if !strings.Contains(joined, "pipe:1") {
				t.Fatalf("args must target Annex-B on stdout (pipe:1), got: %s", joined)
			}
			for _, kv := range tc.extra {
				if !hasArgPair(args, kv[0], kv[1]) {
					t.Fatalf("args missing backend-specific %s %s\nargs: %s", kv[0], kv[1], joined)
				}
			}
			switch tc.backend {
			case BackendVAAPI:
				if !strings.Contains(joined, "hwupload") {
					t.Fatalf("vaapi args must hwupload NV12, got: %s", joined)
				}
				// -vaapi_device must precede the input.
				devIdx, inIdx := -1, -1
				for i, a := range args {
					if a == "-vaapi_device" {
						devIdx = i
					}
					if a == "-i" && inIdx < 0 {
						inIdx = i
					}
				}
				if devIdx < 0 || inIdx < 0 || devIdx > inIdx {
					t.Fatalf("vaapi_device must precede -i (dev=%d in=%d): %s", devIdx, inIdx, joined)
				}
			case BackendQSV:
				if !strings.Contains(joined, "hwupload=qsv") {
					t.Fatalf("qsv args must hwupload=qsv, got: %s", joined)
				}
			case BackendLibX265, BackendSoftware:
				if _, ok := argValue(args, "-x265-params"); !ok {
					t.Fatalf("libx265 args must carry -x265-params, got: %s", joined)
				}
			}
		})
	}

	// Bitrate in the args tracks Config.
	cfg2 := cfg
	cfg2.BitrateMbpsPerEye = 40
	if !hasArgPair(FFmpegArgs(cfg2, BackendNVENC, w, h), "-b:v", "40M") {
		t.Fatal("40 Mbps config must produce -b:v 40M")
	}
	// GOP tracks fps (builder-level; Config.Validate pins FPS=90 upstream).
	if got := KeyframeInterval(90); got != 90 {
		t.Fatalf("KeyframeInterval(90) = %d, want 90", got)
	}
	if got := KeyframeInterval(0); got != 90 {
		t.Fatalf("KeyframeInterval(0) = %d, want default 90", got)
	}
}

// --- Annex-B helpers shared by the synthetic assertions ---

// parseTestNALs returns the NAL types of an Annex-B buffer via start codes.
func annexBNALTypes(t *testing.T, au []byte) []int {
	t.Helper()
	var types []int
	for i := 0; i+2 < len(au); i++ {
		if au[i] == 0 && au[i+1] == 0 && au[i+2] == 1 {
			// 3-byte start code (00 00 01); a preceding 00 makes it 4-byte
			// but the NAL header position is identical either way.
			if i+3 >= len(au) {
				t.Fatalf("truncated NAL header at offset %d", i)
			}
			types = append(types, int(au[i+3]>>1)&0x3F)
			i += 3
		}
	}
	return types
}

func containsInt(xs []int, v int) bool {
	for _, x := range xs {
		if x == v {
			return true
		}
	}
	return false
}

// lengthPrefixedNALs walks the 4-byte length prefixes of an EncodedFrame.AU and
// requires them to end exactly at the end of the AU.
func lengthPrefixedNALs(t *testing.T, au []byte) [][]byte {
	t.Helper()
	var nals [][]byte
	for off := 0; off < len(au); {
		if len(au)-off < 4 {
			t.Fatalf("%d stray bytes at offset %d of a %d-byte AU", len(au)-off, off, len(au))
		}
		n := int(binary.BigEndian.Uint32(au[off:]))
		off += 4
		if n < 2 || n > len(au)-off {
			t.Fatalf("NAL length %d at offset %d of a %d-byte AU", n, off-4, len(au))
		}
		nals = append(nals, au[off:off+n])
		off += n
	}
	if len(nals) == 0 {
		t.Fatal("AU has no NAL units")
	}
	return nals
}

func nalTypes(nals [][]byte) []int {
	var types []int
	for _, nal := range nals {
		types = append(types, nalTypeOf(nal))
	}
	return types
}

type frameCollector struct {
	mu     sync.Mutex
	frames []EncodedFrame
}

func (c *frameCollector) handler(f EncodedFrame) {
	c.mu.Lock()
	c.frames = append(c.frames, f)
	c.mu.Unlock()
}

func (c *frameCollector) snapshot() []EncodedFrame {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]EncodedFrame(nil), c.frames...)
}

func newTestSynthetic(t *testing.T, cfg Config, col *frameCollector) *syntheticEncoder {
	t.Helper()
	enc, err := newSyntheticEncoder(cfg, BackendSoftware, col.handler)
	if err != nil {
		t.Fatalf("newSyntheticEncoder: %v", err)
	}
	return enc
}

// --- (c) software test-double ---

func TestSyntheticKeyAndNonKey(t *testing.T) {
	col := &frameCollector{}
	enc := newTestSynthetic(t, DefaultConfig(), col)
	defer func() { _ = enc.close() }()

	if err := enc.submitPair(7, 123456); err != nil {
		t.Fatalf("submitPair #1: %v", err)
	}
	frames := col.snapshot()
	if len(frames) != 2 {
		t.Fatalf("got %d frames, want 2 (both eyes)", len(frames))
	}
	for _, f := range frames {
		if f.PairID != 7 || f.PTSMicros != 123456 || f.Status != 0 {
			t.Fatalf("frame metadata wrong: %+v", f)
		}
		if !f.IsKey {
			t.Fatalf("first frame of eye %d must be key", f.Eye)
		}
		if len(f.HVCC) == 0 {
			t.Fatalf("key frame eye %d must carry HVCC", f.Eye)
		}
		if f.CodecEpoch != 1 {
			t.Fatalf("first epoch = %d, want 1", f.CodecEpoch)
		}
		// VPS/SPS/PPS are in the hvcC only; the AU is the one IDR_W_RADL slice.
		nals := lengthPrefixedNALs(t, f.AU)
		input := parseAnnexBNALs(enc.buildAU(f.Eye, f.PairID, f.PTSMicros, true))
		if types := nalTypes(input); !slices.Equal(types, []int{32, 33, 34, 19}) {
			t.Fatalf("key input eye %d types=%v", f.Eye, types)
		}
		if !slices.EqualFunc(nals, input[3:], bytes.Equal) {
			t.Fatalf("key AU eye %d has NALs %v, want the input's IDR slice", f.Eye, nalTypes(nals))
		}
	}

	// Second pair: non-key TRAIL slices, no HVCC, same epoch.
	if err := enc.submitPair(8, 134567); err != nil {
		t.Fatalf("submitPair #2: %v", err)
	}
	frames = col.snapshot()
	if len(frames) != 4 {
		t.Fatalf("got %d frames, want 4", len(frames))
	}
	for _, f := range frames[2:] {
		if f.IsKey {
			t.Fatalf("second pair eye %d must not be key", f.Eye)
		}
		if len(f.HVCC) != 0 {
			t.Fatalf("non-key frame eye %d must not carry HVCC", f.Eye)
		}
		nals := lengthPrefixedNALs(t, f.AU)
		input := parseAnnexBNALs(enc.buildAU(f.Eye, f.PairID, f.PTSMicros, false))
		if !slices.Equal(nalTypes(nals), []int{1}) || !slices.EqualFunc(nals, input, bytes.Equal) {
			t.Fatalf("non-key AU eye %d has NALs %v, want the input's TRAIL_R slice", f.Eye, nalTypes(nals))
		}
	}

	st := enc.stats()
	if st.AdmittedPairs != 2 || st.CompletedEye[0] != 2 || st.CompletedEye[1] != 2 ||
		st.KeyEye[0] != 1 || st.BytesEye[0] == 0 || st.Bad {
		t.Fatalf("stats wrong: %+v", st)
	}
}

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(strings.ReplaceAll(s, " ", ""))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// hvccArrays is the exact array section for one VPS, SPS and PPS NAL unit.
func hvccArrays(vps, sps, pps []byte) []byte {
	var out []byte
	for i, nal := range [][]byte{vps, sps, pps} {
		out = append(out, byte(0xA0+i), 0, 1, byte(len(nal)>>8), byte(len(nal)))
		out = append(out, nal...)
	}
	return out
}

func TestSyntheticHVCCExactBytes(t *testing.T) {
	for _, raster := range []Raster{Raster1680x1760, Raster1792x1792, Raster2048x2048, Raster2176x2176} {
		cfg := DefaultConfig()
		cfg.Raster = raster
		col := &frameCollector{}
		enc := newTestSynthetic(t, cfg, col)
		defer func() { _ = enc.close() }()
		if err := enc.submitPair(1, 0); err != nil {
			t.Fatal(err)
		}
		f := col.snapshot()[0]
		// Main profile, level 5.1, 4:2:0, 8-bit, one temporal layer, 3 arrays.
		want := mustHex(t, "01 01 60000000 900000000000 99 f000 fc fd f8 f8 0000 0f 03")
		want = append(want, hvccArrays(syntheticVPS(), syntheticSPS(enc.width, enc.height), syntheticPPS())...)
		if !bytes.Equal(f.HVCC, want) {
			t.Fatalf("raster %v synthetic hvcC\n got %x\nwant %x", raster, f.HVCC, want)
		}
		// The Annex-B form must carry the very same NAL units, with a single header each.
		if got := hvccFromAnnexBAU(enc.buildAU(0, 1, 0, true)); !bytes.Equal(got, f.HVCC) {
			t.Fatalf("raster %v hvcC from AU\n got %x\nwant %x", raster, got, f.HVCC)
		}
	}
}

// TestBuildHVCCFromX265ParameterSets uses parameter sets written by libx265
// (1680x1760, 90 fps, Main, level 5.0). The expected header matches the hvcC
// ffmpeg's MP4 muxer writes for them, except for numOfArrays (ffmpeg adds SEI).
func TestBuildHVCCFromX265ParameterSets(t *testing.T) {
	vps := mustHex(t, "40010c01ffff016000000300900000030000030096ba0240")
	sps := mustHex(t, "420101016000000300900000030000030096a00348801b8596e92930bc05a020000003002000000b41")
	pps := mustHex(t, "4401c0718312")
	want := mustHex(t, "01 01 60000000 900000000000 96 f000 fc fd f8 f8 0000 0f 03")
	want = append(want, hvccArrays(vps, sps, pps)...)
	if got := buildHVCC(vps, sps, pps); !bytes.Equal(got, want) {
		t.Fatalf("hvcC\n got %x\nwant %x", got, want)
	}
	for n := 0; n < 24; n++ { // cut before the bit depths
		if got := buildHVCC(vps, sps[:n], pps); got != nil {
			t.Fatalf("SPS truncated to %d bytes: got hvcC %x, want nil", n, got)
		}
	}
}

// TestBuildHVCCDerivesFieldsFromSPS uses a hand-built SPS whose fields all
// differ from the usual stream: High tier Main 10, level 6.0, two temporal
// layers with sub-layer profile and level, a conformance window, 10-bit luma
// and 9-bit chroma.
func TestBuildHVCCDerivesFieldsFromSPS(t *testing.T) {
	bits := "0000" + "001" + "0" + // vps id, max_sub_layers_minus1=1, nesting=0
		"00" + "1" + "00010" + // profile_space, tier=High, profile_idc=2
		"00100000" + strings.Repeat("0", 24) + // compatibility
		"10110000" + strings.Repeat("0", 40) + // constraints
		"10110100" + // level_idc=180
		"11" + strings.Repeat("0", 14) + // sub-layer 0 has profile and level
		strings.Repeat("1", 88) + strings.Repeat("1", 8) +
		"1" + "010" + // sps_id=0, chroma_format_idc=1
		"00000100001" + "00000100001" + // width=height=32
		"1" + "1" + "010" + "1" + "010" + // conformance window 0,1,0,1
		"011" + "010" + // bit depths: luma 10, chroma 9
		"1"
	for len(bits)%8 != 0 {
		bits += "0"
	}
	sps := []byte{0x42, 0x01}
	zeros := 0
	for i := 0; i < len(bits); i += 8 {
		var v byte
		for _, c := range bits[i : i+8] {
			v = v<<1 | byte(c-'0')
		}
		if zeros >= 2 && v <= 3 { // emulation prevention
			sps = append(sps, 3)
			zeros = 0
		}
		if v == 0 {
			zeros++
		} else {
			zeros = 0
		}
		sps = append(sps, v)
	}
	want := mustHex(t, "01 22 20000000 b00000000000 b4 f000 fc fd fa f9 0000 13 03")
	want = append(want, hvccArrays(syntheticVPS(), sps, syntheticPPS())...)
	if got := buildHVCC(syntheticVPS(), sps, syntheticPPS()); !bytes.Equal(got, want) {
		t.Fatalf("hvcC\n got %x\nwant %x", got, want)
	}
}

func TestSyntheticForceIDRAndEpoch(t *testing.T) {
	col := &frameCollector{}
	enc := newTestSynthetic(t, DefaultConfig(), col)
	defer func() { _ = enc.close() }()

	_ = enc.submitPair(1, 0)
	_ = enc.submitPair(2, 11111)
	if n := len(col.snapshot()); n != 4 {
		t.Fatalf("setup frames = %d, want 4", n)
	}

	enc.requestKeyframe()
	if err := enc.submitPair(3, 22222); err != nil {
		t.Fatal(err)
	}
	forced := col.snapshot()[4:]
	if len(forced) != 2 {
		t.Fatalf("forced pair frames = %d, want 2", len(forced))
	}
	for _, f := range forced {
		if !f.IsKey {
			t.Fatalf("post-RequestKeyframe eye %d frame must be key", f.Eye)
		}
		if f.CodecEpoch <= 1 {
			t.Fatalf("forced epoch = %d, want > 1", f.CodecEpoch)
		}
		if len(f.HVCC) == 0 {
			t.Fatal("forced key frame must carry HVCC")
		}
		if !containsInt(nalTypes(lengthPrefixedNALs(t, f.AU)), 19) {
			t.Fatal("forced key AU missing IDR NAL")
		}
	}

	// The force is consumed: the next pair is non-key again (same epoch).
	if err := enc.submitPair(4, 33333); err != nil {
		t.Fatal(err)
	}
	for _, f := range col.snapshot()[6:] {
		if f.IsKey {
			t.Fatal("frame after forced IDR must be non-key")
		}
	}
}

func TestSyntheticSetBitrateResizesAU(t *testing.T) {
	col := &frameCollector{}
	enc := newTestSynthetic(t, DefaultConfig(), col) // 15 Mbps/eye
	defer func() { _ = enc.close() }()

	_ = enc.submitPair(1, 0)     // key
	_ = enc.submitPair(2, 11111) // non-key @15Mbps
	low := col.snapshot()[2].AU  // eye 0 non-key

	if err := enc.setBitrateDRL(0, 60_000_000, 60_000_000/8, 1.0); err != nil {
		t.Fatalf("SetBitrateDRL eye0 60Mbps: %v", err)
	}
	if err := enc.setBitrateDRL(2, 60_000_000, 0, 1); err == nil {
		t.Fatal("SetBitrateDRL eye=2 must error")
	}
	if err := enc.setBitrateDRL(0, 0, 0, 1); err == nil {
		t.Fatal("SetBitrateDRL bps=0 must error")
	}
	if err := enc.setMaxQP(1, 28); err != nil {
		t.Fatalf("SetMaxQP: %v", err)
	}
	if err := enc.setMaxQP(1, 99); err == nil {
		t.Fatal("SetMaxQP 99 must error")
	}

	_ = enc.submitPair(3, 22222)
	frames := col.snapshot()
	high0, high1 := frames[4], frames[5]
	if len(high0.AU) <= len(low) {
		t.Fatalf("eye0 AU must grow after bitrate raise: low=%d high=%d", len(low), len(high0.AU))
	}
	if len(high1.AU) != len(low) { // eye1 untouched by the eye0 update (same pair/pts shape at 15M… payload seed differs by eye only)
		// Eye 1 still targets 15 Mbps so its AU target size equals the low one.
		t.Fatalf("eye1 AU changed unexpectedly: cur=%d low=%d", len(high1.AU), len(low))
	}
}

func TestSyntheticErrBusyWhileInFlight(t *testing.T) {
	entered := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	blocker := func(EncodedFrame) {
		once.Do(func() {
			close(entered)
			<-release
		})
	}
	enc, err := newSyntheticEncoder(DefaultConfig(), BackendSoftware, blocker)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = enc.close() }()

	done := make(chan error, 1)
	go func() { done <- enc.submitPair(1, 0) }()

	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("first submit never entered handler")
	}
	if !enc.isBusy() {
		t.Fatal("IsBusy must be true while handler blocked")
	}
	if err := enc.submitPair(2, 11111); !errors.Is(err, ErrBusy) {
		t.Fatalf("concurrent submit = %v, want ErrBusy", err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("first submit: %v", err)
	}
	if enc.isBusy() {
		t.Fatal("IsBusy must clear after completion")
	}
	if st := enc.stats(); st.DroppedPairs != 1 {
		t.Fatalf("DroppedPairs = %d, want 1 (%+v)", st.DroppedPairs, st)
	}
}

func TestSyntheticCloseIdempotentAndClosedErrors(t *testing.T) {
	col := &frameCollector{}
	enc := newTestSynthetic(t, DefaultConfig(), col)
	if err := enc.submitPair(1, 0); err != nil {
		t.Fatal(err)
	}
	if err := enc.close(); err != nil {
		t.Fatal(err)
	}
	if err := enc.close(); err != nil {
		t.Fatalf("second Close must be nil, got %v", err)
	}
	if err := enc.submitPair(2, 1); err == nil {
		t.Fatal("submit after Close must error")
	}
	if err := enc.setBitrateDRL(0, 1_000_000, 0, 1); err == nil {
		t.Fatal("SetBitrateDRL after Close must error")
	}
	enc.requestKeyframe() // must not panic after close
	_ = enc.stats()
}

func TestSyntheticConcurrentSubmitsRace(t *testing.T) {
	col := &frameCollector{}
	enc := newTestSynthetic(t, DefaultConfig(), col)

	var submitted atomic.Int64
	errCh := make(chan error, 64)
	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; i < 50; i++ {
				pairID := uint64(g*1000 + i + 1)
				err := enc.submitPair(pairID, int64(i)*11111)
				switch {
				case err == nil:
					submitted.Add(1)
				case errors.Is(err, ErrBusy), errors.Is(err, errSessionClosed):
					// legal outcomes under contention / after close
				default:
					errCh <- fmt.Errorf("submit: %w", err)
				}
			}
		}(g)
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 50; i++ {
			enc.requestKeyframe()
			_ = enc.setBitrateDRL(i%2, 10_000_000+i*1000, 0, 1)
			_ = enc.setMaxQP(i%2, 20+i%20)
			_ = enc.stats()
			_ = enc.isBusy()
		}
	}()
	wg.Add(1)
	go func() {
		defer wg.Done()
		time.Sleep(2 * time.Millisecond)
		_ = enc.close()
	}()
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
	if submitted.Load() == 0 {
		t.Fatal("expected at least one admitted pair before close")
	}
	for _, f := range col.snapshot() {
		if types := nalTypes(lengthPrefixedNALs(t, f.AU)); len(types) != 1 || !isSliceNALType(types[0]) {
			t.Fatalf("AU NAL types %v, want one slice", types)
		}
		if f.IsKey && len(f.HVCC) == 0 {
			t.Fatalf("key frame pair=%d eye=%d missing HVCC", f.PairID, f.Eye)
		}
	}
}

// scanAnnexB runs stream through a fresh scanner in chunks of the given size.
func scanAnnexB(stream []byte, chunk int) [][]byte {
	scanner := &annexBScanner{}
	var got [][]byte
	for len(stream) > 0 {
		n := min(chunk, len(stream))
		got = append(got, scanner.push(stream[:n])...)
		stream = stream[n:]
	}
	return append(got, scanner.flush()...)
}

// checkScan requires the concatenation of want to split back into exactly
// want, both byte-at-a-time (worst-case chunking) and as one buffer.
func checkScan(t *testing.T, want [][]byte) {
	t.Helper()
	stream := bytes.Join(want, nil)
	for _, chunk := range []int{1, len(stream)} {
		got := scanAnnexB(stream, chunk)
		if len(got) != len(want) {
			t.Fatalf("chunk %d: scanner produced %d AUs, want %d", chunk, len(got), len(want))
		}
		for i := range want {
			if !bytes.Equal(got[i], want[i]) {
				t.Fatalf("chunk %d: AU %d has NALs %v (%d bytes), want %v (%d bytes)", chunk, i,
					annexBNALTypes(t, got[i]), len(got[i]), annexBNALTypes(t, want[i]), len(want[i]))
			}
		}
	}
}

// TestAnnexBScannerReconstructsAUs feeds a key, delta, forced key, delta
// sequence through the streaming scanner and expects the exact input AUs, with
// an hvcC available for every key AU.
func TestAnnexBScannerReconstructsAUs(t *testing.T) {
	col := &frameCollector{}
	enc := newTestSynthetic(t, DefaultConfig(), col)
	defer func() { _ = enc.close() }()
	// Shrink slice payloads so byte-at-a-time feeding stays fast.
	for eye := 0; eye < 2; eye++ {
		if err := enc.setBitrateDRL(eye, 46080, 0, 1); err != nil { // 64 B/frame target at 90 fps
			t.Fatal(err)
		}
	}
	var want [][]byte
	for pair := uint64(1); pair <= 4; pair++ {
		want = append(want, enc.buildAU(0, pair, int64(pair)*11111, pair%2 == 1))
	}
	checkScan(t, want)
	for i, au := range want {
		wantKey := i%2 == 0
		if annexBAUIsKey(au) != wantKey {
			t.Fatalf("AU %d: annexBAUIsKey = %v, want %v", i, !wantKey, wantKey)
		}
		if hvcc := hvccFromAnnexBAU(au); (len(hvcc) > 0) != wantKey {
			t.Fatalf("AU %d: key=%v but hvcC is %d bytes", i, wantKey, len(hvcc))
		}
	}
}

func TestAnnexBScannerAUBoundaries(t *testing.T) {
	// nal builds a NAL of the given type; the payload's first byte carries
	// first_slice_segment_in_pic_flag for slices.
	nal := func(nalType int, first byte) []byte {
		return []byte{byte(nalType << 1), 0x01, first, 0x55, 0xAA}
	}
	au := func(nals ...[]byte) (out []byte) {
		for _, n := range nals {
			out = appendNAL(out, n)
		}
		return out
	}
	const first, cont = 0x80, 0x40
	idr, trailR, trailN := nal(19, first), nal(1, first), nal(0, first)
	vps, sps, pps := nal(32, 0x11), nal(33, 0x11), nal(34, 0x11)
	aud, prefixSEI, suffixSEI := nal(35, 0x11), nal(39, 0x11), nal(40, 0x11)

	cases := []struct {
		name string
		aus  [][]byte
	}{
		{"TRAIL_N is a slice", [][]byte{au(idr), au(trailN), au(trailN), au(trailR)}},
		{"TRAIL_N then parameter sets", [][]byte{au(trailN), au(vps, sps, pps, idr)}},
		{"multi-slice pictures", [][]byte{au(idr, nal(19, cont)), au(trailN, nal(0, cont)), au(trailR)}},
		{"AUD leads every AU", [][]byte{au(aud, vps, sps, pps, idr), au(aud, trailR), au(aud, trailN)}},
		{"VPS leads", [][]byte{au(trailR), au(vps, sps, pps, prefixSEI, idr), au(trailR)}},
		{"SPS leads", [][]byte{au(trailR), au(sps, pps, idr)}},
		{"PPS leads", [][]byte{au(trailR), au(pps, trailR)}},
		{"prefix SEI leads", [][]byte{au(idr), au(prefixSEI, trailR), au(prefixSEI, trailN)}},
		{"suffix SEI trails", [][]byte{au(vps, sps, pps, idr, suffixSEI), au(trailR, suffixSEI), au(prefixSEI, trailN, suffixSEI), au(aud, trailR)}},
		{"EOS, EOB and filler trail", [][]byte{au(idr, nal(38, 0x11)), au(trailR, []byte{36 << 1, 0x01}, []byte{37 << 1, 0x01}), au(vps, sps, pps, idr)}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) { checkScan(t, tc.aus) })
	}

	// libx265 uses 3-byte start codes after an AU's first NAL; the scanner
	// normalises them to 4 bytes without moving any boundary.
	t.Run("3-byte start codes", func(t *testing.T) {
		want := [][]byte{au(vps, sps, pps, prefixSEI, idr), au(trailR), au(vps, sps, pps, idr)}
		var stream []byte
		for _, a := range want {
			stream = append(stream, a[:4]...)
			stream = append(stream, bytes.ReplaceAll(a[4:], []byte{0, 0, 0, 1}, []byte{0, 0, 1})...)
		}
		for _, chunk := range []int{1, len(stream)} {
			if got := scanAnnexB(stream, chunk); !slices.EqualFunc(got, want, bytes.Equal) {
				t.Fatalf("chunk %d:\n got %x\nwant %x", chunk, got, want)
			}
		}
	})
}

// TestFFmpegAccessUnitsAreLengthPrefixed drives the ffmpeg engine's delivery
// path with an Annex-B stream and checks the NAL units its handler receives.
func TestFFmpegAccessUnitsAreLengthPrefixed(t *testing.T) {
	sps := syntheticSPS(1792, 1792)
	vps, pps := syntheticVPS(), syntheticPPS()
	otherPPS := []byte{0x44, 0x01, 0x55, 0x66}
	sei := []byte{0x4E, 0x01, 0x05, 0x80}
	// Slice data containing length-like and escaped start-code-like bytes.
	idr := []byte{0x26, 0x01, 0x80, 0x00, 0x00, 0x03, 0x01, 0xAA}
	idr2 := []byte{0x26, 0x01, 0x40, 0xBB, 0x00, 0x00, 0x03}
	trail := append([]byte{0x02, 0x01, 0x80}, bytes.Repeat([]byte{0xCC}, 70000)...)

	sc3, sc4 := []byte{0, 0, 1}, []byte{0, 0, 0, 1}
	join := func(parts ...[]byte) []byte { return bytes.Join(parts, nil) }
	stream := join(
		sc4, vps, sc3, sps, sc3, pps, []byte{0, 0}, sc3, sei, sc3, idr, sc3, idr2,
		[]byte{0, 0, 0}, sc4, trail, // trailing_zero_8bits before the start code
		sc4, vps, sc4, sps, sc4, pps, sc4, idr,
		sc4, otherPPS, sc3, trail, // not in any hvcC: must survive
		sc4, sps, sc4, pps, sc4, idr, // no VPS, so no hvcC: nothing is dropped
		// The hvcC holds one PPS, the last. The other is a prefix of it and must stay.
		sc4, vps, sc4, sps, sc4, pps[:4], sc4, pps, sc4, idr,
	)
	want := [][][]byte{{sei, idr, idr2}, {trail}, {idr}, {otherPPS, trail}, {sps, pps, idr}, {pps[:4], idr}}
	hvcc := buildHVCC(vps, sps, pps)
	wantHVCC := [][]byte{hvcc, nil, hvcc, nil, nil, hvcc}

	for _, chunk := range []int{1021, len(stream)} {
		col := &frameCollector{}
		enc := &ffmpegEncoder{onFrame: col.handler, eyes: [2]*ffmpegEye{{}, {}}}
		var total uint64
		for i, au := range scanAnnexB(stream, chunk) {
			enc.eyes[1].pushMeta(ffmpegFrameJob{pairID: uint64(i)})
			enc.onAccessUnit(1, au)
		}
		frames := col.snapshot()
		if len(frames) != len(want) {
			t.Fatalf("chunk %d: %d frames, want %d", chunk, len(frames), len(want))
		}
		for i, f := range frames {
			if nals := lengthPrefixedNALs(t, f.AU); !slices.EqualFunc(nals, want[i], bytes.Equal) {
				t.Fatalf("chunk %d frame %d: NAL types %v, want %v (or payloads differ)", chunk, i, nalTypes(nals), nalTypes(want[i]))
			}
			if !bytes.Equal(f.HVCC, wantHVCC[i]) {
				t.Fatalf("chunk %d frame %d: hvcC %x, want %x", chunk, i, f.HVCC, wantHVCC[i])
			}
			total += uint64(len(f.AU))
		}
		if got := enc.stats().BytesEye[1]; got != total {
			t.Fatalf("BytesEye = %d, want the delivered %d", got, total)
		}
	}
}

// TestOpenCrossPlatformFallsBackWhenFFmpegUnusable: a detected-but-broken
// ffmpeg backend (binary does not exist) must fall back to the synthetic
// test-double instead of failing Open.
func TestOpenCrossPlatformFallsBackWhenFFmpegUnusable(t *testing.T) {
	col := &frameCollector{}
	det := backendDetector{
		lookPath: func(string) (string, error) { return "/nonexistent/ffmpeg-opencloudxr-test", nil },
		listEncoders: func(string) (map[string]bool, error) {
			return map[string]bool{"hevc_nvenc": true}, nil
		},
	}
	core, err := openCrossPlatformWithDetector(DefaultConfig(), col.handler, det)
	if err != nil {
		t.Fatalf("openCrossPlatform should fall back, got error: %v", err)
	}
	defer func() { _ = core.close() }()
	if _, ok := core.engine.(*syntheticEncoder); !ok {
		t.Fatalf("engine = %T, want *syntheticEncoder fallback", core.engine)
	}
	if len(core.info.Rejected) != 1 || core.info.Rejected[0].Reason == "" {
		t.Fatalf("Rejected = %+v, want hevc_nvenc with a reason", core.info.Rejected)
	}
	if err := core.submitPair(1, 0); err != nil {
		t.Fatalf("fallback submit: %v", err)
	}
	if len(col.snapshot()) != 2 {
		t.Fatal("fallback engine must emit both eyes")
	}
	if !strings.Contains(core.startupReport(), "fell back") {
		t.Fatalf("StartupReport missing fallback note: %s", core.startupReport())
	}

	// Invalid config is rejected before any backend work.
	if _, err := openCrossPlatformWithDetector(Config{}, col.handler, det); err == nil {
		t.Fatal("zero Config must fail validation")
	}
}

// TestFFmpegSmokeLibX265 is an opt-in end-to-end check of the real ffmpeg
// subprocess path (CPU libx265, tiny pair count — not a benchmark). It is
// skipped unless OPENCLOUDXR_FFMPEG_SMOKE=1 and a libx265-capable ffmpeg is
// present. Run it explicitly:
//
//	OPENCLOUDXR_FFMPEG_SMOKE=1 go test -run TestFFmpegSmokeLibX265 -v ./internal/encoder/
func TestFFmpegSmokeLibX265(t *testing.T) {
	if len(strings.TrimSpace(os.Getenv("OPENCLOUDXR_FFMPEG_SMOKE"))) == 0 {
		t.Skip("set OPENCLOUDXR_FFMPEG_SMOKE=1 to run the real-ffmpeg smoke test")
	}
	path, err := exec.LookPath("ffmpeg")
	if err != nil {
		t.Skipf("ffmpeg not in PATH: %v", err)
	}
	encs, err := probeFFmpegEncoders(path)
	if err != nil || !encs["libx265"] {
		t.Skipf("ffmpeg without libx265 (err=%v)", err)
	}

	col := &frameCollector{}
	cfg := DefaultConfig()
	cfg.Raster = Raster1680x1760 // smallest raster keeps CPU encode fast
	core, err := openCrossPlatform(cfg, col.handler)
	if err != nil {
		t.Fatalf("openCrossPlatform: %v", err)
	}
	defer func() { _ = core.close() }()
	if _, ok := core.engine.(*ffmpegEncoder); !ok {
		t.Fatalf("engine = %T, want *ffmpegEncoder with libx265 present", core.engine)
	}
	// libx265 (even zerolatency) pipelines several frames before the first
	// packet emerges, and the Annex-B scanner closes an AU only when the next
	// AU starts, so keep feeding pairs until both eyes have emitted their
	// second key frame, i.e. one full GOP.
	deadline := time.Now().Add(3 * time.Minute)
	var pairID uint64
	for time.Now().Before(deadline) {
		pairID++
		if err := core.submitPair(pairID, int64(pairID)*11111); err != nil &&
			!errors.Is(err, ErrBusy) {
			t.Fatalf("submit %d: %v", pairID, err)
		}
		time.Sleep(10 * time.Millisecond)
		frames := col.snapshot()
		keyByEye := map[int]int{}
		for _, f := range frames {
			if f.IsKey {
				keyByEye[f.Eye]++
			}
		}
		if keyByEye[0] >= 2 && keyByEye[1] >= 2 {
			for _, f := range frames {
				types := nalTypes(lengthPrefixedNALs(t, f.AU))
				for _, ps := range []int{32, 33, 34} { // VPS, SPS, PPS
					if containsInt(types, ps) {
						t.Fatalf("ffmpeg AU pair %d eye %d repeats hvcC parameter sets: NALs %v", f.PairID, f.Eye, types)
					}
				}
				if (len(f.HVCC) > 0) != f.IsKey {
					t.Fatalf("ffmpeg AU pair %d eye %d key=%v has a %d-byte hvcC", f.PairID, f.Eye, f.IsKey, len(f.HVCC))
				}
			}
			hvccs := map[int][]byte{}
			for _, f := range frames {
				if !f.IsKey {
					continue
				}
				if first, ok := hvccs[f.Eye]; ok && !bytes.Equal(first, f.HVCC) {
					t.Fatalf("eye %d hvcC changed mid-session:\n was %x\n now %x", f.Eye, first, f.HVCC)
				}
				hvccs[f.Eye] = f.HVCC
			}
			for eye := 0; eye < 2; eye++ {
				decodeWithFFmpeg(t, path, eye, frames)
			}
			t.Logf("checked %d AUs, key frames per eye %v", len(frames), keyByEye)
			return
		}
	}
	ff := core.engine.(*ffmpegEncoder)
	t.Fatalf("timed out waiting for ffmpeg frames: got %d stats=%+v eye0dead=%v eye0err=%v eye0stderr=%q eye1stderr=%q",
		len(col.snapshot()), core.stats(), ff.eyes[0].dead(), ff.eyes[0].waitErr,
		ff.eyes[0].stderr.String(), ff.eyes[1].stderr.String())
}

// decodeWithFFmpeg decodes one eye the way an hvc1 decoder sees it: parameter
// sets from the first hvcC only, then each AU's NAL units. Every AU must decode.
func decodeWithFFmpeg(t *testing.T, ffmpeg string, eye int, frames []EncodedFrame) {
	t.Helper()
	var stream []byte
	aus := 0
	for _, f := range frames {
		if f.Eye != eye {
			continue
		}
		if aus == 0 {
			for off := 23; off < len(f.HVCC); { // one NAL unit per array
				n := int(binary.BigEndian.Uint16(f.HVCC[off+3:]))
				stream = appendNAL(stream, f.HVCC[off+5:off+5+n])
				off += 5 + n
			}
		}
		for _, nal := range lengthPrefixedNALs(t, f.AU) {
			stream = appendNAL(stream, nal)
		}
		aus++
	}
	cmd := exec.Command(ffmpeg, "-v", "error", "-xerror", "-err_detect", "explode",
		"-f", "hevc", "-i", "pipe:0", "-fps_mode", "passthrough", "-f", "framemd5", "pipe:1")
	cmd.Stdin = bytes.NewReader(stream)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil || stderr.Len() > 0 {
		t.Fatalf("eye %d: ffmpeg decode: %v: %s", eye, err, stderr.String())
	}
	decoded := 0
	for _, line := range strings.Split(string(out), "\n") {
		if line != "" && line[0] != '#' {
			decoded++
		}
	}
	if decoded != aus {
		t.Fatalf("eye %d: ffmpeg decoded %d of %d AUs", eye, decoded, aus)
	}
}
