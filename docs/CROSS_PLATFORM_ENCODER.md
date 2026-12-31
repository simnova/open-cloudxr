# Cross-Platform Encoder Backends (`internal/encoder`)

`internal/encoder` is the **only** OS/GPU-specific layer. The HTTP/3 WebTransport server
(`internal/transport`), the 90 Hz control law (`internal/controller`), and the embedded
WebXR/WebCodecs viewer (`internal/viewer`) are platform-neutral and must not be touched when
adding a backend.

## 1. The Boundary

```text
cmd/opencloudxr ──► internal/encoder (Session) ──► FrameHandler(EncodedFrame) ──► internal/transport
                         │
                         ├─ macOS: Metal render + dual VideoToolbox hevc.rtvc  (encoder_darwin.go)
                         ├─ Linux: Vulkan/VA-API or NVENC                    (encoder_linux.go)
                         └─ Windows: D3D12 + NVENC/AMF/QSV                   (encoder_windows.go)
```

Shared, platform-neutral declarations live in `internal/encoder/encoder.go`:

| Symbol | Role |
|---|---|
| `Config` | Raster, per-eye bitrate, FPS, `LowLatencyRTVC`, `StillQPPulse`, `RealtimeMode`, `FoveatedEncode`. Validated by `Config.Validate()` before hardware is touched. |
| `EncodedFrame` | Native encoder output: `Eye`, `PairID`, `PTSMicros`, `IsKey`, `CodecEpoch`, `HVCC`, `AU`, `TopDown`, `Status`. |
| `FrameHandler` | `func(EncodedFrame)`. Called from native encoder threads; **must be safe for concurrent eye 0/1 invocation**. |
| `ErrBusy` | Sentinel for latest-frame-wins backpressure (a pair was dropped, never queued). |
| `ErrUnsupportedPlatform` | Returned by a stub when no native backend is compiled in. |
| `Stats`, `CapabilityProfile`, `DemoSceneParams`, `HandState` | Telemetry, probe output, and render inputs. |

`Session` is a **concrete per-platform type**, not an interface. Each backend file defines its
own `Session` struct and the same method set. That keeps the hot path monomorphic:

```go
// internal/transport (unchanged)
srv.SendEyeFrame(f)                 // f encoder.EncodedFrame
enc.SubmitDemoPair(pairID, pts, scene, lC2W, lProj, rC2W, rProj)
```

No `type Backend interface`, no reflection, no per-frame allocation at the boundary.

## 2. Hot-Path Surface (signatures are frozen)

Every backend must provide exactly these, matching `encoder_stub.go`:

```go
func Open(cfg Config, onFrame FrameHandler) (*Session, error)

func (s *Session) StartupReport() string
func (s *Session) IsBusy() bool
func (s *Session) SubmitSyntheticPair(pairID uint64, ptsMicros int64) error
func (s *Session) SubmitDemoPair(pairID uint64, ptsMicros int64, scene DemoSceneParams,
    leftC2W, leftProj, rightC2W, rightProj [16]float32) error
func (s *Session) LoadScene(scenePath string) error
func (s *Session) SubmitScenePair(pairID uint64, ptsMicros int64, scene DemoSceneParams,
    leftC2W, leftProj, rightC2W, rightProj [16]float32) error
func (s *Session) SetBitrateDRL(eye, bps, drlBytes int, drlSec float64) error
func (s *Session) SetMaxQP(eye, maxQP int) error
func (s *Session) RequestKeyframe()
func (s *Session) Stats() Stats
func (s *Session) Close() error

func ProbeHardware() (*CapabilityProfile, []byte, error)
```

Raw NV12 is the direct zero-copy entry below `SubmitDemoPair`/`SubmitScenePair`: the C
contract is `q72e_submit_nv12_pair(e, pair_id, pts_us, left_nv12, right_nv12)` in
`internal/encoder/dualvt.h` (420v video-range, BT.709 attachments, per-pair admission).
The Go `SubmitRawNV12` slot is reserved for a backend that accepts caller-owned NV12
planes; if added, it must use the same `pairID`/`ptsMicros`/`ErrBusy` contract and must
**not** change any signature above.

