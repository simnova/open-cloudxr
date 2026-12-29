package encoder

// Cross-platform (!darwin) encoder adapter core.
//
// This file is intentionally UNTAGGED: it contains no OS-specific imports and
// no darwin symbols, so the Darwin build compiles it too and
// `go test -race ./internal/encoder/...` on macOS exercises the exact same
// backend-selection, FFmpeg argument-building, and synthetic Annex-B logic
// that Linux/Windows run in production. The concrete per-platform Session
// types (encoder_darwin.go on darwin, encoder_other.go elsewhere) are thin
// wrappers around the pairEncoder interface defined here.
//
// Backend priority (highest first): NVIDIA NVENC (hevc_nvenc) -> Linux
// VA-API (hevc_vaapi) -> Intel QSV (hevc_qsv) -> software libx265 -> pure-Go
// synthetic test-double (used when ffmpeg is unavailable, or when none of the
// listed encoders works on this machine; see ffmpeg_probe.go).

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"sync"
)

// errSessionClosed is returned by cross-platform engines after Close. Its
// message matches the Darwin VideoToolbox backend's closed-session error.
var errSessionClosed = errors.New("encoder: session closed")

// Backend identifies a cross-platform HEVC encode backend.
type Backend int

const (
	// BackendSoftware is the pure-Go synthetic test-double: it emits
	// structurally valid length-prefixed HEVC access units (VPS/SPS/PPS in
	// the key-frame HVCC) with deterministic filler payloads. It needs no
	// ffmpeg and no GPU, which makes it the always-available fallback.
	BackendSoftware Backend = iota
	// BackendLibX265 encodes through an ffmpeg subprocess using libx265.
	BackendLibX265
	// BackendQSV encodes through an ffmpeg subprocess using Intel Quick Sync.
	BackendQSV
	// BackendVAAPI encodes through an ffmpeg subprocess using VA-API (Linux).
	BackendVAAPI
	// BackendNVENC encodes through an ffmpeg subprocess using NVIDIA NVENC.
	BackendNVENC
)

// String returns a human-readable backend name for startup/probe reports.
func (b Backend) String() string {
	switch b {
	case BackendNVENC:
		return "hevc_nvenc (NVIDIA NVENC)"
	case BackendVAAPI:
		return "hevc_vaapi (VA-API)"
	case BackendQSV:
		return "hevc_qsv (Intel Quick Sync)"
	case BackendLibX265:
		return "libx265 (ffmpeg software)"
	default:
		return "software (synthetic test-double)"
	}
}

// IsHardware reports whether the backend uses a GPU/ASSP encode engine
// (as opposed to a CPU or synthetic encoder).
func (b Backend) IsHardware() bool {
	return b == BackendNVENC || b == BackendVAAPI || b == BackendQSV
}

// ffmpegEncoderName returns the ffmpeg `-c:v` encoder name for the backend.
// BackendSoftware maps to libx265 because that is the encoder used when the
// software path is driven through a real ffmpeg subprocess; the pure-Go
// synthetic path never invokes ffmpeg.
func (b Backend) ffmpegEncoderName() string {
	switch b {
	case BackendNVENC:
		return "hevc_nvenc"
	case BackendVAAPI:
		return "hevc_vaapi"
	case BackendQSV:
		return "hevc_qsv"
	default: // BackendLibX265, BackendSoftware
		return "libx265"
	}
}

// backendPriority lists the hardware/software ffmpeg encoders in detection
// priority order. BackendSoftware is the implicit final fallback and is not
// listed because it requires no external encoder.
var backendPriority = []Backend{BackendNVENC, BackendVAAPI, BackendQSV, BackendLibX265}

// defaultRenderNode is the default DRM render node used by VA-API/QSV.
const defaultRenderNode = "/dev/dri/renderD128"

// KeyframeInterval returns the IDR interval in frames for a stream at fps:
// one key frame per second, matching the 90 Hz low-latency streaming cadence.
func KeyframeInterval(fps int) int {
	if fps <= 0 {
		return 90
	}
	return fps
}

