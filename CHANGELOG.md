# Changelog

- Prevent ECG history questions from ordering tests and chart jaw radiation for shared radiation question wording.

All notable changes to `opencloudxr` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

- The demo patient's and nurse's expressions follow the case file and the line being spoken instead of a fixed loop.
- Prevent overlapping headset microphone audio in URL pages and drain burst latency during silence.
- Restrict clinical demo HTTP and WebSocket access to loopback hosts and same-origin browser pages.
- Re-enter VR after a `serve --url` page reloads or navigates to another document.
- Fix dashboard bitrate overrides in `serve --url` being discarded by AIMD filtering for small changes; preserve operator intent on reconnect.
- Connect the host URL bridge through a private loopback listener when the viewer uses a CA certificate, including during certificate renewal.
- URL media playback preserves the page’s Web Audio source ownership and transfers capture to its graph.
- Prevent exam consent mentioning the arm, neck or shoulder from revealing patient jaw pain.
- Keep demo “tell me/us” questions with the gazed-at actor when they mention another role, while honoring later explicit directives.
- The scripted demo patient defers chart vitals questions to the nurse.
- Cancel hand input when tracking loses all poses, preventing unintended clicks and floor-origin aim beams.
- Preserve bedside monitor actor dialogue containing words such as listening, hearing and responding.
- Phase gestures return to idle after two seconds without interrupting thinking or speech.

- The demo nurse accepts ECG orders and says no result is available until there is one.

- The demo recognizes oxygen questions such as "O2 sat" and "sats" the same way in nurse routing, replies and charting.

- The demo patient answers whether the pain spreads and whether they have high blood pressure from the case.

- Fix clinical demo charting of findings and vitals from long dialogue while keeping model history bounded.

- In `serve --url` pages, trigger and grip releases fire select/squeeze before selectend/squeezeend, preserving clicks on targets cleared by end handlers.

- Three.js pages opened with `serve --url` keep rendering when switching to hands; hand joints expose their names and bulk pose APIs.

- Pages opened with `serve --url` can show an inline WebXR preview before entering VR without streaming the preview or interrupting the immersive session.

- `serve --url` pages now use their requested near and far clipping distances, preserving the headset projection field of view.

- URL pages keep controllers and hands level and recover smoothly after aiming vertically.

- Viewer locomotion can be disabled with the Off setting or `?turn=off` for pages that handle thumbsticks themselves. Snap remains the default.

- Serve with both `--url` and `--system-audio` streams only page audio, warns that the system tap is ignored, and reports the active source.

- Live trace replay follows recorded headset timing, including 72 and 120 Hz sessions, and resumes at normal spacing after a stall.

- Dashboard bitrate overrides now reach both native encoder eyes even for changes within 20%.

- `serve --scene` and `serve --test-pattern` recover when the video encoder fails. The encoder is reopened with the current bitrate and scene, and video resumes in the same headset session. Before, the picture froze until the server was restarted. While reopening fails, it is retried at most every 5 seconds.

- The basic exam scene follows the audio playback clock for lips and skips historical replies when joining or reconnecting.

- The scripted demo patient keeps answering history questions after vitals are charted; unknown questions defer instead of repeating the summary or chart numbers.

