# opencloudxr

[![CI](https://github.com/simnova/open-cloudxr/actions/workflows/ci.yml/badge.svg)](https://github.com/simnova/open-cloudxr/actions/workflows/ci.yml)
[![Snyk Security](https://github.com/simnova/open-cloudxr/actions/workflows/snyk.yml/badge.svg)](https://github.com/simnova/open-cloudxr/actions/workflows/snyk.yml)
[![Known Vulnerabilities](https://snyk.io/test/github/simnova/open-cloudxr/badge.svg)](https://app.snyk.io/org/simnova-6wCzKNVfj9q7qGJxaoqubs/project/b0f2e857-7b21-4702-9061-771b3d6ed5d5)
[![SonarQube Cloud](https://github.com/simnova/open-cloudxr/actions/workflows/sonar.yml/badge.svg)](https://github.com/simnova/open-cloudxr/actions/workflows/sonar.yml)
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=simnova_open-cloudxr&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=simnova_open-cloudxr)
[![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=simnova_open-cloudxr&metric=security_rating)](https://sonarcloud.io/summary/new_code?id=simnova_open-cloudxr)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Open-source, single-executable, self-optimizing GPU → WebXR stereo streaming engine — starting on Apple Silicon macOS, designed for future Windows and Linux GPU backends.**

Stream stereo 3D experiences from your desktop GPU directly to standalone VR headsets (Meta Quest 3 / 3S / Pro, Pico, Vision Pro, or any WebXR + WebCodecs browser) at **83–89 Hz (`1792 × 1792` per eye, `4× MSAA`)** — nearly **2× the frame rate and pixel throughput** of standalone Quest 3 (`~48 Hz`), with **zero sideloaded APKs** and **one self-contained native binary**.

**[Run the clinical demo on Quest 3](#try-the-clinical-exam-on-quest-3)** · [Watch a bedside exchange](examples/clinical-exam-demo/docs/bedside-rounds.mp4)

> **Platform Support & Roadmap:**
> - **macOS (Apple Silicon `M1`–`M5+`):** Supported today (`v0.1`) via Metal + dual-engine VideoToolbox `hevc.rtvc` (`internal/encoder/encoder_darwin.go`).
> - **Windows & Linux (`v0.2`):** The `!darwin` FFmpeg HEVC backend (`internal/encoder/encoder_other.go`: NVENC → VA-API → QSV → software libx265 → pure-Go fallback) covers Linux/Windows but is experimental: NVENC, VA-API and QSV have not been verified on hardware. `make clinic-gate` cross-compiles/verifies `linux/amd64` + `windows/amd64` builds. The 90 Hz controller (`internal/controller`), HTTP/3 WebTransport server (`internal/transport`), and embedded WebXR/WebCodecs viewer (`internal/viewer`) are already 100% OS-agnostic.

> **Documentation:** [developers.simnova.com/open-cloudxr](https://developers.simnova.com/open-cloudxr) (or run `make docs` locally to browse [`docs/site/`](docs/site/index.html), complete with interactive SVG pipeline diagrams, a live Möbius foveation visualizer, 3-path Quickstart, and a [CloudXR.js Inspiration & Clean-Room Differences](docs/site/cloudxr-js.html) guide).

> **Inspiration & Clean-Room Independence:** `opencloudxr` was inspired by [NVIDIA CloudXR.js](https://developer.nvidia.com/cloudxr-sdk)'s vision of streaming GPU-rendered stereo XR directly into standard WebXR browsers. It is an independent, MIT-licensed clean-room implementation engineered specifically for Apple Silicon (`Metal` + dual-engine `VideoToolbox hevc.rtvc` + direct-IP `HTTP/3 WebTransport` + `WebCodecs`) with zero NVIDIA SDKs, binaries, or copied code.

---

## Quickstart (30 Seconds, No Headset Required)

### Option A: Download Prebuilt Binary (Fastest — Zero Prerequisites)

No Go, Xcode, Node, or Docker required — just macOS 14+ on Apple Silicon (`M1`–`M5+`). Grab the latest alpha from [GitHub Releases](https://github.com/simnova/open-cloudxr/releases/tag/v0.1.0-alpha.2):

```sh
curl -LO https://github.com/simnova/open-cloudxr/releases/download/v0.1.0-alpha.2/opencloudxr_0.1.0-alpha.2_darwin_arm64.tar.gz
tar -xzf opencloudxr_0.1.0-alpha.2_darwin_arm64.tar.gz

# Unsigned alpha binary: clear macOS Gatekeeper quarantine once
xattr -d com.apple.quarantine ./opencloudxr

# Optional: install globally onto your PATH
sudo mv ./opencloudxr /usr/local/bin/opencloudxr
```

*(Optional checksum verification: download `SHA256SUMS.txt` from the release and run `shasum -a 256 -c SHA256SUMS.txt`.)*

The alpha.2 download, from 5 December 2026, has the test pattern, `probe`, `encode-check` and `version`:

```sh
opencloudxr probe
opencloudxr encode-check
opencloudxr serve --test-pattern
```

**Everything below needs a [build from source](#option-b-build-from-source-contributors)**, where the program is `./bin/opencloudxr`:

```sh
opencloudxr doctor
opencloudxr bench --markdown
opencloudxr serve --test-pattern --audio

# Optional (macOS 14.2+): stream live Mac desktop stereo audio via CoreAudio Process Tap:
opencloudxr serve --test-pattern --system-audio

# Or stream ANY external WebXR URL rendered on your Mac GPU to Quest 3:
opencloudxr serve --url https://superspl.at/scene/86dd66c1 --raster 1792 --bitrate 24
```

Production TLS, auth, privacy, and host mic capture (all optional):

```sh
# Recommended 1-command clinic setup: CA + leaf cert + 0600 session/metrics tokens
# (pure Go, no openssl; copy only ca.crt to the headset, never ca.key/tokens).
opencloudxr init-clinic --dir ./clinic-config --dns clinic-vr.local
opencloudxr doctor --cert ./clinic-config/server.crt --key ./clinic-config/server.key \
  --token-file ./clinic-config/session.token
OPENCLOUDXR_METRICS_TOKEN="$(cat ./clinic-config/metrics.token)" \
  opencloudxr serve --cert ./clinic-config/server.crt --key ./clinic-config/server.key \
  --token-file ./clinic-config/session.token --no-trace

# Manual alternative: keep the secret in a private file, never in argv or a URL.
umask 077
openssl rand -hex 24 > ./opencloudxr.token
chmod 600 ./opencloudxr.token

# Pre-flight: cert/key match, expiry (warns inside 7 days), SANs vs. LAN IPs,
# token-file permissions, and missing-auth risk.
opencloudxr doctor --cert ./cert.pem --key ./key.pem --token-file ./opencloudxr.token

# CA-signed HTTPS viewer + WebTransport (no SHA-256 pin), constant-time token auth,
# and clinical privacy mode (no flight recorder, no pose logging, redacted logs).
opencloudxr serve --test-pattern --cert ./cert.pem --key ./key.pem \
  --token-file ./opencloudxr.token --no-trace

# Optional: a separate read-only credential that alone authorizes /api/metrics.
opencloudxr serve --test-pattern --token-file ./opencloudxr.token \
  --metrics-token "$(openssl rand -hex 24)"

# Host-side Quest 3 microphone capture: .wav = RIFF/WAVE, anything else = raw PCM16LE.
opencloudxr serve --test-pattern --mic-out ./quest-mic.wav
```

| Flag / environment variable | What it does |
|---|---|
| `--cert` / `--key` | Serve the viewer and WebTransport over **CA-signed HTTPS**; the headset validates your chain from its trust store, so there is **no certificate pinning**. `doctor` reports `[FAIL]` for an invalid, mismatched, or expired leaf and `[WARN]` inside 7 days or when SANs do not cover your LAN IP. |
| `--token-file <path>` (recommended) / `OPENCLOUDXR_TOKEN` / `--token` | Shared secret checked in constant time for `/q72b`, `/api/*`, and `/dashboard`. Clients send **`X-OpenCloudXR-Token`** (or `Authorization: Bearer`), or exchange it once for an **`HttpOnly` `ocx_session` cookie** on `/dashboard` (Phase 14: 8-hour shift TTL, `SameSite=Strict`, `Secure`), while the Quest pairs with a **single-use 8-character code** so the long-lived token never reaches the headset or a URL. A token file must be **`chmod 600`** (group/world access is rejected); precedence is `--token-file` > `--token` > `OPENCLOUDXR_TOKEN`. **`--token` is visible in `ps` and shell history — prefer the file or environment.** |
| `--metrics-token` / `OPENCLOUDXR_METRICS_TOKEN` | Optional **read-only** credential that alone authorizes `/api/metrics`; when set, the session token is deliberately not accepted there, so a monitoring scraper cannot control the stream. |
| `--no-trace` | **Clinical privacy:** disables the 3-minute flight recorder ring, returns **503** on `POST /api/trace/save`, stops pose logging, redacts client IPs, the token, and the `--mic-out` path from logs/banner output, and strips query strings from the active URL. Cannot be combined with `--record-trace`. |
| `--mic-out <path>` | Writes the Quest 3 mic uplink as **48 kHz mono PCM16LE**; a `.wav` path produces **RIFF/WAVE**. Works independently of `--audio`; the clinician mute gate drops samples before the sink, and in a regular recording file packet gaps and mutes are recorded as silence, so the file stays in real time (FIFO/pipe outputs get no silence fill). Recording files are owner-only (**0600**). |
| `--url <https://...>` | Host an external WebXR app on the Mac GPU. **Fail-closed scheme validation:** remote plaintext `http://` is rejected; loopback `http://localhost` / `http://127.0.0.1` is allowed for development. A zero-CDN clinical check app ships at [`examples/clinical-webxr-verify.html`](examples/clinical-webxr-verify.html). |

**Clinician dashboard (`/dashboard`):** Phase 14 zero-URL-leak auth: paste the session token into the unlock shell (POST `/api/auth/unlock` mints an 8-hour host-only `HttpOnly` `SameSite=Strict` `Secure` `ocx_session` cookie), then click **Pair Headset** (POST `/api/pair/mint` issues a single-use 8-character Crockford base32 code, 120 s TTL) and enter it on Quest Browser (POST `/api/auth/pair`). The Quest never sees the long-lived token, and the same cookie authenticates `/api/*` and mints the single-use 30 s ticket that opens WebTransport `/q72b` (browsers send no cookie there). POST `/api/mic` live mute plus a Quest Mic RMS meter, POST `/api/session/kick` 1-click **Disconnect Headset** with a **2 s undo countdown**, live session uptime, and Auth/TLS plus Healthy/Congested Wi-Fi badges round out the shift controls. Under congestion the AIMD floor drops to **4 Mbps/eye** so a congested hospital Wi-Fi link converges instead of failing; `opencloudxr doctor --cert --key --token-file` pre-flights the whole posture. The full shift workflow is in [`docs/clinic-runbook.md`](docs/clinic-runbook.md).

Without `--cert`/`--key`, `opencloudxr` keeps minting a fresh **7-day ECDSA P-256** certificate pinned by SHA-256 (inside Chromium's 14-day WebTransport pin limit) and replaces it 24 hours before expiry, without a restart. Connected headsets stay connected; the viewer reads the new pin from `/api/status` before it connects. With `--cert`/`--key`, Quest Browser validates your CA chain from its trust store instead, and the server checks both files every minute and loads a valid replacement without a restart. If the new pair is missing, mismatched, or expired, it logs a warning and keeps the current certificate. CA mode does not authenticate viewers, so add `--token-file` (or `OPENCLOUDXR_TOKEN`) to stop unauthorized pages on the same network from opening WebTransport sessions.

#### Pre-download `--url` assets (IS-82)

`opencloudxr prefetch --url <url> [--asset-cache-dir DIR]` (optionally `--asset-cache-max-mb`, default **4096 MiB** per origin) pre-downloads the scene/character assets a page requests into a persistent, verified disk cache on the Mac. It loads the page in headless host Chromium and auto-enters VR (disable with `--auto-enter-vr=false`), so the page's own learner-use gate decides what loads, exactly as in a real presenting session. Bodies are stored only after **SHA-256** verification (a mismatch is dropped, never served), later runs **conditionally revalidate** (ETag/Last-Modified) so only changed assets re-download, interrupted `.part` files are cleaned up on open, and least-recently-used entries are evicted past the cap.

Then `opencloudxr serve --url <url> --asset-cache [--asset-cache-dir DIR]` serves those assets from the Mac disk cache: paused asset requests are answered with a redirect to a token-gated loopback (`127.0.0.1`) asset server, so the page's existing three.js loaders run unchanged and stream the verified blob from disk. Tiny JSON manifests are the exception: they are fulfilled inline with their body (capped at 8 MiB stored, larger JSON falls back to the redirect) so the browser keeps the original response URL, which loaders that resolve root-relative asset paths against it rely on. The loopback URL preserves the original asset's path and query (under a token and an encoded origin segment), so loaders that resolve relative URLs against the redirected response URL — e.g. an LOD manifest resolving `tiers/approach.glb` — land on the matching loopback URL, which serves the cached tier or downloads it once through the cache; a sibling that is not cacheable is redirected back to the origin instead. The cache is **off by default**; any cache failure falls back to normal network loading. Learner bundles, `/api/` responses, HTML, and audio are never cached, and native (non-`--url`) serving is unaffected.

Open the dashboard on your Mac or phone (`http://<mac-ip>:8080/dashboard`, or `https://<host>/dashboard` when serving with `--cert`/`--key`) to scan the **QR code** (optionally tick **Include In-VR Telemetry HUD (`?hud=1`)**), or open the printed LAN pairing URL directly in **Meta Quest Browser** — the WebTransport endpoint and either the SHA-256 certificate pin (default) or CA-trusted HTTPS (`--cert`/`--key`) auto-fill automatically (zero ADB, zero sideloaded APK). With a token configured, the QR/link contains no credential: unlock the dashboard once, then pair the headset with the 8-character code.

---

### Option B: Build from Source (Contributors)

Requires macOS 14+ on Apple Silicon, Xcode Command Line Tools (`xcode-select --install`), and Go 1.26+ *(Node.js 22+ optional for JS tests & `examples/`)*.

```sh
git clone https://github.com/simnova/open-cloudxr.git
cd open-cloudxr
make build
./bin/opencloudxr probe && ./bin/opencloudxr encode-check
./bin/opencloudxr serve --test-pattern
```

Produces a single self-contained `arm64` Mach-O binary at `./bin/opencloudxr` with:
- CGO-linked dual-engine Apple Silicon VideoToolbox (`hevc.rtvc`) + Metal encoder
- Embedded Metal compute shaders (`//go:embed`)
- Embedded zero-dependency WebXR + WebCodecs viewer (`//go:embed`)
- Built-in HTTP/3 WebTransport server + ephemeral 7-day ECDSA P-256 cert pinning (or CA-signed `--cert`/`--key` HTTPS) + zero-ADB LAN pairing

---

## Try the clinical exam on Quest 3

The [bedside demo](examples/clinical-exam-demo/README.md) combines stereo rendering on Apple Silicon with local speech recognition, a local language model and two animated OpenClinXR actors. Look at the seated patient to ask about symptoms, then turn to the nurse for vital signs. The demo includes the actors, equipment, strand hair and headset driver. No OpenClinXR checkout is needed. [Watch the 31-second preview](examples/clinical-exam-demo/docs/bedside-rounds.mp4).

On an Apple Silicon Mac with Apple Command Line Tools and Homebrew, connect an awake developer-mode Quest 3 over USB and join the same Wi-Fi network. From the repository root run

```sh
make demo-setup   # install missing tools, build the host and fetch verified model files
make demo-doctor  # check the Mac and headset
make demo         # enter XR in Quest Browser, allow microphone access and speak
```

Stop with Ctrl-C before running `make demo-record` for six automated turns and a stereo recording. The [setup and troubleshooting guide](examples/clinical-exam-demo/README.md) explains hardware presets and how to skip automatic Homebrew installs.

## Why `opencloudxr`?

NVIDIA CloudXR excels on Windows/Linux RTX servers, but Apple Silicon's hardware VideoToolbox stack behaves very differently from NVENC (no public cyclic intra-refresh, no per-CTU QP maps, no AV1 encode, and synchronous per-session blocking in low-latency mode). `opencloudxr` is engineered from empirical Apple Silicon measurements:

- **Dual-Engine Low-Latency HEVC (`hevc.rtvc` + `BaseFrameQP`):** Solves persistent still-hold compression artifacts (`+10 to +15.5 dB` PSNR, `0.998–0.9998` SSIM across 4 scenes) via Apple's `EnableLowLatencyRateControl` encoder + alternating-eye 2-frame `BaseFrameQP` pulses, dispatched concurrently across independent per-eye queues (`|L-R| p50 = 0.08 ms`).
- **48 kHz Bidirectional WebXR Audio (`Q72A` Speaker + `Q72M` Microphone) & macOS System Audio Tap:** Zero-dependency, zero-alloc (`28 ns/op`, `0 B/op`) 48 kHz stereo speaker downlink + mono Quest 3 mic uplink over WebTransport datagrams — featuring a pure-Go 6-torch binaural ITD/ILD spatial audio engine (`50.0 µs` mean / `99.3%` real-time headroom, `99.78%` delivery over 18,550 packets, `0` overruns / `0` trims via proportional PLL + 64-sample raised-cosine anti-bloat trim + sequence PLC), optional macOS 14.2+ CoreAudio Process Tap (`--system-audio`) with zero virtual audio drivers, AND hardened `--url` page speaker tap + `getUserMedia` Quest 3 mic injection.
- **Full Touch v3 Controllers, Hand Tracking & `Q72H` Haptics:** Packs thumbsticks, A/B/X/Y/menu buttons, triggers, grip, and 5 articulated fingertips into the sealed 252B `Q72I` / 536B `Q72X` wire contract, with 20B `Q72H` haptic rumble pulses back to Quest 3 controllers, plus Metal PBR analytical contact AO and 6-DoF interactive grab/lift.
- **Live Companion Dashboard (`/dashboard`), ISO QR Pairing, Zero-Reconnect World Switcher & Closed-Loop Auto-DRS:** Open `http://<mac>:8080/dashboard` for scannable ISO/IEC 18004 QR pairing, live FPS/bitrate/audio/DRS telemetry, Prometheus `/api/metrics` + JSON diagnostics export, live bitrate slider (`/api/bitrate`), zero-IDR live Dynamic Resolution Scaling (`50%–125%` + oscillation-free Closed-Loop Auto-DRS via `/api/render-scale`), and 1-click hot-switching between external WebXR worlds (`/api/switch-url`) without disconnecting Quest 3. Clinician controls add POST `/api/mic` live mute with a Quest Mic RMS meter, POST `/api/session/kick` 1-click **Disconnect Headset** with a **2 s undo countdown**, live session uptime, and Auth/TLS plus Healthy/Congested Wi-Fi badges; the AIMD floor drops to **4 Mbps/eye** on congested hospital Wi-Fi so the link converges instead of failing.
- **Zero-Overhead In-VR Stereo Telemetry HUD (`?hud=1`):** Opt-in `<0.05 ms` WebGL2 premultiplied overlay converged at 2.5 m optical depth showing live FPS, RTT, Mbps, audio buffer, and Möbius foveation `k` directly inside Quest 3.
- **`opencloudxr bench` Hardware Scorecard:** One-command 4-second benchmark measuring real Apple Silicon Metal PBR + dual VideoToolbox `hevc.rtvc` stereo FPS/latency, 48 kHz binaural audio headroom, and Q72 wire codec speed in table, `--json`, or `--markdown` format.
- **Unified 6-DoF `CaptureLaw`, Planar-Parallax Reprojection & Continuous `refSpace.reset` Absorption:** Single canonical motion engine shared by live streaming and `opencloudxr replay` — combines sensor-clock damped 6-DoF translational lead with hard sway/angular reversal brakes (`0.0–0.1 mm` p95 overshoot), roll + yaw/pitch keystone overscan (`1.12–1.80×`), directional `P[8]/P[9]` frustum shift, 90 Hz planar-parallax homography (`-100%` VOR error at `2.2 m`, `-60–83%` across `0.8–1.4 m`), and exact WebXR `XRReferenceSpaceEvent('reset')` transform absorption (`rig * absorb * local`) for zero-jump sitting↔standing transitions.
- **Persistent `Q72S` Per-Eye QUIC Streams & Flight Recorder (`opencloudxr replay`):** Long-lived per-eye WebTransport uni-streams (`inflight == 2`) eliminate per-frame `OpenUniStreamSync` / `MAX_STREAMS` churn over Wi-Fi (`0` dependency breaks across 31,703 live HEVC frames). Built-in 3-minute 90 Hz 6-DoF flight recorder (`--record-trace`, `POST /api/trace/save`, `--replay-trace`, and `opencloudxr replay --recorded-rtt --scene/--demo/--url`) validates real human movement fluidity identically across native Metal and external WebXR worlds.
- **Clinical & Production Security:** `--cert`/`--key` CA-signed HTTPS + WebTransport (no certificate pinning; the headset validates its own trust store), `--token-file`/`OPENCLOUDXR_TOKEN`/`--token` constant-time auth across `/q72b`, `/api/*`, and `/dashboard` via `X-OpenCloudXR-Token`, Bearer, or the Phase 14 `HttpOnly` `SameSite=Strict` `Secure` `ocx_session` cookie (8-hour shift TTL in memory only; the headset pairs with a single-use 120 s 8-character code via `/api/pair/mint` + `/api/auth/pair`, capped at 5 failures → 429, with `POST /api/auth/logout` for handoff), `--metrics-token` read-only `/api/metrics` isolation, an Origin allowlist, a per-IP 429 auth rate limiter, and five security headers (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: frame-ancestors 'none'`, HSTS on CA HTTPS, `Referrer-Policy: no-referrer`). `--no-trace` clinical privacy disables the 3-minute flight recorder, returns **503** on `/api/trace/save`, stops pose logging, redacts client IPs, the token, and the `--mic-out` path from logs/banner output, and strips query strings. Banner secret hygiene never prints file/env tokens, and `--url` is fail-closed (remote plaintext `http://` rejected; loopback allowed for development). `opencloudxr doctor --cert ... --key ... --token-file ...` pre-flights cert/key match, expiry (7-day warning), SAN coverage, token-file permissions, and the missing-auth risk; the clinician shift workflow lives in [`docs/clinic-runbook.md`](docs/clinic-runbook.md).
- **Host Mic Capture & Clinical Audio Controls:** `--mic-out` writes the Quest 3 microphone uplink as 48 kHz mono PCM16LE (or RIFF/WAVE for `.wav`), independent of `--audio`; the dashboard mute gate drops Q72M samples before the sink, and the Quest Mic RMS meter shows live input level. For OpenClinXR STT/voice agents, `GET /api/mic/stream?rate=16000` fans the mic out as authenticated 16 kHz PCM — see `examples/mic-stream-client.mjs` (unauthenticated/metrics-token requests get a bare `401` with a 0-byte body).
- **Bulletproof Viewer Reconnect & One-Tap Resume:** A transport-only auto-reconnect watchdog (2-strike 2.5 s ingress-freeze probe → cheap IDR probe → deterministic 250 ms–5 s backoff, `434 ms` measured recovery) rebinds WebTransport without restarting WebXR, with a close-code-1 session-takeover guard so a newer client wins cleanly. After Quest sleep or the Oculus button, one tap on **Resume VR** re-runs the same synchronous gesture sequence as a first start.
- **Hardened `--url` WebXR Bridge:** Fail-closed target validation (`https://` only for remote hosts; plaintext `http://` is allowed solely on `localhost`/`127.0.0.1` for development). The injected virtual WebXR runtime dispatches `inputsourceschange` and `squeeze`/`squeezestart`/`squeezeend`, uses a singularity-free controller pose basis (`lookMat4`), pre-rolls a ring of `Q72M` mic audio before `getUserMedia` attaches, and filters haptics to real controller actuators. A zero-CDN, dependency-free clinical verification page ships at `examples/clinical-webxr-verify.html`.
- **Adaptive 3-Tier Foveated Encoding (`OPENCLOUDXR-FOV-v1`):** Single-pass fused Metal Möbius warp → `1792 × 1792` NV12 (`1.03–1.14 ms` on M1 Max) paired with zero-extra-pass WebGL2 unwarp inside the Quest reprojection shader:
  - **Tier 0:** Uniform (`k = 0`)
  - **Tier 1 (Quest 3 today):** Adaptive fixed supersampled (`2304 → 1792`, `k = 0.30–0.45`, `+1.43 dB` / `+0.093` SSIM / `+15.6%` foveal edge retention at identical `9.16 ms` encode time)
  - **Tier 2 (Eye-tracked headsets):** Off-center pupil tracking over 12 reserved bytes in the 48-byte feedback datagram (`k = 0.80–1.00`, automatic saccade relaxation to `0.35`).
- **Hardware-Portable M1 → M5+ Probe:** Live `sysctl` + Metal + VideoToolbox topology discovery — no hardcoded chip tables.

---

## Verified Benchmarks (Apple M1 Max → Meta Quest 3)

### 1. Heavy 4.76M-Triangle PBR Shootout: Standalone Quest 3 Native OpenXR vs. OpenCloudXR

Both platforms load the **exact same `.cxrscene` binary** (Khronos **Sponza Atrium** + **3× ABeautifulGame** ornate marble/glass chessboards on sculpted Nero Marquina marble & gold pedestals = **`4,763,119` PBR triangles / `9.37M` stereo triangles/frame**, `104` PBR textures, `4× MSAA`, `2048px` PCF directional sun shadows, and `6` dynamic flickering colonnade torches). OpenCloudXR's Apple M1 Max Metal backend additionally adds **3-step shadow-mapped volumetric sun shafts**, **physical clearcoat GGX**, **warm torch brazier glow**, and **analytical Möbius foveation (`k = 0.40`)**.

| Platform / Config | Scene Complexity | Per-Eye Resolution | MSAA | Measured FPS | Frame Time / Wi-Fi RTT | Speedup vs. Standalone Quest 3 |
|---|---|---:|---|---:|---|---:|
| **Standalone Meta Quest 3** (Native OpenXR 1.1 + GLES 3.2, Adreno 740) | `1.76M` PBR tris (`1×` chess) | `1680×1760` (`2.96 MP`) | 4× | **`25.1 FPS`** | `39.2 ms` p50 / `41.2 ms` p95 | 1.0× (unplayable VR) |
| **Standalone Meta Quest 3** (Native OpenXR 1.1 + GLES 3.2, Adreno 740) | **`4.76M` PBR tris** (`3×` chess) | `1680×1760` (`2.96 MP`) | 4× | **`18.3 FPS`** | `54.4 ms` p50 / `59.1 ms` p95 | 1.0× (slideshow) |
| **OpenCloudXR (`1792×1792` @ `35 Mbps/eye`)** — Live Wi-Fi → Quest 3 | **`4.76M` PBR tris** + volumetrics | **`1792×1792`** (`2508px` foveal eq.) | 4× HDR | **`84.3 FPS`** (`86.8` M1) | **`7.2 ms`** Wi-Fi RTT p95 (`0` expired drops) | **`4.61×` FPS + `98.2%` pair efficiency** |
| **OpenCloudXR (`2048×2048` @ `40 Mbps/eye`)** — Live Wi-Fi → Quest 3 | **`4.76M` PBR tris** + volumetrics | **`2048×2048`** (`2867px` foveal eq.) | 4× HDR | **`81.0 FPS`** (`82.2` M1) | **`12.4 ms`** Wi-Fi RTT p95 (`0` expired drops) | **`4.43×` FPS + `1.42×` native res (`6.3×` shaded pixels/s!)** |

Reproduce the shootout yourself with the included scene baker (`tools/bake_scene.py`), Metal PBR engine (`--scene`), and zero-Gradle Quest 3 OpenXR comparison APK (`bench/quest-openxr-bench/build.sh`):

```sh
# 1. Bake Khronos Sponza + ABeautifulGame into a shared .cxrscene binary
uv run --with numpy --with pillow python3 tools/bake_scene.py --chess-copies 3 --out sponza_chess.cxrscene

# 2. Stream from Apple Silicon Metal + Dual VideoToolbox HEVC -> Quest 3 Browser
./bin/opencloudxr serve --scene sponza_chess.cxrscene --raster 1792 --bitrate 42 --foveation auto

# 3. (Optional) Compile & deploy the identical scene as a native Quest 3 OpenXR APK
./bench/quest-openxr-bench/build.sh && adb install -r bench/quest-openxr-bench/build/openxr-bench.apk
```

#### Optional geometry LOD

LOD is off by default, so the numbers above are for full geometry at native resolution.

- `--lod-error-px 1` simplifies dense opaque meshes while the estimated vertex movement stays within one render pixel. Meshes under 512 triangles, such as flat textured charts, and alpha-tested meshes are never simplified.
- MetalFX spatial upscaling was evaluated on a branch and is not offered: it did not clearly reduce GPU cost on M1 Max, and it degrades small text.

GPU time per stereo pair at full GPU clock on an M1 Max: medians of 3 interleaved runs of `TestSceneStageProfile` in `render` mode, which skips the encoder so the clock does not drop between frames.

| Mode | Triangles/pair | GPU wall ms/pair | vs. native | PSNR vs. native |
|---|---:|---:|---:|---:|
| Native | 9.39M | 3.78 | – | – |
| `--lod-error-px 1` | 5.37M | 3.48 | -8% | 54.7 dB |
| `--lod-error-px 2` | 3.44M | 3.28 | -13% | 50.6 dB |

At a paced 90 Hz these savings do not lower frame latency: with less work, the GPU runs at a lower clock and takes about as long. They leave room for heavier scenes and other GPU work.

MetalFX spatial upscaling at 0.67× scored 32.2 dB. In an earlier comparison at a paced 90 Hz it used 3% fewer GPU cycles than native, against 10-21% for LOD at 1 px.

MetalFX *temporal* upscaling is not offered. Its scaler alone (`bench/metalfx_scaler_bench.m`, 1202→1792) used 7.7 Mcycles/pair (range 6.4–8.1), more than the 5.4 of the entire native frame in the same session.

### 2. Stream Any External WebXR URL on Your Mac GPU (`--url`)

Point `opencloudxr serve --url <https://...>` at **any unmodified public WebXR URL** (Three.js, SparkJS 3D Gaussian Splats, raymarched shaders, Babylon.js, A-Frame). `opencloudxr` launches headless Chromium on your Mac's Metal GPU, injects a zero-dependency **Virtual WebXR 1.0 runtime** (`navigator.xr`) before page scripts execute, hardware-encodes dual `1792×1792` HEVC eyes directly via Apple Silicon VideoToolbox (`WebCodecs`, **zero macOS Screen Recording permissions**), and streams them to Meta Quest 3 with 90 Hz rotational homography reprojection and live 6-DoF controllers:

```sh
# 7.4M 3D Gaussian Splats (91 MB Castle Reichenstein Museum — share URLs auto-rewrite to WebGL VR!)
./bin/opencloudxr serve --url https://superspl.at/scene/86dd66c1 --raster 1792 --bitrate 24

# Real-time 3D raymarched Mandelbulb fractals (crushes mobile GPUs; flies on Apple Silicon)
./bin/opencloudxr serve --url https://fractalvr.org/ --raster 1792 --bitrate 35

# World Labs SparkJS 3D Gaussian Splatting Alpine Valley
./bin/opencloudxr serve --url https://sparkjs.dev/examples/webxr/ --raster 1792 --bitrate 35

# Three.js VR Rollercoaster
./bin/opencloudxr serve --url https://threejs.org/examples/webxr_vr_rollercoaster.html --raster 1792 --bitrate 35
```

| Public External WebXR URL | Workload | Direct Quest 3 Browser (`1280×670` mono, `0.86 MP`) | Mac M1 Max → Quest 3 (`--url`, `1792×1792/eye` = `6.42 MP` stereo) | Mac Advantage |
|---|---|---:|---:|---:|
| **`https://superspl.at/s?id=86dd66c1&webgl=`** | **7,391,071** 3D Gaussian Splats (`91.09 MB` Castle Reichenstein Museum) | Exceeds Quest 3 standalone WebGL budget (~1–2M splat cap / OOM) | **`32.0 FPS`** full stereo (`3584×1792`, `24 Mbps/eye`) + **`90 Hz`** Quest rotational reprojection | Runs 7.4M-splat museum impossible on standalone Quest 3 |
| **`https://fractalvr.org/`** | Live 3D raymarched Mandelbulb fractals (ALU-bound shader) | **`34.09 FPS`** (`p50 33.3 ms`, `p95 44.6 ms`, `29.2 MP/s`) | **`79.0 FPS`** Mac render/HEVC · **`74.82 FPS`** live immersive Quest 3 `appDrawHz` · **`87.66 Hz`** Quest 3 `xrRafHz` (`4200×2200` `1.25×` layer, `20.6 ms` RTT p95, `0` drawErrors) = **`507.4 MP/s`** | **`2.3×` FPS @ `7.5×` pixels (`17.4×` raymarched pixel throughput)** |
| **`https://sparkjs.dev/examples/webxr/`** | World Labs 3D Gaussian Splatting (`valley.spz`) | `89.9 FPS` mono 2D (`0.86 MP`) | **`87.07 FPS`** paired on Quest 3 (`1,727/1,745` = `99.0%`, `11.1 ms` RTT p95, `0` drops) | **`7.5×` stereo pixels @ `87.1 FPS`** |
| **`https://threejs.org/examples/webxr_vr_rollercoaster.html`** | Procedural WebXR Rollercoaster | `90 FPS` mono 2D (`0.86 MP`) | **`86.80 FPS`** paired on Quest 3 (`1,723/1,738` = `99.1%`, `18.0 ms` RTT p95, `0` drops) | **`7.5×` stereo pixels @ `86.8 FPS`** |
| **`https://threejs.org/examples/webxr_vr_sandbox.html`** | Dynamic 6-face HDR cubemap mirror reflection + PBR | `90 FPS` mono 2D (`0.86 MP`) | **`29.2 FPS`** paired on Quest 3 (`580/582` = `99.7%`, `7.1 ms` RTT p95, `0` drops) | Full 6-face dynamic HDR cubemap @ `6.42 MP` stereo |

*(Zero-copy capture: Chromium encodes straight from the side-by-side stereo WebGL2 canvas via `VideoFrame(..., { visibleRect })` with zero CPU readback; the Q72F header sets `TopDown` flag bit 1 so the Quest 3 WebGL2 reprojection shader flips `UV.y` for free.)*

#### Where the time goes

With `serve --url` running and the headset connected by USB, this opens the viewer on
the headset, records for a minute and prints the time every step took from head pose
to drawn picture. It needs no clock sync between the headset and the Mac.

```bash
node tools/latency/latency.mjs            # over Wi-Fi
node tools/latency/latency.mjs --usb      # over the cable, see below
```

#### Weak Wi-Fi: stream over the USB cable

`tools/usblink/usblink.sh` carries the stream over the USB cable that `adb` uses. In
the viewer link, set `wt=https%3A%2F%2F127.0.0.1%3A4433%2Fq72b` and open it as
`http://127.0.0.1:8080/...` after `adb reverse tcp:8080 tcp:8080`.

The clinical exam scene at 2176×2176 per eye, M1 Max and an unworn Quest 3 held
still, 30 December 2026, same build for both rows (before the delay changes below):

| Link | Pictures per second | Pose to draw, median | Gaps over 50 ms |
|---|---|---|---|
| Wi-Fi with 5 Mbps of real throughput | 6 to 8 | 188 to 252 ms | 49 to 57 in 26 to 30 s |
| USB cable | 72 | 64 ms | 0 in 21 s |

#### Small text in browser scenes

For `serve --url` scenes the viewer draws to a larger layer (`layerScale=1.35`) and
sharpens the picture on the headset (`sharpen=0.2`). In a test through the real encoder
and the viewer's shader, text detail at 6 cycles per degree kept 49% of its contrast,
up from 27%. On Quest 3 the clinical scene kept its 72 pictures a second and its delay;
GPU load rose from 49% to 64%. `?sharpen=0&layerScale=1.1` in the viewer link turns both
off. Scenes drawn by the Mac's own renderer are sharpened there and are unchanged.

#### Fewer pixels to encode in browser scenes

The Mac warps a browser scene before encoding it, as it does for its own renderer's
scenes: the centre keeps its detail and the edges give some up, so `--raster 2176`
is encoded at 1792. The viewer undoes the warp. On Quest 3 over USB the clinical
scene's median delay fell by 3 to 4 ms. The very edge gets about 40% fewer
pixels each way; detail measured in the headset's outer sevenths fell by 6% to 15%.
`--foveation off` encodes every pixel.

#### Display rate and delay in browser scenes

`ocxrHostHz=72` in the scene URL makes the page draw 72 pictures a second. It draws as
a head pose arrives, on the pose nearest each deadline, and skips the poses between.
The headset can show a picture only when its display refreshes, so a faster display
shows it sooner: add `displayHz=120` to the viewer link. The clinical scene over USB,
pose to draw, in 15-second runs with the headset lying still:

| Display | Median | 95th percentile |
|---|---|---|
| 90 Hz (default) | 46 ms | 57 ms |
| 120 Hz | 43 ms | 53 ms |

With the headset's GPU at its top clock level, load was 47% at 90 Hz and 61% to 64% at 120 Hz.
Over shared Wi-Fi at 90 Hz the median was 55 ms, down from 67 ms before these changes.

At 120 Hz pictures are spaced less evenly: about 4 gaps over 25 ms a second, against 2.
`displayHz=72` without `ocxrHostHz` shows each picture exactly once, for the evenest
motion, and takes about 56 ms.

### 3. Endurance & WebXR Stereo Cadence (`1792×1792/eye`, `15 Mbps/eye`, Shared 5 GHz Wi-Fi)

*Unattended physical Quest 3 runs on shared 5 GHz Wi-Fi (`proofKind: headset_unworn`, `transportQualification: PENDING_DEDICATED_LINK` — dedicated 6 GHz / wired AP recommended for zero-stall production links).*

| Workload / Scene | Fresh Stereo Hz | XR Display Hz | Pose→Submit p50 / p95 | Gaps >50 ms | Decode Lag p95 | Bitrate / eye |
|---|---:|---:|---|---:|---:|---:|
| Standalone Quest 3 (`Native A`, `1680×1760`) | ~48.2 Hz | ~48.2 Hz | — (local) | 0–1 | — | — |
| Native Metal PBR + 6-Torch Spatial Audio (`100 s`, `8,588` pairs, `10,015` audio pkts) | **85.59 Hz** | 90 Hz | `18.4 ms` eye gap p95 (`0` expired, `0` audio underruns) | 0 | — | 15 Mbps |
| 3-World Live Hot-Switch Tour (`7.4M Splats → FractalVR → SparkJS`, `6,503` pairs) | **86.3–87.9 Hz** (host) | 90 Hz | `15.3 ms` Wi-Fi RTT p95 (`0` drawErrors, `0` reconnects) | 0 | — | 24 Mbps |
| 4-actor clinical scene (`120 s`, `hevc.rtvc`) | **85.25 Hz** | 89.43 Hz | 59.8 / 72.1 ms | 1 | 12.0 ms | 14.96 Mbps |
| `text_ui` — 1px grids + ECG (`32 s`) | **88.81 Hz** | 89.80 Hz | **46.6 / 59.0 ms** | **0** | **8.6 ms** | **2.77 Mbps** |
| `particles` — 8,000 3D points (`32 s`) | **88.00 Hz** | 89.47 Hz | **48.4 / 61.6 ms** | **0** | **10.7 ms** | **14.60 Mbps** |
| `dark_still` — dark gradients (`32 s`) | **85.33 Hz** | 89.84 Hz | 58.5 / 64.4 ms | **0** | **10.7 ms** | **0.20 Mbps** |
| **8-minute endurance soak (`480 s`, `1.62 GB`)** | **83.12 Hz** | 88.97 Hz | 60.3 / 73.4 ms | 12 | 11.4 ms | 13.50 Mbps |

*(Verified 5-minute Quest 3 90 Hz soak: **PASS at 86.66 Hz** with `0` drawErrors, `0` expiredDrops, and `+0.14 MB/min` RSS growth.)*

### 4. Multi-Raster Apple M1 Max Hardware Scorecard (`opencloudxr bench --bitrate 24`)

| Per-Eye Raster (`opencloudxr bench`) | Pixels / Stereo Pair | Pipelined Stereo FPS | Pipeline Latency (p50 / p95) | Spatial Audio (10 ms budget) | Q72 Wire Codecs (`0 B/op`) |
|---|---:|---:|---|---|---|
| **`1680×1760`** (Quest 3 native) | `5.91 MP` | **`89.3 FPS`** | `16.77 / 18.35 ms` | `50.0 µs` mean / `68.8 µs` p99 (`99.3%` headroom) | `Q72F 24 ns` · `Q72A 28 ns` · `Q72I 27 ns` · `Q72H 7 ns` |
| **`1792×1792`** (Balanced default) | `6.42 MP` | **`89.6 FPS`** | `16.66 / 19.17 ms` | `50.0 µs` mean / `68.8 µs` p99 (`99.3%` headroom) | `Q72F 24 ns` · `Q72A 28 ns` · `Q72I 27 ns` · `Q72H 7 ns` |
| **`2048×2048`** (OpenXR parity) | `8.39 MP` | **`85.3 FPS`** | `23.09 / 23.31 ms` | `50.0 µs` mean / `68.8 µs` p99 (`99.3%` headroom) | `Q72F 24 ns` · `Q72A 28 ns` · `Q72I 27 ns` · `Q72H 7 ns` |
| **`2176×2176`** (Supersampled) | `9.47 MP` | **`72.3 FPS`** | `25.85 / 30.50 ms` | `50.0 µs` mean / `68.8 µs` p99 (`99.3%` headroom) | `Q72F 24 ns` · `Q72A 28 ns` · `Q72I 27 ns` · `Q72H 7 ns` |

*(8-minute soak held Minute-1 `86.83` → Minute-8 `84.03 pairs/s`, `-2.80` drift, `0` draw errors, `0` orphan outputs, Quest 3 battery `100%` / `44.0°C`.)*

### 5. Real-Human 6-DoF Motion Comfort & Cross-Scene Replay Scorecard (`opencloudxr replay`, 45,418 Real Quest 3 Poses)

Validated against three real 90 Hz Meta Quest 3 recordings (up to `602 deg/s` yaw, `342 deg/s` pitch, `151 deg/s` roll, `70` sway reversals, sitting↔standing shifts, and `140 ms` Wi-Fi bursts) replayed across **7 scenes** (3 native Metal + 4 external WebXR `--url` engines) and streamed live over Wi-Fi via `--replay-trace`:

| Real Quest 3 Trace / Live Soak | Motion / Scene | Before (Rot-Only) | After (`CaptureLaw` + 6-DoF + `Q72S`) | Result |
|---|---|---:|---:|---|
| `patrick-sway-standing` (`16,200` poses, `185 s`) | `602°/s`, `70` reversals, sit↔stand | `87.21%` border-free (`@55ms`) / `87.69%` (`@RTT`) | **`99.81%`** (`@55ms`) / **`99.84%`** (`@RTT`), `0.0 mm` overshoot | **`[PASS]`** (`-51.9%` 3D lag, `-100%` VOR @ 2.2m) |
| `patrick-v2-issues` (`16,200` poses, `190 s`) | `450°/s`, `48` reversals, `140 ms` Wi-Fi burst | `90.77%` (`@55ms`) / `84.96%` (`@RTT`) | **`99.83%`** (`@55ms`) / **`99.63%`** (`@RTT`), `0.1 mm` overshoot | **`[PASS]`** (`-54.7%` 3D lag, `-100%` VOR @ 2.2m) |
| `patrick-v4-stress` (`13,018` poses, `148 s`) | `551°/s` yaw, `342°/s` pitch, `151°/s` roll | `83.50%` (`@55ms`) / `77.87%` (`@RTT`) | **`99.30%`** (`@55ms`) / **`98.51%`** (`@RTT`), `0.1 mm` overshoot | **`[PASS]`** (`-55.2%` 3D lag, `-100%` VOR @ 2.2m) |
| Cross-Scene GPU + HEVC Replay (`7` scenes, `v4-stress`) | Sponza 3×/1×, Demo, Rollercoaster, Ball Shooter, SparkJS, FractalVR | — | **`89.8–90.1 stereo FPS`** (`10.77–11.08 ms` p50, `17–20 ms` 2-stage) | **`[PASS]`** across all 7 engines |
| **Live Quest 3 Wi-Fi Endurance (`186 s`, `16,200` poses)** | Sponza 3× PBR + 6-Torch Spatial Audio (`3× 60s` GOP) | — | **`15,820` pairs @ `85.44 Hz`** (`18 Mbps/eye` locked, `inflight=2`) | **`0` `droppedDep`, `0` `drawErrors`, `0` audio overruns/trims** |
| **Live Quest 3 3-World Hot-Switch (`45 s`, `v4-stress`)** | Rollercoaster → SparkJS → FractalVR (`/api/switch-url`) | — | **`3,325/3,325` frames** (`18 Mbps/eye` locked, `inflight=2`) | **`0` `droppedDep`, `0` mismatches, `0` `drawErrors`** |

---

## Project Layout

```text
opencloudxr/
├── cmd/opencloudxr/      # Single executable CLI (serve, prefetch, replay, doctor, init-clinic, probe, encode-check, bench, version)
├── internal/
│   ├── audio/            # Zero-alloc 48 kHz binaural ITD/ILD spatial audio + macOS 14.2+ CoreAudio Process Tap
│   ├── controller/       # 90 Hz AIMD, projective trig + keystone overscan, 48B feedback/gaze, 3-tier foveation
│   ├── encoder/          # CGO bridge to Apple Silicon dual-engine VideoToolbox + Metal PBR (Contact AO + 6-DoF grab)
│   ├── transport/        # HTTP/3 WebTransport server, persistent Q72S streams, unified CaptureLaw, flight recorder, /dashboard
│   ├── urlbridge/        # External --url WebXR host Chromium bridge (stdlib WS, CDP, Touch v3/Hands, Audio/Mic, AIMD/DRS 0x05/0x07)
│   └── viewer/           # Embedded WebXR/WebCodecs viewer, 6-DoF planar-parallax warp, AudioWorklet PLL, ISO QR Dashboard + Node tests
├── examples/             # Standalone WebGL2 stereo stress scenes + custom scene template
├── bench/                # No-headset-required real Metal + hevc.rtvc optical foveation benchmark
├── tools/                # Scene baker, per-step latency report, USB-cable link
├── docs/
│   ├── ARCHITECTURE.md   # Deep technical guide: wire formats, VideoToolbox quirks, overscan & foveation math
│   ├── CROSS_PLATFORM_ENCODER.md # Encoder boundary + exact build-tag recipe for Linux/Windows GPU backends
│   ├── clinic-runbook.md # Clinician shift runbook: preflight, dashboard unlock, headset pairing, controls, handoff
│   └── site/             # Zero-dependency interactive docs site (Overview, Quickstart, Architecture, vs. CloudXR.js)
└── CONTRIBUTING.md       # Contributor guide, invariants, and PR checklist
```

---

## Testing & Benchmarks

```sh
make test          # Go vet + race tests (including Q72S WebTransport loopback & CaptureLaw) + Node viewer/wire/reproject/audio/dashboard tests
make clinic-gate   # Offline, Quest-free clinical gate: make test + make build + linux/windows cross-builds + init-clinic/HTTPS auth/pairing/mic-stream smoke + doc hygiene
./bin/opencloudxr bench --markdown            # Real Apple Silicon Metal + VideoToolbox + Audio + Q72 wire hardware scorecard
./bin/opencloudxr replay trace.jsonl.gz --recorded-rtt --demo  # 6-DoF motion comfort + live GPU/HEVC cross-scene replay scorecard
make bench         # Real Apple Silicon Metal + hevc.rtvc 4-arm optical foveation benchmark (no headset needed)
node examples/scenes-server.mjs --port=8090   # Serve standalone stereo WebGL2 stress scenes
```

---

## License

MIT — see [LICENSE](LICENSE).