// ParseFFmpegEncoders parses `ffmpeg -encoders` output into a set of encoder
// names. Lines look like ` V....D hevc_nvenc   NVIDIA NVENC H.265 ...` where
// the first field is the 6-character capability-flags field.
func ParseFFmpegEncoders(out string) map[string]bool {
	set := map[string]bool{}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) >= 2 && len(f[0]) == 6 && strings.Contains(f[0], ".") {
			set[f[1]] = true
		}
		// Also recognise the HEVC encoders we care about by name so partial
		// or reformatted listings still register.
		for _, b := range backendPriority {
			if name := b.ffmpegEncoderName(); strings.Contains(line, name) {
				set[name] = true
			}
		}
		if strings.Contains(line, "hevc_videotoolbox") {
			set["hevc_videotoolbox"] = true
		}
	}
	return set
}

// SelectBackend picks the highest-priority backend whose ffmpeg encoder name
// is present in available. It returns BackendSoftware when none match.
func SelectBackend(available map[string]bool) Backend {
	if listed := listedBackends(available); len(listed) > 0 {
		return listed[0]
	}
	return BackendSoftware
}

// listedBackends returns every backend whose ffmpeg encoder name is present in
// available, highest priority first.
func listedBackends(available map[string]bool) []Backend {
	var listed []Backend
	for _, b := range backendPriority {
		if available[b.ffmpegEncoderName()] {
			listed = append(listed, b)
		}
	}
	return listed
}

// BackendInfo describes the cross-platform encode backend. detect fills it from
// the encoder list alone; firstWorking then settles on an encoder that works.
type BackendInfo struct {
	Backend    Backend
	FFmpegPath string // resolved ffmpeg binary ("" when unavailable)
	Encoders   map[string]bool
	Detail     string            // human-readable detection summary, rejections, fallback reason
	Rejected   []RejectedBackend // listed encoders that did not work, in the order tried
}

// backendDetector abstracts ffmpeg discovery so tests can inject fakes.
type backendDetector struct {
	lookPath     func(string) (string, error)
	listEncoders func(ffmpegPath string) (map[string]bool, error)
}

func defaultBackendDetector() backendDetector {
	return backendDetector{lookPath: exec.LookPath, listEncoders: probeFFmpegEncoders}
}

// probeFFmpegEncoders runs `ffmpeg -hide_banner -encoders` (bounded by encoderListTimeout)
// and parses the encoder list.
func probeFFmpegEncoders(ffmpegPath string) (map[string]bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), encoderListTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, ffmpegPath, "-hide_banner", "-encoders")
	cmd.WaitDelay = probeReapGrace
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("ffmpeg -encoders: %w", err)
	}
	return ParseFFmpegEncoders(string(out)), nil
}

// detect resolves ffmpeg, lists its encoders, and selects a backend.
func (d backendDetector) detect() BackendInfo {
	lookPath := d.lookPath
	if lookPath == nil {
		lookPath = exec.LookPath
	}
	path, err := lookPath("ffmpeg")
	if err != nil {
		return BackendInfo{Backend: BackendSoftware, Detail: fmt.Sprintf("ffmpeg not found in PATH (%v); using synthetic test-double", err)}
	}
	list := d.listEncoders
	if list == nil {
		list = probeFFmpegEncoders
	}
	encs, err := list(path)
	if err != nil {
		return BackendInfo{Backend: BackendSoftware, FFmpegPath: path, Detail: fmt.Sprintf("ffmpeg present at %s but encoder enumeration failed (%v); using synthetic test-double", path, err)}
	}
	b := SelectBackend(encs)
	detail := fmt.Sprintf("ffmpeg=%s backend=%s", path, b)
	if b == BackendSoftware {
		detail += " (no hevc_nvenc/hevc_vaapi/hevc_qsv/libx265 in ffmpeg build; using synthetic test-double)"
	}
	return BackendInfo{Backend: b, FFmpegPath: path, Encoders: encs, Detail: detail}
}