- A headset paired with an 8-character code can open the video stream. Browsers send no cookie on WebTransport, so the page unlocked but the stream was refused. The viewer now fetches a single-use 30-second ticket (`POST /api/auth/stream-ticket`) before each connection. When the session has ended, it leaves VR and asks for a new pairing code instead of retrying.
- `--scene` pictures no longer show a brightness line across walls and curtains 2.5 m above the floor, or a dot pattern where sunbeams are partly in shadow.
- Asked about medicines and allergies in one question, the demo's patient answers both. The nurse answers ECG and lab questions directly; she used to say she did not have the information, or the reply was rejected and retried. The monitor shows "ECG", not "E C G".
- The demo no longer cuts off quiet final sounds: 100 ms after the last loud moment is kept, so "worse" is not heard as "work".
- `scenarios/bedside-assessment` is the six-question conversation in the website's video.
- The website's comparison slider shows what Quest 3 draws after reprojection next to what it renders itself, from the same viewpoint.
- Small text in `serve --url` scenes is sharper. The viewer draws a larger layer (`layerScale=1.35`) and sharpens it on the headset (`sharpen=0.2`). `?sharpen=0&layerScale=1.1` turns both off.
- `serve --url` scenes are warped before encoding, so `--raster 2176` is encoded at 1792 with the centre's detail kept. `--foveation off` encodes every pixel.
- Pages paced with `ocxrHostHz` draw when a head pose arrives. With the encoding change, the clinical scene's median delay on Quest 3 fell from about 58 to 46 ms over USB and from 67 to 55 ms over Wi-Fi.
- `displayHz=120` works in browser scenes. The Mac used to forward head poses at most every 8.5 ms, which queued them.
- `make demo-record` turns the encoder warp off by itself, so recordings keep an ordinary picture.
- The bedside demo's picture has fewer flaws: no torn-looking hems and sleeves, no cracks in the patient's gown, no black gaps in the window blind, the heart rate no longer covers its label, and the ECG sign no longer covers the visit card.
- The demo's speech works when the checkout has a long path. espeak-ng ignores data paths of 160 bytes or more, so the data is copied to a short temporary path first.
- `tools/latency/latency.mjs` prints the time each step takes from head pose to drawn picture, and closes the headset tab it opened. `tools/usblink/usblink.sh` streams over the USB cable.
- On a weak link the bitrate drops when backlogs keep coming, and late poses no longer add pictures.
- SonarQube now counts macOS-only Go code as tested when the macOS tests cover it. A pull request that changes `*_darwin.go` runs those tests with coverage on a macOS runner.
- `prefetch` and `serve --url` can use the same asset cache at the same time. Changes to the cache now happen under a cross-process file lock and re-read `index.json` first. Before, opening the cache deleted the other process's running downloads, and one cache hit could drop every asset the other process had stored. If the lock is unavailable, assets load from the network.
- The Linux/Windows ffmpeg encoder no longer loses its last frames when a session closes. Output still in the pipe when ffmpeg exited could be dropped or cut short.
- `serve --ltr-recovery` no longer repairs a loss from a frame that a later key frame made unusable. Viewer acknowledgements from before a key frame are now dropped; until a new one arrives, a loss requests a key frame.
- `POST /api/trace/save` accepts only a plain `.jsonl`/`.jsonl.gz` file name inside the snapshot directory (400 otherwise, 409 if it exists) and enforces the viewer Origin check (403), so API callers can no longer choose an arbitrary host path to overwrite; malformed JSON is 400.
- On Linux/Windows, when a listed ffmpeg encoder does not work on the machine, the next one is tried (NVENC → VA-API → QSV → libx265). The synthetic test pattern is used only when none works; before, one failure was enough. Each encoder must first encode three frames in a separate ffmpeg process, so one that fails only when frames arrive is also skipped. The startup report and `opencloudxr probe` list why each encoder was rejected.
- The Linux/Windows encoder (ffmpeg and synthetic) now delivers access units with 4-byte length prefixes, as `EncodedFrame.AU` documents and the viewer's hvcC-configured decoder expects. It used to send Annex-B start codes. VPS/SPS/PPS are now only in the hvcC, not repeated in key access units.
- The Linux/Windows ffmpeg HEVC path now attaches a valid hvcC to every key frame, not only the first. The access-unit splitter used to put a GOP key frame's VPS/SPS/PPS into the preceding delta frame. The hvcC now holds full NAL units and takes its profile, tier, level, chroma format and bit depths from the SPS.
- `serve --url` recovers when the host browser crashes, its page renderer crashes, or its CDP connection drops. The cause is logged and the browser is relaunched with exponential backoff (up to 6 attempts in a row) on the current URL, with render scale, Auto-DRS mode and bitrate restored. Before, the headset silently stopped getting new frames.
- The bridge token no longer appears in the log when the host page prints its WebSocket URL to the console.
- A new headset session starts at the operator bitrate ceiling and stays there when its first feedback arrives. After a congested session, a takeover or quick reconnect used to jump to the ceiling and then fall back to the old session's rate.
- `serve --system-audio` no longer keeps up to 341 ms of extra delay after startup or a host stall. The reader skips to recent audio, with a 2 ms fade, when more than 40 ms is queued (59.7 ms for 1024-frame device buffers, more for larger ones), and a full capture ring now drops the oldest audio instead of the newest.
- `serve` renews its certificate without a restart. The 7-day pinned certificate is replaced 24 hours before expiry, and a changed `--cert`/`--key` pair is loaded within a minute. A missing, mismatched, or expired replacement logs a warning and the current certificate stays in use.
- The Metal scene loader rejects `.cxrscene` files whose header counts need more bytes than the file has, with `rc=-21` and both sizes in the log. A corrupt texture count (2^29 or more) used to kill the process with SIGTRAP.
- The Metal scene loader rejects `.cxrscene` files with no vertices or no indices, and draws with `indexCount` 0, with `rc=-21` instead of aborting in zero-length buffer creation or in `drawIndexedPrimitives`.
- The Metal scene loader rejects `.cxrscene` textures wider or taller than Metal's 16384 limit with `rc=-21` instead of aborting the process in texture creation.
- Metal scene rendering keeps a grabbed prop when the grab lift (up to 0.22 m) moves it into view: frustum culling tests the lifted box instead of the stored, unlifted box.
- `--lod-error-px` for `serve --scene` and `bench --scene`: opt-in geometry LOD for dense meshes,
  bounded by projected pixel error and shared by both eyes. Off by default.
