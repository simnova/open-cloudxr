//go:build darwin

package encoder

/*
#cgo darwin CFLAGS: -x objective-c -fobjc-arc -O2 -Wall -Wextra -Wno-unused-parameter -mmacosx-version-min=14.0
#cgo darwin LDFLAGS: -framework Foundation -framework VideoToolbox -framework CoreVideo -framework CoreMedia -framework IOSurface -framework Metal -framework IOKit
#include <stdlib.h>
#include "dualvt.h"
*/
import "C"

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime/cgo"
	"sync"
	"unsafe"

	"github.com/simnova/open-cloudxr/internal/encoder/shaders"
)

// ErrBusy is returned when the encoder is still busy with the previous in-flight
// stereo pair (latest-frame-wins backpressure; never queues stale frames).
var ErrBusy = errors.New("encoder: busy (pair dropped)")

// Session owns a live dual-eye Apple Silicon VideoToolbox HEVC encoder.
type Session struct {
	mu           sync.Mutex
	handle       C.q72e_t
	demo         C.cloudxr_demo_t
	scene        C.cloudxr_scene_t
	raster       Raster
	encW, encH   int
	cbHandle     cgo.Handle
	shaderTmpDir string
	startupRep   string
	closed       bool

	// In-flight native calls, guarded by mu. Close waits for calls to reach
	// zero before it frees anything; scene replacement waits for sceneCalls.
	// idle (on mu) signals both, and the end of a scene replacement.
	idle       sync.Cond
	calls      int
	sceneCalls int
	sceneSwap  bool
}

// beginCall returns the native encoder and keeps it alive until endCall, or
// returns nil once the session is closed. mu is not held during the call, so
// frame callbacks can use the session at any time.
func (s *Session) beginCall() C.q72e_t {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.handle == nil {
		return nil
	}
	s.calls++
	return s.handle
}

func (s *Session) endCall() {
	s.mu.Lock()
	s.calls--
	if s.calls == 0 && s.closed {
		s.idle.Broadcast()
	}
	s.mu.Unlock()
}

func (s *Session) endSceneCall() {
	s.mu.Lock()
	s.calls--
	s.sceneCalls--
	if s.sceneCalls == 0 && (s.closed || s.sceneSwap) {
		s.idle.Broadcast()
	}
	s.mu.Unlock()
}

//export cloudxrGoFrameCallback
func cloudxrGoFrameCallback(handle C.uintptr_t, eye C.int, pairID C.uint64_t,
	ptsUs C.int64_t, isKey C.int, codecEpoch C.uint32_t,
	hvcc unsafe.Pointer, hvccLen C.size_t,
	au unsafe.Pointer, auLen C.size_t, status C.int,
	hasLTRToken C.int, ltrToken C.int64_t, isLTRRefresh C.int) {
	if handle == 0 {
		return
	}
	h := cgo.Handle(handle)
	fn, ok := h.Value().(FrameHandler)
	if !ok || fn == nil {
		return
	}
	f := EncodedFrame{
		Eye:          int(eye),
		PairID:       uint64(pairID),
		PTSMicros:    int64(ptsUs),
		IsKey:        isKey != 0,
		CodecEpoch:   uint32(codecEpoch),
		Status:       int(status),
		HasLTRToken:  hasLTRToken != 0,
		LTRToken:     int64(ltrToken),
		IsLTRRefresh: isLTRRefresh != 0,
	}
	if hvcc != nil && hvccLen > 0 {
		f.HVCC = C.GoBytes(hvcc, C.int(hvccLen))
	}
	if au != nil && auLen > 0 {
		f.AU = C.GoBytes(au, C.int(auLen))
	}
	fn(f)
}