// FFmpegArgs builds the low-latency HEVC encode command line for one eye.
//
// Input is raw NV12 on stdin at width x height and cfg.FPS; output is raw
// Annex-B HEVC (`-f hevc`) on stdout. A 1-second bufsize plus a 1-second
// keyframe interval keep latency bounded at 90 Hz. BackendSoftware builds
// libx265 arguments (the ffmpeg software configuration).
func FFmpegArgs(cfg Config, b Backend, width, height int) []string {
	fps := cfg.FPS
	if fps <= 0 {
		fps = 90
	}
	mbps := cfg.BitrateMbpsPerEye
	if mbps <= 0 {
		mbps = 15
	}
	gop := KeyframeInterval(fps)
	bitrate := fmt.Sprintf("%dM", mbps)

	var args []string
	// Hardware device initialisation must precede the input.
	switch b {
	case BackendVAAPI:
		args = append(args, "-vaapi_device", defaultRenderNode)
	case BackendQSV:
		args = append(args, "-init_hw_device", "qsv=qsv:"+defaultRenderNode, "-filter_hw_device", "qsv")
	}

	// Note: no `-fflags nobuffer` — with rawvideo pipe input it makes the
	// demuxer drop the trailing frame at EOF and does not measurably cut
	// encoder latency for hardware backends.
	args = append(args,
		"-f", "rawvideo",
		"-pixel_format", "nv12",
		"-video_size", fmt.Sprintf("%dx%d", width, height),
		"-framerate", fmt.Sprint(fps),
		"-i", "-",
	)

	switch b {
	case BackendNVENC:
		args = append(args, "-preset", "p1", "-tune", "ll", "-rc:v", "cbr")
	case BackendVAAPI:
		args = append(args, "-vf", "format=nv12,hwupload", "-compression_level", "1")
	case BackendQSV:
		args = append(args, "-vf", "format=nv12,hwupload=qsv")
	default: // BackendLibX265, BackendSoftware
		args = append(args, "-preset", "ultrafast", "-tune", "zerolatency")
	}

	args = append(args,
		"-an",
		"-c:v", b.ffmpegEncoderName(),
		"-b:v", bitrate,
		"-maxrate", bitrate,
		"-bufsize", bitrate,
		"-g", fmt.Sprint(gop),
		"-keyint_min", fmt.Sprint(gop),
	)
	if b == BackendLibX265 || b == BackendSoftware {
		args = append(args, "-x265-params", fmt.Sprintf("keyint=%d:min-keyint=%d:scenecut=0:bframes=0", gop, gop))
	}

	// Raw Annex-B HEVC elementary stream on stdout.
	args = append(args, "-f", "hevc", "pipe:1")
	return args
}

// --- HEVC Annex-B helpers (synthetic test-double + ffmpeg stream parsing) ---

// appendNAL appends one NAL unit to dst behind a 4-byte Annex-B start code. nal
// is a full NAL unit: its 2-byte HEVC header followed by the payload.
func appendNAL(dst, nal []byte) []byte {
	dst = append(dst, 0, 0, 0, 1)
	return append(dst, nal...)
}

// nalTypeOf returns the 6-bit NAL unit type from a full NAL (header+payload).
func nalTypeOf(nal []byte) int {
	if len(nal) < 1 {
		return -1
	}
	return int(nal[0]>>1) & 0x3F
}

// isSliceNALType reports whether a NAL type is a VCL slice segment type
// (TRAIL_N through CRA). Parameter sets (32/33/34), AUD (35) and SEI are not
// slices.
func isSliceNALType(t int) bool { return t >= 0 && t <= 21 }

// startsNextAU reports whether a non-VCL NAL type begins a new access unit when
// it follows a slice (ITU-T H.265 7.4.2.4.4): VPS, SPS, PPS, AUD, prefix SEI and
// the reserved/unspecified leading types. Suffix SEI (40), end-of-sequence and
// filler data stay with the current access unit.
func startsNextAU(t int) bool {
	return (t >= 32 && t <= 35) || t == 39 || (t >= 41 && t <= 44) || (t >= 48 && t <= 55)
}

// syntheticVPS/SPS/PPS build structurally plausible full parameter-set NAL
// units (2-byte header included). They are a format test-double (Main profile,
// level 5.1, 4:2:0 8-bit and the raster), not a decodable parameter set.
func syntheticVPS() []byte {
	return []byte{0x40, 0x01, 0x0C, 0x01, 0xFF, 0xFF, 0x01, 0x60, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x99, 0x95}
}

