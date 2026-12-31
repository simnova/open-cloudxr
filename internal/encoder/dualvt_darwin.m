// q72e_dualvt_adaptive.m — Lane 72B dual-eye HW HEVC encoder, ADAPTIVE variant
// (Grok-R2 MUSE-M9: alternate-eye still-only MaxAllowedFrameQP pulse + live
// bitrate/DRL API). 100% drop-in ABI-compatible replacement for
// private-15m-250k-033/q72e_dualvt.m: identical exported C symbols and
// identical behavior when Q72E_STILL_QP_PULSE is unset/0.
// When Q72E_STILL_QP_PULSE=1 (opt-in): steady ave.hevc / Speed=1 /
// AverageBitRate=15Mbps (or Q72E_ADAPTIVE_BITRATE_MBPS) /
// DataRateLimits=[250000,0.033] / steady MaxAllowedFrameQP=51, plus the
// self-contained SKIP-lock detector + alternate-eye still-only QP pulse
// actuator (Grok R2 §1). No JS/bridge ABI change required.
// Lane 72B dual-eye hardware HEVC encoder (ObjC, ARC, CLT only).
// Two persistent required-hardware VT sessions (1680x1760 or 1792x1792 per
// eye, 25-30 Mbps/eye, video-range 420v BT.709). Async VT completion only
// (no polling), AllowFrameReordering=NO (no B-frames), MaxKeyFrameInterval
// 16200 = 180 s @90 fps (no periodic IDR in any bounded 60/120 s run;
// final runs reject non-explicit periodic keys). Per-pair latest-only
// admission (depth 1 default; 2 only via q72e_set_max_inflight candidate)
// before any GPU work or VT submit; per-eye independent completion.
// Property model: strict set+readback only for HW-required / Main8 / 420v
// 709 / no-B-frame / no-periodic-key keys; RealTime (0 observe driver
// default / 1 force TRUE / 2 force FALSE, recorded), MaxFrameDelayCount
// (observe-only: M1 AVE read-only), PrioritizeEncodingSpeedOverQuality and
// the duration key are recorded, never required. EncoderID descriptive only.
// Actual coded config is sampled from hvcC (Main8 420 check), never assumed
// from the setter. No marker readback, no hashing, no render, no network.
#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>
#import <CoreVideo/CoreVideo.h>
#import <CoreVideo/CVMetalTextureCache.h>
#import <IOSurface/IOSurface.h>
#import <Metal/Metal.h>
#import <pthread.h>
#import <sys/time.h>
#import <stdint.h>
#import <stdlib.h>
#import <string.h>
#import "dualvt.h"

// ── MUSE-M9 adaptive defaults (Grok R2 §1) ──────────────────────────────
#define Q72E_STILL_FPS 90
#define Q72E_STILL_HOLD_FRAMES 27    // ~300 ms @ 90 Hz
#define Q72E_STILL_COOLDOWN_FRAMES 45 // 500 ms @ 90 Hz
#define Q72E_STILL_QP_START_DFLT 30
#define Q72E_STILL_QP_FLOOR 24
#define Q72E_STILL_QP_ABORT_CAP 46
#define Q72E_STILL_QP_STEADY 51
#define Q72E_STILL_QP_FRAMES_DFLT 3
#define Q72E_STILL_AU_CAP_DFLT 300000u
#define Q72E_STILL_LOW_BYTES 40000u
#define Q72E_STILL_HIST 12
#define Q72E_SKIP_THRESH_MAX 24000u

#define Q72E_POOL 4
#define Q72E_FPS 90
// Long 60 s safety GOP (5400 frames @ 90 Hz) so steady-state motion never suffers
// a rhythmic 3-second metronome IDR spike; connect/loss/recovery IDRs remain instant & explicit.
#define Q72E_GOP_FAR 5400
#define Q72E_GOP_DURATION_S 60.0
#define Q72E_W0 1680
#define Q72E_H0 1760
#define Q72E_W1 1792
#define Q72E_H1 1792
#define Q72E_W2 2048
#define Q72E_H2 2048
#define Q72E_W3 2176
#define Q72E_H3 2176
#ifndef kVTVideoEncoderNotReadyErr
#define kVTVideoEncoderNotReadyErr -12908
#endif

int q72e_raster_dims(int raster, int *w, int *h) {
  if (raster == Q72E_RASTER_1680x1760) { if (w) *w = Q72E_W0; if (h) *h = Q72E_H0; return 0; }
  if (raster == Q72E_RASTER_1792x1792) { if (w) *w = Q72E_W1; if (h) *h = Q72E_H1; return 0; }
  if (raster == Q72E_RASTER_2048x2048) { if (w) *w = Q72E_W2; if (h) *h = Q72E_H2; return 0; }
  if (raster == Q72E_RASTER_2176x2176) { if (w) *w = Q72E_W3; if (h) *h = Q72E_H3; return 0; }
  return -1;
}

typedef struct {
  int used;
  uint64_t pair;
  int64_t pts;
  CVPixelBufferRef pix; // retained while in flight; callback releases
  int poolSlot;         // NV12 pool index for bgra path, else -1
  int forceKey;         // this admission must be IDR
  uint32_t epoch;       // epoch captured at admission
  int wantLtrRefresh;   // 1 when this frame was submitted with ForceLTRRefresh
} q72e_slot;

struct q72e {
  int W, H, raster, bitrateMbps;
  q72e_frame_cb cb;
  void *ctx;
  pthread_mutex_t lock;
  pthread_cond_t readyCond;
  VTCompressionSessionRef sess[2];
  q72e_slot slots[2][Q72E_POOL];
  CFDataRef hvcc[2];
  uint32_t epoch;       // starts at 1; bumped on explicit rekey
  int forceKeyPending;  // next admitted pair is IDR on both eyes
  int bad;
  char error[160];
  int maxInflight; // 1 = sealed live profile (default); 2 = separate candidate via setter only
  int pendingNv12[2]; // async nv12 submits queued on workq[eye] not yet slotted (guarded by lock)
  // stats
  uint64_t admittedPairs, droppedPairs;
  uint64_t admittedEye[2], completedEye[2], keyEye[2], droppedEye[2], bytesEye[2];
  // ── MUSE-M9/M10 still-QP pulse + RTVC actuator state (all guarded by lock) ──
  int lowLatencyRtvc;         // Q72E_LOW_LATENCY_RTVC=1 -> EnableLowLatencyRateControl (hevc.rtvc)
  int stillModeBaseQp;        // 1 => per-frame BaseFrameQP (A3), 0 => session MaxAllowedFrameQP (A4)
  int stillPulseEnabled;      // Q72E_STILL_QP_PULSE=1
  int stillQpStart;            // Q72E_STILL_QP_START (dflt 30, clamp 26..51)
  int stillQpFrames;           // Q72E_STILL_QP_FRAMES (dflt 3)
  uint32_t skipThreshBytes;   // Q72E_SKIP_THRESH_BYTES or 0.35*(bitrate/90)/8
  uint32_t stillAuCap;        // Q72E_STILL_AU_CAP (dflt 300000)
  double ewmaAuBytes[2];      // rolling mean AU bytes per eye
  uint32_t lastAu[2][Q72E_STILL_HIST]; // last-12 AU ring per eye
  uint8_t lastAuIdx[2], lastAuCount[2];
  uint32_t lowByteStreak[2];  // consecutive auBytes < skipThresh per eye
  uint64_t pairTick;          // eye-0 completions ~= 90 Hz pair ticks
  uint64_t lastPulseEndTick;  // pairTick at last pulse end/abort
  uint64_t pulseCount;        // pulses armed (eye = pulseCount & 1 at arm)
  uint64_t qpAbortCount;      // AU-cap aborts
  int curQP;                  // QP for next pulse frame
  int pulseEye;               // -1 none, else 0/1
  int pulseFramesLeft;        // remaining frames in current pulse
  int pulseActive;
  // Metal BGRA->NV12 (video-range 709)
  id<MTLDevice> mdev;
  id<MTLCommandQueue> mq;
  CVMetalTextureCacheRef mcache[2];
  id<MTLComputePipelineState> mps;
  CVPixelBufferRef nv12pool[2][Q72E_POOL];
  int nv12busy[2][Q72E_POOL];
  dispatch_queue_t workq[2]; // per-eye serial queues: true dual-HW-engine parallelism for hevc.rtvc + ave.hevc
  NSString *encoderID[2];
  BOOL hwOK[2];
  char propReport[6144]; // startup-only per-property set-vs-readback rows
  char createErr[256];   // startup failure identity (property name + statuses)
  // ── Opt-in LTR recovery state (all guarded by lock) ──
  int ltrEnabled;            // 1 when Q72E_LTR_RECOVERY=1 && lowLatencyRtvc && VT accepted EnableLTR
  int pendingAckValid[2];
  int64_t pendingAckToken[2];
  int ackedLtrValid[2];
  int pendingLtrRefresh[2];
  // A key frame drops every earlier reference: acks for older tokens are void.
  int ltrKeyInFlight[2];     // forced key submitted, not yet output
  int64_t ltrMinToken[2];    // first token usable since the last key
  uint64_t lastCompletedPair[2];
  int64_t lastLtrToken[2];
  int lastHasLtrToken[2];
  int lastIsLtrRefresh[2];
};

static void q72e_fault_locked(struct q72e *e, const char *t) {
  e->bad = 1;
  snprintf(e->error, sizeof(e->error), "%s", t);
}

static char gLastErr[256] = {0};
const char *q72e_last_error(void) { return gLastErr; }

// Startup-only property instrumentation. One row per eye per key:
// eye|key|reqKind|setStatus|readStatus|exact|actualKind|actual
// Strict keys fail create on mismatch; optional keys record only.
// MaxFrameDelayCount is OBSERVE-ONLY (legacy M1 AVE reports it read-only);
// never set it. EncoderID is descriptive-only; never gates create.
typedef struct { OSStatus setSt, readSt; BOOL exact, numEq; char actual[128]; } q72e_prow;

static const char *q72e_cfkind(CFTypeRef v) {
  if (!v) return "NULL";
  CFTypeID t = CFGetTypeID(v);
  if (t == CFBooleanGetTypeID()) return CFBooleanGetValue((CFBooleanRef)v) ? "CFBoolean:true" : "CFBoolean:false";
  if (t == CFNumberGetTypeID()) return "CFNumber";
  if (t == CFStringGetTypeID()) return "CFString";
  if (t == CFArrayGetTypeID()) return "CFArray";
  if (t == CFDictionaryGetTypeID()) return "CFDictionary";
  if (t == CFDataGetTypeID()) return "CFData";
  return "CFType:other";
}

static void q72e_append_row(struct q72e *e, int eye, const char *key, const char *reqKind,
                            OSStatus setSt, OSStatus readSt, BOOL exact, BOOL numEq, CFTypeRef actual) {
  char row[320];
  snprintf(row, sizeof(row), "eye%d|%s|req=%s|set=%d|read=%d|exact=%d|numEq=%d|actual=%s:%s\n",
           eye, key, reqKind, (int)setSt, (int)readSt, exact ? 1 : 0, numEq ? 1 : 0,
           q72e_cfkind(actual), "...");
  // Append actual value description compactly (string/number only).
  char val[96] = {0};
  if (actual) {
    if (CFGetTypeID(actual) == CFStringGetTypeID()) {
      NSString *s = (__bridge NSString *)actual;
      const char *u = [s UTF8String];
      snprintf(val, sizeof(val), "%s", u ? u : "?");
    } else if (CFGetTypeID(actual) == CFNumberGetTypeID()) {
      double d = 0;
      CFNumberGetValue((CFNumberRef)actual, kCFNumberDoubleType, &d);
      snprintf(val, sizeof(val), "%g", d);
    } else if (CFGetTypeID(actual) == CFBooleanGetTypeID()) {
      snprintf(val, sizeof(val), "%s", CFEqual(actual, kCFBooleanTrue) ? "true" : "false");
    }
  }
  // Replace trailing "..." with the compact value.
  char *ph = strstr(row, ":...\n");
  if (ph) { snprintf(ph, (size_t)((row + sizeof(row)) - ph), ":%s\n", val); }
  size_t used = strlen(e->propReport);
  size_t room = sizeof(e->propReport) > used + 1 ? sizeof(e->propReport) - used - 1 : 0;
  if (room) strncat(e->propReport, row, room);
}

static BOOL q72e_numeq(CFTypeRef req, CFTypeRef act) {
  if (!req || !act) return NO;
  if (CFGetTypeID(req) != CFNumberGetTypeID() || CFGetTypeID(act) != CFNumberGetTypeID()) return NO;
  return CFNumberCompare((CFNumberRef)req, (CFNumberRef)act, NULL) == kCFCompareEqualTo;
}