- Opt-in geometry LOD keeps open mesh boundaries, including edges shared by two draws, at their original positions so simplification cannot open a cross-draw gap.
- `bench --scene` reports GPU wall time per pair (the two eyes overlap) and submitted triangles.
- Metal scene sharpening covers the whole picture. It skipped the edge pixels of every 16x16 block, leaving a faint grid of softer lines across fine detail.
- Per-stage GPU timestamps for scene profiling (`TestSceneStageProfile`).
- `TestSceneStageProfile` can render without the encoder, so GPU times are compared at full clock, and `TestSceneLumaAgainstReference` checks a renderer change against saved frames.
- Metal scenes use 16-bit indices for every full-detail draw that spans fewer than 65536 vertices. On `sponza_chess` this takes about 6% off GPU time per stereo pair at full clock, with the same picture.
- `doctor` no longer calls a `.part` file that a running `serve --url`/`prefetch` download still owns a leftover that is safe to delete. Locked (or lock-unprovable) temporary files are reported separately as in use by a running download and excluded from the orphan count; only provably unlocked leftovers warn as orphaned.

## [0.2.0] - 2026-12-14

### 90 Hz Pareto-Frontier Streaming

- 90 Hz Pareto-frontier streaming engine: `4.76M`-triangle PBR scene at `1792^2` with `4x MSAA`,
  Möbius-foveated to `1536^2` NV12 at `fovK=0.40`, encoded by dual `hevc.rtvc` sessions at
  `18 Mbps/eye`, and delivered over WebTransport/QUIC.
- Discomfort/quality scores `D=53.32 / 56.38`, `7/7` Quest 3 certification runs passed.
- 5-minute Quest 3 soak: **PASS at `86.66 Hz`** with `0 drawErrors`, `0 expiredDrops`, and
  `+0.14 MB/min` RSS growth.
- 10-minute live Quest 3 90 Hz soak: **601 s**, **52,561** stereo uploads, **87.20 Hz** average,
  Mac RSS **+0.15 MB/min**, Quest heap **0.00 MB/min**, `0` drawErrors, `0` expiredDrops, and
  `0` audio underruns.

### Clinical Security & Privacy

- `opencloudxr init-clinic` (Track 1): pure-Go 1-command clinic provisioning,
  e.g. `opencloudxr init-clinic --dir ./clinic-config --dns clinic-vr.local`,
  generating a signing CA (`ca.crt` / `ca.key`), a LAN leaf
  (`server.crt` / `server.key` with DNS/IP SANs), and distinct session/metrics
  tokens (`session.token` / `metrics.token`). Keys/tokens are `0600`, certs
  `0644`, the directory `0700`; a second run without `--force` refuses to
  overwrite, and no secret is ever printed.
- `--cert` / `--key` CA-signed HTTPS + WebTransport with no certificate pinning; the headset
  validates the CA chain from its own trust store.
- `--token-file` (recommended, `chmod 0600`) and `OPENCLOUDXR_TOKEN` auth sources, with constant-time
  comparison and `X-OpenCloudXR-Token` / Bearer carriers. `--token` remains supported but warns
  because argv is visible in process listings and shell history.
- `--metrics-token` / `OPENCLOUDXR_METRICS_TOKEN` isolates `/api/metrics` behind a read-only
  credential; the session token is deliberately rejected there when it is set.
- `CheckOrigin` viewer allowlist, per-IP `429` auth failure rate limiter, and five security headers
  (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
  `Content-Security-Policy: frame-ancestors 'none'`, HSTS on CA HTTPS, `Referrer-Policy: no-referrer`).
- `--no-trace` clinical privacy mode redacts client IPs, the token, and the mic-out path from logs
  and the startup banner, disables the flight recorder and pose logging, returns `503` on
  `POST /api/trace/save`, and strips query strings from status output.
- Pairing-banner secret hygiene: tokens loaded from a file or environment are never printed.
- **Phase 14 zero-URL-leak auth:** the long-lived token is exchanged once for a host-only
  `HttpOnly`, `SameSite=Strict`, `Secure` `ocx_session` cookie (fixed 8-hour shift TTL, in memory
  only, no sliding renewal). Headsets pair with a single-use 8-character Crockford base32 code
  (120 s TTL) minted by `POST /api/pair/mint` and consumed by `POST /api/auth/pair`, so the Quest
  never sees the long-lived token. The pairing endpoint has its own 5-failure 429 limiter, the
  same cookie authenticates `/api/*` and the WebTransport `/q72b` upgrade, and
  `POST /api/auth/logout` invalidates it. A server restart wipes all sessions and pairing codes.
  Clinician workflow: [`docs/clinic-runbook.md`](docs/clinic-runbook.md).