// Open initializes a dual-eye Apple Silicon hardware HEVC encoder session.
func Open(cfg Config, onFrame FrameHandler) (*Session, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	if onFrame == nil {
		return nil, errors.New("encoder: frame handler is required")
	}

	// Materialize the embedded Metal shader so the binary needs no external files.
	tmpDir, err := os.MkdirTemp("", "opencloudxr-shaders-*")
	if err != nil {
		return nil, fmt.Errorf("encoder: create shader dir: %w", err)
	}
	shaderPath := filepath.Join(tmpDir, "metal_bgra_nv12_72b.metal")
	if err = os.WriteFile(shaderPath, shaders.BGRANV12, 0o600); err != nil {
		_ = os.RemoveAll(tmpDir)
		return nil, fmt.Errorf("encoder: write shader: %w", err)
	}

	if cfg.LowLatencyRTVC {
		_ = os.Setenv("Q72E_LOW_LATENCY_RTVC", "1")
	} else {
		_ = os.Setenv("Q72E_LOW_LATENCY_RTVC", "0")
	}
	if cfg.StillQPPulse {
		_ = os.Setenv("Q72E_STILL_QP_PULSE", "1")
	} else {
		_ = os.Setenv("Q72E_STILL_QP_PULSE", "0")
	}
	if cfg.EnableLTR {
		_ = os.Setenv("Q72E_LTR_RECOVERY", "1")
	} else {
		_ = os.Setenv("Q72E_LTR_RECOVERY", "0")
	}

	cShader := C.CString(shaderPath)
	defer C.free(unsafe.Pointer(cShader))

	encW, encH, err := cfg.EncodeDimensions()
	if err != nil {
		_ = os.RemoveAll(tmpDir)
		return nil, err
	}
	ccfg := C.q72e_cfg_t{
		raster:               C.int(cfg.Raster),
		bitrate_mbps_per_eye: C.int(cfg.BitrateMbpsPerEye),
		fps:                  C.int(cfg.FPS),
		metal_lib_path:       cShader,
		realtime_mode:        C.int(cfg.RealtimeMode),
		enc_w:                C.int(encW),
		enc_h:                C.int(encH),
	}

	cbHandle := cgo.NewHandle(onFrame)
	var raw C.q72e_t
	errBuf := make([]byte, 256)
	propBuf := make([]byte, 8192)

	rc := C.cloudxr_encoder_create_cgo(
		&ccfg,
		C.uintptr_t(cbHandle),
		&raw,
		(*C.char)(unsafe.Pointer(&errBuf[0])), C.size_t(len(errBuf)),
		(*C.char)(unsafe.Pointer(&propBuf[0])), C.size_t(len(propBuf)),
	)
	if rc != 0 || raw == nil {
		cbHandle.Delete()
		_ = os.RemoveAll(tmpDir)
		errStr := cStringFromBuf(errBuf)
		if errStr == "" {
			errStr = C.GoString(C.q72e_last_error())
		}
		return nil, fmt.Errorf("encoder: create failed (rc=%d): %s", int(rc), errStr)
	}

	s := &Session{
		handle:       raw,
		raster:       cfg.Raster,
		encW:         encW,
		encH:         encH,
		cbHandle:     cbHandle,
		shaderTmpDir: tmpDir,
		startupRep:   cStringFromBuf(propBuf),
	}
	s.idle.L = &s.mu
	return s, nil
}

// StartupReport returns the per-property VideoToolbox set-vs-readback report.
func (s *Session) StartupReport() string {
	return s.startupRep
}

// IsBusy reports whether either VideoToolbox eye still has an in-flight pair.
func (s *Session) IsBusy() bool {
	h := s.beginCall()
	if h == nil {
		return true
	}
	defer s.endCall()
	return C.q72e_is_busy(h) != 0
}

