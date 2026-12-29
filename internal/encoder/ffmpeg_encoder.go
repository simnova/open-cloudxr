package encoder

// FFmpeg subprocess encoder for the cross-platform (!darwin) backend.
//
// One ffmpeg process per eye: raw synthetic NV12 is fed on stdin, Annex-B
// HEVC is read from stdout, split into access units and delivered with 4-byte
// length prefixes instead of start codes. Admission is
// latest-frame-wins with a depth-1 queue per eye (ErrBusy when full), the
// same contract as the Darwin VideoToolbox backend. If a detected encoder
// (e.g. hevc_nvenc listed by ffmpeg but no NVIDIA GPU present) fails to
// initialise, newFFmpegEncoder returns an error and the caller falls back
// to the pure-Go synthetic test-double.

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// lockedBuffer is a concurrency-safe stderr sink keeping only a tail.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.buf.Write(p)
	if b.buf.Len() > 4096 {
		data := b.buf.Bytes()
		b.buf.Reset()
		b.buf.Write(data[len(data)-4096:])
	}
	return len(p), nil
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return strings.TrimSpace(b.buf.String())
}

type ffmpegFrameJob struct {
	pairID    uint64
	ptsMicros int64
}

type ffmpegEye struct {
	eye      int
	cmd      *exec.Cmd
	stdin    interface{ Write([]byte) (int, error) }
	jobs     chan ffmpegFrameJob
	procDone chan struct{} // closed once cmd.Wait returns
	waitErr  error         // written before procDone is closed
	stderr   *lockedBuffer

	wg        sync.WaitGroup // writer + reader goroutines
	finished  chan struct{}  // closed when goroutines + process are done
	closeOnce sync.Once

	metaMu sync.Mutex
	meta   []ffmpegFrameJob // FIFO of submitted jobs awaiting their AU
}

func (e *ffmpegEye) pushMeta(job ffmpegFrameJob) {
	e.metaMu.Lock()
	e.meta = append(e.meta, job)
	e.metaMu.Unlock()
}

func (e *ffmpegEye) popMeta() (ffmpegFrameJob, bool) {
	e.metaMu.Lock()
	defer e.metaMu.Unlock()
	if len(e.meta) == 0 {
		return ffmpegFrameJob{}, false
	}
	job := e.meta[0]
	e.meta = e.meta[1:]
	return job, true
}

func (e *ffmpegEye) pendingMeta() int {
	e.metaMu.Lock()
	defer e.metaMu.Unlock()
	return len(e.meta)
}

func (e *ffmpegEye) dead() bool {
	select {
	case <-e.procDone:
		return true
	default:
		return false
	}
}

// closeJobs closes the jobs channel exactly once. Callers that must
// exclude concurrent senders (ffmpegEncoder.close) hold submitMu while
// calling it; see there.
func (e *ffmpegEye) closeJobs() {
	e.closeOnce.Do(func() {
		if e.jobs != nil {
			close(e.jobs)
		}
	})
}

// waitShutdown waits for the writer/reader goroutines and the process to
// finish, killing the process after a grace period. It must not be called
// while holding submitMu or the encoder mutex: the wait can take seconds
// and onFrame callbacks during the drain may call Stats.
func (e *ffmpegEye) waitShutdown() {
	select {
	case <-e.finished:
		return
	case <-time.After(3 * time.Second):
	}
	if e.cmd != nil && e.cmd.Process != nil {
		_ = e.cmd.Process.Kill()
	}
	select {
	case <-e.finished:
	case <-time.After(2 * time.Second):
	}
}

func (e *ffmpegEye) shutdown() {
	e.closeJobs()
	e.waitShutdown()
}

type ffmpegEncoder struct {
	cfg     Config
	info    BackendInfo
	onFrame FrameHandler
	width   int
	height  int
	args    []string

	eyes [2]*ffmpegEye

	submitMu sync.Mutex // serialises admission (depth-1 queue check + send)

	epoch atomic.Uint32

	mu         sync.Mutex
	closed     bool
	bitrateBps [2]int
	maxQP      [2]int
	counters   Stats
}

