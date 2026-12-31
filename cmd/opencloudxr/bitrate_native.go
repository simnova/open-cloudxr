package main

import (
	"github.com/simnova/open-cloudxr/internal/encoder"
	"log"
	"sync/atomic"
)

// applyNativeBitrate preserves the automatic update band while always applying
// operator overrides. The caller serializes notifications.
func applyNativeBitrate(last *atomic.Uint32, bps uint32, operator bool, set func(int, int, int, float64) error) {
	prev := last.Load()
	if !operator && prev != 0 && int64(bps) >= int64(prev)*80/100 && int64(bps) <= int64(prev)*120/100 {
		return
	}
	last.Store(bps)
	drlBytes := max(360_000, int(float64(bps)*0.066/8.0*2.5))
	for eye := 0; eye < 2; eye++ {
		if err := set(eye, int(bps), drlBytes, 0.066); err != nil && operator {
			log.Printf("operator bitrate update eye %d: %v", eye, err)
		}
	}
}

func nativeBitrateCallback(browser bool, forward func(uint32) bool, live *atomic.Pointer[encoder.Session], last *atomic.Uint32, operator bool) func(uint32) {
	return func(bps uint32) {
		if browser {
			forward(bps)
			return
		}
		if enc := live.Load(); enc != nil {
			applyNativeBitrate(last, bps, operator, enc.SetBitrateDRL)
		}
	}
}