// SubmitDemoPair renders the built-in 6-DoF head-tracked 3D Metal stereo room
// directly into BT.709 NV12 on the Apple Silicon GPU (with optional analytical
// Möbius foveated ray generation + live 3D hands/controllers) and submits it to
// both VideoToolbox sessions.
func (s *Session) SubmitDemoPair(pairID uint64, ptsMicros int64, scene DemoSceneParams,
	leftC2W, leftProj, rightC2W, rightProj [16]float32) error {
	s.mu.Lock()
	if s.closed || s.handle == nil {
		s.mu.Unlock()
		return errors.New("encoder: session closed")
	}
	if s.demo == nil {
		cSrc := C.CString(string(shaders.DemoStereoNV12))
		var d C.cloudxr_demo_t
		rc := C.cloudxr_demo_create(C.int(s.raster), cSrc, &d)
		C.free(unsafe.Pointer(cSrc))
		if rc != 0 || d == nil {
			s.mu.Unlock()
			return fmt.Errorf("encoder: create Metal 3D demo failed (rc=%d)", int(rc))
		}
		s.demo = d
	}
	h := s.handle
	d := s.demo
	s.calls++
	s.mu.Unlock()
	defer s.endCall()

	var cscene C.cloudxr_demo_scene_params_t
	packDemoSceneParams(&cscene, scene)

	rc := C.cloudxr_demo_render_submit(
		d, h,
		C.uint64_t(pairID), C.int64_t(ptsMicros), &cscene,
		(*C.float)(unsafe.Pointer(&leftC2W[0])),
		(*C.float)(unsafe.Pointer(&leftProj[0])),
		(*C.float)(unsafe.Pointer(&rightC2W[0])),
		(*C.float)(unsafe.Pointer(&rightProj[0])),
	)
	if rc == 1 {
		return ErrBusy
	}
	if rc != 0 {
		return fmt.Errorf("encoder: demo render submit failed (rc=%d)", int(rc))
	}
	return nil
}

func packDemoSceneParams(cscene *C.cloudxr_demo_scene_params_t, scene DemoSceneParams) {
	cscene.time_sec = C.float(scene.TimeSec)
	cscene.fov_k = C.float(scene.FovK)
	cscene.fov_cx = C.float(scene.FovCx)
	cscene.fov_cy = C.float(scene.FovCy)
	cscene.tele_x = C.float(scene.TeleX)
	cscene.tele_z = C.float(scene.TeleZ)
	if scene.TeleActive {
		cscene.tele_active = 1
	}
	for i := 0; i < 2; i++ {
		hs := &scene.Hands[i]
		cscene.hands[i].mode = C.int(hs.Mode)
		for k := 0; k < 3; k++ {
			cscene.hands[i].grip[k] = C.float(hs.Grip[k])
			cscene.hands[i].aim[k] = C.float(hs.Aim[k])
		}
		cscene.hands[i].trigger = C.float(hs.Trigger)
		cscene.hands[i].squeeze = C.float(hs.Squeeze)
		for f := 0; f < 5; f++ {
			for k := 0; k < 4; k++ {
				cscene.hands[i].tips[f][k] = C.float(hs.Tips[f][k])
			}
		}
	}
}

// LoadScene loads a baked .cxrscene binary PBR world onto the Apple Silicon GPU
// with native (non-upscaled) rendering.
func (s *Session) LoadScene(scenePath string) error {
	return s.LoadSceneWithOptions(scenePath, SceneOptions{})
}