// syntheticSPS is syntactically valid up to and including the bit depths, the
// last fields buildHVCC reads.
func syntheticSPS(width, height int) []byte {
	sps := []byte{0x42, 0x01, 0x01, 0x01, 0x60, 0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03, 0x00, 0x99}
	ue := func(v int) string { // Exp-Golomb ue(v) as a string of bits
		b := strconv.FormatInt(int64(v)+1, 2)
		return strings.Repeat("0", len(b)-1) + b
	}
	// sps_id=0, chroma_format_idc=1, raster, no conformance window, 8-bit
	// luma/chroma, then the stop bit and byte alignment.
	bits := ue(0) + ue(1) + ue(width) + ue(height) + "0" + ue(0) + ue(0) + "1"
	for len(bits)%8 != 0 {
		bits += "0"
	}
	for i := 0; i < len(bits); i += 8 {
		v, _ := strconv.ParseUint(bits[i:i+8], 2, 8) // always eight 0/1 digits
		sps = append(sps, byte(v))
	}
	return sps
}

func syntheticPPS() []byte {
	return []byte{0x44, 0x01, 0xC0, 0x72, 0xBC, 0x62, 0x40}
}

// spsConfig holds the SPS fields an HEVCDecoderConfigurationRecord repeats.
type spsConfig struct {
	profileTierLevel     [12]byte // general_profile_space .. general_level_idc
	numTemporalLayers    byte
	temporalIDNested     byte
	chromaFormat         byte
	bitDepthLumaMinus8   byte
	bitDepthChromaMinus8 byte
}

// parseSPS reads the decoder-configuration fields from a full SPS NAL unit. It
// reports false when the SPS is truncated or holds out-of-range values.
func parseSPS(nal []byte) (cfg spsConfig, ok bool) {
	if len(nal) < 2 || nalTypeOf(nal) != 33 {
		return cfg, false
	}
	r := bitReader{data: unescapeRBSP(nal[2:])}
	r.bits(4) // sps_video_parameter_set_id
	maxSubLayersMinus1 := r.bits(3)
	cfg.numTemporalLayers = byte(maxSubLayersMinus1 + 1)
	cfg.temporalIDNested = byte(r.bits(1))
	for i := range cfg.profileTierLevel {
		cfg.profileTierLevel[i] = byte(r.bits(8))
	}
	if maxSubLayersMinus1 > 0 {
		// Presence flags for 8 sub-layers (padded), then 88 profile bits and
		// 8 level bits for each sub-layer that has them.
		flags := r.bits(16)
		for i := uint32(0); i < maxSubLayersMinus1; i++ {
			if flags>>(15-2*i)&1 != 0 {
				r.pos += 88
			}
			if flags>>(14-2*i)&1 != 0 {
				r.pos += 8
			}
		}
	}
	r.ue() // sps_seq_parameter_set_id
	chroma := r.ue()
	if chroma == 3 {
		r.bits(1) // separate_colour_plane_flag
	}
	r.ue()              // pic_width_in_luma_samples
	r.ue()              // pic_height_in_luma_samples
	if r.bits(1) != 0 { // conformance_window_flag
		for i := 0; i < 4; i++ {
			r.ue()
		}
	}
	luma, chromaDepth := r.ue(), r.ue()
	if r.bad || maxSubLayersMinus1 > 6 || chroma > 3 || luma > 7 || chromaDepth > 7 {
		return cfg, false
	}
	cfg.chromaFormat = byte(chroma)
	cfg.bitDepthLumaMinus8 = byte(luma)
	cfg.bitDepthChromaMinus8 = byte(chromaDepth)
	return cfg, true
}

// unescapeRBSP removes emulation-prevention bytes (the 03 of 00 00 03).
func unescapeRBSP(b []byte) []byte {
	out := make([]byte, 0, len(b))
	zeros := 0
	for _, v := range b {
		if zeros >= 2 && v == 3 {
			zeros = 0
			continue
		}
		if v == 0 {
			zeros++
		} else {
			zeros = 0
		}
		out = append(out, v)
	}
	return out
}

// bitReader reads MSB-first bits. Reading past the end yields zeros and sets bad.
type bitReader struct {
	data []byte
	pos  int
	bad  bool
}

func (r *bitReader) bits(n int) uint32 {
	var v uint32
	for ; n > 0; n-- {
		v <<= 1
		if r.pos >= len(r.data)*8 {
			r.bad = true
			continue
		}
		v |= uint32(r.data[r.pos/8]>>(7-r.pos%8)) & 1
		r.pos++
	}
	return v
}