// Strict CFString set (ProfileLevel, color tags): set==0 && typed-exact.
static BOOL q72e_set_strict_str(struct q72e *e, int eye, VTCompressionSessionRef s,
                                CFStringRef key, const char *kname, CFTypeRef reqVal) {
  OSStatus setSt = VTSessionSetProperty(s, key, reqVal);
  CFTypeRef act = NULL;
  OSStatus readSt = VTSessionCopyProperty(s, key, NULL, &act);
  BOOL exact = (!setSt && !readSt && act && CFGetTypeID(act) == CFStringGetTypeID() && CFEqual(act, reqVal));
  q72e_append_row(e, eye, kname, "CFString", setSt, readSt, exact, NO, act);
  if (act) CFRelease(act);
  return exact;
}
// Strict CFNumber set (bitrate / interval count): set==0 && numeric-equal
// (storage may differ int vs float/double across drivers; value must match).
static BOOL q72e_set_strict_num(struct q72e *e, int eye, VTCompressionSessionRef s,
                                CFStringRef key, const char *kname, CFTypeRef reqVal) {
  OSStatus setSt = VTSessionSetProperty(s, key, reqVal);
  CFTypeRef act = NULL;
  OSStatus readSt = VTSessionCopyProperty(s, key, NULL, &act);
  BOOL numEq = (!setSt && !readSt && q72e_numeq(reqVal, act));
  BOOL exact = (!setSt && !readSt && act && CFEqual(act, reqVal));
  q72e_append_row(e, eye, kname, "CFNumber", setSt, readSt, exact, numEq, act);
  if (act) CFRelease(act);
  return numEq;
}
// Strict CFBoolean set (AllowFrameReordering only): set==0 && typed-exact.
static BOOL q72e_set_strict_bool(struct q72e *e, int eye, VTCompressionSessionRef s,
                                 CFStringRef key, const char *kname, BOOL v) {
  CFBooleanRef b = v ? kCFBooleanTrue : kCFBooleanFalse;
  OSStatus setSt = VTSessionSetProperty(s, key, b);
  CFTypeRef act = NULL;
  OSStatus readSt = VTSessionCopyProperty(s, key, NULL, &act);
  BOOL exact = (!setSt && !readSt && act && CFGetTypeID(act) == CFBooleanGetTypeID() && CFEqual(act, b));
  q72e_append_row(e, eye, kname, "CFBoolean", setSt, readSt, exact, NO, act);
  if (act) CFRelease(act);
  return exact;
}
// Optional set: attempt, record, never fail. Returns nothing.
static void q72e_set_optional(struct q72e *e, int eye, VTCompressionSessionRef s,
                              CFStringRef key, const char *kname, CFTypeRef reqVal, const char *reqKind) {
  OSStatus setSt = VTSessionSetProperty(s, key, reqVal);
  CFTypeRef act = NULL;
  OSStatus readSt = VTSessionCopyProperty(s, key, NULL, &act);
  BOOL exact = (!setSt && !readSt && act && CFEqual(act, reqVal));
  q72e_append_row(e, eye, kname, reqKind, setSt, readSt, exact, q72e_numeq(reqVal, act), act);
  if (act) CFRelease(act);
}
// Observe-only: no set attempted (for read-only keys like MaxFrameDelayCount).
static void q72e_observe(struct q72e *e, int eye, VTCompressionSessionRef s,
                         CFStringRef key, const char *kname) {
  CFTypeRef act = NULL;
  OSStatus readSt = VTSessionCopyProperty(s, key, NULL, &act);
  q72e_append_row(e, eye, kname, "omitted(observe-only)", 0x7fffffff, readSt, NO, NO, act);
  if (act) CFRelease(act);
}

static BOOL q72e_attach_ok(CVBufferRef b, CFStringRef key, CFTypeRef expected) {
  CFTypeRef v = CVBufferCopyAttachment(b, key, NULL);
  BOOL eq = (v && CFEqual(v, expected));
  if (v) CFRelease(v);
  return eq;
}

// Sampled-SPS check on the actual hvcC bytes (never trust the ProfileLevel
// setter alone): Main (profile_idc 1), 4:2:0 8-bit. Same predicate the
// legacy vt-color codec() helper enforces on coded config records.
static BOOL q72e_hvcc_main8_420(CFDataRef hv) {
  if (!hv || CFGetTypeID(hv) != CFDataGetTypeID()) return NO;
  CFIndex n = CFDataGetLength(hv);
  if (n < 23) return NO;
  const uint8_t *p = CFDataGetBytePtr(hv);
  if (p[0] != 1) return NO;
  if ((p[1] & 31) != 1) return NO;   // general_profile_idc == Main
  if ((p[16] & 3) != 1) return NO;   // chroma_format_idc == 4:2:0
  if ((p[17] & 7) != 0) return NO;
  if ((p[18] & 7) != 0) return NO;   // bitDepthLuma/ChromaMinus8 == 0 (8-bit)
  return YES;
}

// ── MUSE-M9/M10 adaptive helpers (no-ops unless Q72E_STILL_QP_PULSE=1 / Q72E_LOW_LATENCY_RTVC=1) ──
// Portable dynamic keys: avoid SDK spelling drift across CLT baselines.
static CFStringRef q72e_max_qp_key(void) {
  return CFSTR("MaxAllowedFrameQP");
}
static CFStringRef q72e_base_qp_frame_key(void) {
  return CFSTR("BaseFrameQP");
}
static CFStringRef q72e_rtvc_spec_key(void) {
  return CFSTR("EnableLowLatencyRateControl");
}

static int q72e_env_int(const char *name, int dflt, int lo, int hi) {
  const char *s = getenv(name);
  if (!s || !*s) return dflt;
  char *end = NULL;
  long v = strtol(s, &end, 10);
  if (end == s || *end != '\0') return dflt;
  if (v < lo) v = lo;
  if (v > hi) v = hi;
  return (int)v;
}

static uint32_t q72e_env_u32(const char *name, uint32_t dflt, uint32_t hi) {
  const char *s = getenv(name);
  if (!s || !*s) return dflt;
  char *end = NULL;
  unsigned long v = strtoul(s, &end, 10);
  if (end == s || *end != '\0') return dflt;
  if (v < 1) v = 1;
  if (v > hi) v = hi;
  return (uint32_t)v;
}

// Best-effort live QP set on one session. Called WITHOUT holding e->lock.
static void q72e_apply_max_qp_nolock(VTCompressionSessionRef sess, int qp) {
  if (!sess) return;
  int q = qp;
  CFNumberRef n = CFNumberCreate(NULL, kCFNumberIntType, &q);
  if (!n) return;
  (void)VTSessionSetProperty(sess, q72e_max_qp_key(), n);
  CFRelease(n);
}

// Deliver one terminal user callback WITHOUT holding the lock. Caller must
// have released the slot and captured cb/ctx/ids beforehand.
static void q72e_deliver_terminal(q72e_frame_cb cb, void *ctx, int eye,
                                  uint64_t pair, int64_t pts, uint32_t epoch, int status) {
  if (cb) cb(ctx, eye, pair, pts, 0, epoch, NULL, 0, NULL, 0, status);
}