// LoadSceneWithOptions is LoadScene with optional geometry LOD. Rendering stays
// at the native raster; see SceneStats. Replacing a scene waits for the pair
// being rendered; SubmitScenePair waits for the replacement. Do not call it from
// a frame handler.
func (s *Session) LoadSceneWithOptions(scenePath string, opts SceneOptions) error {
	if err := opts.Validate(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for s.sceneSwap && !s.closed {
		s.idle.Wait()
	}
	if s.closed || s.handle == nil {
		return errors.New("encoder: session closed")
	}
	s.sceneSwap = true
	defer func() {
		s.sceneSwap = false
		s.idle.Broadcast()
	}()
	for s.sceneCalls > 0 {
		s.idle.Wait()
	}
	if s.closed {
		return errors.New("encoder: session closed")
	}
	if s.scene != nil {
		C.cloudxr_scene_destroy(s.scene)
		s.scene = nil
	}
	cPath := C.CString(scenePath)
	cSrc := C.CString(string(shaders.PBRScene))
	defer C.free(unsafe.Pointer(cPath))
	defer C.free(unsafe.Pointer(cSrc))
	var sc C.cloudxr_scene_t
	if rc := C.cloudxr_scene_create_ex(C.int(s.raster), C.int(s.encW), C.int(s.encH), cPath, cSrc, C.float(opts.LODErrorPx), &sc); rc != 0 || sc == nil {
		return fmt.Errorf("encoder: load Metal PBR scene %s failed (rc=%d)", scenePath, int(rc))
	}
	s.scene = sc
	return nil
}

// SceneStats returns .cxrscene renderer telemetry, or false if no scene is loaded.
func (s *Session) SceneStats() (SceneStats, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.scene == nil {
		return SceneStats{}, false
	}
	var cs C.cloudxr_scene_stats_t
	if C.cloudxr_scene_get_stats(s.scene, &cs) != 0 {
		return SceneStats{}, false
	}
	return SceneStats{
		InternalW:     int(cs.internal_w),
		InternalH:     int(cs.internal_h),
		OutputW:       int(cs.output_w),
		OutputH:       int(cs.output_h),
		EncW:          int(cs.enc_w),
		EncH:          int(cs.enc_h),
		RenderedPairs: uint64(cs.rendered_pairs),
		GPUEye0LastMs: float64(cs.gpu_eye0_last_ms),
		GPUEye1LastMs: float64(cs.gpu_eye1_last_ms),
		GPUEye0SumMs:  float64(cs.gpu_eye0_sum_ms),
		GPUEye1SumMs:  float64(cs.gpu_eye1_sum_ms),

		GPUPairWallSumMs:   float64(cs.gpu_pair_wall_sum_ms),
		StageTiming:        cs.stage_timing != 0,
		StageVertexSumMs:   float64(cs.stage_vertex_sum_ms),
		StageFragmentSumMs: float64(cs.stage_fragment_sum_ms),
		StageUpscaleSumMs:  float64(cs.stage_upscale_sum_ms),
		StageResolveSumMs:  float64(cs.stage_resolve_sum_ms),

		LODErrorPx:    float64(cs.lod_error_px),
		LODBuildMs:    float64(cs.lod_build_ms),
		SubmittedTris: uint64(cs.submitted_tris),
	}, true
}

// EnableSceneStageTiming turns on per-stage GPU timestamps for the loaded scene.
// Call it before the first SubmitScenePair.
func (s *Session) EnableSceneStageTiming() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.scene == nil {
		return errors.New("encoder: no .cxrscene loaded")
	}
	if rc := C.cloudxr_scene_enable_stage_timing(s.scene); rc != 0 {
		return fmt.Errorf("encoder: GPU stage timing unavailable (rc=%d)", int(rc))
	}
	return nil
}