// ue reads an unsigned Exp-Golomb code.
func (r *bitReader) ue() uint32 {
	zeros := 0
	for r.bits(1) == 0 {
		zeros++
		if r.bad || zeros > 31 {
			r.bad = true
			return 0
		}
	}
	return 1<<zeros - 1 + r.bits(zeros)
}

// buildHVCC assembles an ISO/IEC 14496-15 HEVCDecoderConfigurationRecord from
// full VPS/SPS/PPS NAL units (2-byte headers included, as the arrays require).
// Profile, tier, level, chroma format and bit depths come from the SPS; nil is
// returned when the SPS cannot be parsed.
func buildHVCC(vps, sps, pps []byte) []byte {
	cfg, ok := parseSPS(sps)
	if !ok {
		return nil
	}
	out := []byte{1} // configurationVersion
	out = append(out, cfg.profileTierLevel[:]...)
	out = append(out,
		0xF0, 0x00, // reserved(4) + min_spatial_segmentation_idc=0
		0xFC,                          // reserved(6) + parallelismType=0 (unknown)
		0xFC|cfg.chromaFormat,         // reserved(6) + chroma_format_idc
		0xF8|cfg.bitDepthLumaMinus8,   // reserved(5) + bit_depth_luma_minus8
		0xF8|cfg.bitDepthChromaMinus8, // reserved(5) + bit_depth_chroma_minus8
		0x00, 0x00,                    // avgFrameRate=0 (unspecified)
		cfg.numTemporalLayers<<3|cfg.temporalIDNested<<2|3, // constantFrameRate=0, lengthSizeMinusOne=3
		3, // numOfArrays (full 8 bits)
	)
	for _, nal := range [][]byte{vps, sps, pps} {
		out = append(out, byte(0x80|nalTypeOf(nal)), 0, 1) // array_completeness=1, numNalus=1
		out = binary.BigEndian.AppendUint16(out, uint16(len(nal)))
		out = append(out, nal...)
	}
	return out
}

func buildSyntheticHVCC(width, height int) []byte {
	return buildHVCC(syntheticVPS(), syntheticSPS(width, height), syntheticPPS())
}

// syntheticSlicePayload fills a slice-segment RBSP (first byte 0x80 =
// first_slice_segment_in_pic_flag set) with a deterministic xorshift stream
// seeded by eye/pair/pts, honouring the per-eye target byte count so dynamic
// bitrate changes visibly resize access units. Emulation-prevention bytes
// that would form a fake start code (00 00 01) are avoided.
func syntheticSlicePayload(eye int, pairID uint64, pts int64, isKey bool, target int) []byte {
	if target < 16 {
		target = 16
	}
	b := make([]byte, target)
	b[0] = 0x80
	state := (pairID+1)*0x9E3779B97F4A7C15 ^ uint64(eye+1)*0xBF58476D1CE4E5B9 ^ uint64(pts) ^ uint64(target) ^ 0x2545F4914F6CDD1D
	for i := 1; i < len(b); i++ {
		state ^= state << 13
		state ^= state >> 7
		state ^= state << 17
		v := byte(state >> 40)
		if i >= 2 && b[i-2] == 0 && b[i-1] == 0 && v == 1 {
			v = 2 // avoid an accidental 00 00 01 start-code pattern
		}
		b[i] = v
	}
	b[len(b)-1] |= 0x80 // a NAL unit never ends in a zero byte
	return b
}

// --- pairEncoder: the engine interface behind crossSession ---

// pairEncoder is implemented by syntheticEncoder and ffmpegEncoder. Methods
// must be safe for concurrent use; submitPair follows the same latest-frame
// -wins admission contract as the Darwin backend (ErrBusy, never queued).
type pairEncoder interface {
	submitPair(pairID uint64, ptsMicros int64) error
	requestKeyframe()
	setBitrateDRL(eye, bps, drlBytes int, drlSec float64) error
	setMaxQP(eye, maxQP int) error
	stats() Stats
	isBusy() bool
	close() error
	startupReport() string
}

var _ pairEncoder = (*syntheticEncoder)(nil)
var _ pairEncoder = (*ffmpegEncoder)(nil)

// --- syntheticEncoder: pure-Go test-double ---

