package main

import (
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"strings"
	"sync/atomic"
	"time"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

// encodeCheckResult carries every count the encode-check verdict needs.
// It is filled from the frame handler's atomic counters and the session
// Stats snapshot, then judged by evaluateEncodeCheck. ErrBusy pairs are
// reported via Busy but never fail the check on their own.
type encodeCheckResult struct {
	Submitted     uint64
	Admitted      uint64
	Busy          uint64
	Completed     [2]uint64
	Keys          [2]uint64
	ErrorFrames   [2]uint64
	InvalidFrames uint64
	Bad           bool
	Error         string
}

var eyeNames = [2]string{"left", "right"}

// evaluateEncodeCheck is the pure encode-check verdict: it returns nil
// only when the encoder really passed. A run fails when the session is
// Bad, no pair was admitted, an eye has no completed frames or no
// keyframe, an eye reported a nonzero frame Status, or an eye completed
// fewer frames than were admitted. Busy (ErrBusy) pairs alone do not fail.
func evaluateEncodeCheck(r encodeCheckResult) error {
	var problems []string
	if r.Bad {
		if r.Error != "" {
			problems = append(problems, fmt.Sprintf("encoder reported Bad (err=%q)", r.Error))
		} else {
			problems = append(problems, "encoder reported Bad")
		}
	}
	if r.Admitted == 0 {
		problems = append(problems, "no pairs admitted")
	}
	if r.InvalidFrames > 0 {
		problems = append(problems, fmt.Sprintf("%d frames with an invalid eye", r.InvalidFrames))
	}
	for eye := 0; eye < 2; eye++ {
		name := eyeNames[eye]
		if r.Completed[eye] == 0 {
			problems = append(problems, fmt.Sprintf("%s eye completed no frames", name))
		}
		if r.Keys[eye] == 0 {
			problems = append(problems, fmt.Sprintf("%s eye completed no keyframes", name))
		}
		if r.ErrorFrames[eye] > 0 {
			problems = append(problems, fmt.Sprintf("%s eye reported %d frames with nonzero Status", name, r.ErrorFrames[eye]))
		}
		if r.Completed[eye] < r.Admitted {
			problems = append(problems, fmt.Sprintf("%s eye completed %d frames, fewer than %d admitted", name, r.Completed[eye], r.Admitted))
		}
	}
	if len(problems) == 0 {
		return nil
	}
	return fmt.Errorf("encode-check failed: %s", strings.Join(problems, "; "))
}

// validateEncodeCheckPairs rejects a non-positive --pairs before the
// encoder is opened.
func validateEncodeCheckPairs(pairs int) error {
	if pairs < 1 {
		return fmt.Errorf("--pairs must be at least 1, got %d", pairs)
	}
	return nil
}

// encodeCheckAccounted reports whether both eyes have accounted for all
// admitted pairs (completed plus error frames).
func encodeCheckAccounted(admitted uint64, completed, errorFrames [2]uint64) bool {
	if admitted == 0 {
		return true
	}
	for eye := 0; eye < 2; eye++ {
		if completed[eye]+errorFrames[eye] < admitted {
			return false
		}
	}
	return true
}

// encodeCheckSession is the subset of encoder.Session that encode-check
// drains: a Stats snapshot and an idempotent Close.
type encodeCheckSession interface {
	Stats() encoder.Stats
	Close() error
}

// encodeCheckCounters holds the frame handler's atomic counters.
type encodeCheckCounters struct {
	completed [2]atomic.Uint64
	bytes     [2]atomic.Uint64
	keys      [2]atomic.Uint64
	errFrames [2]atomic.Uint64
	invalid   atomic.Uint64
}

func (c *encodeCheckCounters) onFrame(f encoder.EncodedFrame) {
	if f.Eye < 0 || f.Eye > 1 {
		c.invalid.Add(1)
		return
	}
	if f.Status != 0 {
		c.errFrames[f.Eye].Add(1)
		return
	}
	c.completed[f.Eye].Add(1)
	c.bytes[f.Eye].Add(uint64(len(f.AU)))
	if f.IsKey {
		c.keys[f.Eye].Add(1)
	}
}

func (c *encodeCheckCounters) accounted(admitted uint64) bool {
	var doneC, doneE [2]uint64
	for eye := 0; eye < 2; eye++ {
		doneC[eye] = c.completed[eye].Load()
		doneE[eye] = c.errFrames[eye].Load()
	}
	return encodeCheckAccounted(admitted, doneC, doneE)
}

// mergeEncodeCheckStats folds a post-Close Stats into the pre-Close one:
// Bad/Error that only surfaced while flushing are kept, without losing the
// pre-Close snapshot on backends that return a zero Stats after Close.
func mergeEncodeCheckStats(before, after encoder.Stats) encoder.Stats {
	st := before
	if after.Bad {
		st.Bad = true
	}
	if after.Error != "" {
		st.Error = after.Error
	}
	return st
}

// drainEncodeCheck closes sess to flush frames the backend holds until
// stdin closes (ffmpeg/x265 pipelining), then collects the counters.
//
// Stats is captured before Close because the Darwin backend returns a
// zero Stats after Close; the post-Close read only merges in Bad/Error
// that surfaced during the flush on backends that preserve counters
// after Close (!darwin). The handler counters are read after Close so
// flushed frames count. The Close error is returned, not swallowed.
func drainEncodeCheck(sess encodeCheckSession, counters *encodeCheckCounters, submitted, admitted, busy uint64) (encodeCheckResult, encoder.Stats, error) {
	stBefore := sess.Stats()
	closeErr := sess.Close()
	st := mergeEncodeCheckStats(stBefore, sess.Stats())

	result := encodeCheckResult{
		Submitted:     submitted,
		Admitted:      admitted,
		Busy:          busy,
		InvalidFrames: counters.invalid.Load(),
		Bad:           st.Bad,
		Error:         st.Error,
	}
	for eye := 0; eye < 2; eye++ {
		result.Completed[eye] = counters.completed[eye].Load()
		result.Keys[eye] = counters.keys[eye].Load()
		result.ErrorFrames[eye] = counters.errFrames[eye].Load()
	}
	return result, st, closeErr
}

// encodeCheckVerdict judges r and also fails the check on a Close error.
func encodeCheckVerdict(r encodeCheckResult, closeErr error) error {
	verdict := evaluateEncodeCheck(r)
	if closeErr != nil {
		verdict = errors.Join(verdict, fmt.Errorf("close encode session: %w", closeErr))
	}
	return verdict
}

func runEncodeCheck(args []string) error {
	fs := flag.NewFlagSet("encode-check", flag.ContinueOnError)
	pairs := fs.Int("pairs", 45, "Number of stereo pairs to encode at 90 Hz")
	bitrate := fs.Int("bitrate", 15, "Target bitrate in Mbps per eye")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if err := validateEncodeCheckPairs(*pairs); err != nil {
		return err
	}

	var counters encodeCheckCounters

	cfg := encoder.DefaultConfig()
	cfg.BitrateMbpsPerEye = *bitrate

	sess, err := encoder.Open(cfg, counters.onFrame)
	if err != nil {
		return err
	}
	logEncoderStartupReport(slog.Default(), sess.StartupReport())
	defer func() { _ = sess.Close() }()

	start := time.Now()
	var admitted, busy uint64
	for i := 1; i <= *pairs; i++ {
		ptsUs := int64(i) * 11111
		err := sess.SubmitSyntheticPair(uint64(i), ptsUs)
		switch err {
		case nil:
			admitted++
		case encoder.ErrBusy:
			busy++
		default:
			return err
		}
		time.Sleep(11 * time.Millisecond)
	}
	// Bounded wait for in-flight frames: end as soon as both eyes have
	// accounted for every admitted pair, up to 2s, instead of a fixed
	// sleep that fails slow machines falsely.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if counters.accounted(admitted) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	// Close explicitly to flush frames the ffmpeg backend holds until
	// stdin closes, and only then read the counters and judge. The
	// deferred Close above stays for the error paths; it is idempotent.
	result, st, closeErr := drainEncodeCheck(sess, &counters, uint64(*pairs), admitted, busy)
	elapsed := time.Since(start)
	verdict := encodeCheckVerdict(result, closeErr)

	verdictWord := "PASS"
	if verdict != nil {
		verdictWord = "FAIL"
	}
	fmt.Printf("opencloudxr encode-check %s (1792x1792 dual-eye hevc.rtvc, %d Mbps/eye)\n", verdictWord, *bitrate)
	fmt.Printf("  Submitted:  %d pairs (admitted=%d, busy=%d) in %s\n", *pairs, admitted, busy, elapsed.Round(time.Millisecond))
	fmt.Printf("  Completed:  L=%d (keys=%d, errors=%d, %.1f KB)  R=%d (keys=%d, errors=%d, %.1f KB)\n",
		result.Completed[0], result.Keys[0], result.ErrorFrames[0], float64(counters.bytes[0].Load())/1024.0,
		result.Completed[1], result.Keys[1], result.ErrorFrames[1], float64(counters.bytes[1].Load())/1024.0)
	fmt.Printf("  Bad/Fault:  %v\n", st.Bad)
	if st.Error != "" {
		fmt.Printf("  Error:      %s\n", st.Error)
	}
	if closeErr != nil {
		fmt.Printf("  Close error: %v\n", closeErr)
	}
	if verdict != nil {
		return errors.Join(verdict, fmt.Errorf("completed=(%d,%d) admitted=%d bad=%v err=%q",
			result.Completed[0], result.Completed[1], admitted, st.Bad, st.Error))
	}
	return nil
}