func newFFmpegEncoder(cfg Config, info BackendInfo, onFrame FrameHandler) (*ffmpegEncoder, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	if onFrame == nil {
		return nil, errors.New("encoder: frame handler is required")
	}
	if info.FFmpegPath == "" {
		return nil, errors.New("encoder: no ffmpeg binary")
	}
	w, h, err := cfg.EncodeDimensions()
	if err != nil {
		return nil, err
	}
	enc := &ffmpegEncoder{
		cfg: cfg, info: info, onFrame: onFrame, width: w, height: h,
		args: FFmpegArgs(cfg, info.Backend, w, h),
	}
	enc.epoch.Store(1)
	enc.bitrateBps = [2]int{cfg.BitrateMbpsPerEye * 1_000_000, cfg.BitrateMbpsPerEye * 1_000_000}
	enc.counters.Epoch = 1

	for eye := 0; eye < 2; eye++ {
		fe, err := enc.startEye(eye)
		if err != nil {
			for _, started := range enc.eyes[:eye] {
				started.shutdown()
			}
			return nil, err
		}
		enc.eyes[eye] = fe
	}
	return enc, nil
}

func (e *ffmpegEncoder) startEye(eye int) (*ffmpegEye, error) {
	cmd := exec.Command(e.info.FFmpegPath, e.args...)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("encoder: ffmpeg eye %d stdin pipe: %w", eye, err)
	}
	// Not cmd.StdoutPipe: cmd.Wait closes that pipe when the process exits, losing
	// output the reader has not read yet. runReader owns this pipe instead, so
	// Wait can run at once (dead() sees an exit promptly) without losing any.
	stdout, stdoutW, err := os.Pipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("encoder: ffmpeg eye %d stdout pipe: %w", eye, err)
	}
	cmd.Stdout = stdoutW
	stderr := &lockedBuffer{}
	cmd.Stderr = stderr
	err = cmd.Start()
	_ = stdoutW.Close() // only the child may hold it, or the reader never sees EOF
	if err != nil {
		_ = stdout.Close()
		return nil, fmt.Errorf("encoder: start ffmpeg eye %d (%s %s): %w", eye, e.info.FFmpegPath, e.info.Backend.ffmpegEncoderName(), err)
	}

	fe := &ffmpegEye{
		eye: eye, cmd: cmd, stdin: stdin, stderr: stderr,
		jobs:     make(chan ffmpegFrameJob, 1),
		procDone: make(chan struct{}),
		finished: make(chan struct{}),
	}

	fe.wg.Add(2)
	go fe.runWriter(e.width, e.height)
	go fe.runReader(stdout, func(au []byte) { e.onAccessUnit(eye, au) })
	go func() {
		fe.waitErr = cmd.Wait()
		close(fe.procDone)
	}()
	go func() {
		fe.wg.Wait()
		<-fe.procDone
		close(fe.finished)
	}()

	// Startup check: a listed-but-broken hardware encoder (no GPU/driver)
	// makes ffmpeg exit immediately; surface that so the caller can fall back.
	select {
	case <-fe.procDone:
		fe.shutdown()
		return nil, fmt.Errorf("encoder: ffmpeg eye %d exited during startup (%v): %s", eye, fe.waitErr, tailLine(stderr.String()))
	case <-time.After(100 * time.Millisecond):
	}
	return fe, nil
}

func tailLine(s string) string {
	if i := strings.LastIndex(s, "\n"); i >= 0 {
		s = s[i+1:]
	}
	if len(s) > 240 {
		s = s[len(s)-240:]
	}
	return s
}

func (fe *ffmpegEye) runWriter(width, height int) {
	defer fe.wg.Done()
	defer func() {
		if c, ok := fe.stdin.(interface{ Close() error }); ok {
			_ = c.Close()
		}
	}()
	for job := range fe.jobs {
		nv12 := syntheticNV12(width, height, job)
		if _, err := fe.stdin.Write(nv12); err != nil {
			return
		}
	}
}