Contract requirements for every backend:

- Both eyes share one `pairID`/`ptsMicros`; admission is per pair, latest-only.
- Return `ErrBusy` when either eye still has an in-flight frame. Never queue stale pairs.
- Emit `HVCC` on key frames and length-prefixed AVCC HEVC `AU` bytes; set `TopDown`
  when encoded row 0 is the top of the image. The Q72S/Q72F wire and viewer expect this
  exact shape. `AU` NAL units have 4-byte big-endian length prefixes, not Annex-B start
  codes. VPS/SPS/PPS go in `HVCC` only, not in the key `AU`: the arrays are marked complete
  and the viewer configures an `hvc1` decoder.
- Call `FrameHandler` from encoder threads with correct `Eye`, `PairID`, `PTSMicros`,
  `IsKey`, `CodecEpoch`, and `Status`.
- `Close()` is idempotent and drains in-flight work before releasing native handles.

`serve` drives the backend through `encoder.Live` (`live.go`). When a submit fails and
`Stats().Bad` is set, `Live` closes the session, opens a new one, and restores the scene and
the current bitrate. Set `Bad` only when the session cannot recover by itself; `ErrBusy` and
single dropped frames must leave it false.

## 3. Build-Tag Recipe

The package compiles to exactly one backend per target. Use **GOOS-suffixed filenames**
(`_darwin`, `_linux`, `_windows`) so both Go and C/C++ sources are filtered by the toolchain.

```text
internal/encoder/
  encoder.go               # no tag: shared types only
  encoder_darwin.go        # //go:build darwin
  encoder_linux.go         # //go:build linux && cgo
  encoder_windows.go       # //go:build windows && cgo
  encoder_stub.go          # //go:build !darwin && !linux && !windows
  encoder_linux_stub.go    # //go:build linux && !cgo
  encoder_windows_stub.go  # //go:build windows && !cgo
  nvenc_linux.c            # GOOS-suffixed C source (compiled only for linux + cgo)
  nvenc_linux.h
  d3d12_windows.cpp        # GOOS-suffixed C++ source (compiled only for windows + cgo)
  d3d12_windows.h
```

Key rules:

1. **Narrow the existing stub.** `encoder_stub.go` is currently `//go:build !darwin`;
   change it to `!darwin && !linux && !windows` (or add per-OS `!cgo` stubs). Otherwise the
   stub and a new backend both define `Session` and the build fails with redeclaration.
2. **Keep cgo directives in the OS-tagged Go file**, never in shared code:
   ```go
   //go:build linux && cgo

   package encoder

   /*
   #cgo linux pkg-config: libavcodec libavutil
   #cgo linux LDFLAGS: -lnvidia-encode -lva
   #include "nvenc_linux.h"
   */
   import "C"
   ```
3. **C/C++/Objective-C files are only compiled when the package uses cgo**, and their
   `_GOOS` suffix filters them. A darwin `.m` file is therefore ignored on Linux/Windows;
   name new native sources `*_linux.c` / `*_windows.cpp`.
4. **Headers are not compiled standalone.** Include them only from the matching
   OS-tagged Go preamble or native source.
5. `internal/encoder/shaders` embeds Metal shaders for the darwin backend. A Linux/Windows
   backend must not import it; add its own shader asset package if needed.
6. `ProbeHardware()` is per-backend: `cmd/opencloudxr` (`probe`, `doctor`, `bench`,
   `encode-check`) already handles `ErrUnsupportedPlatform` and a `WARN` probe row.

## 4. Adding a Linux Backend (NVENC or VA-API)

1. Create `encoder_linux.go` with `//go:build linux && cgo`, the `Session` struct, and the
   full method set from §2.
2. Put the native code in `nvenc_linux.c` / `vaapi_linux.c` (+ headers). Own the
   `CUcontext`/`VADisplay`, surfaces, and encode sessions there.
