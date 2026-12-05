# Architecture — `opencloudxr`

This document details the hardware discoveries, control laws, and wire contracts that power `opencloudxr`.

---

## 1. End-to-End Pipeline

```text
[Any 3584x1792 Stereo WebGL2 / Metal Scene]
        │  IOSurface (BGRA, 0-copy GPU handle)
        ▼
[internal/encoder/shaders/foveated_bgra_nv12.metal]
        │  Single-pass Metal compute: optional Möbius foveated warp + BT.709 video-range NV12
        │  Independent per-eye CVMetalTextureCache + dispatch queues (workq[0], workq[1])
        ▼
[internal/encoder/dualvt_darwin.m (CGO-linked into bin/opencloudxr)]
        │  Dual HW VideoToolbox sessions: com.apple.videotoolbox.videoencoder.hevc.rtvc
        │  - Parallel async submit across both M1/M2/M3/M4/M5 Max/Ultra media engines
        │  - Alternating-eye 2-frame BaseFrameQP still-hold pulses (28 -> 26, 300 KB abort cap)
        ▼
[internal/transport/ (HTTP/3 WebTransport) + internal/controller/]
        │  - Fail-fast stereo join (cancel sibling eye on write deadline)
        │  - 10 Hz AIMD rate control (beta=0.85, +5%/-15%/s slopes, oscillation lock)
        │  - 48-byte little-endian Quest -> Mac feedback datagram (with 12B gaze trailer)
        ▼
[internal/viewer/web/q72-viewer.mjs (//go:embed into bin/opencloudxr)]
        │  - Dual WebCodecs HEVC hardware decoders (latest-frame-wins, exact epoch/pair join)
        │  - Single-pass WebGL2 rotational homography + analytical Möbius foveation unwarp
        ▼
[WebXR SRGB8_ALPHA8 Display @ 90 Hz]
```

---

## 2. Empirical Apple Silicon VideoToolbox Discoveries

1. **`ave.hevc` ignores live `MaxAllowedFrameQP`:** Standard `com.apple.videotoolbox.videoencoder.ave.hevc` returns `noErr(0)` when changing `MaxAllowedFrameQP` mid-session, yet emits bit-for-bit identical bitstreams.
2. **`hevc.rtvc` unlocks per-frame `BaseFrameQP` and `EnableLTR`:** Passing `EnableLowLatencyRateControl = @YES` selects `com.apple.videotoolbox.videoencoder.hevc.rtvc`.
   - **Readback quirk:** `UsingHardwareAcceleratedVideoEncoder` returns `-12900` on `.rtvc` even though it is hardware-accelerated (`~9–11 ms` at `1792×1792`). Production code strictly verifies `EncoderID` ends in `.rtvc` and never contains `vcp` (software).
   - **Synchronous submit quirk:** Unlike `ave.hevc`, `hevc.rtvc`'s `VTCompressionSessionEncodeFrame` blocks ~9.5 ms on the calling thread. Calling eye 0 then eye 1 sequentially halves throughput (`~44 Hz`). `q72e_dualvt_adaptive.m` dispatches eyes 0 and 1 concurrently onto independent per-eye queues (`workq[0]`, `workq[1]`) while holding `e->lock` across enqueue (closing the `q72e_destroy` drain race), restoring full **`85–90 Hz`** with `|L-R| p50 = 0.08 ms`.
3. **Why short 2-frame `BaseFrameQP` dips beat continuous `MaxAllowedFrameQP`:** Continuous `MaxAllowedFrameQP=28` hits the `15 Mbps` rate-control wall and drops frames (`328/360`). Short 2-frame alternating-eye `BaseFrameQP=26` dips permanently refresh the HEVC reference buffer (`+10 to +15.5 dB`, `0.998–0.9998` SSIM, **0 dropped frames**).

---

## 3. Projective Overscan + Yaw-Keystone Law

