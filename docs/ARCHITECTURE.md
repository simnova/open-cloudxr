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
- **Key silicon finding:** Foveated encoding requires a **supersampled Mac source** (e.g., `2304×2304 → 1792×1792`) to gain optical sharpness (`+1.43 dB` / `+0.093` SSIM / `+15.6%` edge retention at `k = 0.35`); warping `1792 → 1792` without supersampling causes double-bilinear blur. Browser scenes are drawn at `2176×2176` and encoded at `1792×1792`, and their warp sharpens the centre, where the two sizes match.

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

---

## 6. Bidirectional Audio (`Q72A` / `Q72M`), Touch v3 Input & Haptics (`Q72H`)

All real-time audio, input, and haptic packets ride over the existing HTTP/3 WebTransport datagram channel with zero heap allocations (`0 B/op`, `0 allocs/op`) and strict MTU bounds (`<= 1172 B`):

- **`Q72A` (Mac → Quest Speaker Downlink, 16B header + payload ≤ 1156B):**
  - `0..3` `'Q72A'`, `4..7` `seq u32`, `8..11` `rtpTs u32` (@ 48 kHz), `12` `codec u8` (`0=PCM16`, `1=MULAW`, `2=ADPCM`, `3=OPUS`), `13` `flags u8` (`bit0=stereo`, `bit1=PLC_OK`, `bit2=chimeMix`), `14..15` `samplesPerCh u16` (`240|480|960`).
  - Native scenes stream 10 ms stereo G.711 μ-law (`976 B` @ 100 Hz) from `internal/audio/spatial.go` (6 flickering colonnade torch ITD/ILD voices + denormal-flushed comb reverb + spatialized chimes). `--url` mode streams WebCodecs Opus (with automatic μ-law fallback) tapped from the external page's Web Audio graph.
- **`Q72M` (Quest → Mac Microphone Uplink, 16B header + mono payload ≤ 1156B):**
  - Identical 16B header with `'Q72M'` magic and `bit0=0` (mono assert), `bit1=VAD`. Forwarded into `--url` Chrome's hooked `navigator.mediaDevices.getUserMedia` or into native spatial audio loopback (`--audio-loopback`).
- **`Q72I` Touch v3 Extension (sealed 252B / 536B `Q72X`):**
  - Reuses the 3 alignment bytes after each hand `mode` (`base+1` = `i8` stickX, `base+2` = `i8` stickY, `base+3` = `u8` Touch v3 button bitmask for thumbstick/X-A/Y-B/menu/thumbrest). Legacy zero-filled packets decode identically as centered sticks with no buttons.
- **`Q72H` (Mac → Quest Controller Haptics, 20B):**
  - `0..3` `'Q72H'`, `4` `ver=1`, `5` `hand (0/1)`, `6` `intensity (0..255)`, `7` `flags`, `8..11` `durationMs u32`, `12..15` `seq u32`, `16..19` `0`.
- **Localhost `/api/url-bridge` Binary Pipe (`internal/urlbridge/`):**
  - `0x01` (Go → Chrome, `536 B`): stereo pose matrices + Touch v3 sticks/buttons + 5 articulated hand fingertips.
  - `0x02` (Chrome → Go): hardware WebCodecs HEVC eye AU + optional `hvcC`.
  - `0x03` (Chrome → Go): tapped page speaker audio (Opus/μ-law) → `Q72A`.
  - `0x04` (Go → Chrome): Quest 3 mic audio (`Q72M`) → `getUserMedia` injection.
  - `0x05` (Go → Chrome, `24 B`): per-eye independent IDR (`eyeMask`), operator bitrate override (`flags bit 3`, together with bit 0), 10 Hz AIMD bitrate updates (`flags bit 0`, with one-shot `configureForcesKey` VideoToolbox probe), zero-IDR live DRS scalePct `50..125` (`flags bit 1`, u16le @ offset 12), and Closed-Loop Auto-DRS mode (`flags bit 2`, u8 @ offset 14: `0=off`, `1=on`, `2=paused`).
  - `0x06` (Chrome → Go, `12 B`): page `hapticActuators`/`vibrationActuator` pulses → `Q72H`.
  - `0x07` (Chrome → Go, `12 B`): live DRS telemetry echo (`scalePct`, `autoDRS`, sliding 1 s `hostFPS`, GPU submit p50/p90) back to `/api/status`, `/api/metrics` (Prometheus text), and `/dashboard`.
  - Runtime companion dashboard at `/dashboard` provides scannable ISO/IEC 18004 QR pairing (`?hud=1` toggle), live world hot-switching (`POST /api/switch-url`), live bitrate (`POST /api/bitrate`), manual + Closed-Loop Auto-DRS (`POST /api/render-scale`), Prometheus `/api/metrics`, and 1-click JSON diagnostics export.
  - Native macOS 14.2+ CoreAudio Process Tap (`--system-audio`) captures desktop stereo audio with zero virtual audio drivers and a bounded 2 s TCC timeout guard that fails open cleanly to spatial audio.

---

## 7. Clinical Zero-URL-Leak Auth (Phase 14)

The long-lived session token never rides in a URL, browser history, or the headset. It is
exchanged once for an in-memory browser session, and headsets pair with a short single-use code.

| Step | Endpoint | Credential presented | Result |
|---|---|---|---|
| Desktop unlock | `POST /api/auth/unlock` | Session token (JSON body) | Host-only `HttpOnly`, `SameSite=Strict`, `Secure` cookie `ocx_session` |
| Mint headset code | `POST /api/pair/mint` | `ocx_session` cookie (or session token) | Single-use 8-character Crockford base32 code, 120 s TTL |
| Headset pair | `POST /api/auth/pair` | Pairing code (JSON body) | Same `ocx_session` cookie in Quest Browser |
| API | `/api/*` | `ocx_session` cookie, `X-OpenCloudXR-Token`, or Bearer | Authorized |
| Stream ticket | `POST /api/auth/stream-ticket` | `ocx_session` cookie (or session token) | Single-use random ticket, 30 s TTL |
| Stream | WebTransport `/q72b` | `?ticket=` (browsers), `X-OpenCloudXR-Token`, or Bearer | Authorized once per ticket |
| Handoff | `POST /api/auth/logout` | `ocx_session` cookie | Server-side session deleted, cookie expired |

- **8-hour shift TTL, memory only:** sessions have a fixed 8-hour expiry with no sliding renewal.
  Nothing is persisted; a restart wipes every session and every unused pairing code.
- **Single-use pairing code:** 8 Crockford base32 characters (40 bits, alphabet omits `I`, `L`,
  `O`, `U`), 120 s TTL, consumed on first success. A replay always returns `401`.
- **Stream ticket:** browsers send no cookies on WebTransport, so the viewer fetches a new ticket
  before every connect and reconnect. A ticket works once, only on `/q72b`, and only while the
  session that minted it is live. The viewer names the stream host when it asks, and the server
  refuses any host but its own. On `401` the viewer stops reconnecting and asks for a new code.
- **5-failure 429 limiter:** the pairing endpoint has its own per-IP budget (5 failures / 60 s),
  so a 40-bit code cannot be brute-forced even if a session token leaks.
- **Cookie, not a URL:** the `Secure` flag is set on TLS requests, the cookie is host-only
  (no `Domain`), and page JavaScript cannot read it. `--no-trace` also strips query strings.
- **Operational runbook:** [docs/clinic-runbook.md](clinic-runbook.md).
