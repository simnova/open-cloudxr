package encoder

// Encoder selection for the cross-platform (!darwin) backend.
//
// An ffmpeg build lists encoders that this machine may not be able to run, and
// ffmpeg may not open the encoder until the first frame arrives. So each listed
// encoder must first encode a few frames in a throwaway ffmpeg process. The
// live eye processes never see those frames.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

// Time limits for Open. In the worst case it takes about 47 s:
//
//	 5.5 s  list the encoders (encoderListTimeout + probeReapGrace)
//	17   s  probe until openBudget is used up, plus the reap time of that probe
//	10.2 s  start both live eyes of that encoder and shut them down again
//	14.2 s  probe and start the last encoder, which always gets its turn
//
// That needs nearly every step to hang. One hung encoder costs probeTimeout, and
// a working or cleanly failing one costs only the time ffmpeg takes to run. The
// one step without a hard limit is a listing process that the OS cannot kill;
// listing encoders does not touch the GPU.
const (
	encoderListTimeout = 5 * time.Second
	// probeTimeout is how long one encoder may take to encode the probe frames.
	probeTimeout = 3 * time.Second
	// probeReapGrace bounds the wait for a killed ffmpeg's pipes to close, and
	// then again the wait for the process itself.
	probeReapGrace = 500 * time.Millisecond
	// openBudget lets all four encoders hang in their probe and still be tried.
	openBudget = 4 * (probeTimeout + 2*probeReapGrace)

	probeFrames = 3
)

// RejectedBackend is a listed ffmpeg encoder that did not work here.
type RejectedBackend struct {
	Encoder string `json:"encoder"` // ffmpeg encoder name, e.g. "hevc_nvenc"
	Reason  string `json:"reason"`
}

// firstWorking tries the encoders listed in info in priority order and returns
// info for the first one that passes its probe and start (nil: probe only).
// When none works, the result has BackendSoftware. Encoders after the accepted
// one are never started.
func (info BackendInfo) firstWorking(cfg Config, start func(BackendInfo) error) BackendInfo {
	return info.firstWorkingBy(time.Now().Add(openBudget), cfg, start)
}

// firstWorkingBy is firstWorking with a deadline for all but the last encoder.
// That one (normally libx265) is always tried, so slow failures before it cannot
// lead to the synthetic pattern while a listed encoder works.
func (info BackendInfo) firstWorkingBy(deadline time.Time, cfg Config, start func(BackendInfo) error) BackendInfo {
	if info.Backend == BackendSoftware {
		return info // nothing to try; Detail already says why
	}
	info.Rejected = nil
	listed := listedBackends(info.Encoders)
	for i, b := range listed {
		info.Backend = b
		timeout := probeTimeout
		if i < len(listed)-1 {
			timeout = min(timeout, time.Until(deadline))
		}
		err := info.probe(cfg, timeout)
		if err == nil && start != nil {
			err = start(info)
		}
		if err == nil {
			info.Detail = fmt.Sprintf("ffmpeg=%s backend=%s%s", info.FFmpegPath, b, info.rejections())
			return info
		}
		info.Rejected = append(info.Rejected, RejectedBackend{Encoder: b.ffmpegEncoderName(), Reason: err.Error()})
	}
	info.Backend = BackendSoftware
	info.Detail = fmt.Sprintf("ffmpeg=%s: no listed encoder works, fell back to synthetic test-double%s", info.FFmpegPath, info.rejections())
	return info
}

// rejections formats Rejected as a suffix for Detail.
func (info BackendInfo) rejections() string {
	var sb strings.Builder
	for _, r := range info.Rejected {
		fmt.Fprintf(&sb, "; rejected %s: %s", r.Encoder, r.Reason)
	}
	return sb.String()
}

