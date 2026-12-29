//go:build darwin

#include "sysaudio_ring.h"

#include <string.h>

void ocxr_ring_reset(ocxr_ring *q, uint32_t start) {
  atomic_store_explicit(&q->w, start, memory_order_relaxed);
  atomic_store_explicit(&q->r, start, memory_order_relaxed);
  atomic_store_explicit(&q->burst, 0, memory_order_relaxed);
  q->last[0] = q->last[1] = 0;
  q->trims = 0;
}

int ocxr_ring_read_10ms(ocxr_ring *q, int16_t *dst960) {
  uint32_t w = atomic_load_explicit(&q->w, memory_order_acquire);
  uint32_t r = atomic_load_explicit(&q->r, memory_order_relaxed);
  uint32_t burst = atomic_load_explicit(&q->burst, memory_order_relaxed);
  uint32_t target = burst + OCXR_WANT_FRAMES + OCXR_RING_TARGET_SLACK;
  uint32_t cap = target + burst + OCXR_RING_CAP_SLACK;
  if (cap < OCXR_RING_MIN_CAP) cap = OCXR_RING_MIN_CAP;

  uint32_t avail = w - r; // modulo 2^32, so index wraparound is harmless
  uint32_t fade = 0;
  if (avail > cap) {
    avail = target;
    r = w - avail;
    fade = OCXR_RING_FADE;
    q->trims++;
  }

  uint32_t n = avail < OCXR_WANT_FRAMES ? avail : OCXR_WANT_FRAMES;
  for (uint32_t i = 0; i < n; i++) {
    uint32_t v = atomic_load_explicit(&q->slot[(r + i) & OCXR_RING_MASK], memory_order_relaxed);
    dst960[i * 2] = (int16_t)(uint16_t)v;
    dst960[i * 2 + 1] = (int16_t)(uint16_t)(v >> 16);
  }
  // Ramp from the last played level into the new audio. The skipped audio may
  // already be overwritten, so it cannot serve as the fade-out side.
  for (uint32_t i = 0; i < fade; i++) {
    for (uint32_t c = 0; c < 2; c++) {
      int32_t in = dst960[i * 2 + c];
      dst960[i * 2 + c] =
          (int16_t)((q->last[c] * (int32_t)(fade - i) + in * (int32_t)i) / (int32_t)fade);
    }
  }
  if (n < OCXR_WANT_FRAMES) {
    memset(dst960 + n * 2, 0, (OCXR_WANT_FRAMES - n) * 2 * sizeof(int16_t));
  }
  q->last[0] = dst960[(OCXR_WANT_FRAMES - 1) * 2];
  q->last[1] = dst960[(OCXR_WANT_FRAMES - 1) * 2 + 1];
  atomic_store_explicit(&q->r, r + n, memory_order_release);
  return n == OCXR_WANT_FRAMES ? 0 : 1;
}