// Output callback: ONLY thread that retires slots. Invokes the user callback
// WITHOUT holding the lock (AU bytes are malloc-copied first; hvcc pointer is
// session-owned and stable after first retain).
static void q72e_output(void *ref, void *srcFrame, OSStatus status,
                         VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
  struct q72e *e = (struct q72e *)ref;
  uintptr_t tok = (uintptr_t)srcFrame;
  uint32_t epoch = (uint32_t)(tok >> 32);
  uint32_t low = (uint32_t)tok;
  uint32_t eye = (low >> 16) & 0xFFFFu;
  uint32_t slot = low & 0xFFFFu;
  if (eye > 1 || slot >= Q72E_POOL || !e) return; // fail-closed below needs lock; token corrupt -> drop
  uint8_t *auCopy = NULL;
  size_t auLen = 0;
  const uint8_t *hvccPtr = NULL;
  size_t hvccLen = 0;
  int isKey = 0;
  uint64_t pair = 0;
  int64_t pts = 0;
  uint32_t cbEpoch = 0;
  int cbStatus = 0;
  BOOL deliver = NO;
  // MUSE-M9 post-unlock pulse actions (captured under lock, executed after
  // unlock so VTSessionSetProperty never runs under e->lock).
  int stillRestoreQP = 0;       // nonzero => restore MaxAllowedFrameQP=51 on eye
  VTCompressionSessionRef stillSess = NULL; // session to restore (captured under lock)
  int stillLogKind = 0;         // 0 none, 1 pulse-frame edge, 2 abort edge, 3 end edge
  int stillLogEye = 0, stillLogQp = 0, stillLogCur = 0;
  uint64_t stillLogFrame = 0, stillLogAborts = 0;
  unsigned stillLogAu = 0;
  pthread_mutex_lock(&e->lock);
  do {
    // NOTE (RED3 audit): every admitted eye-frame must retire here with
    // exactly one user callback unless q72e_destroy retired the handle first.
    // A fail-closed fault in one eye (bad=1) must NOT silently swallow the
    // other eye's still-completing frame: fault paths below still release the
    // slot and deliver a terminal (nonzero-status) callback. Destroy is the
    // sole zero-callback exception: it sets bad=1, then CompleteFrames pumps
    // the remaining callbacks while e is still alive, so in-flight frames
    // still deliver before invalidate/free.
    if (epoch != e->epoch) {
      // RED #4 (stale generation): an old in-flight callback racing an
      // explicit rekey retires here as a RECOVERABLE stale result (-102),
      // never as a session-fatal fault. bad stays 0; later submits keep
      // working (rc 0/1, never -100 from this path). Native metadata (pix
      // retain) is released exactly once below.
      // Single-free + no-reuse-after-free guard: only retire when the slot
      // still holds this exact generation (s->epoch == token epoch). If the
      // slot is empty or already reused for the new epoch, touch nothing
      // (no pool clear, no bad) so a newer frame never loses its buffer.
      q72e_slot *s = (slot < Q72E_POOL) ? &e->slots[eye][slot] : NULL;
      if (s && s->used && s->pix && s->epoch == epoch) {
        pair = s->pair; pts = s->pts; cbEpoch = s->epoch;
        cbStatus = -102; // stale epoch (rekey raced an old frame); recoverable
        e->droppedEye[eye]++;
        CVPixelBufferRelease(s->pix); s->pix = NULL;
        if (s->poolSlot >= 0) e->nv12busy[eye][s->poolSlot] = 0; // sole pool free for this frame
        s->used = 0; s->poolSlot = -1;
        deliver = YES; // terminal callback below, WITHOUT lock; bad untouched
      } else {
        // Empty or reused slot: nothing to retire. Count the stale arrival
        // as a drop for telemetry, deliver nothing, never mark bad, never
        // clear a newer occupant's pool slot.
        e->droppedEye[eye]++;
        deliver = NO;
      }
      break;
    }
    q72e_slot *s = &e->slots[eye][slot];
    if (!s->used || !s->pix) { if (!e->bad) q72e_fault_locked(e, "stale/duplicate callback"); break; }
    pair = s->pair; pts = s->pts; cbEpoch = s->epoch;
    int wantKey = s->forceKey;
    if (e->bad && 0) break; // (kept explicit: bad never suppresses delivery)
    if (status || !sample || (flags & kVTEncodeInfo_FrameDropped)) {
      cbStatus = status ? (int)status : -12908; // encoder-not-ready/drop terminal
      e->droppedEye[eye]++;
      CVPixelBufferRelease(s->pix); s->pix = NULL;
      if (s->poolSlot >= 0) e->nv12busy[eye][s->poolSlot] = 0;
      s->used = 0; s->poolSlot = -1;
      deliver = YES;
      break;
    }
    if (CMTimeCompare(CMSampleBufferGetPresentationTimeStamp(sample), CMTimeMake(pts, 1000000)) != 0) {
      if (!e->bad) q72e_fault_locked(e, "callback PTS mismatch");
      cbStatus = -103; // terminal: buffer misattributed
      e->droppedEye[eye]++;
      CVPixelBufferRelease(s->pix); s->pix = NULL;
      if (s->poolSlot >= 0) e->nv12busy[eye][s->poolSlot] = 0;
      s->used = 0; s->poolSlot = -1;
      deliver = YES;
      break;
    }
    CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sample);
    size_t n = block ? CMBlockBufferGetDataLength(block) : 0;
    if (!n) {
      cbStatus = -1; e->droppedEye[eye]++;
      CVPixelBufferRelease(s->pix); s->pix = NULL;
      if (s->poolSlot >= 0) e->nv12busy[eye][s->poolSlot] = 0;
      s->used = 0; s->poolSlot = -1;
      deliver = YES;
      break;
    }
    // hvcC from the sample format description (first sample pins it).
    CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sample);
    CFDictionaryRef ext = fmt ? CMFormatDescriptionGetExtensions(fmt) : NULL;
    CFTypeRef atoms = ext ? CFDictionaryGetValue(ext, kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms) : NULL;
    CFTypeRef hv = (atoms && CFGetTypeID(atoms) == CFDictionaryGetTypeID())
        ? CFDictionaryGetValue((CFDictionaryRef)atoms, CFSTR("hvcC")) : NULL;
    if (!hv || !q72e_hvcc_main8_420(hv)) {
      if (!e->bad) q72e_fault_locked(e, "hvcC missing/invalid/not-Main8-420(sampled)");
      cbStatus = -104; // terminal: no usable decoder config in sample
      e->droppedEye[eye]++;
      CVPixelBufferRelease(s->pix); s->pix = NULL;
      if (s->poolSlot >= 0) e->nv12busy[eye][s->poolSlot] = 0;
      s->used = 0; s->poolSlot = -1;
      deliver = YES;
      break;
    }
    if (!e->hvcc[eye]) { e->hvcc[eye] = CFDataCreateCopy(NULL, hv); }
    else if (!CFEqual(e->hvcc[eye], hv)) {
      if (!e->bad) q72e_fault_locked(e, "hvcC changed mid-session");
      free(auCopy); auCopy = NULL;
      cbStatus = -105; // terminal: decoder config changed mid-session
      e->droppedEye[eye]++;
      CVPixelBufferRelease(s->pix); s->pix = NULL;
      if (s->poolSlot >= 0) e->nv12busy[eye][s->poolSlot] = 0;
      s->used = 0; s->poolSlot = -1;
      deliver = YES;
      break;
    }
    auCopy = malloc(n);
    if (!auCopy) {
      cbStatus = -2; e->droppedEye[eye]++;
      CVPixelBufferRelease(s->pix); s->pix = NULL;
      if (s->poolSlot >= 0) e->nv12busy[eye][s->poolSlot] = 0;
      s->used = 0; s->poolSlot = -1;
      deliver = YES;
      break;
    }
    if (CMBlockBufferCopyDataBytes(block, 0, n, auCopy)) {
      free(auCopy); auCopy = NULL;
      cbStatus = -3; e->droppedEye[eye]++;
      CVPixelBufferRelease(s->pix); s->pix = NULL;
      if (s->poolSlot >= 0) e->nv12busy[eye][s->poolSlot] = 0;
      s->used = 0; s->poolSlot = -1;
      deliver = YES;
      break;
    }
    auLen = n;
    CFArrayRef at = CMSampleBufferGetSampleAttachmentsArray(sample, false);
    BOOL notSync = NO;
    if (at && CFArrayGetCount(at)) {
      CFTypeRef v = CFDictionaryGetValue(CFArrayGetValueAtIndex(at, 0), kCMSampleAttachmentKey_NotSync);
      notSync = (v && CFEqual(v, kCFBooleanTrue));
    }
    isKey = notSync ? 0 : 1;
    if (wantKey && !isKey) { // forced IDR did not produce a key: decoder could not recover
      free(auCopy); auCopy = NULL;
      if (!e->bad) q72e_fault_locked(e, "forced IDR returned delta");
      cbStatus = -106; // terminal: explicit rekey failed to produce IDR
      e->droppedEye[eye]++;
      CVPixelBufferRelease(s->pix); s->pix = NULL;
      if (s->poolSlot >= 0) e->nv12busy[eye][s->poolSlot] = 0;
      s->used = 0; s->poolSlot = -1;
      deliver = YES;
      break;
    }
    hvccPtr = CFDataGetBytePtr(e->hvcc[eye]);
    hvccLen = isKey ? (size_t)CFDataGetLength(e->hvcc[eye]) : 0;
    if (isKey && !hvccPtr) hvccLen = 0;
    e->completedEye[eye]++;
    e->bytesEye[eye] += auLen;
    if (isKey) e->keyEye[eye]++;
    if (e->ltrEnabled) {
      int ltrHasTok = 0;
      int64_t ltrTokVal = 0;
      if (at && CFArrayGetCount(at) > 0) {
        CFDictionaryRef attDict = (CFDictionaryRef)CFArrayGetValueAtIndex(at, 0);
        if (attDict && CFGetTypeID(attDict) == CFDictionaryGetTypeID()) {
          CFTypeRef tokRef = CFDictionaryGetValue(attDict, kVTSampleAttachmentKey_RequireLTRAcknowledgementToken);
          if (tokRef && CFGetTypeID(tokRef) == CFNumberGetTypeID()) {
            int64_t tv = 0;
            if (CFNumberGetValue((CFNumberRef)tokRef, kCFNumberSInt64Type, &tv)) {
              ltrHasTok = 1;
              ltrTokVal = tv;
            }
          }
        }
      }
      if (isKey) {
        e->ltrKeyInFlight[eye] = 0;
        // Tokens count up; a key without one voids everything seen so far.
        e->ltrMinToken[eye] = ltrHasTok ? ltrTokVal : e->lastLtrToken[eye] + 1;
        e->ackedLtrValid[eye] = 0;
        if (e->pendingAckToken[eye] < e->ltrMinToken[eye]) e->pendingAckValid[eye] = 0;
      }
      e->lastCompletedPair[eye] = pair;
      e->lastHasLtrToken[eye] = ltrHasTok;
      if (ltrHasTok) e->lastLtrToken[eye] = ltrTokVal;
      e->lastIsLtrRefresh[eye] = s->wantLtrRefresh;
    }
    if (e->stillPulseEnabled) {
      // Rolling per-eye AU stats: EWMA + last-12 ring + low-byte streak.
      if (e->lastAuCount[eye] < Q72E_STILL_HIST) e->lastAuCount[eye]++;
      e->lastAu[eye][e->lastAuIdx[eye]] =
          (uint32_t)(auLen > (size_t)UINT32_MAX ? (uint32_t)UINT32_MAX : (uint32_t)auLen);
      e->lastAuIdx[eye] = (uint8_t)((e->lastAuIdx[eye] + 1) % Q72E_STILL_HIST);
      if (e->ewmaAuBytes[eye] <= 0.0) e->ewmaAuBytes[eye] = (double)auLen;
      else e->ewmaAuBytes[eye] = 0.3 * (double)auLen + 0.7 * e->ewmaAuBytes[eye];
      if (auLen < e->skipThreshBytes) e->lowByteStreak[eye]++;
      else e->lowByteStreak[eye] = 0;
      if (eye == 0) e->pairTick++; // ~= 90 Hz pair ticks
      // Pulse actuator feedback for the pulsing eye (Grok R2 §1).
      if (e->pulseActive && (int)eye == e->pulseEye) {
        int appliedQp = e->curQP;
        if (auLen > e->stillAuCap) {
          // Fat tail: raise floor, restore 51, abort, 500 ms cooldown.
          int raised = e->curQP + 4;
          e->curQP = raised > Q72E_STILL_QP_ABORT_CAP ? Q72E_STILL_QP_ABORT_CAP : raised;
          e->pulseActive = 0; e->pulseFramesLeft = 0; e->pulseEye = -1;
          e->lastPulseEndTick = e->pairTick;
          e->qpAbortCount++;
          if (!e->stillModeBaseQp) {
            stillSess = e->sess[eye];
            stillRestoreQP = 1;
          }
          stillLogKind = 2; stillLogEye = (int)eye; stillLogQp = appliedQp;
          stillLogFrame = pair; stillLogAu = (unsigned)(auLen > (size_t)UINT32_MAX ? UINT32_MAX : auLen);
          stillLogCur = e->curQP; stillLogAborts = e->qpAbortCount;
        } else {
          if (auLen < Q72E_STILL_LOW_BYTES && e->curQP > Q72E_STILL_QP_FLOOR) {
            e->curQP -= 2;
            if (e->curQP < Q72E_STILL_QP_FLOOR) e->curQP = Q72E_STILL_QP_FLOOR;
          }
          stillLogKind = 1; stillLogEye = (int)eye; stillLogQp = appliedQp;
          stillLogFrame = pair; stillLogAu = (unsigned)(auLen > (size_t)UINT32_MAX ? UINT32_MAX : auLen);
          stillLogCur = e->curQP; stillLogAborts = e->qpAbortCount;
          if (--e->pulseFramesLeft <= 0) {
            e->pulseActive = 0; e->pulseEye = -1;
            e->lastPulseEndTick = e->pairTick;
            if (!e->stillModeBaseQp) {
              stillSess = e->sess[eye];
              stillRestoreQP = 1;
            }
            stillLogKind = 3; // end edge (carries final auBytes/curQP)
          }
        }
      }
    }
    CVPixelBufferRelease(s->pix); s->pix = NULL;
    if (s->poolSlot >= 0) e->nv12busy[eye][s->poolSlot] = 0;
    s->used = 0; s->poolSlot = -1;
    pthread_cond_broadcast(&e->readyCond);
    deliver = YES;
  } while (0);
  if (e->stillPulseEnabled && deliver && cbStatus != 0) {
    // A terminal/drop frame is not a still frame: break the SKIP streak.
    e->lowByteStreak[eye] = 0;
  }
  q72e_frame_cb cb = e->cb;
  void *ctx = e->ctx;
  pthread_mutex_unlock(&e->lock);
  if (stillRestoreQP) q72e_apply_max_qp_nolock(stillSess, Q72E_STILL_QP_STEADY);
  if (stillLogKind) {
    fprintf(stderr,
            "CXR_STILL_QP_PULSE eye=%d qp=%d frame=%llu auBytes=%u curQP=%d aborts=%llu\n",
            stillLogEye, stillLogQp, (unsigned long long)stillLogFrame,
            stillLogAu, stillLogCur, (unsigned long long)stillLogAborts);
  }
  if (deliver && cb) cb(ctx, (int)eye, pair, pts, isKey, cbEpoch,
                        isKey ? hvccPtr : NULL, isKey ? hvccLen : 0,
                        auCopy, auLen, cbStatus);
  if (auCopy) free(auCopy);
}