// probe checks that info.Backend can encode with the live session's arguments.
func (info BackendInfo) probe(cfg Config, timeout time.Duration) error {
	if timeout <= 0 {
		return errors.New("not tried: earlier encoders used up the startup time")
	}
	w, h, err := cfg.EncodeDimensions()
	if err != nil {
		return err
	}
	return probeFFmpeg(info.FFmpegPath, FFmpegArgs(cfg, info.Backend, w, h), w, h, timeout)
}

// probeFFmpeg runs one ffmpeg process over probeFrames NV12 frames and requires
// a clean exit and an HEVC access unit with picture data. It kills the process
// after timeout, and returns at most 2*probeReapGrace after that.
func probeFFmpeg(ffmpegPath string, args []string, width, height int, timeout time.Duration) error {
	frame := syntheticNV12(width, height, ffmpegFrameJob{})
	frames := make([]io.Reader, probeFrames)
	for i := range frames {
		frames[i] = bytes.NewReader(frame)
	}

	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	cmd := exec.CommandContext(ctx, ffmpegPath, args...)
	cmd.WaitDelay = probeReapGrace
	cmd.Stdin = io.MultiReader(frames...) // closed after the last frame
	var stdout bytes.Buffer
	stderr := &lockedBuffer{}
	cmd.Stdout, cmd.Stderr = &stdout, stderr
	if err := cmd.Start(); err != nil {
		cancel()
		return fmt.Errorf("probe did not start: %w", err)
	}
	done := make(chan error, 1)
	go func() {
		defer cancel()
		done <- cmd.Wait()
	}()

	var err error
	select {
	case err = <-done:
	case <-time.After(timeout + 2*probeReapGrace):
		// A process stuck in a GPU driver call can outlive its kill. Do not
		// hold up Open: the goroutine above reaps it when the call returns.
		return fmt.Errorf("probe hung for %v and has not exited since it was killed%s", timeout, stderrReason(stderr))
	}
	if err != nil {
		if ctx.Err() == context.DeadlineExceeded {
			return fmt.Errorf("probe hung, killed after %v%s", timeout, stderrReason(stderr))
		}
		return fmt.Errorf("probe failed (%w)%s", err, stderrReason(stderr))
	}
	scanner := &annexBScanner{}
	for _, au := range append(scanner.push(stdout.Bytes()), scanner.flush()...) {
		for _, nal := range parseAnnexBNALs(au) {
			if isSliceNALType(nalTypeOf(nal)) {
				return nil
			}
		}
	}
	return fmt.Errorf("probe produced no HEVC access unit (%d bytes)%s", stdout.Len(), stderrReason(stderr))
}

// stderrReason picks the useful part of ffmpeg's stderr: the first message from
// a component ("[hevc_nvenc @ 0x...] Cannot load libcuda.so.1") and the last line,
// which on its own is often just "Conversion failed!".
func stderrReason(stderr *lockedBuffer) string {
	text := stderr.String()
	if text == "" {
		return ""
	}
	last := tailLine(text)
	for _, line := range strings.Split(text, "\n") {
		if line = strings.TrimSpace(line); strings.HasPrefix(line, "[") {
			if first := tailLine(line); first != last {
				return ": " + first + " / " + last
			}
			break
		}
	}
	return ": " + last
}

// crossCapabilityProfile describes info in the ProbeHardware format.
func crossCapabilityProfile(info BackendInfo) *CapabilityProfile {
	prof := &CapabilityProfile{RejectedEncoders: info.Rejected}
	prof.Device.BrandString = fmt.Sprintf("%s/%s cross-platform (ffmpeg backend: %s)", runtime.GOOS, runtime.GOARCH, info.Backend)
	prof.Device.NCPU = runtime.NumCPU()
	prof.GPU.Present = info.Backend.IsHardware()
	prof.GPU.Name = info.Backend.String()
	prof.HEVC1792.Available = info.Backend != BackendSoftware
	if !prof.HEVC1792.Available {
		prof.HEVC1792.CreateStatus = -1
	}
	prof.Topology.Verdict = info.Backend.String()
	prof.Thermal.StateName = "unknown (" + runtime.GOOS + ")"
	return prof
}