type syntheticEncoder struct {
	cfg     Config
	backend Backend
	onFrame FrameHandler
	width   int
	height  int
	gop     int
	hvcc    []byte

	mu         sync.Mutex
	closed     bool
	inFlight   bool
	forceIDR   bool
	epoch      uint32
	frames     [2]uint64
	bitrateBps [2]int
	maxQP      [2]int
	counters   Stats
}

func newSyntheticEncoder(cfg Config, backend Backend, onFrame FrameHandler) (*syntheticEncoder, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	if onFrame == nil {
		return nil, errors.New("encoder: frame handler is required")
	}
	w, h, err := cfg.EncodeDimensions()
	if err != nil {
		return nil, err
	}
	e := &syntheticEncoder{
		cfg: cfg, backend: backend, onFrame: onFrame,
		width: w, height: h, gop: KeyframeInterval(cfg.FPS),
		hvcc:  buildSyntheticHVCC(w, h),
		epoch: 1,
	}
	e.bitrateBps = [2]int{cfg.BitrateMbpsPerEye * 1_000_000, cfg.BitrateMbpsPerEye * 1_000_000}
	e.counters.Epoch = 1
	return e, nil
}

// sliceTargetBytes sizes a slice payload from the eye's current bitrate:
// roughly bitrate/fps bytes per frame, x6 on key frames, clamped sane.
func (e *syntheticEncoder) sliceTargetBytes(eye int, isKey bool) int {
	bps := e.bitrateBps[eye]
	if bps <= 0 {
		bps = 15_000_000
	}
	fps := e.cfg.FPS
	if fps <= 0 {
		fps = 90
	}
	perFrame := bps / 8 / fps
	if isKey {
		perFrame *= 6
	}
	if perFrame < 64 {
		perFrame = 64
	}
	if perFrame > 1<<20 {
		perFrame = 1 << 20
	}
	return perFrame
}

// buildAU returns the access unit in Annex-B form, parameter sets included;
// submitPair converts it for delivery.
func (e *syntheticEncoder) buildAU(eye int, pairID uint64, ptsMicros int64, isKey bool) []byte {
	var buf []byte
	if isKey {
		buf = appendNAL(buf, syntheticVPS())
		buf = appendNAL(buf, syntheticSPS(e.width, e.height))
		buf = appendNAL(buf, syntheticPPS())
	}
	nalType := 1 // TRAIL_R
	if isKey {
		nalType = 19 // IDR_W_RADL
	}
	payload := syntheticSlicePayload(eye, pairID, ptsMicros, isKey, e.sliceTargetBytes(eye, isKey))
	return appendNAL(buf, append([]byte{byte(nalType << 1), 0x01}, payload...))
}

func (e *syntheticEncoder) submitPair(pairID uint64, ptsMicros int64) error {
	e.mu.Lock()
	if e.closed {
		e.mu.Unlock()
		return errSessionClosed
	}
	if e.inFlight {
		e.counters.DroppedPairs++
		e.counters.DroppedEye[0]++
		e.counters.DroppedEye[1]++
		e.mu.Unlock()
		return ErrBusy
	}
	e.inFlight = true
	forced := e.forceIDR
	e.forceIDR = false
	epoch := e.epoch

	var frames [2]EncodedFrame
	for eye := 0; eye < 2; eye++ {
		isKey := e.frames[eye] == 0 || forced || (e.gop > 0 && e.frames[eye]%uint64(e.gop) == 0)
		f := EncodedFrame{
			Eye: eye, PairID: pairID, PTSMicros: ptsMicros,
			IsKey: isKey, CodecEpoch: epoch,
		}
		if isKey {
			f.HVCC = append([]byte(nil), e.hvcc...)
		}
		f.AU = lengthPrefixedAU(e.buildAU(eye, pairID, ptsMicros, isKey), f.HVCC)
		frames[eye] = f
		e.frames[eye]++
		e.counters.AdmittedEye[eye]++
		if isKey {
			e.counters.KeyEye[eye]++
		}
	}
	e.counters.AdmittedPairs++
	e.counters.Epoch = epoch
	handler := e.onFrame
	e.mu.Unlock()

	// Emit outside the lock: the handler may call Stats()/SetBitrateDRL, and
	// a slow handler keeps inFlight set so concurrent submits get ErrBusy.
	for eye := 0; eye < 2; eye++ {
		handler(frames[eye])
	}

	e.mu.Lock()
	for eye := 0; eye < 2; eye++ {
		e.counters.CompletedEye[eye]++
		e.counters.BytesEye[eye] += uint64(len(frames[eye].AU))
	}
	e.inFlight = false
	e.mu.Unlock()
	return nil
}