int q72e_create_verbose(const q72e_cfg_t *cfg, q72e_frame_cb cb, void *ctx, q72e_t *out,
                        char *errbuf, size_t errcap, char *propbuf, size_t propcap) {
  if (!cfg || !cb || !out) return -1;
  *out = NULL;
  int W = 0, H = 0;
  if (cfg->enc_w > 0 && cfg->enc_h > 0) {
    if ((cfg->enc_w & 1) || (cfg->enc_h & 1)) return -1;
    W = cfg->enc_w;
    H = cfg->enc_h;
  } else if (q72e_raster_dims(cfg->raster, &W, &H)) return -1;
  if (cfg->bitrate_mbps_per_eye < 25 || cfg->bitrate_mbps_per_eye > 30) {
    /* BITRATE lane-private diagnostic: allow exactly 15 Mbps/eye only when
       Q72E_DIAGNOSTIC_15M=1 in the encoder process environment (coordinator
       sets it for the 15M arm only). Sealed 25..30 always allowed;
       every other value still fails closed with rc=-1. No other line changed.
       MUSE-M9: Q72E_STILL_QP_PULSE=1 likewise permits the 15M adaptive arm
       (identical gate shape, still fails closed otherwise). */
    const char *__b15 = getenv("Q72E_DIAGNOSTIC_15M");
    int __b15on = (__b15 && __b15[0] == '1' && __b15[1] == '\0');
    const char *__ap = getenv("Q72E_STILL_QP_PULSE");
    int __apon = (__ap && __ap[0] == '1' && __ap[1] == '\0');
    const char *__rt = getenv("Q72E_LOW_LATENCY_RTVC");
    int __rton = (__rt && __rt[0] == '1' && __rt[1] == '\0');
    int __ok_rt = (__rton && cfg->bitrate_mbps_per_eye >= 8 && cfg->bitrate_mbps_per_eye <= 100);
    if (!(__ok_rt || (cfg->bitrate_mbps_per_eye == 15 && (__b15on || __apon)))) return -1;
  }
  if (cfg->fps != Q72E_FPS) return -1;
  if (cfg->realtime_mode != 0 && cfg->realtime_mode != 1 && cfg->realtime_mode != 2) return -1;
  @autoreleasepool {
    struct q72e *e = calloc(1, sizeof(*e));
    if (!e) return -1;
    e->W = W; e->H = H; e->raster = cfg->raster;
    e->bitrateMbps = cfg->bitrate_mbps_per_eye;
    e->cb = cb; e->ctx = ctx;
    e->epoch = 1;
    e->forceKeyPending = 1; // first admitted pair is the session IDR
    e->maxInflight = 1; // sealed live profile; 2 only via q72e_set_max_inflight
    // MUSE-M9/M10 adaptive + RTVC init (inert unless env opted in).
    {
      const char *rt = getenv("Q72E_LOW_LATENCY_RTVC");
      e->lowLatencyRtvc = (rt && rt[0] == '1' && rt[1] == '\0') ? 1 : 0;
      const char *lr = getenv("Q72E_LTR_RECOVERY");
      e->ltrEnabled = (e->lowLatencyRtvc && lr && lr[0] == '1' && lr[1] == '\0') ? 1 : 0;
      const char *ap = getenv("Q72E_STILL_QP_PULSE");
      e->stillPulseEnabled = (ap && ap[0] == '1' && ap[1] == '\0') ? 1 : 0;
      // High-bitrate fidelity mode (>=40 Mbps/eye) already pins BaseFrameQP=14
      // symmetrically on every frame, so disable alternating-eye still pulses to
      // keep L/R frame sizes and decode times 100% matched.
      if (e->lowLatencyRtvc && e->bitrateMbps >= 40) {
        e->stillPulseEnabled = 0;
      }
      const char *sm = getenv("Q72E_STILL_MODE");
      if (sm && strcmp(sm, "baseqp") == 0) e->stillModeBaseQp = 1;
      else e->stillModeBaseQp = 0; // MaxAllowedFrameQP restores 51 cleanly; BaseFrameQP is sticky on hevc.rtvc!
    }
    int dfltBaseQp = (e->bitrateMbps >= 45) ? 14 : ((e->bitrateMbps >= 35) ? 16 : ((e->bitrateMbps >= 25) ? 20 : 28));
    e->stillQpStart = q72e_env_int("Q72E_STILL_QP_START",
                                   e->stillModeBaseQp ? dfltBaseQp : Q72E_STILL_QP_START_DFLT,
                                   Q72E_STILL_QP_FLOOR, Q72E_STILL_QP_STEADY);
    e->stillQpFrames = q72e_env_int("Q72E_STILL_QP_FRAMES",
                                    e->stillModeBaseQp ? 2 : Q72E_STILL_QP_FRAMES_DFLT, 1, 10);
    e->stillAuCap = q72e_env_u32("Q72E_STILL_AU_CAP", Q72E_STILL_AU_CAP_DFLT, 1000000u);
    {
      double bitsPerFrame = ((double)e->bitrateMbps * 1000000.0) / (double)Q72E_STILL_FPS;
      uint32_t dflt = (uint32_t)(0.35 * bitsPerFrame / 8.0);
      if (dflt < 1) dflt = 1;
      e->skipThreshBytes = q72e_env_u32("Q72E_SKIP_THRESH_BYTES", dflt, Q72E_SKIP_THRESH_MAX);
    }
    e->curQP = e->stillQpStart;
    e->pulseEye = -1;
    e->lastPulseEndTick = (uint64_t)0 - (uint64_t)(Q72E_STILL_COOLDOWN_FRAMES + 1); // first pulse needs no wait
    pthread_mutex_init(&e->lock, NULL);
    pthread_cond_init(&e->readyCond, NULL);
    for (int eye = 0; eye < 2; eye++)
      for (int i = 0; i < Q72E_POOL; i++) e->slots[eye][i].poolSlot = -1;

    // Metal device + video-range BGRA->NV12 pipeline (fail closed, no fallback).
    e->mdev = MTLCreateSystemDefaultDevice();
    if (!e->mdev) { free(e); return -20; }
    e->mq = [e->mdev newCommandQueue];
    if (!e->mq) { e->mdev = nil; free(e); return -21; }
    for (int eye = 0; eye < 2; eye++) {
      if (CVMetalTextureCacheCreate(kCFAllocatorDefault, NULL, e->mdev, NULL, &e->mcache[eye])) {
        if (eye == 1 && e->mcache[0]) CFRelease(e->mcache[0]);
        e->mq = nil; e->mdev = nil; free(e); return -22;
      }
    }
    NSString *mp = cfg->metal_lib_path ? [NSString stringWithUTF8String:cfg->metal_lib_path] : nil;
    if (!mp) {
      const char *env = getenv("Q72E_METAL_PATH");
      if (env) mp = [NSString stringWithUTF8String:env];
    }
    if (!mp) {
      NSString *self = [[NSString stringWithUTF8String:__FILE__] stringByDeletingLastPathComponent];
      mp = [self stringByAppendingPathComponent:@"metal_bgra_nv12_72b.metal"];
    }
    NSError *rerr = nil;
    NSString *msrc = [NSString stringWithContentsOfFile:mp encoding:NSUTF8StringEncoding error:&rerr];
    if (!msrc) { for (int k = 0; k < 2; k++) if (e->mcache[k]) CFRelease(e->mcache[k]); e->mq = nil; e->mdev = nil; free(e); return -23; }
    MTLCompileOptions *co = [[MTLCompileOptions alloc] init];
    co.languageVersion = MTLLanguageVersion2_4;
    NSError *cerr = nil;
    id<MTLLibrary> lib = [e->mdev newLibraryWithSource:msrc options:co error:&cerr];
    if (!lib) { for (int k = 0; k < 2; k++) if (e->mcache[k]) CFRelease(e->mcache[k]); e->mq = nil; e->mdev = nil; free(e); return -24; }
    id<MTLFunction> fn = [lib newFunctionWithName:@"bgra_to_nv12_72b"];
    if (!fn) { for (int k = 0; k < 2; k++) if (e->mcache[k]) CFRelease(e->mcache[k]); e->mq = nil; e->mdev = nil; free(e); return -25; }
    NSError *perr = nil;
    e->mps = [e->mdev newComputePipelineStateWithFunction:fn error:&perr];
    if (!e->mps) { for (int k = 0; k < 2; k++) if (e->mcache[k]) CFRelease(e->mcache[k]); e->mq = nil; e->mdev = nil; free(e); return -26; }

    // Preallocated NV12 video-range 420v pool per eye (BT.709 propagate).
    NSDictionary *attrs = @{(id)kCVPixelBufferIOSurfacePropertiesKey : @{}};
    for (int eye = 0; eye < 2; eye++) {
      for (int i = 0; i < Q72E_POOL; i++) {
        CVPixelBufferRef px = NULL;
        if (CVPixelBufferCreate(NULL, W, H, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                                (__bridge CFDictionaryRef)attrs, &px) || !px) {
          q72e_destroy(e); return -27;
        }
        CVBufferSetAttachment(px, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2,
                              kCVAttachmentMode_ShouldPropagate);
        CVBufferSetAttachment(px, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2,
                              kCVAttachmentMode_ShouldPropagate);
        CVBufferSetAttachment(px, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_ITU_R_709_2,
                              kCVAttachmentMode_ShouldPropagate);
        if (!q72e_attach_ok(px, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2) ||
            !q72e_attach_ok(px, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2) ||
            !q72e_attach_ok(px, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_ITU_R_709_2)) {
          CVPixelBufferRelease(px); q72e_destroy(e); return -28;
        }
        e->nv12pool[eye][i] = px;
        e->nv12busy[eye][i] = 0;
      }
    }
    e->workq[0] = dispatch_queue_create("q72e.72b.convert.eye0", DISPATCH_QUEUE_SERIAL);
    e->workq[1] = dispatch_queue_create("q72e.72b.convert.eye1", DISPATCH_QUEUE_SERIAL);
    if (!e->workq[0] || !e->workq[1]) { q72e_destroy(e); return -29; }

    // Two persistent sessions, identical configuration.
    // STRICT (fail create on mismatch): HW-required, ProfileLevel Main_Auto,
    // AverageBitRate, ExpectedFrameRate (numeric-equal: CFNumber storage may
    // differ int vs float across drivers), AllowFrameReordering=NO (no
    // B-frames), MaxKeyFrameInterval count (no periodic keys), and the three
    // BT.709 session color tags (video-range 420v contract).
    // OPTIONAL/OBSERVE (record only, never fail): RealTime, MaxFrameDelay-
    // Count (observe-only: legacy M1 AVE reports it read-only), Prioritize-
    // EncodingSpeedOverQuality (transport-irrelevant hint), MaxKeyFrame-
    // IntervalDuration (count alone covers bounded runs if unsupported).
    for (int eye = 0; eye < 2; eye++) {
      NSMutableDictionary *spec = [@{
        (__bridge NSString *)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder : @YES
      } mutableCopy];
      if (e->lowLatencyRtvc) {
        spec[(__bridge NSString *)kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder] = @YES;
        spec[(__bridge NSString *)q72e_rtvc_spec_key()] = @YES;
      }
      OSStatus st = VTCompressionSessionCreate(NULL, W, H, kCMVideoCodecType_HEVC,
                                               (__bridge CFDictionaryRef)spec, NULL, NULL,
                                               q72e_output, e, &e->sess[eye]);
      if (st || !e->sess[eye]) {
        snprintf(e->createErr, sizeof(e->createErr), "eye%d session create status=%d", eye, (int)st);
        snprintf(gLastErr, sizeof(gLastErr), "%s", e->createErr);
        if (errbuf && errcap) snprintf(errbuf, errcap, "%s", e->createErr);
        if (propbuf && propcap) snprintf(propbuf, propcap, "%s", e->propReport);
        q72e_destroy(e); return -30 - eye;
      }
      BOOL good = YES;
      if (e->lowLatencyRtvc && e->ltrEnabled) {
        OSStatus ltrSet = VTSessionSetProperty(e->sess[eye], kVTCompressionPropertyKey_EnableLTR, kCFBooleanTrue);
        if (ltrSet != noErr) {
          char ltrRow[192];
          snprintf(ltrRow, sizeof(ltrRow), "eye%d|EnableLTR|req=CFBoolean|set=%d|read=n/a|exact=0|numEq=0|actual=disabled:\n",
                   eye, (int)ltrSet);
          size_t used = strlen(e->propReport);
          size_t room = sizeof(e->propReport) > used + 1 ? sizeof(e->propReport) - used - 1 : 0;
          if (room) strncat(e->propReport, ltrRow, room);
          e->ltrEnabled = 0;
        } else {
          char ltrRow[192];
          snprintf(ltrRow, sizeof(ltrRow), "eye%d|EnableLTR|req=CFBoolean|set=0|read=n/a|exact=1|numEq=0|actual=CFBoolean:true\n",
                   eye);
          size_t used = strlen(e->propReport);
          size_t room = sizeof(e->propReport) > used + 1 ? sizeof(e->propReport) - used - 1 : 0;
          if (room) strncat(e->propReport, ltrRow, room);
        }
      }
      // MUSE-M9: when the pulse actuator is opted in, honor an explicit
      // Q72E_ADAPTIVE_BITRATE_MBPS override for AverageBitRate (default: the
      // configured 15 Mbps). Untouched when the pulse is off.
      long long abrBps = (long long)e->bitrateMbps * 1000000LL;
      if (e->stillPulseEnabled) {
        int abm = q72e_env_int("Q72E_ADAPTIVE_BITRATE_MBPS", e->bitrateMbps, 1, 100);
        abrBps = (long long)abm * 1000000LL;
      }
      NSNumber *br = @( abrBps );
      NSNumber *fps = @(Q72E_FPS); // CFNumber int; numeric-equal tolerates float/double actuals
      NSNumber *gop = @( (long long)Q72E_GOP_FAR );
      if (!q72e_set_strict_str(e, eye, e->sess[eye], kVTCompressionPropertyKey_ProfileLevel,
                               "ProfileLevel",
                               (CFTypeRef)kVTProfileLevel_HEVC_Main_AutoLevel)) {
        snprintf(e->createErr, sizeof(e->createErr), "eye%d strict ProfileLevel mismatch (see report)", eye);
        good = NO;
      }
      if (good && !q72e_set_strict_num(e, eye, e->sess[eye], kVTCompressionPropertyKey_AverageBitRate,
                                       "AverageBitRate", (__bridge CFTypeRef)br)) {
        snprintf(e->createErr, sizeof(e->createErr), "eye%d strict AverageBitRate mismatch (see report)", eye);
        good = NO;
      }
      if (good && !q72e_set_strict_num(e, eye, e->sess[eye], kVTCompressionPropertyKey_ExpectedFrameRate,
                                       "ExpectedFrameRate", (__bridge CFTypeRef)fps)) {
        snprintf(e->createErr, sizeof(e->createErr), "eye%d strict ExpectedFrameRate mismatch (see report)", eye);
        good = NO;
      }
      if (good && !q72e_set_strict_bool(e, eye, e->sess[eye], kVTCompressionPropertyKey_AllowFrameReordering,
                                        "AllowFrameReordering", NO)) {
        snprintf(e->createErr, sizeof(e->createErr), "eye%d strict AllowFrameReordering mismatch (see report)", eye);
        good = NO;
      }
      if (good && !q72e_set_strict_num(e, eye, e->sess[eye], kVTCompressionPropertyKey_MaxKeyFrameInterval,
                                       "MaxKeyFrameInterval", (__bridge CFTypeRef)gop)) {
        snprintf(e->createErr, sizeof(e->createErr), "eye%d strict MaxKeyFrameInterval mismatch (see report)", eye);
        good = NO;
      }
      if (good && !q72e_set_strict_str(e, eye, e->sess[eye], kVTCompressionPropertyKey_ColorPrimaries,
                                       "ColorPrimaries",
                                       (CFTypeRef)kCMFormatDescriptionColorPrimaries_ITU_R_709_2)) {
        snprintf(e->createErr, sizeof(e->createErr), "eye%d strict ColorPrimaries mismatch (see report)", eye);
        good = NO;
      }
      if (good && !q72e_set_strict_str(e, eye, e->sess[eye], kVTCompressionPropertyKey_TransferFunction,
                                       "TransferFunction",
                                       (CFTypeRef)kCMFormatDescriptionTransferFunction_ITU_R_709_2)) {
        snprintf(e->createErr, sizeof(e->createErr), "eye%d strict TransferFunction mismatch (see report)", eye);
        good = NO;
      }
      if (good && !q72e_set_strict_str(e, eye, e->sess[eye], kVTCompressionPropertyKey_YCbCrMatrix,
                                       "YCbCrMatrix",
                                       (CFTypeRef)kCMFormatDescriptionYCbCrMatrix_ITU_R_709_2)) {
        snprintf(e->createErr, sizeof(e->createErr), "eye%d strict YCbCrMatrix mismatch (see report)", eye);
        good = NO;
      }
      /* Peak DataRateLimits matched to the live 66 ms (6-frame) AIMD DRL window
         (2.5x burst headroom, >= 360 KB / 66 ms) so initial & recovery IDRs and
         rapid whip-pan overscan detail bursts never suffer QP crushing or pacing stalls. */
      if (1) {
        long long b15b = (long long)((double)e->bitrateMbps * 1000000.0 * 0.066 / 8.0 * 2.5);
        if (b15b < 360000) b15b = 360000;
        double b15w = (double)0.066;
        CFNumberRef b15bn = CFNumberCreate(NULL, kCFNumberLongLongType, &b15b);
        CFNumberRef b15wn = CFNumberCreate(NULL, kCFNumberDoubleType, &b15w);
        CFTypeRef b15vals[2] = {(CFTypeRef)b15bn, (CFTypeRef)b15wn};
        CFArrayRef b15drl = CFArrayCreate(NULL, b15vals, 2, &kCFTypeArrayCallBacks);
        OSStatus b15set = VTSessionSetProperty(e->sess[eye],
            kVTCompressionPropertyKey_DataRateLimits, b15drl);
        CFTypeRef b15rd = NULL;
        OSStatus b15rs = VTSessionCopyProperty(e->sess[eye],
            kVTCompressionPropertyKey_DataRateLimits, NULL, &b15rd);
        BOOL b15match = b15rd && CFEqual(b15rd, b15drl);
        fprintf(stderr, "BITRATE15-DRL eye%d req=[%lld,%g] setSt=%d readSt=%d match=%s\n",
                eye, b15b, b15w, (int)b15set, (int)b15rs, b15match ? "yes" : "no");
        if (b15rd) CFRelease(b15rd);
        if (b15drl) CFRelease(b15drl);
        if (b15wn) CFRelease(b15wn);
        if (b15bn) CFRelease(b15bn);
      }
      // Optional / observe-only rows: recorded, never gate creation.
      // RealTime is TYPED-CONFIGURABLE (Task 1.1 ABBA):
      // realtime_mode==1 forces RealTime=TRUE (diagnostic); ==2 forces
      // RealTime=FALSE (explicit, matches vt-pixel-scaling 6.84ms p95 arm);
      // 0 (default, compatibility) leaves the driver default untouched and
      // OBSERVES it, so legacy regions that measure lower latency on driver
      // default are unaffected. Either way the actual readback lands in
      // propReport.
      if (cfg->realtime_mode == 1 || (e->lowLatencyRtvc && cfg->realtime_mode == 0)) {
        q72e_set_optional(e, eye, e->sess[eye], kVTCompressionPropertyKey_RealTime,
                          "RealTime", kCFBooleanTrue, "CFBoolean");
      } else if (cfg->realtime_mode == 2) {
        q72e_set_optional(e, eye, e->sess[eye], kVTCompressionPropertyKey_RealTime,
                          "RealTime", kCFBooleanFalse, "CFBoolean");
      } else {
        q72e_observe(e, eye, e->sess[eye], kVTCompressionPropertyKey_RealTime,
                     "RealTime");
      }
      q72e_observe(e, eye, e->sess[eye], kVTCompressionPropertyKey_MaxFrameDelayCount,
                   "MaxFrameDelayCount");
      q72e_set_optional(e, eye, e->sess[eye], kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality,
                        "PrioritizeEncodingSpeedOverQuality",
                        (e->bitrateMbps >= 40) ? kCFBooleanFalse : kCFBooleanTrue, "CFBoolean");
      if (e->stillPulseEnabled && !e->stillModeBaseQp) {
        // MUSE-M9 steady state: MaxAllowedFrameQP=51 on both eyes via the
        // portable dynamic key (record-only, never gates create). Sibling of
        // a pulse eye always stays at 51; the pulse eye is restored to 51 on
        // pulse end/abort. Untouched when the pulse is off or in baseqp mode.
        int steady = Q72E_STILL_QP_STEADY;
        CFNumberRef steadyN = CFNumberCreate(NULL, kCFNumberIntType, &steady);
        if (steadyN) {
          q72e_set_optional(e, eye, e->sess[eye], q72e_max_qp_key(),
                            "MaxAllowedFrameQP", steadyN, "CFNumber");
          CFRelease(steadyN);
        }
      }
      NSNumber *gopDur = @(Q72E_GOP_DURATION_S);
      q72e_set_optional(e, eye, e->sess[eye], kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration,
                        "MaxKeyFrameIntervalDuration", (__bridge CFTypeRef)gopDur, "CFNumber");
      // Force closed GOP so every forced keyframe is a true IDR (no CRA/RASL cross-GOP refs)
      q72e_set_optional(e, eye, e->sess[eye], kVTCompressionPropertyKey_AllowOpenGOP,
                        "AllowOpenGOP", kCFBooleanFalse, "CFBoolean");
      if (!good) {
        snprintf(gLastErr, sizeof(gLastErr), "%s", e->createErr);
        if (errbuf && errcap) snprintf(errbuf, errcap, "%s", e->createErr);
        if (propbuf && propcap) snprintf(propbuf, propcap, "%s", e->propReport);
        q72e_destroy(e); return -40 - eye;
      }
      // Hardware readback (fail closed on software).
      // Note (MUSE-M5 empirical M1 Max proof): com.apple.videotoolbox.videoencoder.hevc.rtvc
      // returns -12900 on UsingHardwareAcceleratedVideoEncoder readback even though it is
      // Apple Silicon's hardware low-latency encoder (11.65 ms p95 @ 1792x1792 90 fps).
      // When Q72E_LOW_LATENCY_RTVC=1, verify EncoderID ends with ".rtvc" (never SW ".vcp").
      CFTypeRef hw = NULL, ident = NULL;
      OSStatus hs = VTSessionCopyProperty(e->sess[eye], kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder, NULL, &hw);
      OSStatus is = VTSessionCopyProperty(e->sess[eye], kVTCompressionPropertyKey_EncoderID, NULL, &ident);
      BOOL hwYes = (!hs && hw && CFGetTypeID(hw) == CFBooleanGetTypeID() && CFEqual(hw, kCFBooleanTrue));
      NSString *identStr = (!is && ident && CFGetTypeID(ident) == CFStringGetTypeID())
                               ? (__bridge NSString *)ident : nil;
      BOOL rtvcHwYes = (e->lowLatencyRtvc && identStr &&
                        [identStr hasSuffix:@".rtvc"] &&
                        ![identStr containsString:@"vcp"]);
      {
        char hwrow[192];
        snprintf(hwrow, sizeof(hwrow), "eye%d|UsingHW|req=true|set=n/a|read=%d|exact=%d|actual=%s:%s\n",
                 eye, (int)hs, (hwYes || rtvcHwYes) ? 1 : 0, q72e_cfkind(hw),
                 (hw && CFGetTypeID(hw) == CFBooleanGetTypeID())
                   ? (CFEqual(hw, kCFBooleanTrue) ? "true" : "false")
                   : (rtvcHwYes ? "rtvc-hw" : ""));
        size_t used = strlen(e->propReport);
        size_t room = sizeof(e->propReport) > used + 1 ? sizeof(e->propReport) - used - 1 : 0;
        if (room) strncat(e->propReport, hwrow, room);
      }
      if (hw) CFRelease(hw);
      if (!hwYes && !rtvcHwYes) {
        snprintf(e->createErr, sizeof(e->createErr), "eye%d software encoder refused (UsingHW!=true)", eye);
        if (ident) CFRelease(ident);
        snprintf(gLastErr, sizeof(gLastErr), "%s", e->createErr);
        if (errbuf && errcap) snprintf(errbuf, errcap, "%s", e->createErr);
        if (propbuf && propcap) snprintf(propbuf, propcap, "%s", e->propReport);
        q72e_destroy(e); return -50 - eye;
      }
      if (e->lowLatencyRtvc || e->stillPulseEnabled) {
        fprintf(stderr, "CXR_ENCODER_INIT eye=%d rtvc=%d stillPulse=%d mode=%s qpStart=%d frames=%d skipThresh=%u encoderID=%s\n",
                eye, e->lowLatencyRtvc, e->stillPulseEnabled,
                e->stillModeBaseQp ? "baseqp" : "maxqp",
                e->stillQpStart, e->stillQpFrames, e->skipThreshBytes,
                identStr ? [identStr UTF8String] : "unknown");
      }
      if (!is && ident && CFGetTypeID(ident) == CFStringGetTypeID()) {
        e->encoderID[eye] = [(__bridge NSString *)ident copy];
        char idrow[256];
        NSString *ids = (__bridge NSString *)ident;
        snprintf(idrow, sizeof(idrow), "eye%d|EncoderID|req=descriptive|set=n/a|read=%d|exact=n/a|actual=CFString:%s\n",
                 eye, (int)is, [[ids substringToIndex:MIN((NSUInteger)80, ids.length)] UTF8String]);
        size_t used = strlen(e->propReport);
        size_t room = sizeof(e->propReport) > used + 1 ? sizeof(e->propReport) - used - 1 : 0;
        if (room) strncat(e->propReport, idrow, room);
      } else {
        char idrow[192];
        snprintf(idrow, sizeof(idrow), "eye%d|EncoderID|req=descriptive|set=n/a|read=%d|exact=n/a|actual=%s:\n",
                 eye, (int)is, q72e_cfkind(ident));
        size_t used = strlen(e->propReport);
        size_t room = sizeof(e->propReport) > used + 1 ? sizeof(e->propReport) - used - 1 : 0;
        if (room) strncat(e->propReport, idrow, room);
      }
      if (ident) CFRelease(ident);
      e->hwOK[eye] = YES;
      OSStatus prep = VTCompressionSessionPrepareToEncodeFrames(e->sess[eye]);
      if (prep) {
        snprintf(e->createErr, sizeof(e->createErr), "eye%d PrepareToEncodeFrames status=%d", eye, (int)prep);
        snprintf(gLastErr, sizeof(gLastErr), "%s", e->createErr);
        if (errbuf && errcap) snprintf(errbuf, errcap, "%s", e->createErr);
        if (propbuf && propcap) snprintf(propbuf, propcap, "%s", e->propReport);
        q72e_destroy(e); return -60 - eye;
      }
    }
    if (errbuf && errcap) snprintf(errbuf, errcap, "%s", "");
    if (propbuf && propcap) snprintf(propbuf, propcap, "%s", e->propReport);
    snprintf(gLastErr, sizeof(gLastErr), "%s", "");
    *out = e;
    return 0;
  }
}