Modifying capture projection `proj[0] /= oX` scales half-FOV tangent as $\tan(\alpha') = o_X \tan(\alpha)$:
- Required horizontal overscan for head angular rate $\omega$, acceleration $\alpha_{\text{acc}}$, lateral velocity $v_{\text{lat}}$, and measured motion-to-photon latency $\tau$:
  $$\text{need}_X = \text{rad}(|\omega|\tau + \tfrac{1}{2}|\alpha_{\text{acc}}|\tau^2 + 0.5^\circ) + \text{atan2}(|v_{\text{lat}}|\tau, 0.45)$$
  $$o_X = \text{clamp}\!\left(\frac{\tan(\alpha_x + \text{need}_X)}{\tan(\alpha_x)},\; 1.12,\; 1.45\right)$$
- **Wide-FOV vertical keystoning:** Pure yaw rotation dilates vertical corner projection; coupling $o_Y \ge \text{clamp}(1 + 0.55(o_X - 1), 1.12, 1.40)$ eliminates vertical-only border clamps (`vOnly: 33 → 0`) with zero Quest wire changes (`q72-viewer.mjs` consumes per-frame capture projection dynamically).
- **Pole guard:** If $\alpha + \text{need} \ge 1.50\text{ rad}$, saturate directly to cap rather than wrapping $\tan$ negative.

---

## 4. Analytical Möbius Foveated Warp (`internal/encoder/shaders/foveated_bgra_nv12.metal`)

Separable per-axis rational bijection around gaze center $c \in [0.15, 0.85]$ with strength $k \ge 0$:
- **Forward (Quest WebGL2 unwarp, linear $u \mapsto$ encoded $e$):** $g(s) = \frac{(1+k)s}{1 + ks}$
- **Exact inverse (Mac Metal encode, encoded $e \mapsto$ linear $u$):** $g^{-1}(y) = \frac{y}{1 + k - ky}$
- **Key silicon finding:** Foveated encoding requires a **supersampled Mac source** (e.g., `2304×2304 → 1792×1792`) to gain optical sharpness (`+1.43 dB` / `+0.093` SSIM / `+15.6%` edge retention at `k = 0.35`); warping `1792 → 1792` without supersampling causes double-bilinear blur.

---

## 5. 48-Byte Feedback Wire Protocol (Little-Endian, Go ↔ JS Parity)

| Offset | Type | Field | Notes |
|---|---|---|---|
| `0..3` | `u32` | `seq` | Latest presented frame sequence |
| `4..7` | `u32` | `captureEpochPresented` | Stereo epoch presented |
| `8..15` | `4× u16` | `rttMs`, `ageAtDrawMs`, `decodeLagMs`, `poseToSubmitMs` | Fixed-point `×10` ms |
| `16..19` | `2× i16` | `yawRate`, `pitchRate` | Fixed-point `×10` deg/s |
| `20..27` | `2× u32` | `auBytesL`, `auBytesR` | Coded eye AU sizes |
| `28..31` | `u32` | `ltrAckToken` | Future zero-IDR LTR token ack |
| `32..35` | `4× u8` | `lossFlags`, `eyesPresented`, `stillArtifactVote`, `version(=1)` | Bit flags + strict version |
| `36..39` | `2× i16` | `gazeXNormX10000`, `gazeYNormX10000` | Extension: `u,v = 0.5 + val/20000` (0 = center) |
| `40..41` | `u16` | `gazeConfidenceX10000` | `0..10000` (`0` = no eye tracker) |
| `42..43` | `u16` | `foveationKX1000` | `0..1500` ($k \in [0, 1.5]$) |
| `44..45` | `2× u8` | `foveationTier`, `gazeFlags` | Tier `0/1/2`; tracker/valid/saccade bits |
| `46..47` | `u16` | `reserved` | Must be `0` on encode |

Legacy v1 senders that zero-fill bytes `36..47` decode cleanly as `(0.5, 0.5)`, confidence `0`, Tier `0`.
