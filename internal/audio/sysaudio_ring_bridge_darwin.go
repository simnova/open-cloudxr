//go:build darwin

package audio

/*
#include <stdlib.h>
#include "sysaudio_ring.h"

static void ocxr_ring_push_burst(ocxr_ring *q, const int16_t *lr, uint32_t frames) {
  ocxr_ring_begin_burst(q, frames);
  for (uint32_t i = 0; i < frames; i++) ocxr_ring_push(q, lr[i * 2], lr[i * 2 + 1]);
}
static uint32_t ocxr_ring_backlog(ocxr_ring *q) {
  return atomic_load(&q->w) - atomic_load(&q->r);
}
static uint32_t ocxr_ring_trims(const ocxr_ring *q) { return q->trims; }
*/
import "C"

import "unsafe"

// sysAudioRing drives the C ring behind SystemTap. It exists so tests can
// exercise the backlog bound without a CoreAudio tap or cgo in _test.go.
type sysAudioRing struct{ q *C.ocxr_ring }

func newSysAudioRing(start uint32) sysAudioRing {
	q := (*C.ocxr_ring)(C.calloc(1, C.sizeof_ocxr_ring))
	C.ocxr_ring_reset(q, C.uint32_t(start))
	return sysAudioRing{q}
}

func (s sysAudioRing) free() { C.free(unsafe.Pointer(s.q)) }

// pushBurst delivers interleaved stereo frames as one producer callback.
func (s sysAudioRing) pushBurst(lr []int16) {
	if len(lr) >= 2 {
		C.ocxr_ring_push_burst(s.q, (*C.int16_t)(unsafe.Pointer(&lr[0])), C.uint32_t(len(lr)/2))
	}
}

func (s sysAudioRing) read10ms(dst *[FrameSamples10ms * 2]int16) bool {
	return C.ocxr_ring_read_10ms(s.q, (*C.int16_t)(unsafe.Pointer(&dst[0]))) == 0
}

func (s sysAudioRing) backlog() int { return int(C.ocxr_ring_backlog(s.q)) }

func (s sysAudioRing) trims() int { return int(C.ocxr_ring_trims(s.q)) }