int q72e_create(const q72e_cfg_t *cfg, q72e_frame_cb cb, void *ctx, q72e_t *out) {
  return q72e_create_verbose(cfg, cb, ctx, out, NULL, 0, NULL, 0);
}

size_t q72e_startup_report(q72e_t e, char *out, size_t cap) {
  if (!e || !out || !cap) return 0;
  pthread_mutex_lock(&e->lock);
  snprintf(out, cap, "%s", e->propReport);
  size_t n = strlen(out);
  pthread_mutex_unlock(&e->lock);
  return n;
}

void q72e_destroy(q72e_t e) {
  if (!e) return;
  pthread_mutex_lock(&e->lock);
  e->bad = 1; // quiesce: late callbacks fault out instead of delivering
  pthread_cond_broadcast(&e->readyCond);
  pthread_mutex_unlock(&e->lock);
  for (int eye = 0; eye < 2; eye++) {
    if (e->workq[eye]) { dispatch_sync(e->workq[eye], ^{ }); e->workq[eye] = nil; }
  }
  for (int eye = 0; eye < 2; eye++) {
    if (e->sess[eye]) {
      VTCompressionSessionCompleteFrames(e->sess[eye], kCMTimeInvalid);
      VTCompressionSessionInvalidate(e->sess[eye]);
      CFRelease(e->sess[eye]);
      e->sess[eye] = NULL;
    }
    if (e->hvcc[eye]) { CFRelease(e->hvcc[eye]); e->hvcc[eye] = NULL; }
    for (int i = 0; i < Q72E_POOL; i++) {
      if (e->slots[eye][i].pix) { CVPixelBufferRelease(e->slots[eye][i].pix); e->slots[eye][i].pix = NULL; }
      if (e->nv12pool[eye][i]) { CVPixelBufferRelease(e->nv12pool[eye][i]); e->nv12pool[eye][i] = NULL; }
    }
    e->encoderID[eye] = nil;
    if (e->mcache[eye]) { CFRelease(e->mcache[eye]); e->mcache[eye] = NULL; }
  }
  e->mps = nil; e->mq = nil; e->mdev = nil;
  pthread_cond_destroy(&e->readyCond);
  pthread_mutex_destroy(&e->lock);
  free(e);
}

