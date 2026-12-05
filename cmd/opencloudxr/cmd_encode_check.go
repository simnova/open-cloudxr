package main

import (
	"flag"
	"fmt"
	"sync/atomic"
	"time"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

func runEncodeCheck(args []string) error {
	fs := flag.NewFlagSet("encode-check", flag.ContinueOnError)
	pairs := fs.Int("pairs", 45, "Number of stereo pairs to encode at 90 Hz")
	bitrate := fs.Int("bitrate", 15, "Target bitrate in Mbps per eye")
	if err := fs.Parse(args); err != nil {
		return err
	}

	var completed [2]atomic.Uint64
	var bytes [2]atomic.Uint64
	var keys [2]atomic.Uint64

	cfg := encoder.DefaultConfig()
	cfg.BitrateMbpsPerEye = *bitrate

	sess, err := encoder.Open(cfg, func(f encoder.EncodedFrame) {
		if f.Status != 0 || f.Eye < 0 || f.Eye > 1 {
			return
		}
		completed[f.Eye].Add(1)
		bytes[f.Eye].Add(uint64(len(f.AU)))
		if f.IsKey {
			keys[f.Eye].Add(1)
		}
	})
	if err != nil {
		return err
	}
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
	// Give VideoToolbox a brief window to finish the final pair.
	time.Sleep(80 * time.Millisecond)
	elapsed := time.Since(start)
	st := sess.Stats()

	fmt.Printf("opencloudxr encode-check PASS (1792x1792 dual-eye hevc.rtvc, %d Mbps/eye)\n", *bitrate)
	fmt.Printf("  Submitted:  %d pairs (admitted=%d, busy=%d) in %s\n", *pairs, admitted, busy, elapsed.Round(time.Millisecond))
	fmt.Printf("  Completed:  L=%d (keys=%d, %.1f KB)  R=%d (keys=%d, %.1f KB)\n",
		completed[0].Load(), keys[0].Load(), float64(bytes[0].Load())/1024.0,
		completed[1].Load(), keys[1].Load(), float64(bytes[1].Load())/1024.0)
	fmt.Printf("  Bad/Fault:  %v\n", st.Bad)
	if st.Bad || completed[0].Load() == 0 || completed[1].Load() == 0 {
		return fmt.Errorf("encode-check failed: completed=(%d,%d) bad=%v err=%q",
			completed[0].Load(), completed[1].Load(), st.Bad, st.Error)
	}
	return nil
}
