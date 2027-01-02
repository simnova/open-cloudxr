# Contributing to `opencloudxr`

Thank you for your interest in contributing! You do **not** need a VR headset to build, test, or benchmark most changes — any Apple Silicon Mac (`M1` through `M5+`) can compile the single binary, run the full Go + JS test suite, and execute real Metal + VideoToolbox optical benchmarks locally.

---

## Project Map

- [`cmd/opencloudxr/`](cmd/opencloudxr/) — CLI commands (`serve`, `probe`, `encode-check`, `version`).
- [`internal/controller/`](internal/controller/) — Pure Go, zero-CGO control laws (AIMD congestion control, projective overscan, 48-byte feedback/gaze wire codec, 3-tier foveation). Runs fast on any OS.
- [`internal/encoder/`](internal/encoder/) — Pluggable native GPU encoder backend (`encoder_darwin.go` + Objective-C/Metal VideoToolbox implemented in v0.1; designed for future `encoder_windows.go` and `encoder_linux.go` backends).
- [`internal/transport/`](internal/transport/) — HTTP/3 WebTransport server (`webtransport-go`), ephemeral ECDSA P-256 certificate generator, Q72 wire codec, and LAN pairing discovery.
- [`internal/viewer/`](internal/viewer/) — Embedded zero-dependency browser ES modules (`web/`) and Node unit/parity tests (`test/`).
- [`bench/`](bench/) — Standalone real-GPU Metal + `hevc.rtvc` optical benchmark.
- [`examples/`](examples/) — Standalone WebGL2 stereo stress scenes (`scenes-server.mjs`, `custom-scene-template.html`).

---

## Local Verification Checklist

Before opening a pull request, run:

```sh
make build        # Compiles ./bin/opencloudxr (CGO + embedded shaders + embedded viewer)
make test         # go vet + go test -race ./... + zero-alloc checks + 19 Node wire/foveation parity tests
make lint         # gofmt + go vet + Metal shader compile check (+ golangci-lint, deadcode, govulncheck, biome if installed)
make bench-go     # 90 Hz wire/controller zero-allocation benchmarks
```

`make hooks` installs a pre-commit hook that runs the checks your staged files can affect: lint, module tidiness, Linux and Windows builds, and race tests for the changed Go packages and those that depend on them. Tests of the `bench` command run in the hook only when that command changes. The secrets step scans the staged files on your machine with the SonarQube CLI, signed in once per machine (`brew install sonarqube-cli`, then `sonar auth login`). Without it the step prints SKIPPED and the commit goes on. It leaves out secrets in files the CLI recognizes as tests. Bugs and vulnerabilities are checked by SonarQube on the pull request. The Snyk step (`npm install -g snyk`, then `snyk auth`) scans dependencies when `go.mod` or `go.sum` is staged, and the whole repository's code, samples included, when source is. Medium and high findings in the code fail the check, unless a reviewed finding is listed with its reason in `.snyk-code-exceptions.json`. It uploads the code to Snyk, as CI does, and also prints SKIPPED when it cannot run. The coverage step applies SonarQube's rule to the lines the branch adds: once the branch adds 20 lines of code, tests included, 80% of the new lines and branches that need a test must have one. It lists the lines that are not. CI still runs everything.

Optional local hygiene tools (all run automatically in GitHub Actions CI with zero `node_modules`):

```sh
brew install golangci-lint biome
go install golang.org/x/tools/cmd/deadcode@latest
go install golang.org/x/vuln/cmd/govulncheck@latest
```

If you touch `internal/encoder/` or `internal/encoder/shaders/`, also run:

```sh
./bin/opencloudxr probe
./bin/opencloudxr encode-check
make bench
```

---

## Core Invariants

1. **Zero external runtime assets for the binary:** Keep Metal shaders (`internal/encoder/shaders/`) and WebXR viewer files (`internal/viewer/web/`) embedded via `//go:embed` so `./bin/opencloudxr` runs standalone from any directory.
2. **Go ↔ JS Wire Parity:** Any change to the 48-byte feedback packet or 12-byte gaze trailer MUST keep [`internal/controller/feedback.go`](internal/controller/feedback.go) / [`feedback_gaze.go`](internal/controller/feedback_gaze.go) byte-for-byte identical with [`internal/viewer/web/feedback.mjs`](internal/viewer/web/feedback.mjs) / [`feedback_gaze.mjs`](internal/viewer/web/feedback_gaze.mjs) (verified by golden vectors in `make test`).
3. **Analytical Foveation Bijection:** Any change to the Möbius warp in [`internal/encoder/shaders/foveated_bgra_nv12.metal`](internal/encoder/shaders/foveated_bgra_nv12.metal) MUST preserve the exact analytical inverse in [`internal/viewer/web/foveated-unwarp.mjs`](internal/viewer/web/foveated-unwarp.mjs) (`< 1e-12` f64 / `< 1e-5` f32 round-trip error).
4. **No Hardcoded Silicon Tables:** Hardware decisions must come from live `sysctl`/Metal/VideoToolbox probes in `probe_darwin.m`, never chip-name string matching.
5. **Concurrent Dual-Eye VideoToolbox Dispatch:** Never serialize `VTCompressionSessionEncodeFrame` across eyes 0 and 1 on `hevc.rtvc` — each eye owns its own queue and lock-protected admission slot.

---

## Good First Issues

- **Live IOSurface / Metal Scene Producer Bridge:** Add a clean local IPC / Syphon / IOSurface / headless-Chromium capture adapter feeding real stereo scene frames into `encoder.Session`.
- **QR Code Pairing Output:** Print an ASCII QR code alongside the LAN pairing URL in `opencloudxr serve` for one-glance Quest Browser / phone handoff.
- **M2 / M3 / M4 / M5 Hardware Profiles:** Run `./bin/opencloudxr probe --json` and `make bench` on additional Apple Silicon chips and share results in Discussions.
- **WebXR Eye-Tracking Adapter (`Tier 2`):** Wire live WebXR eye-gaze pose input in `internal/viewer/web/q72-viewer.mjs` into `encodeGazeTrailer` for Vision Pro / Quest Pro / eye-tracked headsets.
- **Windows & Linux Encoder Backends (`v0.2+`):** Implement `internal/encoder/encoder_windows.go` (D3D12/DXGI + NVENC/AMF/QSV) or `internal/encoder/encoder_linux.go` (DMA-BUF + Vulkan Video/VA-API/NVENC) against the existing OS-agnostic `encoder.Session` API.
- **macOS Menu-Bar Wrapper (`.app`) & Homebrew Formula:** Package `./bin/opencloudxr` for one-click install.