// Common encode submit for one eye. Caller holds NO lock.
// poolSlot: NV12 pool index (>=0) for bgra path, -1 for direct NV12.
static int q72e_encode_eye(struct q72e *e, int eye, uint64_t pair, int64_t pts,
                           CVPixelBufferRef pix, int poolSlot, int forceKey, uint32_t epoch,
                           int fromAsyncNv12) {
  int slot = -1;
  pthread_mutex_lock(&e->lock);
  if (fromAsyncNv12 && e->pendingNv12[eye] > 0) e->pendingNv12[eye]--;
  if (e->bad) { pthread_mutex_unlock(&e->lock); return -100; } // destroy path: no delivery (handle retiring)
  for (int i = 0; i < Q72E_POOL; i++) if (!e->slots[eye][i].used) { slot = i; break; }
  if (slot < 0) { // unreachable via the pair-admission gate, but keep exactly-once: terminal now
    q72e_frame_cb tcb = e->cb; void *tctx = e->ctx;
    e->droppedEye[eye]++;
    pthread_mutex_unlock(&e->lock);
    q72e_deliver_terminal(tcb, tctx, eye, pair, pts, epoch, -12908);
    return 1; // eye busy: drop (latest-only)
  }
  e->slots[eye][slot].used = 1;
  e->slots[eye][slot].pair = pair;
  e->slots[eye][slot].pts = pts;
  e->slots[eye][slot].pix = CVPixelBufferRetain(pix);
  e->slots[eye][slot].poolSlot = poolSlot;
  e->slots[eye][slot].forceKey = forceKey;
  e->slots[eye][slot].epoch = epoch;
  e->slots[eye][slot].wantLtrRefresh = 0;
  VTCompressionSessionRef sess = e->sess[eye];
  // MUSE-M9 still-QP pulse arming (decided under lock, applied after unlock
  // so VTSessionSetProperty never runs under e->lock and never inside a VT
  // submit critical section).
  int stillSetQp = 0;      // nonzero => apply QP pulse on sess/frame
  int stillUseBaseQp = e->stillModeBaseQp;
  int stillArmed = 0;      // 1 => this submit armed a fresh pulse
  int stillArmEye = -1;    // armed eye snapshot for the arm log line
  int stillArmQp = 0;      // curQP snapshot for the arm log line
  uint64_t stillAborts = 0; // qpAbortCount snapshot for the arm log line
  if (e->stillPulseEnabled) {
    if (!e->pulseActive &&
        e->lowByteStreak[0] >= Q72E_STILL_HOLD_FRAMES &&
        e->lowByteStreak[1] >= Q72E_STILL_HOLD_FRAMES &&
        (e->pairTick - e->lastPulseEndTick) >= Q72E_STILL_COOLDOWN_FRAMES) {
      // SKIP-lock hold confirmed on BOTH eyes: arm one alternating eye.
      // Only the submitting eye applies the QP now; if the armed eye is the
      // sibling, its own submit applies it via the re-assert branch below,
      // so the sibling of a pulse NEVER carries a lowered cap.
      e->pulseEye = (int)(e->pulseCount & 1u);
      e->pulseActive = 1;
      e->pulseFramesLeft = e->stillQpFrames;
      if ((int)eye == e->pulseEye) stillSetQp = e->curQP;
      stillArmed = 1;
      stillArmEye = e->pulseEye;
      stillArmQp = e->curQP;
      stillAborts = e->qpAbortCount;
      e->pulseCount++;
    } else if (e->pulseActive && (int)eye == e->pulseEye && e->pulseFramesLeft > 0) {
      // Re-assert the (possibly stepped-down) QP for each pulse frame.
      stillSetQp = e->curQP;
    }
  }
  int ltrDoAck = 0;
  int64_t ltrAckToken = 0;
  int ltrDoRefresh = 0;
  if (e->ltrEnabled) {
    if (forceKey) {
      e->ltrKeyInFlight[eye] = 1;
      e->ackedLtrValid[eye] = 0;
      e->pendingAckValid[eye] = 0;
      e->pendingLtrRefresh[eye] = 0; // the key frame repairs the loss itself
    }
    if (e->pendingAckValid[eye]) {
      ltrDoAck = 1;
      ltrAckToken = e->pendingAckToken[eye];
      e->pendingAckValid[eye] = 0;
    }
    if (!forceKey && e->pendingLtrRefresh[eye] && (e->ackedLtrValid[eye] || ltrDoAck)) {
      ltrDoRefresh = 1;
      e->pendingLtrRefresh[eye] = 0;
      e->slots[eye][slot].wantLtrRefresh = 1;
    }
  }
  pthread_mutex_unlock(&e->lock);
  if (stillSetQp && !stillUseBaseQp) {
    q72e_apply_max_qp_nolock(sess, stillSetQp);
  }
  if (stillArmed) {
    fprintf(stderr,
            "CXR_STILL_QP_PULSE eye=%d qp=%d frame=%llu auBytes=%u curQP=%d aborts=%llu\n",
            stillArmEye, stillArmQp, (unsigned long long)pair, 0u,
            stillArmQp, (unsigned long long)stillAborts);
  }
  uintptr_t tok = (((uintptr_t)epoch) << 32) | (((uintptr_t)(uint32_t)eye) << 16) | (uintptr_t)(uint32_t)slot;
  CFDictionaryRef props = NULL;
  CFMutableDictionaryRef frameDict = NULL;
  if (forceKey || (stillSetQp && stillUseBaseQp) || ltrDoAck || ltrDoRefresh) {
    frameDict = CFDictionaryCreateMutable(NULL, 4, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    if (frameDict) {
      if (forceKey) {
        CFDictionarySetValue(frameDict, kVTEncodeFrameOptionKey_ForceKeyFrame, kCFBooleanTrue);
      }
      if (stillSetQp && stillUseBaseQp && !ltrDoRefresh) {
        int bq = stillSetQp;
        CFNumberRef bqn = CFNumberCreate(NULL, kCFNumberIntType, &bq);
        if (bqn) {
          CFDictionarySetValue(frameDict, q72e_base_qp_frame_key(), bqn);
          CFRelease(bqn);
        }
      }
      if (ltrDoAck) {
        CFNumberRef tokN = CFNumberCreate(NULL, kCFNumberSInt64Type, &ltrAckToken);
        if (tokN) {
          CFArrayRef arr = CFArrayCreate(NULL, (const void **)&tokN, 1, &kCFTypeArrayCallBacks);
          if (arr) {
            CFDictionarySetValue(frameDict, kVTEncodeFrameOptionKey_AcknowledgedLTRTokens, arr);
            CFRelease(arr);
          }
          CFRelease(tokN);
        }
      }
      if (ltrDoRefresh) {
        int one = 1;
        CFNumberRef rn = CFNumberCreate(NULL, kCFNumberIntType, &one);
        if (rn) {
          CFDictionarySetValue(frameDict, kVTEncodeFrameOptionKey_ForceLTRRefresh, rn);
          CFRelease(rn);
        }
      }
      props = frameDict;
    }
  }
  OSStatus es = VTCompressionSessionEncodeFrame(sess, pix, CMTimeMake(pts, 1000000),
                                                CMTimeMake(1, Q72E_FPS), props, (void *)tok, NULL);
  if (frameDict) CFRelease(frameDict);
  if (es) {
    q72e_frame_cb tcb = NULL; void *tctx = NULL;
    pthread_mutex_lock(&e->lock);
    q72e_slot *s = &e->slots[eye][slot];
    if (s->used && s->pair == pair) {
      CVPixelBufferRelease(s->pix); s->pix = NULL;
      // Pool ownership: the BGRA caller (q72e_bgra_work) frees nv12busy[poolSlot]
      // exactly once for every rc!=0 return. Clearing here as well would
      // double-free / alias a newer frame that reused the pool index, so this
      // path intentionally does NOT touch nv12busy. The slot is retired
      // (used=0, poolSlot=-1) so the async output path can never clear it.
      s->used = 0; s->poolSlot = -1; s->wantLtrRefresh = 0;
      if (ltrDoAck && !e->pendingAckValid[eye]) {
        e->pendingAckToken[eye] = ltrAckToken;
        e->pendingAckValid[eye] = 1;
      }
      if (ltrDoRefresh) {
        e->pendingLtrRefresh[eye] = 1;
      }
      pthread_cond_broadcast(&e->readyCond);
      if (es == kVTVideoEncoderNotReadyErr) { e->droppedEye[eye]++; }
      else if (!e->bad) { q72e_fault_locked(e, "EncodeFrame rejected"); }
      tcb = e->cb; tctx = e->ctx; // exactly-once terminal delivery below
    }
    pthread_mutex_unlock(&e->lock);
    // Synchronous VT reject still owes exactly one callback for the admitted
    // eye-frame (no VT output callback will ever come for this slot).
    q72e_deliver_terminal(tcb, tctx, eye, pair, pts, epoch, (int)es);
    return (es == kVTVideoEncoderNotReadyErr) ? 1 : -101;
  }
  pthread_mutex_lock(&e->lock);
  if (ltrDoAck && ltrAckToken >= e->ltrMinToken[eye]) e->ackedLtrValid[eye] = 1;
  e->admittedEye[eye]++;
  pthread_mutex_unlock(&e->lock);
  return 0;
}

static BOOL q72e_nv12_ok(CVPixelBufferRef px, int W, int H) {
  if (!px) return NO;
  if (CVPixelBufferGetWidth(px) != (size_t)W || CVPixelBufferGetHeight(px) != (size_t)H) return NO;
  if (CVPixelBufferGetPixelFormatType(px) != kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange) return NO;
  return q72e_attach_ok(px, kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2) &&
         q72e_attach_ok(px, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2) &&
         q72e_attach_ok(px, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_ITU_R_709_2);
}

static int q72e_eye_busy_locked(struct q72e *e, int eye) {
  if (e->bad || eye < 0 || eye > 1) return 1;
  int used = e->pendingNv12[eye];
  for (int i = 0; i < Q72E_POOL; i++) {
    if (e->slots[eye][i].used || e->nv12busy[eye][i]) used++;
  }
  return used >= e->maxInflight ? 1 : 0;
}

static int q72e_is_busy_locked(struct q72e *e) {
  if (e->bad) return 1;
  return (q72e_eye_busy_locked(e, 0) || q72e_eye_busy_locked(e, 1)) ? 1 : 0;
}

int q72e_wait_eye_ready(q72e_t e, int eye, int timeout_us) {
  if (!e || eye < 0 || eye > 1) return -1;
  pthread_mutex_lock(&e->lock);
  if (q72e_eye_busy_locked(e, eye) && !e->bad && timeout_us > 0) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    long long nsec = (long long)tv.tv_usec * 1000LL + (long long)timeout_us * 1000LL;
    struct timespec ts;
    ts.tv_sec = tv.tv_sec + (time_t)(nsec / 1000000000LL);
    ts.tv_nsec = (long)(nsec % 1000000000LL);
    while (q72e_eye_busy_locked(e, eye) && !e->bad) {
      if (pthread_cond_timedwait(&e->readyCond, &e->lock, &ts) != 0) break;
    }
  }
  int busy = q72e_eye_busy_locked(e, eye);
  int bad = e->bad;
  pthread_mutex_unlock(&e->lock);
  if (bad) return -100;
  return busy ? 1 : 0;
}

int q72e_begin_pair(q72e_t e, int *out_force_key, uint32_t *out_epoch) {
  if (!e) return -1;
  pthread_mutex_lock(&e->lock);
  if (e->bad) { pthread_mutex_unlock(&e->lock); return -100; }
  if (q72e_eye_busy_locked(e, 0)) {
    e->droppedPairs++;
    pthread_mutex_unlock(&e->lock);
    return 1;
  }
  int fk = e->forceKeyPending;
  e->forceKeyPending = 0;
  uint32_t ep = e->epoch;
  e->admittedPairs++;
  pthread_mutex_unlock(&e->lock);
  if (out_force_key) *out_force_key = fk;
  if (out_epoch) *out_epoch = ep;
  return 0;
}

int q72e_submit_nv12_eye(q72e_t e, int eye, uint64_t pair_id, int64_t pts_us,
                         CVPixelBufferRef nv12, int force_key, uint32_t epoch) {
  if (!e || pair_id == 0 || eye < 0 || eye > 1) return -1;
  if (!q72e_nv12_ok(nv12, e->W, e->H)) return -2;
  pthread_mutex_lock(&e->lock);
  if (e->bad) { pthread_mutex_unlock(&e->lock); return -100; }
  if (q72e_eye_busy_locked(e, eye)) {
    e->droppedEye[eye]++;
    pthread_mutex_unlock(&e->lock);
    return 1;
  }
  if (e->lowLatencyRtvc) {
    e->pendingNv12[eye]++;
    CVPixelBufferRetain(nv12);
    struct q72e *ee = e;
    dispatch_async(e->workq[eye], ^{
      (void)q72e_encode_eye(ee, eye, pair_id, pts_us, nv12, -1, force_key, epoch, 1);
      CVPixelBufferRelease(nv12);
    });
    pthread_mutex_unlock(&e->lock);
    return 0;
  }
  pthread_mutex_unlock(&e->lock);
  return q72e_encode_eye(e, eye, pair_id, pts_us, nv12, -1, force_key, epoch, 0);
}