// CopyLastSceneLuma copies one eye's last rendered luma plane (video-range
// BT.709, tightly packed) and returns it with its width and height. It is meant
// for quality metrics; do not call it concurrently with SubmitScenePair.
func (s *Session) CopyLastSceneLuma(eye int) ([]byte, int, int, error) {
	if eye < 0 || eye > 1 {
		return nil, 0, 0, fmt.Errorf("encoder: eye must be 0 or 1, got %d", eye)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.scene == nil {
		return nil, 0, 0, errors.New("encoder: no .cxrscene loaded")
	}
	buf := make([]byte, s.encW*s.encH)
	var w, h C.int
	rc := C.cloudxr_scene_copy_last_luma(s.scene, C.int(eye),
		(*C.uint8_t)(unsafe.Pointer(&buf[0])), C.size_t(len(buf)), &w, &h)
	if rc != 0 {
		return nil, 0, 0, fmt.Errorf("encoder: copy scene luma failed (rc=%d)", int(rc))
	}
	return buf, int(w), int(h), nil
}

// SubmitScenePair renders the loaded .cxrscene PBR world (2560x2560 4x MSAA HDR
// + 2048px PCF shadow map + 16x Aniso PBR + foveated ACES/CAS NV12 resolve) and
// submits it through both VideoToolbox sessions.
func (s *Session) SubmitScenePair(pairID uint64, ptsMicros int64, scene DemoSceneParams,
	leftC2W, leftProj, rightC2W, rightProj [16]float32) error {
	return s.renderScenePair(true, pairID, ptsMicros, scene, leftC2W, leftProj, rightC2W, rightProj)
}

// renderScenePair is SubmitScenePair with encoding optional. Without it, pairs
// render back to back, so GPU times are not skewed by the clock dropping while
// the GPU waits for the encoder.
func (s *Session) renderScenePair(encode bool, pairID uint64, ptsMicros int64, scene DemoSceneParams,
	leftC2W, leftProj, rightC2W, rightProj [16]float32) error {
	s.mu.Lock()
	for s.sceneSwap && !s.closed {
		s.idle.Wait()
	}
	if s.closed || s.handle == nil {
		s.mu.Unlock()
		return errors.New("encoder: session closed")
	}
	h := s.handle
	sc := s.scene
	if sc == nil {
		s.mu.Unlock()
		return errors.New("encoder: no .cxrscene loaded")
	}
	s.calls++
	s.sceneCalls++
	s.mu.Unlock()
	defer s.endSceneCall()
	if !encode {
		h = nil
	}
	var cscene C.cloudxr_demo_scene_params_t
	packDemoSceneParams(&cscene, scene)
	rc := C.cloudxr_scene_render_submit(
		sc, h,
		C.uint64_t(pairID), C.int64_t(ptsMicros), &cscene,
		(*C.float)(unsafe.Pointer(&leftC2W[0])),
		(*C.float)(unsafe.Pointer(&leftProj[0])),
		(*C.float)(unsafe.Pointer(&rightC2W[0])),
		(*C.float)(unsafe.Pointer(&rightProj[0])),
	)
	if rc == 1 {
		return ErrBusy
	}
	if rc != 0 {
		return fmt.Errorf("encoder: scene render submit failed (rc=%d)", int(rc))
	}
	return nil
}

// SubmitSyntheticPair renders an animated stereo BT.709 NV12 test pattern and
// submits it through both VideoToolbox sessions.
func (s *Session) SubmitSyntheticPair(pairID uint64, ptsMicros int64) error {
	h := s.beginCall()
	if h == nil {
		return errors.New("encoder: session closed")
	}
	defer s.endCall()
	rc := C.cloudxr_submit_synthetic_nv12_pair(h, C.uint64_t(pairID), C.int64_t(ptsMicros))
	if rc == 1 {
		return ErrBusy
	}
	if rc != 0 {
		return fmt.Errorf("encoder: submit failed (rc=%d)", int(rc))
	}
	return nil
}

// SetBitrateDRL dynamically updates per-eye AverageBitRate and DataRateLimits.
func (s *Session) SetBitrateDRL(eye, bps, drlBytes int, drlSec float64) error {
	h := s.beginCall()
	if h == nil {
		return errors.New("encoder: session closed")
	}
	defer s.endCall()
	if rc := C.q72e_live_set_bitrate_drl(h, C.int(eye), C.int(bps), C.int(drlBytes), C.double(drlSec)); rc != 0 {
		return fmt.Errorf("encoder: live bitrate update failed (rc=%d)", int(rc))
	}
	return nil
}

// SetMaxQP dynamically updates per-eye MaxAllowedFrameQP.
func (s *Session) SetMaxQP(eye, maxQP int) error {
	h := s.beginCall()
	if h == nil {
		return errors.New("encoder: session closed")
	}
	defer s.endCall()
	if rc := C.q72e_live_set_max_qp(h, C.int(eye), C.int(maxQP)); rc != 0 {
		return fmt.Errorf("encoder: live max QP update failed (rc=%d)", int(rc))
	}
	return nil
}

// RequestKeyframe bumps the codec epoch and forces an IDR pair on the next submit.
func (s *Session) RequestKeyframe() {
	if h := s.beginCall(); h != nil {
		defer s.endCall()
		C.q72e_request_keyframe(h)
	}
}

// AckLTRToken acknowledges a previously reported LTR token for one eye.
// Returns true when the token was accepted by the active LTR-enabled session.
func (s *Session) AckLTRToken(eye int, token int64) bool {
	h := s.beginCall()
	if h == nil {
		return false
	}
	defer s.endCall()
	return C.q72e_ack_ltr_token(h, C.int(eye), C.int64_t(token)) == 0
}

// RequestLTRRecovery requests a ForceLTRRefresh on the next admitted frame for
// eye. Returns true when an LTR refresh was scheduled; false means the caller
// should fall back to RequestKeyframe().
func (s *Session) RequestLTRRecovery(eye int) bool {
	h := s.beginCall()
	if h == nil {
		return false
	}
	defer s.endCall()
	return C.q72e_request_ltr_recovery(h, C.int(eye)) != 0
}

// Stats returns a thread-safe snapshot of encoder telemetry.
func (s *Session) Stats() Stats {
	h := s.beginCall()
	if h == nil {
		return Stats{}
	}
	defer s.endCall()
	var cs C.q72e_stats_t
	C.q72e_stats(h, &cs)
	return Stats{
		AdmittedPairs: uint64(cs.admitted_pairs),
		DroppedPairs:  uint64(cs.dropped_pairs),
		AdmittedEye:   [2]uint64{uint64(cs.admitted_eye[0]), uint64(cs.admitted_eye[1])},
		CompletedEye:  [2]uint64{uint64(cs.completed_eye[0]), uint64(cs.completed_eye[1])},
		KeyEye:        [2]uint64{uint64(cs.key_eye[0]), uint64(cs.key_eye[1])},
		DroppedEye:    [2]uint64{uint64(cs.dropped_eye[0]), uint64(cs.dropped_eye[1])},
		BytesEye:      [2]uint64{uint64(cs.bytes_eye[0]), uint64(cs.bytes_eye[1])},
		Epoch:         uint32(cs.epoch),
		Bad:           cs.bad != 0,
		Error:         C.GoString(&cs.error[0]),
	}
}

// Close destroys both VideoToolbox sessions and releases temporary shader files.
// It refuses new calls, waits for the ones in flight, then frees the native
// objects. Frame handlers may still run, and call other Session methods, until
// Close returns; they must not call Close themselves. A repeated Close returns
// nil at once.
func (s *Session) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	s.idle.Broadcast()
	for s.calls > 0 {
		s.idle.Wait()
	}
	h := s.handle
	s.handle = nil
	d := s.demo
	s.demo = nil
	sc := s.scene
	s.scene = nil
	cb := s.cbHandle
	tmp := s.shaderTmpDir
	s.mu.Unlock()

	if h != nil {
		C.cloudxr_encoder_destroy_cgo(h)
	}
	if sc != nil {
		C.cloudxr_scene_destroy(sc)
	}
	if d != nil {
		C.cloudxr_demo_destroy(d)
	}
	if cb != 0 {
		cb.Delete()
	}
	if tmp != "" {
		_ = os.RemoveAll(tmp)
	}
	return nil
}

func cStringFromBuf(b []byte) string {
	for i, c := range b {
		if c == 0 {
			return string(b[:i])
		}
	}
	return string(b)
}