func (e *syntheticEncoder) requestKeyframe() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.closed {
		return
	}
	e.forceIDR = true
	e.epoch++
}

func (e *syntheticEncoder) setBitrateDRL(eye, bps, drlBytes int, drlSec float64) error {
	if eye < 0 || eye > 1 {
		return fmt.Errorf("encoder: eye must be 0 or 1, got %d", eye)
	}
	if bps <= 0 {
		return fmt.Errorf("encoder: bitrate bps must be positive, got %d", bps)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.closed {
		return errSessionClosed
	}
	e.bitrateBps[eye] = bps
	return nil
}

func (e *syntheticEncoder) setMaxQP(eye, maxQP int) error {
	if eye < 0 || eye > 1 {
		return fmt.Errorf("encoder: eye must be 0 or 1, got %d", eye)
	}
	if maxQP < 0 || maxQP > 51 {
		return fmt.Errorf("encoder: max QP must be in [0, 51], got %d", maxQP)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.closed {
		return errSessionClosed
	}
	e.maxQP[eye] = maxQP
	return nil
}

func (e *syntheticEncoder) stats() Stats {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.counters
}

func (e *syntheticEncoder) isBusy() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.inFlight
}

func (e *syntheticEncoder) close() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.closed = true
	return nil
}

func (e *syntheticEncoder) startupReport() string {
	e.mu.Lock()
	b0, b1 := e.bitrateBps[0], e.bitrateBps[1]
	e.mu.Unlock()
	return fmt.Sprintf("cross-platform synthetic encoder: backend=%s raster=%dx%d fps=%d bitrate_bps=[%d %d] gop=%d (synthetic test-double; no GPU renderer on this platform)",
		e.backend, e.width, e.height, e.cfg.FPS, b0, b1, e.gop)
}

// --- crossSession: platform-neutral session core for !darwin ---

type crossSession struct {
	cfg    Config
	info   BackendInfo
	engine pairEncoder

	mu     sync.Mutex
	closed bool
}

func openCrossPlatform(cfg Config, onFrame FrameHandler) (*crossSession, error) {
	return openCrossPlatformWithDetector(cfg, onFrame, defaultBackendDetector())
}

func openCrossPlatformWithDetector(cfg Config, onFrame FrameHandler, det backendDetector) (*crossSession, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	if onFrame == nil {
		return nil, errors.New("encoder: frame handler is required")
	}
	var ff *ffmpegEncoder
	info := det.detect().firstWorking(cfg, func(candidate BackendInfo) (err error) {
		ff, err = newFFmpegEncoder(cfg, candidate, onFrame)
		return err
	})
	if info.Backend != BackendSoftware {
		return &crossSession{cfg: cfg, info: info, engine: ff}, nil
	}
	eng, err := newSyntheticEncoder(cfg, BackendSoftware, onFrame)
	if err != nil {
		return nil, err
	}
	return &crossSession{cfg: cfg, info: info, engine: eng}, nil
}

func (s *crossSession) startupReport() string {
	return s.engine.startupReport() + " [" + s.info.Detail + "]"
}

func (s *crossSession) submitPair(pairID uint64, ptsMicros int64) error {
	return s.engine.submitPair(pairID, ptsMicros)
}

func (s *crossSession) requestKeyframe() { s.engine.requestKeyframe() }

func (s *crossSession) setBitrateDRL(eye, bps, drlBytes int, drlSec float64) error {
	return s.engine.setBitrateDRL(eye, bps, drlBytes, drlSec)
}

func (s *crossSession) setMaxQP(eye, maxQP int) error { return s.engine.setMaxQP(eye, maxQP) }

func (s *crossSession) stats() Stats { return s.engine.stats() }

func (s *crossSession) isBusy() bool { return s.engine.isBusy() }

func (s *crossSession) close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	s.mu.Unlock()
	return s.engine.close()
}