int q72e_is_busy(q72e_t e) {
  if (!e) return 1;
  pthread_mutex_lock(&e->lock);
  int busy = q72e_is_busy_locked(e);
  pthread_mutex_unlock(&e->lock);
  return busy;
}

int q72e_wait_ready(q72e_t e, int timeout_us) {
  if (!e) return -1;
  pthread_mutex_lock(&e->lock);
  if (q72e_is_busy_locked(e) && !e->bad && timeout_us > 0) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    long long nsec = (long long)tv.tv_usec * 1000LL + (long long)timeout_us * 1000LL;
    struct timespec ts;
    ts.tv_sec = tv.tv_sec + (time_t)(nsec / 1000000000LL);
    ts.tv_nsec = (long)(nsec % 1000000000LL);
    while (q72e_is_busy_locked(e) && !e->bad) {
      if (pthread_cond_timedwait(&e->readyCond, &e->lock, &ts) != 0) break;
    }
  }
  int busy = q72e_is_busy_locked(e);
  int bad = e->bad;
  pthread_mutex_unlock(&e->lock);
  if (bad) return -100;
  return busy ? 1 : 0;
}

int q72e_submit_nv12_pair(q72e_t e, uint64_t pair_id, int64_t pts_us,
                          CVPixelBufferRef left_nv12, CVPixelBufferRef right_nv12) {
  if (!e || pair_id == 0) return -1;
  if (!q72e_nv12_ok(left_nv12, e->W, e->H) || !q72e_nv12_ok(right_nv12, e->W, e->H)) return -2;
  int forceKey = 0;
  uint32_t epoch = 0;
  pthread_mutex_lock(&e->lock);
  if (e->bad) { pthread_mutex_unlock(&e->lock); return -100; }
  // Per-pair latest-only BEFORE any GPU work or VT submit. Default depth 1:
  // EITHER eye busy -> drop the whole pair. Depth 2 (separate candidate via
  // q72e_set_max_inflight only): drop only when an eye already holds 2.
  // Counting (not any-used) keeps 1-in-flight behavior identical.
  for (int eye = 0; eye < 2; eye++) {
    int used = e->pendingNv12[eye];
    for (int i = 0; i < Q72E_POOL; i++) if (e->slots[eye][i].used) used++;
    if (used >= e->maxInflight) { e->droppedPairs++; pthread_mutex_unlock(&e->lock); return 1; }
  }
  forceKey = e->forceKeyPending; e->forceKeyPending = 0;
  epoch = e->epoch;
  e->admittedPairs++;
  if (e->lowLatencyRtvc) {
    // hevc.rtvc VTCompressionSessionEncodeFrame blocks ~9.5 ms on caller thread.
    // Dispatch L/R concurrently onto independent per-eye queues WHILE STILL HOLDING
    // e->lock so q72e_destroy (which sets bad=1 under lock, then dispatch_syncs both
    // workqs) can never free e while a block is being enqueued.
    e->pendingNv12[0]++;
    e->pendingNv12[1]++;
    CVPixelBufferRetain(left_nv12);
    CVPixelBufferRetain(right_nv12);
    struct q72e *ee = e;
    dispatch_async(e->workq[0], ^{
      (void)q72e_encode_eye(ee, 0, pair_id, pts_us, left_nv12, -1, forceKey, epoch, 1);
      CVPixelBufferRelease(left_nv12);
    });
    dispatch_async(e->workq[1], ^{
      (void)q72e_encode_eye(ee, 1, pair_id, pts_us, right_nv12, -1, forceKey, epoch, 1);
      CVPixelBufferRelease(right_nv12);
    });
    pthread_mutex_unlock(&e->lock);
    return 0;
  }
  pthread_mutex_unlock(&e->lock);
  int rl = q72e_encode_eye(e, 0, pair_id, pts_us, left_nv12, -1, forceKey, epoch, 0);
  int rr = q72e_encode_eye(e, 1, pair_id, pts_us, right_nv12, -1, forceKey, epoch, 0);
  if (rl == 0 && rr == 0) return 0;
  // One eye raced busy after pair admission (should not happen: single
  // admission gate above, but VT reject is still terminal-per-eye). Count it.
  pthread_mutex_lock(&e->lock);
  e->droppedPairs++;
  pthread_mutex_unlock(&e->lock);
  return (rl < 0 || rr < 0) ? -101 : 1;
}

// Metal BGRA(IOSurface) -> pooled NV12, then encode. Runs on the serial work
// queue; admission (pool slot reserve) happens synchronously BEFORE dispatch
// so the latest-only decision costs no GPU work.
static void q72e_bgra_work(struct q72e *e, int eye, uint64_t pair, int64_t pts,
                           CVPixelBufferRef bgra, int poolSlot, int forceKey, uint32_t epoch) {
  CVPixelBufferRef dst = e->nv12pool[eye][poolSlot];
  BOOL ok = NO;
  CVPixelBufferLockBaseAddress(bgra, kCVPixelBufferLock_ReadOnly);
  CVPixelBufferLockBaseAddress(dst, 0);
  do {
    CVMetalTextureRef tSrc = NULL, tY = NULL, tUV = NULL;
    size_t bw = CVPixelBufferGetWidth(bgra), bh = CVPixelBufferGetHeight(bgra);
    if (CVMetalTextureCacheCreateTextureFromImage(NULL, e->mcache[eye], bgra, NULL,
        MTLPixelFormatBGRA8Unorm, bw, bh, 0, &tSrc)) break;
    if (CVMetalTextureCacheCreateTextureFromImage(NULL, e->mcache[eye], dst, NULL,
        MTLPixelFormatR8Unorm, (size_t)e->W, (size_t)e->H, 0, &tY)) { if (tSrc) CFRelease(tSrc); break; }
    if (CVMetalTextureCacheCreateTextureFromImage(NULL, e->mcache[eye], dst, NULL,
        MTLPixelFormatRG8Unorm, (size_t)e->W / 2, (size_t)e->H / 2, 1, &tUV)) {
      if (tSrc) CFRelease(tSrc); if (tY) CFRelease(tY); break;
    }
    id<MTLTexture> src = CVMetalTextureGetTexture(tSrc);
    id<MTLTexture> dstY = CVMetalTextureGetTexture(tY);
    id<MTLTexture> dstUV = CVMetalTextureGetTexture(tUV);
    if (!src || !dstY || !dstUV) {
      if (tSrc) CFRelease(tSrc); if (tY) CFRelease(tY); if (tUV) CFRelease(tUV); break;
    }
    id<MTLCommandBuffer> cmd = [e->mq commandBuffer];
    id<MTLComputeCommandEncoder> enc = [cmd computeCommandEncoder];
    [enc setComputePipelineState:e->mps];
    [enc setTexture:src atIndex:0];
    [enc setTexture:dstY atIndex:1];
    [enc setTexture:dstUV atIndex:2];
    MTLSize tg = MTLSizeMake(16, 16, 1);
    MTLSize grid = MTLSizeMake(((NSUInteger)e->W + 15) / 16, ((NSUInteger)e->H + 15) / 16, 1);
    [enc dispatchThreadgroups:grid threadsPerThreadgroup:tg];
    [enc endEncoding];
    [cmd commit];
    [cmd waitUntilCompleted];
    ok = (cmd.status == MTLCommandBufferStatusCompleted);
    if (tSrc) CFRelease(tSrc); if (tY) CFRelease(tY); if (tUV) CFRelease(tUV);
  } while (0);
  CVPixelBufferUnlockBaseAddress(dst, 0);
  CVPixelBufferUnlockBaseAddress(bgra, kCVPixelBufferLock_ReadOnly);
  CVPixelBufferRelease(bgra); // worker-owned retain from submit
  if (!ok) {
    // Metal convert failure: exactly-once terminal callback for this eye.
    // GPU wait stays confined to this private serial queue (never the
    // submitter or a VT callback thread); failure here faults the handle and
    // the sibling eye's in-flight frame still completes with its own callback.
    q72e_frame_cb tcb = NULL; void *tctx = NULL;
    pthread_mutex_lock(&e->lock);
    e->nv12busy[eye][poolSlot] = 0;
    e->droppedEye[eye]++;
    if (!e->bad) q72e_fault_locked(e, "metal convert failed");
    tcb = e->cb; tctx = e->ctx;
    pthread_mutex_unlock(&e->lock);
    q72e_deliver_terminal(tcb, tctx, eye, pair, pts, epoch, -200);
    return;
  }
  int rc = q72e_encode_eye(e, eye, pair, pts, dst, poolSlot, forceKey, epoch, 0);
  if (rc != 0) {
    // Single pool free for this BGRA reservation: q72e_encode_eye retires
    // the slot without touching nv12busy on sync reject (see above), and
    // touches nothing on the busy path, so this is the SOLE clear for all
    // rc!=0 outcomes. rc==0 transfers ownership to the slot; the async
    // output callback is then the sole clearer. No extra fault here:
    // encode_eye already faulted (or counted a drop) as appropriate, and a
    // second fault would overwrite the precise error identity.
    pthread_mutex_lock(&e->lock);
    e->nv12busy[eye][poolSlot] = 0;
    pthread_mutex_unlock(&e->lock);
  }
}

int q72e_submit_bgra_pair(q72e_t e, uint64_t pair_id, int64_t pts_us,
                          CVPixelBufferRef left_bgra, CVPixelBufferRef right_bgra) {
  if (!e || pair_id == 0) return -1;
  for (int k = 0; k < 2; k++) {
    CVPixelBufferRef px = k ? right_bgra : left_bgra;
    if (!px) return -2;
    if (CVPixelBufferGetWidth(px) != (size_t)e->W || CVPixelBufferGetHeight(px) != (size_t)e->H) return -2;
    if (CVPixelBufferGetPixelFormatType(px) != kCVPixelFormatType_32BGRA) return -2;
    if (!CVPixelBufferGetIOSurface(px)) return -2; // shared-IOSurface entry required
  }
  int slotL = -1, slotR = -1, forceKey = 0;
  uint32_t epoch = 0;
  pthread_mutex_lock(&e->lock);
  if (e->bad) { pthread_mutex_unlock(&e->lock); return -100; }
  for (int eye = 0; eye < 2; eye++) {
    int used = 0;
    for (int i = 0; i < Q72E_POOL; i++) {
      if (e->slots[eye][i].used || e->nv12busy[eye][i]) used++;
    }
    if (used >= e->maxInflight) { e->droppedPairs++; pthread_mutex_unlock(&e->lock); return 1; }
  }
  for (int i = 0; i < Q72E_POOL; i++) {
    if (slotL < 0 && !e->nv12busy[0][i]) slotL = i;
    if (slotR < 0 && !e->nv12busy[1][i]) slotR = i;
  }
  if (slotL < 0 || slotR < 0) { e->droppedPairs++; pthread_mutex_unlock(&e->lock); return 1; }
  e->nv12busy[0][slotL] = 1;
  e->nv12busy[1][slotR] = 1;
  forceKey = e->forceKeyPending; e->forceKeyPending = 0;
  epoch = e->epoch;
  e->admittedPairs++;
  CVPixelBufferRetain(left_bgra);
  CVPixelBufferRetain(right_bgra);
  struct q72e *ee = e;
  pthread_mutex_unlock(&e->lock);
  // Independent per-eye parallel queues: both eyes convert + submit concurrently
  // to Apple Silicon's dual HW HEVC media engines (crucial for synchronous hevc.rtvc).
  dispatch_async(e->workq[0], ^{ q72e_bgra_work(ee, 0, pair_id, pts_us, left_bgra, slotL, forceKey, epoch); });
  dispatch_async(e->workq[1], ^{ q72e_bgra_work(ee, 1, pair_id, pts_us, right_bgra, slotR, forceKey, epoch); });
  return 0;
}

// Backpressure depth (separate 2-in-flight candidate). Default 1 preserves
// the sealed live profile and the native producer ABI (setter only; no
// q72e_cfg_t layout change). 2 is SAFE here: VT callbacks retire by slot
// token (order-independent, paired by pair_id downstream), each slot owns a
// distinct nv12 pool index freed exactly once, and Q72E_POOL (4) covers 2
// outstanding pairs per eye. Rejects anything but 1|2.
int q72e_set_max_inflight(q72e_t e, int n) {
  if (!e || (n != 1 && n != 2)) return -1;
  pthread_mutex_lock(&e->lock);
  e->maxInflight = n;
  pthread_mutex_unlock(&e->lock);
  return 0;
}