- Fail-closed `--url` scheme validation: remote plaintext `http://` is rejected; loopback
  `http://localhost` / `http://127.0.0.1` remains available for development.

### Audio & External WebXR

- `--mic-out` 48 kHz mono PCM16LE host mic sink (`RIFF/WAVE` for `.wav`, raw PCM16LE otherwise),
  independent of speaker/spatial routing.
- Pre-XR `getUserMedia` acquisition inside the user gesture, plus `mulaw`/Opus negotiation for the
  Quest 3 microphone uplink.
- `POST /api/mic` clinician mute and live Quest Mic RMS metering on the dashboard; muted samples are
  dropped before every host consumer.
- `--url` bridge (`webxr_shim.js`): `inputsourceschange`, `squeeze`/`squeezestart`/`squeezeend`,
  singularity-free `lookMat4` controller basis, and a pre-roll ring buffering mic audio before
  `getUserMedia` attaches.
- `examples/clinical-webxr-verify.html`: zero-CDN clinical WebXR verification app.
- `GET /api/mic/stream` (Track 2): session-authenticated (`X-OpenCloudXR-Token` /
  Bearer / `ocx_session` cookie) never-ending `audio/L16` PCM fan-out for
  OpenClinXR STT / voice agents — 48 kHz by default, or 16 kHz with
  `GET /api/mic/stream?rate=16000`. Unauthenticated and metrics-token requests
  get a bare `401` with a 0-byte body, so no byte can be mistaken for audio;
  clinician mute keeps the socket open with silence. Example consumer:
  `examples/mic-stream-client.mjs` (its `--raw` mode pipes s16le to stdout for
  Whisper/ffmpeg).

### Reliability & Clinician Dashboard

- `434 ms` transport-only auto-reconnect watchdog with one-tap **Resume VR** after Quest sleep.
- `4 Mbps/eye` AIMD floor on congested hospital Wi-Fi so the link converges instead of failing;
  dashboard Wi-Fi health badge with hysteresis.
- `POST /api/session/kick` 1-click **Disconnect Headset** with a 2 s undo countdown.
- Live session uptime plus Auth/TLS and Healthy/Congested Wi-Fi health badges.
- Shutdown race fix for clean teardown.
- `opencloudxr doctor --cert --key --token-file` preflight: cert/key match, expiry warning, SAN
  coverage, token-file permissions, and missing-auth risk.
- CI runs `go vet ./...`, `go test -race -count=1 ./...`, and the 91-test Node viewer suite with
  zero Quest hardware required.

### Cross-Platform Encoder (Linux/Windows)

- `!darwin` FFmpeg HEVC encoder backend (Track 3) in
  `internal/encoder/encoder_other.go`, `cross_platform.go`, and
  `ffmpeg_encoder.go`: backend priority is NVIDIA NVENC (`hevc_nvenc`) →
  Linux VA-API (`hevc_vaapi`) → Intel QSV (`hevc_qsv`) → software libx265 →
  pure-Go synthetic Annex-B fallback when ffmpeg/GPU is unavailable. The
  Darwin Metal/VideoToolbox backend is unchanged.

### CI & Release Gate

- Shared `make clinic-gate` gate (Track 4) wired into both
  `.github/workflows/ci.yml` and `.github/workflows/release.yml` (no
  duplicated step lists): Go vet/race tests + Node checks (including
  `examples/mic-stream-client.mjs`), native build, `linux/amd64` +
  `windows/amd64` cross-builds, and the offline `init-clinic` + HTTPS
  auth/pairing/trace/metrics/mic-stream smoke — zero GPU/Quest hardware and
  zero benchmarks. `release.yml` publishes only from a job that
  `needs: clinic-gate`, so a skipped or failed gate cannot publish `v0.2.0`.

### License

- MIT license, Simnova.

- Clinical demo: distinguish blood-pressure medication history and unknown recreational-drug history from readings and medications.
### Security

- Reject foreign and null browser origins on state-changing viewer APIs even when no token is configured. CLI requests without Origin remain supported. Browser API access through arbitrary DNS hostnames now requires a certificate SAN allowlist entry; localhost, discovered LAN IPs and certificate IP SANs remain supported on the server port. WebTransport open-mode origin behavior is unchanged.