3. Convert the encoded packet to `EncodedFrame` (`HVCC` on key, AVCC `AU`, `TopDown=false`
   unless you flip rows) and invoke the stored `FrameHandler`.
4. Return `ErrBusy` when both-eye admission cannot proceed; keep the pair semantics.
5. Implement `ProbeHardware()` by enumerating the driver and filling
   `CapabilityProfile` (`HEVC1792.Available`, topology verdict, thermal state).
6. Add `encoder_linux_stub.go` (`linux && !cgo`) returning `ErrUnsupportedPlatform`.
7. Verify: `GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build ./cmd/opencloudxr`
   (stub path) and, with a cross toolchain + SDK, `CGO_ENABLED=1 go build ./...`.
8. `go test ./internal/encoder` and `go vet ./...` on the host; no transport, controller,
   or viewer changes are needed.

## 5. Adding a Windows Backend (D3D12 + NVENC/AMF/QSV)

1. Create `encoder_windows.go` with `//go:build windows && cgo`, the `Session` struct,
   and the §2 method set.
2. Native code in `d3d12_windows.cpp` (+ header): D3D12 device/queues, shared textures,
   and the vendor encode API (NVENC, AMF, or QSV).
3. Keep the same encoded output contract (`HVCC`, AVCC `AU`, `TopDown` as appropriate)
   and call `FrameHandler` from the encoder threads.
4. Implement `ErrBusy` admission and the same `SetBitrateDRL` / `SetMaxQP` /
   `RequestKeyframe` semantics (no-ops are acceptable only if documented in `StartupReport`).
5. Add `encoder_windows_stub.go` (`windows && !cgo`).
6. Verify: `GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build ./cmd/opencloudxr`
   (stub path) and a MinGW/MSVC cgo build for the real backend.

## 6. ffmpeg Encoder Selection (Linux/Windows today)

`Open` tries the encoders that `ffmpeg -encoders` lists, in this order: `hevc_nvenc`,
`hevc_vaapi`, `hevc_qsv`, `libx265`. It uses the first one that works, and the synthetic
test pattern only when none does. Being listed is not enough: ffmpeg builds commonly include
hardware encoders for GPUs the machine does not have.

Before an encoder is accepted, a separate ffmpeg process with the live session's arguments and
raster encodes three NV12 frames (`internal/encoder/ffmpeg_probe.go`). It must exit cleanly and
output an HEVC access unit. Checking only that ffmpeg starts would miss encoders that fail
when the first frame arrives. The live eye processes start after the probe has passed and never
receive probe frames.

- **Time:** a probe is killed after 3 s, then the next encoder is tried. `Open` takes at most
  about 47 s when nearly every step hangs; `ffmpeg_probe.go` gives the breakdown. The last
  listed encoder is always tried, however long the earlier ones took.
- **Reporting:** `StartupReport()` names the encoder in use and gives the reason for each
  rejected one. The synthetic case says `fell back to synthetic test-double`.
  `opencloudxr probe` runs the same check at the default raster and lists rejections (JSON:
  `rejected_encoders`).
- **Limits:** the probe runs one process, so it does not show that the GPU accepts two sessions
  at once. An encoder that dies mid-session is not replaced.
- **Verification:** tests use fake ffmpeg scripts, plus real ffmpeg with `libx265` when it is
  installed. NVENC, VA-API and QSV have not been verified on hardware.

## 7. Invariants

- Never modify an existing `Submit*` signature or `EncodedFrame` field semantics; downstream
  code in `internal/transport` and `internal/viewer` is already written against them.
- Never add OS-specific imports to shared files (`encoder.go`, `cmd/`, `transport`,
  `controller`, `viewer`).
- Keep the boundary allocation-free: no interface boxing, closures, or copies per frame
  beyond the encoded AU/HVCC bytes the wire needs.
- The `FrameHandler` runs on native threads; only the transport's own locks may be taken
  there. Do not call back into `Session` from the callback.