// runReader delivers access units until EOF, then closes stdout.
func (fe *ffmpegEye) runReader(stdout io.ReadCloser, onAU func([]byte)) {
	defer fe.wg.Done()
	defer func() { _ = stdout.Close() }()
	scanner := &annexBScanner{}
	buf := make([]byte, 32*1024)
	for {
		n, err := stdout.Read(buf)
		if n > 0 {
			for _, au := range scanner.push(buf[:n]) {
				onAU(au)
			}
		}
		if err != nil {
			break
		}
	}
	for _, au := range scanner.flush() {
		onAU(au)
	}
}

// syntheticNV12 renders a cheap moving test pattern (Y gradient + neutral
// chroma) at the encode raster. There is no GPU renderer on !darwin, so the
// ffmpeg path encodes this pattern, exactly like SubmitSyntheticPair does on
// Darwin.
func syntheticNV12(width, height int, job ffmpegFrameJob) []byte {
	ySize := width * height
	buf := make([]byte, ySize+ySize/2)
	phase := byte(job.pairID)
	for y := 0; y < height; y++ {
		row := buf[y*width : (y+1)*width]
		base := phase + byte(y)
		for x := range row {
			row[x] = base + byte(x/16)
		}
	}
	for i := ySize; i < len(buf); i++ {
		buf[i] = 128
	}
	return buf
}

func (e *ffmpegEncoder) submitPair(pairID uint64, ptsMicros int64) error {
	e.submitMu.Lock()
	defer e.submitMu.Unlock()

	e.mu.Lock()
	if e.closed {
		e.mu.Unlock()
		return errSessionClosed
	}
	e.mu.Unlock()

	for eye := 0; eye < 2; eye++ {
		if e.eyes[eye].dead() {
			e.mu.Lock()
			e.counters.Bad = true
			e.counters.Error = fmt.Sprintf("ffmpeg eye %d exited: %v: %s", eye, e.eyes[eye].waitErr, tailLine(e.eyes[eye].stderr.String()))
			e.mu.Unlock()
			return fmt.Errorf("encoder: ffmpeg backend died (eye %d): %v", eye, e.eyes[eye].waitErr)
		}
	}
	// Depth-1 latest-wins admission, checked for both eyes before sending.
	if len(e.eyes[0].jobs) > 0 || len(e.eyes[1].jobs) > 0 {
		e.mu.Lock()
		e.counters.DroppedPairs++
		e.counters.DroppedEye[0]++
		e.counters.DroppedEye[1]++
		e.mu.Unlock()
		return ErrBusy
	}
	job := ffmpegFrameJob{pairID: pairID, ptsMicros: ptsMicros}
	for eye := 0; eye < 2; eye++ {
		e.eyes[eye].pushMeta(job)
		select {
		case e.eyes[eye].jobs <- job:
		default: // raced with writer drain state; treat as busy
			e.mu.Lock()
			e.counters.DroppedPairs++
			e.counters.DroppedEye[0]++
			e.counters.DroppedEye[1]++
			e.mu.Unlock()
			return ErrBusy
		}
	}

	e.mu.Lock()
	e.counters.AdmittedPairs++
	e.counters.AdmittedEye[0]++
	e.counters.AdmittedEye[1]++
	e.counters.Epoch = e.epoch.Load()
	e.mu.Unlock()
	return nil
}

// onAccessUnit delivers one Annex-B access unit from the scanner.
func (e *ffmpegEncoder) onAccessUnit(eye int, au []byte) {
	job, _ := e.eyes[eye].popMeta() // zero job if the queue desynced on a drop
	isKey := annexBAUIsKey(au)
	f := EncodedFrame{
		Eye: eye, PairID: job.pairID, PTSMicros: job.ptsMicros,
		IsKey: isKey, CodecEpoch: e.epoch.Load(),
	}
	if isKey {
		f.HVCC = hvccFromAnnexBAU(au)
	}
	f.AU = lengthPrefixedAU(au, f.HVCC)
	e.mu.Lock()
	e.counters.CompletedEye[eye]++
	e.counters.BytesEye[eye] += uint64(len(f.AU))
	if isKey {
		e.counters.KeyEye[eye]++
	}
	e.mu.Unlock()
	e.onFrame(f)
}

