package encoder

// Cross-platform encoder tests. This file is intentionally UNTAGGED so that
// `go test -race ./internal/encoder/...` on Darwin exercises the same
// backend-selection, FFmpeg argument-building and synthetic Annex-B logic
// that Linux/Windows run. No GPU/Metal code is touched.

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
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

// --- (c) software Annex-B test-double ---

func TestSyntheticAnnexBKeyAndNonKey(t *testing.T) {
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
		types := annexBNALTypes(t, f.AU)
		for _, want := range []int{32, 33, 34, 19} { // VPS, SPS, PPS, IDR_W_RADL
			if !containsInt(types, want) {
				t.Fatalf("key AU eye %d missing NAL type %d (types=%v)", f.Eye, want, types)
			}
		}
		if !bytes.HasPrefix(f.AU, []byte{0, 0, 0, 1}) {
			t.Fatal("AU must start with an Annex-B start code")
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
		types := annexBNALTypes(t, f.AU)
		if !containsInt(types, 1) || containsInt(types, 19) {
			t.Fatalf("non-key AU eye %d types=%v, want TRAIL(1) without IDR(19)", f.Eye, types)
		}
	}

	st := enc.stats()
	if st.AdmittedPairs != 2 || st.CompletedEye[0] != 2 || st.CompletedEye[1] != 2 ||
		st.KeyEye[0] != 1 || st.BytesEye[0] == 0 || st.Bad {
		t.Fatalf("stats wrong: %+v", st)
	}
}

func TestSyntheticHVCCStructure(t *testing.T) {
	col := &frameCollector{}
	enc := newTestSynthetic(t, DefaultConfig(), col)
	defer func() { _ = enc.close() }()
	if err := enc.submitPair(1, 0); err != nil {
		t.Fatal(err)
	}
	hvcc := col.snapshot()[0].HVCC
	if len(hvcc) < 23 || hvcc[0] != 1 {
		t.Fatalf("HVCC too short / bad version: %v", hvcc)
	}
	if n := int(hvcc[22] & 0x3F); n != 3 {
		t.Fatalf("HVCC numOfArrays = %d, want 3", n)
	}
	// Walk the three NAL arrays: completeness|type, count=1, length, payload.
	off := 23
	for _, wantType := range []int{32, 33, 34} {
		if off+5 > len(hvcc) {
			t.Fatal("HVCC truncated before array header")
		}
		if got := int(hvcc[off] & 0x3F); got != wantType {
			t.Fatalf("HVCC array type = %d, want %d", got, wantType)
		}
		nalLen := int(hvcc[off+3])<<8 | int(hvcc[off+4])
		off += 5 + nalLen
	}
	if off != len(hvcc) {
		t.Fatalf("HVCC walk ended at %d, len=%d", off, len(hvcc))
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
		if !containsInt(annexBNALTypes(t, f.AU), 19) {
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
		for _, ntype := range annexBNALTypes(t, f.AU) {
			if ntype < 0 || ntype > 63 {
				t.Fatalf("bogus NAL type %d", ntype)
			}
		}
		if f.IsKey && len(f.HVCC) == 0 {
			t.Fatalf("key frame pair=%d eye=%d missing HVCC", f.PairID, f.Eye)
		}
	}
}

// TestAnnexBScannerReconstructsAUs feeds synthetic AUs through the streaming
// scanner one byte at a time (worst-case chunking) and expects exact AUs.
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
	_ = enc.submitPair(1, 0)     // key AU (eye0)
	_ = enc.submitPair(2, 11111) // non-key AU (eye0)
	_ = enc.submitPair(3, 22222) // non-key AU (eye0)
	frames := col.snapshot()
	var want [][]byte
	for _, f := range frames {
		if f.Eye == 0 {
			want = append(want, f.AU)
		}
	}
	if len(want) != 3 {
		t.Fatalf("setup: got %d eye0 AUs, want 3", len(want))
	}

	var stream []byte
	for _, au := range want {
		stream = append(stream, au...)
	}
	scanner := &annexBScanner{}
	var got [][]byte
	for i := 0; i < len(stream); i++ {
		got = append(got, scanner.push(stream[i:i+1])...)
	}
	got = append(got, scanner.flush()...)
	if len(got) != len(want) {
		t.Fatalf("scanner produced %d AUs, want %d", len(got), len(want))
	}
	for i := range want {
		if !bytes.Equal(got[i], want[i]) {
			t.Fatalf("AU %d mismatch:\n got %d bytes %x…\nwant %d bytes %x…", i, len(got[i]), got[i][:min(16, len(got[i]))], len(want[i]), want[i][:min(16, len(want[i]))])
		}
	}
	if !annexBAUIsKey(got[0]) || annexBAUIsKey(got[1]) {
		t.Fatal("annexBAUIsKey wrong on reconstructed AUs")
	}
	if hvcc := hvccFromAnnexBAU(got[0]); len(hvcc) < 17 {
		t.Fatalf("hvccFromAnnexBAU produced %d bytes", len(hvcc))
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
	if core.fallback == "" {
		t.Fatal("fallback reason must be recorded")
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
	// packet emerges, and the Annex-B scanner closes an AU only when the
	// next AU's first slice arrives, so keep feeding pairs until key frames
	// for both eyes have been emitted.
	deadline := time.Now().Add(90 * time.Second)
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
		if keyByEye[0] >= 1 && keyByEye[1] >= 1 {
			for _, f := range frames {
				if !f.IsKey {
					continue
				}
				if len(f.AU) == 0 || len(f.HVCC) == 0 {
					t.Fatalf("ffmpeg key frame eye %d: AU=%d HVCC=%d bytes", f.Eye, len(f.AU), len(f.HVCC))
				}
				if !bytes.HasPrefix(f.AU, []byte{0, 0, 0, 1}) {
					t.Fatalf("ffmpeg key AU eye %d lacks Annex-B start code", f.Eye)
				}
			}
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	ff := core.engine.(*ffmpegEncoder)
	t.Fatalf("timed out waiting for ffmpeg frames: got %d stats=%+v eye0dead=%v eye0err=%v eye0stderr=%q eye1stderr=%q",
		len(col.snapshot()), core.stats(), ff.eyes[0].dead(), ff.eyes[0].waitErr,
		ff.eyes[0].stderr.String(), ff.eyes[1].stderr.String())
}
