#pragma once
// q72e_dualvt.h — Lane 72B dual-eye hardware HEVC encoder, C ABI.
// Two persistent required-hardware VTCompressionSessions (L/R), native eye
// rasters 1680x1760 and 1792x1792, 25-30 Mbps per eye, video-range 420v
// BT.709, async completion callbacks (no polling), no B-frames, no periodic
// IDR (single IDR at start + explicit rekey only).
//
// Threading: all functions are thread-safe. VT output callbacks arrive on
// VT-owned threads; the user frame callback is invoked WITHOUT holding the
// internal lock, exactly once per admitted eye-frame (success or terminal
// status, including synchronous VT rejects and Metal convert failures).
// Zero callbacks happen only if q72e_destroy retires the handle first
// (pending in-flight dropped without delivery). See README.md for ownership /
// backpressure / recovery contract.
#include <CoreVideo/CoreVideo.h>
#include <IOSurface/IOSurface.h>
#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

// Raster selector: exact native eye buffers only.
#define Q72E_RASTER_1680x1760 0
#define Q72E_RASTER_1792x1792 1
#define Q72E_RASTER_2048x2048 2
#define Q72E_RASTER_2176x2176 3

typedef struct q72e_cfg {
  int raster;               // Q72E_RASTER_* (required)
  int bitrate_mbps_per_eye; // 25..30 (required)
  int fps;                  // must be 90
  const char *metal_lib_path; // optional override for bgra shader; NULL = sibling metal file
  int realtime_mode;        // 0 = driver-default (observe RealTime, no set; default compat),
                            // 1 = force RealTime=TRUE (typed diagnostic; startup receipt verifies),
                            // 2 = force RealTime=FALSE (typed explicit-false; matches vt-pixel-scaling 6.84ms p95 arm)
  int enc_w;                // 0 = raster width. Nonzero overrides the VT/NV12 size
  int enc_h;                // (foveated 1792 raster encodes 1536x1536).
} q72e_cfg_t;

typedef struct q72e *q72e_t;

// status delivered to the frame callback: 0 = coded AU valid; otherwise a
// VT status / drop flag and au/hvcc pointers are NULL with lengths 0.
typedef void (*q72e_frame_cb)(void *ctx,
                              int eye,            // 0 = L, 1 = R
                              uint64_t pair_id,   // caller pair tag
                              int64_t pts_us,     // caller PTS echoed back
                              int is_key,         // 1 = IDR/key
                              uint32_t codec_epoch, // bumped on every explicit rekey (both eyes)
                              const uint8_t *hvcc, size_t hvcc_len, // decoder config; present on key frames
                              const uint8_t *au, size_t au_len,     // length-prefixed AU (AVCC, not Annex-B)
                              int status);

// Lifetime. Returns 0 on success; nonzero + *out NULL on failure (fail
// closed: no software fallback, no partial session). Reads back and pins:
// hardware acceleration == true, encoder ID, and every configured property.
int q72e_create(const q72e_cfg_t *cfg, q72e_frame_cb cb, void *ctx, q72e_t *out);
// Verbose create: same semantics, but always writes a startup per-property
// set-vs-readback report (even on failure) and a short error identity.
// errbuf/propbuf may be NULL. Returns the same rc as q72e_create; *out is
// NULL on failure. The report is startup-only (one row per eye per key).
int q72e_create_verbose(const q72e_cfg_t *cfg, q72e_frame_cb cb, void *ctx,
                        q72e_t *out, char *errbuf, size_t errcap,
                        char *propbuf, size_t propcap);
// Process-wide last create error identity (startup property name + set/read
// statuses). Valid after any q72e_create* return; empty string if none.
const char *q72e_last_error(void);
// Startup per-property report for a live handle (same text as propbuf).
// Returns bytes written (excluding NUL), 0 if none.
size_t q72e_startup_report(q72e_t e, char *out, size_t cap);
void q72e_destroy(q72e_t e);

