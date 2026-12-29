// Lock-free stereo ring between the CoreAudio IOProc (single producer) and the
// 10 ms downlink loop (single consumer). No CoreAudio dependency, so tests can
// drive it without opening a tap or triggering a macOS permission prompt.
#ifndef OCXR_SYSAUDIO_RING_H
#define OCXR_SYSAUDIO_RING_H

#include <stdatomic.h>
#include <stdint.h>

// Power of 2, ~1.4 s @ 48 kHz. Sized for the largest callbacks; the cap below,
// not the ring size, bounds the delay.
#define OCXR_RING_FRAMES 65536u
#define OCXR_RING_MASK (OCXR_RING_FRAMES - 1u)
#define OCXR_WANT_FRAMES 480u // 10 ms @ 48 kHz

// Backlog bound. B is the largest producer callback seen, in 48 kHz frames.
//   target = B + 480 + 96         what a trim leaves queued
//   cap    = max(1920, target + B + 240)  a read that finds more trims
// After a trim, up to floor(B/480)+1 reads can come before the next callback,
// so target keeps 2 ms spare against underrun. Callback and read phase can
// raise the backlog to target + B in normal running, so cap keeps 5 ms spare
// against trimming again. cap is 40 ms for B <= 552 (macOS devices commonly use
// 512) and 59.7 ms for B = 1024; larger IO buffers need more than 50 ms to play
// without gaps at every phase.
#define OCXR_RING_MIN_CAP 1920u
#define OCXR_RING_TARGET_SLACK 96u
#define OCXR_RING_CAP_SLACK 240u
#define OCXR_RING_MAX_BURST 16384u // keeps cap near half the ring size
#define OCXR_RING_FADE 96u        // 2 ms declick after a trim

typedef struct {
  // Each slot packs one L/R frame so a frame can never be torn.
  _Atomic uint32_t slot[OCXR_RING_FRAMES];
  _Atomic uint32_t w;     // written by the producer only
  _Atomic uint32_t r;     // written by the consumer only
  _Atomic uint32_t burst; // largest callback; written by the producer only
  // Consumer-only state.
  int16_t last[2]; // last frame played, the starting point of a declick fade
  uint32_t trims;
} ocxr_ring;

// Producer: announce the size of a callback before pushing its frames.
static inline void ocxr_ring_begin_burst(ocxr_ring *q, uint32_t frames) {
  if (frames > OCXR_RING_MAX_BURST) frames = OCXR_RING_MAX_BURST;
  if (frames > atomic_load_explicit(&q->burst, memory_order_relaxed)) {
    atomic_store_explicit(&q->burst, frames, memory_order_relaxed);
  }
}

// Producer: always keeps the newest audio, overwriting the oldest when full.
// The consumer sees w - r > cap and skips past anything overwritten. Only a
// consumer suspended mid-copy for over 600 ms could mix old and new frames in one
// 10 ms block, and its next read trims.
static inline void ocxr_ring_push(ocxr_ring *q, int16_t l, int16_t r) {
  uint32_t w = atomic_load_explicit(&q->w, memory_order_relaxed);
  uint32_t v = (uint32_t)(uint16_t)l | ((uint32_t)(uint16_t)r << 16);
  atomic_store_explicit(&q->slot[w & OCXR_RING_MASK], v, memory_order_relaxed);
  atomic_store_explicit(&q->w, w + 1, memory_order_release);
}

// Empties the ring with both indices at start. Not safe during push or read.
void ocxr_ring_reset(ocxr_ring *q, uint32_t start);

// Consumer: reads 480 interleaved stereo frames, first trimming a backlog above
// the cap. Returns 0 for a full read, 1 for a zero-padded underrun.
int ocxr_ring_read_10ms(ocxr_ring *q, int16_t *dst960);

#endif