// ── MUSE-M9 live controller API (opt-in; inert unless called) ────────────
// NOTE: the A2A brief spells the handle as `q72e_t *e`; the sealed ABI uses
// `q72e_t e` (already a pointer) everywhere, so these helpers take `q72e_t e`
// for consistency. No sealed symbol is changed.
int q72e_live_set_bitrate_drl(q72e_t e, int eye, int bps, int drlBytes, double drlSec) {
  if (!e || (eye != 0 && eye != 1) || bps <= 0 || drlBytes <= 0 || drlSec <= 0.0) return -1;
  VTCompressionSessionRef sess = NULL;
  pthread_mutex_lock(&e->lock);
  if (e->bad) { pthread_mutex_unlock(&e->lock); return -100; }
  sess = e->sess[eye];
  pthread_mutex_unlock(&e->lock);
  int b = bps;
  CFNumberRef bn = CFNumberCreate(NULL, kCFNumberIntType, &b);
  if (!bn) return -2;
  OSStatus st1 = VTSessionSetProperty(sess, kVTCompressionPropertyKey_AverageBitRate, bn);
  CFRelease(bn);
  long long db = (long long)drlBytes;
  double ds = drlSec;
  CFNumberRef dbn = CFNumberCreate(NULL, kCFNumberLongLongType, &db);
  CFNumberRef dsn = CFNumberCreate(NULL, kCFNumberDoubleType, &ds);
  OSStatus st2 = -1;
  if (dbn && dsn) {
    CFTypeRef vals[2] = {(CFTypeRef)dbn, (CFTypeRef)dsn};
    CFArrayRef drl = CFArrayCreate(NULL, vals, 2, &kCFTypeArrayCallBacks);
    if (drl) { st2 = VTSessionSetProperty(sess, kVTCompressionPropertyKey_DataRateLimits, drl); CFRelease(drl); }
  }
  if (dbn) CFRelease(dbn);
  if (dsn) CFRelease(dsn);
  if (st1 || st2) return (int)(st1 ? st1 : st2);
  return 0;
}

int q72e_live_set_max_qp(q72e_t e, int eye, int maxQp) {
  if (!e || (eye != 0 && eye != 1)) return -1;
  if (maxQp < Q72E_STILL_QP_FLOOR || maxQp > Q72E_STILL_QP_STEADY) return -1;
  VTCompressionSessionRef sess = NULL;
  pthread_mutex_lock(&e->lock);
  if (e->bad) { pthread_mutex_unlock(&e->lock); return -100; }
  sess = e->sess[eye];
  pthread_mutex_unlock(&e->lock);
  int q = maxQp;
  CFNumberRef n = CFNumberCreate(NULL, kCFNumberIntType, &q);
  if (!n) return -2;
  OSStatus st = VTSessionSetProperty(sess, q72e_max_qp_key(), n);
  CFRelease(n);
  return (int)st;
}

int q72e_ack_ltr_token(q72e_t e, int eye, int64_t token) {
  if (!e || eye < 0 || eye > 1) return -1;
  pthread_mutex_lock(&e->lock);
  if (e->bad || !e->ltrEnabled || e->ltrKeyInFlight[eye] || token < e->ltrMinToken[eye]) {
    pthread_mutex_unlock(&e->lock);
    return -1;
  }
  e->pendingAckValid[eye] = 1;
  e->pendingAckToken[eye] = token;
  pthread_mutex_unlock(&e->lock);
  return 0;
}

int q72e_request_ltr_recovery(q72e_t e, int eye) {
  if (!e || eye < 0 || eye > 1) return 0;
  pthread_mutex_lock(&e->lock);
  if (e->bad || !e->ltrEnabled || !e->ackedLtrValid[eye]) {
    pthread_mutex_unlock(&e->lock);
    return 0;
  }
  e->pendingLtrRefresh[eye] = 1;
  pthread_mutex_unlock(&e->lock);
  return 1;
}

int q72e_frame_ltr_meta(q72e_t e, int eye, uint64_t pair_id, int *out_has_token, int64_t *out_token, int *out_is_refresh) {
  if (out_has_token) *out_has_token = 0;
  if (out_token) *out_token = 0;
  if (out_is_refresh) *out_is_refresh = 0;
  if (!e || eye < 0 || eye > 1) return -1;
  pthread_mutex_lock(&e->lock);
  int ok = (e->ltrEnabled && e->lastCompletedPair[eye] == pair_id) ? 1 : 0;
  if (ok) {
    if (out_has_token) *out_has_token = e->lastHasLtrToken[eye];
    if (out_token) *out_token = e->lastLtrToken[eye];
    if (out_is_refresh) *out_is_refresh = e->lastIsLtrRefresh[eye];
  }
  pthread_mutex_unlock(&e->lock);
  return ok ? 0 : -1;
}

void q72e_request_keyframe(q72e_t e) {
  if (!e) return;
  VTCompressionSessionRef s0 = NULL, s1 = NULL;
  int restore = 0;
  pthread_mutex_lock(&e->lock);
  if (e->epoch < UINT32_MAX) e->epoch++; // simultaneous bump, both eyes
  e->forceKeyPending = 1;
  if (e->stillPulseEnabled) {
    e->curQP = e->stillQpStart;
    e->pulseActive = 0;
    e->pulseFramesLeft = 0;
    e->pulseEye = -1;
    e->lowByteStreak[0] = 0;
    e->lowByteStreak[1] = 0;
    if (!e->stillModeBaseQp) {
      s0 = e->sess[0];
      s1 = e->sess[1];
      restore = 1;
    }
  }
  pthread_mutex_unlock(&e->lock);
  if (restore) {
    q72e_apply_max_qp_nolock(s0, Q72E_STILL_QP_STEADY);
    q72e_apply_max_qp_nolock(s1, Q72E_STILL_QP_STEADY);
  }
}

void q72e_test_lose_session(q72e_t e, int eye) {
  if (!e || eye < 0 || eye > 1) return;
  pthread_mutex_lock(&e->lock);
  VTCompressionSessionRef sess = e->sess[eye];
  if (sess) CFRetain(sess);
  pthread_mutex_unlock(&e->lock);
  if (!sess) return;
  VTCompressionSessionInvalidate(sess); // not under e->lock: callbacks take it
  CFRelease(sess);
}

uint32_t q72e_epoch(q72e_t e) {
  if (!e) return 0;
  pthread_mutex_lock(&e->lock);
  uint32_t v = e->epoch;
  pthread_mutex_unlock(&e->lock);
  return v;
}

size_t q72e_cached_hvcc(q72e_t e, int eye, const uint8_t **out) {
  if (out) *out = NULL;
  if (!e || eye < 0 || eye > 1) return 0;
  pthread_mutex_lock(&e->lock);
  CFDataRef d = e->hvcc[eye];
  if (d) { if (out) *out = CFDataGetBytePtr(d); }
  size_t n = d ? (size_t)CFDataGetLength(d) : 0;
  pthread_mutex_unlock(&e->lock);
  return n;
}

void q72e_stats(q72e_t e, q72e_stats_t *out) {
  if (!e || !out) return;
  pthread_mutex_lock(&e->lock);
  memset(out, 0, sizeof(*out));
  out->admitted_pairs = e->admittedPairs;
  out->dropped_pairs = e->droppedPairs;
  for (int i = 0; i < 2; i++) {
    out->admitted_eye[i] = e->admittedEye[i];
    out->completed_eye[i] = e->completedEye[i];
    out->key_eye[i] = e->keyEye[i];
    out->dropped_eye[i] = e->droppedEye[i];
    out->bytes_eye[i] = e->bytesEye[i];
  }
  out->epoch = e->epoch;
  out->bad = e->bad;
  snprintf(out->error, sizeof(out->error), "%s", e->error);
  pthread_mutex_unlock(&e->lock);
}

static CVPixelBufferRef cloudxr_make_nv12_pattern(int w, int h, uint64_t frame, int eye) {
  NSDictionary *attrs = @{
    (id)kCVPixelBufferIOSurfacePropertiesKey: @{},
    (id)kCVPixelBufferMetalCompatibilityKey: @YES,
  };
  CVPixelBufferRef pb = NULL;
  if (CVPixelBufferCreate(kCFAllocatorDefault, (size_t)w, (size_t)h,
                          kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                          (__bridge CFDictionaryRef)attrs, &pb) != kCVReturnSuccess || !pb) {
    return NULL;
  }
  CVBufferSetAttachment(pb, kCVImageBufferColorPrimariesKey,
                        kCVImageBufferColorPrimaries_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
  CVBufferSetAttachment(pb, kCVImageBufferTransferFunctionKey,
                        kCVImageBufferTransferFunction_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);
  CVBufferSetAttachment(pb, kCVImageBufferYCbCrMatrixKey,
                        kCVImageBufferYCbCrMatrix_ITU_R_709_2, kCVAttachmentMode_ShouldPropagate);

  if (CVPixelBufferLockBaseAddress(pb, 0) == kCVReturnSuccess) {
    uint8_t *yPlane = (uint8_t *)CVPixelBufferGetBaseAddressOfPlane(pb, 0);
    size_t yStride = CVPixelBufferGetBytesPerRowOfPlane(pb, 0);
    int shift = (int)((frame * 4 + (uint64_t)(eye * 24)) & 0xFF);
    for (int y = 0; y < h; y++) {
      uint8_t *row = yPlane + (size_t)y * yStride;
      uint8_t base = (uint8_t)(24 + (((y + shift) >> 4) & 7) * 24);
      for (int x = 0; x < w; x += 64) {
        int n = (w - x < 64) ? (w - x) : 64;
        uint8_t v = (((x >> 6) ^ ((y + shift) >> 6)) & 1) ? base : (uint8_t)(235 - base);
        memset(row + x, v, (size_t)n);
      }
    }
    uint8_t *uvPlane = (uint8_t *)CVPixelBufferGetBaseAddressOfPlane(pb, 1);
    size_t uvStride = CVPixelBufferGetBytesPerRowOfPlane(pb, 1);
    int uvH = h / 2;
    uint8_t cb = eye ? 148 : 108;
    uint8_t cr = eye ? 108 : 148;
    for (int y = 0; y < uvH; y++) {
      uint8_t *row = uvPlane + (size_t)y * uvStride;
      for (int x = 0; x < w; x += 2) {
        row[x] = cb;
        row[x + 1] = cr;
      }
    }
    CVPixelBufferUnlockBaseAddress(pb, 0);
  }
  return pb;
}

int cloudxr_submit_synthetic_nv12_pair(q72e_t e, uint64_t pair_id, int64_t pts_us) {
  if (!e) return -1;
  int w = 0, h = 0;
  if (q72e_raster_dims(e->raster, &w, &h) != 0) return -1;
  CVPixelBufferRef L = cloudxr_make_nv12_pattern(w, h, pair_id, 0);
  CVPixelBufferRef R = cloudxr_make_nv12_pattern(w, h, pair_id, 1);
  if (!L || !R) {
    if (L) CVPixelBufferRelease(L);
    if (R) CVPixelBufferRelease(R);
    return -1;
  }
  int rc = q72e_submit_nv12_pair(e, pair_id, pts_us, L, R);
  CVPixelBufferRelease(L);
  CVPixelBufferRelease(R);
  return rc;
}

extern void cloudxrGoFrameCallback(uintptr_t handle, int eye, uint64_t pair_id,
                                   int64_t pts_us, int is_key, uint32_t codec_epoch,
                                   void *hvcc, size_t hvcc_len,
                                   void *au, size_t au_len, int status,
                                   int has_ltr_token, int64_t ltr_token, int is_ltr_refresh);

typedef struct {
  uintptr_t go_handle;
  q72e_t enc;
} cloudxr_cgo_ctx_t;

static void cloudxr_cgo_trampoline(void *ctx, int eye, uint64_t pair_id,
                                   int64_t pts_us, int is_key, uint32_t codec_epoch,
                                   const uint8_t *hvcc, size_t hvcc_len,
                                   const uint8_t *au, size_t au_len, int status) {
  cloudxr_cgo_ctx_t *c = (cloudxr_cgo_ctx_t *)ctx;
  int hasTok = 0;
  int64_t ltrTok = 0;
  int isRefresh = 0;
  if (c && c->enc) {
    (void)q72e_frame_ltr_meta(c->enc, eye, pair_id, &hasTok, &ltrTok, &isRefresh);
  }
  cloudxrGoFrameCallback(c ? c->go_handle : 0, eye, pair_id, pts_us, is_key, codec_epoch,
                         (void *)hvcc, hvcc_len, (void *)au, au_len, status,
                         hasTok, ltrTok, isRefresh);
}

int cloudxr_encoder_create_cgo(const q72e_cfg_t *cfg, uintptr_t handle,
                               q72e_t *out, char *errbuf, size_t errcap,
                               char *propbuf, size_t propcap) {
  cloudxr_cgo_ctx_t *c = (cloudxr_cgo_ctx_t *)calloc(1, sizeof(*c));
  if (!c) return -1;
  c->go_handle = handle;
  int rc = q72e_create_verbose(cfg, cloudxr_cgo_trampoline, c, out, errbuf, errcap, propbuf, propcap);
  if (rc != 0) {
    free(c);
    return rc;
  }
  c->enc = *out;
  return 0;
}

void cloudxr_encoder_destroy_cgo(q72e_t e) {
  if (!e) return;
  cloudxr_cgo_ctx_t *c = (cloudxr_cgo_ctx_t *)e->ctx;
  q72e_destroy(e);
  if (c) free(c);
}