func (e *ffmpegEncoder) requestKeyframe() {
	// ffmpeg driven over a rawvideo pipe offers no interactive force-IDR
	// channel; record the request (epoch bump) and rely on the periodic GOP
	// IDR. The synthetic backend honours forced IDRs exactly.
	e.epoch.Add(1)
}

func (e *ffmpegEncoder) setBitrateDRL(eye, bps, drlBytes int, drlSec float64) error {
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
	// Recorded only: bitrate is fixed by the ffmpeg CLI for a pipe-fed
	// process (see startupReport). The synthetic backend applies it live.
	e.bitrateBps[eye] = bps
	return nil
}

func (e *ffmpegEncoder) setMaxQP(eye, maxQP int) error {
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

func (e *ffmpegEncoder) stats() Stats {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.counters
}

func (e *ffmpegEncoder) isBusy() bool {
	return len(e.eyes[0].jobs) > 0 || len(e.eyes[1].jobs) > 0 ||
		e.eyes[0].pendingMeta() > 0 || e.eyes[1].pendingMeta() > 0
}

func (e *ffmpegEncoder) close() error {
	// submitPair holds submitMu from its closed check through its sends
	// on the eyes' jobs channels. Taking submitMu here (before e.mu, the
	// same order submitPair uses) therefore excludes any in-progress
	// submit: once we hold it, no goroutine can send on a jobs channel
	// after we close it, and any job already admitted is buffered before
	// the close below so the writers still drain it. Submits that start
	// after we release submitMu see closed and return errSessionClosed
	// without touching the channels.
	e.submitMu.Lock()
	e.mu.Lock()
	if e.closed {
		e.mu.Unlock()
		e.submitMu.Unlock()
		return nil
	}
	e.closed = true
	for _, eye := range e.eyes {
		if eye != nil {
			eye.closeJobs()
		}
	}
	e.mu.Unlock()
	e.submitMu.Unlock()
	// Wait without holding submitMu or e.mu: the per-eye wait can take
	// seconds, and onFrame callbacks during the drain may call Stats()
	// (which takes e.mu).
	for _, eye := range e.eyes {
		if eye != nil {
			eye.waitShutdown()
		}
	}
	return nil
}

func (e *ffmpegEncoder) startupReport() string {
	return fmt.Sprintf("cross-platform ffmpeg encoder: backend=%s ffmpeg=%q args=%s bitrate_bps=[%d %d] (note: live SetBitrateDRL/force-IDR are not applied to pipe-fed ffmpeg; GOP IDRs bound recovery)",
		e.info.Backend, e.info.FFmpegPath, strings.Join(e.args, " "), e.bitrateBps[0], e.bitrateBps[1])
}

// --- Annex-B stream scanner: splits a byte stream into access units ---

func annexBAUIsKey(au []byte) bool {
	for _, nal := range parseAnnexBNALs(au) {
		switch nalTypeOf(nal) {
		case 19, 20, 21: // IDR_W_RADL, IDR_N_LP, CRA
			return true
		}
	}
	return false
}

// hvccFromAnnexBAU extracts VPS/SPS/PPS from a key access unit and builds the
// decoder configuration record. Returns nil when any parameter set is missing or
// the SPS cannot be parsed.
func hvccFromAnnexBAU(au []byte) []byte {
	var vps, sps, pps []byte
	for _, nal := range parseAnnexBNALs(au) {
		if len(nal) < 2 {
			continue
		}
		switch nalTypeOf(nal) {
		case 32:
			vps = nal
		case 33:
			sps = nal
		case 34:
			pps = nal
		}
	}
	if vps == nil || sps == nil || pps == nil {
		return nil
	}
	return buildHVCC(vps, sps, pps)
}

// lengthPrefixedAU converts an Annex-B access unit to the EncodedFrame.AU form:
// each NAL unit behind its 4-byte big-endian length (hvcC lengthSizeMinusOne=3).
//
// Parameter sets that hvcc carries are left out, because its arrays are marked
// complete (array_completeness=1) and the viewer decodes the stream as hvc1. A
// parameter set that hvcc lacks stays in the AU, so none is ever lost.
func lengthPrefixedAU(annexB, hvcc []byte) []byte {
	out := make([]byte, 0, len(annexB)+16) // 3-byte start codes grow by one
	for _, nal := range parseAnnexBNALs(annexB) {
		if t := nalTypeOf(nal); t >= 32 && t <= 34 {
			// Match the whole hvcC array entry: 16-bit length, then the NAL.
			entry := binary.BigEndian.AppendUint16(nil, uint16(len(nal)))
			if bytes.Contains(hvcc, append(entry, nal...)) {
				continue
			}
		}
		out = binary.BigEndian.AppendUint32(out, uint32(len(nal)))
		out = append(out, nal...)
	}
	return out
}

// parseAnnexBNALs splits a complete Annex-B buffer into full NAL units
// (2-byte header + payload), accepting both 3- and 4-byte start codes. Zero
// bytes after a NAL unit are Annex-B padding (trailing_zero_8bits), not NAL data.
func parseAnnexBNALs(data []byte) [][]byte {
	scs := findStartCodes(data)
	var nals [][]byte
	for i, sc := range scs {
		end := len(data)
		if i+1 < len(scs) {
			end = scs[i+1].start
		}
		if nal := bytes.TrimRight(data[sc.end:end], "\x00"); len(nal) >= 2 {
			nals = append(nals, nal)
		}
	}
	return nals
}

type startCode struct {
	start int // index of the first 0x00
	end   int // index just past the 0x01
}

func findStartCodes(b []byte) []startCode {
	var out []startCode
	for i := 0; i+2 < len(b); i++ {
		if b[i] != 0 || b[i+1] != 0 {
			continue
		}
		if b[i+2] == 1 {
			out = append(out, startCode{i, i + 3})
			i += 2
			continue
		}
		if i+3 < len(b) && b[i+2] == 0 && b[i+3] == 1 {
			out = append(out, startCode{i, i + 4})
			i += 3
		}
	}
	return out
}

// annexBScanner incrementally groups NALs into access units. Once the current
// AU contains a slice, the next AU starts at either a slice segment with
// first_slice_segment_in_pic_flag set or a NAL that can only lead an AU (see
// startsNextAU), so parameter sets stay with the key AU that follows them.
// Completed AUs are emitted with normalised 4-byte start codes.
type annexBScanner struct {
	pending    []byte // unconsumed stream tail (last, incomplete NAL)
	au         []byte
	auHasSlice bool
}

func (s *annexBScanner) addNAL(nal []byte) (completed []byte) {
	if len(nal) < 2 {
		return nil
	}
	t := nalTypeOf(nal)
	isSlice := isSliceNALType(t)
	firstSlice := isSlice && len(nal) > 2 && nal[2]&0x80 != 0
	if s.auHasSlice && (firstSlice || startsNextAU(t)) {
		completed = s.au
		s.au = nil
		s.auHasSlice = false
	}
	s.au = appendNAL(s.au, nal)
	if isSlice {
		s.auHasSlice = true
	}
	return completed
}

func (s *annexBScanner) push(chunk []byte) [][]byte {
	s.pending = append(s.pending, chunk...)
	var out [][]byte
	for {
		scs := findStartCodes(s.pending)
		if len(scs) < 2 {
			break
		}
		nal := s.pending[scs[0].end:scs[1].start]
		if done := s.addNAL(nal); done != nil {
			out = append(out, done)
		}
		rest := append([]byte(nil), s.pending[scs[1].start:]...)
		s.pending = rest
	}
	return out
}

func (s *annexBScanner) flush() [][]byte {
	var out [][]byte
	scs := findStartCodes(s.pending)
	for i, sc := range scs {
		end := len(s.pending)
		if i+1 < len(scs) {
			end = scs[i+1].start
		}
		if done := s.addNAL(s.pending[sc.end:end]); done != nil {
			out = append(out, done)
		}
	}
	s.pending = nil
	if len(s.au) > 0 {
		out = append(out, s.au)
		s.au = nil
		s.auHasSlice = false
	}
	return out
}