// Max in-flight admitted pairs per eye (backpressure depth). Default 1
// (per-pair latest-only, the sealed live profile). 2 is a SEPARATE
// candidate only: VT completion is order-independent here (slot token
// lookup, paired-by-pair_id audit, independent per-eye delivery), the
// slot/nv12 pools hold 4 each so 2 fits, and the native submit ABI is
// unchanged (setter only, no struct/layout change for existing producers).
int q72e_set_max_inflight(q72e_t e, int n);
int q72e_is_busy(q72e_t e);
int q72e_wait_ready(q72e_t e, int timeout_us);
int q72e_wait_eye_ready(q72e_t e, int eye, int timeout_us);
int q72e_begin_pair(q72e_t e, int *out_force_key, uint32_t *out_epoch);
int q72e_submit_nv12_eye(q72e_t e, int eye, uint64_t pair_id, int64_t pts_us,
                         CVPixelBufferRef nv12, int force_key, uint32_t epoch);

// Pair submit. Both eyes share one pair_id/pts (same capture PTS).
// Admission is per-PAIR latest-only BEFORE any GPU work or VT submit: if
// either eye still has an in-flight frame, the whole pair is dropped and
// 1 is returned (caller should offer the next pair; never queues).
// Returns: 0 admitted, 1 dropped-busy, <0 fatal (bad session / bad args).
// Direct NV12 entry: buffers must be 420v video-range WxH with BT.709
// attachments (validated; mismatch = -2, no submit).
int q72e_submit_nv12_pair(q72e_t e, uint64_t pair_id, int64_t pts_us,
                          CVPixelBufferRef left_nv12, CVPixelBufferRef right_nv12);
// Async Metal BGRA entry: buffers must be 32BGRA WxH IOSurface-backed.
// Converted on the private serial queue into preallocated NV12 pool slots
// (pool exhaustion also drops with return 1, before GPU work completes).
// Same return codes as the NV12 entry.
int q72e_submit_bgra_pair(q72e_t e, uint64_t pair_id, int64_t pts_us,
                          CVPixelBufferRef left_bgra, CVPixelBufferRef right_bgra);

// Explicit rekey/recovery: bumps the codec epoch (both eyes, simultaneously)
// and forces the next admitted pair to IDR on both eyes. No periodic IDR is
// ever configured (MaxKeyFrameInterval 16200 = 180 s @90 fps, beyond any
// bounded 60/120 s run; final runs reject any non-explicit periodic key).
void q72e_request_keyframe(q72e_t e);
uint32_t q72e_epoch(q72e_t e);

// Cached decoder config (retained from the first coded sample per eye).
// Returns byte length, *out points at session-owned memory (valid until
// destroy; do not free). 0 / NULL before the first key frame completes.
size_t q72e_cached_hvcc(q72e_t e, int eye, const uint8_t **out);

// Counters for logs/telemetry (monotonic, lock-protected snapshot).
typedef struct q72e_stats {
  uint64_t admitted_pairs, dropped_pairs;
  uint64_t admitted_eye[2], completed_eye[2], key_eye[2], dropped_eye[2];
  uint64_t bytes_eye[2];
  uint32_t epoch;
  int bad; // nonzero after a fail-closed fault (recreate the handle)
  char error[160];
} q72e_stats_t;
void q72e_stats(q72e_t e, q72e_stats_t *out);

// Live adaptive bitrate / DRL and QP control (MUSE-M9/M10 extensions).
int q72e_live_set_bitrate_drl(q72e_t e, int eye, int bps, int drlBytes, double drlSec);
int q72e_live_set_max_qp(q72e_t e, int eye, int maxQp);

// LTR (Long-Term Reference) recovery helpers (opt-in; active only when
// Q72E_LTR_RECOVERY=1 and the session is low-latency rtvc). All thread-safe.
int q72e_ack_ltr_token(q72e_t e, int eye, int64_t token);   // 0 success, -1 invalid/disabled
int q72e_request_ltr_recovery(q72e_t e, int eye);           // 1 scheduled, 0 disabled/no acked token (caller falls back to IDR)
int q72e_frame_ltr_meta(q72e_t e, int eye, uint64_t pair_id, int *out_has_token, int64_t *out_token, int *out_is_refresh);

