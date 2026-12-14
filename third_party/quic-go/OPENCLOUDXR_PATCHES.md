# OpenCloudXR Patches to quic-go v0.66.0

Upstream: `github.com/quic-go/quic-go@v0.66.0` (MIT License, see `LICENSE`).

## Ratchet #77 — One-Frame Stereo Pacer Burst
A single 90 Hz stereo HEVC pair at 18 Mbps/eye is ~50 KB (~42 QUIC packets).
Upstream `quic-go` caps pacing bursts at 10 packets (`minPacingDelay = 1 ms`)
and starts `initialCongestionWindow` at 32 packets, forcing every stereo pair
to stall across 2–4 pacing timer wakes.

Three constants are tuned for single-frame LAN Wi-Fi 6 A-MPDU emission:
1. `internal/congestion/pacer.go`: `maxBurstSizePackets = 48` (was `10`)
2. `internal/congestion/pacer.go`: `minPacingDelay = 0` (was `time.Millisecond`)
3. `internal/congestion/reno_sender.go`: `initialCongestionWindow = 64` (was `32`)

## Ratchet #80 — One-Frame Minimum Congestion Window Floor
4. `internal/congestion/reno_sender.go`: `minCongestionWindowPackets = 48` (was `2`)
   Prevents transient Wi-Fi 6 packet loss from collapsing cwnd below a single
   50 KB (~42 pkt) stereo frame while still allowing backoff above 48 pkts.