// Raster geometry helpers (no session required).
int q72e_raster_dims(int raster, int *w, int *h);

// CGO-safe create helper routing VT callbacks to exported Go trampoline.
int cloudxr_encoder_create_cgo(const q72e_cfg_t *cfg, uintptr_t handle,
                               q72e_t *out, char *errbuf, size_t errcap,
                               char *propbuf, size_t propcap);
void cloudxr_encoder_destroy_cgo(q72e_t e);

// Built-in 6-DoF head-tracked Metal 3D stereo VR demo renderer (renders both
// eyes directly into preallocated BT.709 NV12 IOSurfaces on GPU and submits
// through q72e_submit_nv12_pair). Supports analytical Möbius foveation and
// live 6-DoF hands/controllers + teleport ring.
typedef struct cloudxr_demo *cloudxr_demo_t;
typedef struct cloudxr_hand_state {
  int   mode;          // 0=inactive, 1=controller, 2=hand
  float grip[3];       // world palm/grip position
  float aim[3];        // world unit aim direction
  float trigger;       // 0..1 trigger or pinch
  float squeeze;       // 0..1 grip squeeze
  float tips[5][4];    // [thumb,index,middle,ring,pinky] -> x,y,z,valid
} cloudxr_hand_state_t;

typedef struct cloudxr_demo_scene_params {
  float time_sec;
  float fov_k;         // 0 = uniform, 0.35 = Quest 3 Tier-1 foveated ray-gen
  float fov_cx;        // default 0.5
  float fov_cy;        // default 0.5
  float tele_x;
  float tele_z;
  int   tele_active;
  cloudxr_hand_state_t hands[2]; // 0=left, 1=right
} cloudxr_demo_scene_params_t;

int cloudxr_demo_create(int raster, const char *metal_src, cloudxr_demo_t *out);
void cloudxr_demo_destroy(cloudxr_demo_t d);
int cloudxr_demo_render_submit(cloudxr_demo_t d, q72e_t e, uint64_t pair_id,
                               int64_t pts_us,
                               const cloudxr_demo_scene_params_t *scene,
                               const float *left_c2w, const float *left_proj,
                               const float *right_c2w, const float *right_proj);

// Heavy multi-million-triangle PBR .cxrscene Metal stereo renderer (Khronos
// Sponza + ABeautifulGame with 4x MSAA HDR, 2048px PCF shadow map, 16x Aniso
// PBR, 6 dynamic torch lights, 3D IWSDK hands/lasers, and foveated NV12 resolve).
typedef struct cloudxr_scene *cloudxr_scene_t;

// Optional Apple MetalFX spatial upscaling (one MTLFXSpatialScaler per eye).
#define CLOUDXR_UPSCALE_OFF     0
#define CLOUDXR_UPSCALE_SPATIAL 1

typedef struct cloudxr_scene_upscale_cfg {
  int   mode;           // CLOUDXR_UPSCALE_OFF or CLOUDXR_UPSCALE_SPATIAL
  float render_scale;   // 0.5..1.0 (<= 0 uses default: 1.0 for off, 0.67 for spatial)
  int   force_fallback; // non-zero forces native fallback (for deterministic fallback testing)
} cloudxr_scene_upscale_cfg_t;

typedef struct cloudxr_scene_stats {
  int      upscale_mode;     // requested CLOUDXR_UPSCALE_*
  int      upscale_active;   // 1 = MetalFX runs every frame
  int      fallback_used;    // 1 = spatial requested but rendering natively
  int      internal_w;       // 4x MSAA HDR render size
  int      internal_h;
  int      output_w;         // full raster size fed to the resolve
  int      output_h;
  int      enc_w;            // NV12 / HEVC size
  int      enc_h;
  uint64_t rendered_pairs;
  // Per-eye command buffer GPU durations (render + optional upscale + resolve).
  // Eye 0 of the first pair also includes the one-time shadow map build.
  double   gpu_eye0_last_ms;
  double   gpu_eye1_last_ms;
  double   gpu_eye0_sum_ms;
  double   gpu_eye1_sum_ms;
  // First GPU start to last GPU end of a pair. Below eye0 + eye1 when the GPU
  // overlaps eye 1's vertex work with eye 0's fragment work.
  double   gpu_pair_wall_sum_ms;
  // Per-stage sums over both eyes; only filled with stage timing enabled.
  int      stage_timing;
  double   stage_vertex_sum_ms;   // vertex + tiling
  double   stage_fragment_sum_ms; // fragment + MSAA resolve
  double   stage_upscale_sum_ms;  // fragment end to NV12 resolve start
  double   stage_resolve_sum_ms;  // NV12 resolve compute
  // Geometry LOD.
  float    lod_error_px;     // 0 = off
  double   lod_build_ms;     // load-time cost
  uint64_t submitted_tris;   // scene triangles submitted, summed over eyes and pairs
} cloudxr_scene_stats_t;

// enc_w/enc_h 0 = NV12 pool matches the raster. Nonzero keeps the 4x MSAA HDR
// render target at the raster and writes NV12 at enc_w x enc_h.
int cloudxr_scene_create(int raster, int enc_w, int enc_h, const char *scene_path, const char *metal_src, cloudxr_scene_t *out);
// upscale NULL = native rendering (same as cloudxr_scene_create). If MetalFX is
// unavailable, the scene falls back to native rendering at the full raster.
// lod_error_px > 0 enables geometry LOD for dense opaque meshes: each uses the
// coarsest level whose vertices move at most that many render pixels. 0 = off.
int cloudxr_scene_create_ex(int raster, int enc_w, int enc_h,
                            const char *scene_path, const char *metal_src,
                            const cloudxr_scene_upscale_cfg_t *upscale,
                            float lod_error_px,
                            cloudxr_scene_t *out);
// Thread-safe telemetry snapshot. Returns 0 on success, -1 on bad args.
int cloudxr_scene_get_stats(cloudxr_scene_t sc, cloudxr_scene_stats_t *out);
// Enables per-stage GPU timestamps (diagnostics). Call before the first render.
// Returns 0 on success, -1 on bad args, -2 if the GPU cannot sample timestamps.
int cloudxr_scene_enable_stage_timing(cloudxr_scene_t sc);
// Copies the last rendered NV12 luma plane tightly packed (enc_w * enc_h bytes).
// Do not call while another thread is in cloudxr_scene_render_submit.
// Returns 0 on success, -1 bad args, -2 no frame rendered yet, -3 dst_cap too
// small (out_w/out_h are still set), -4 pixel buffer lock failure.
int cloudxr_scene_copy_last_luma(cloudxr_scene_t sc, int eye,
                                 uint8_t *dst, size_t dst_cap,
                                 int *out_w, int *out_h);
void cloudxr_scene_destroy(cloudxr_scene_t sc);
int cloudxr_scene_render_submit(cloudxr_scene_t sc, q72e_t e, uint64_t pair_id,
                                int64_t pts_us,
                                const cloudxr_demo_scene_params_t *scene,
                                const float *left_c2w, const float *left_proj,
                                const float *right_c2w, const float *right_proj);

// Synthetic stereo test-pattern NV12 submit helper (for `opencloudxr encode-check`
// and `--test-pattern` streaming). Creates BT.709 420v buffers matching the
// encoder's configured raster, draws an animated stereo pattern, and submits
// through q72e_submit_nv12_pair.
int cloudxr_submit_synthetic_nv12_pair(q72e_t e, uint64_t pair_id, int64_t pts_us);

// Apple Silicon hardware capability prober (Metal + VideoToolbox + dual-engine
// topology). Returns a heap-allocated NUL-terminated JSON string that the
// caller must free() — or NULL on error.
char *cloudxr_hw_probe_json(void);

#ifdef __cplusplus
}
#endif
