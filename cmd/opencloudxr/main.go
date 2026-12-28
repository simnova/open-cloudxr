// Command opencloudxr is the single-executable Apple Silicon -> WebXR stereo
// streaming server and hardware diagnostic CLI.
package main

import (
	"fmt"
	"os"
	"runtime"
)

// Build metadata (overridden via -ldflags at release time).
var (
	version = "0.1.0-dev"
	commit  = "local"
)

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(0)
	}

	var err error
	switch os.Args[1] {
	case "serve":
		err = runServe(os.Args[2:])
	case "probe":
		err = runProbe(os.Args[2:])
	case "encode-check":
		err = runEncodeCheck(os.Args[2:])
	case "doctor":
		err = runDoctor(os.Args[2:])
	case "init-clinic":
		err = runInitClinic(os.Args[2:])
	case "prefetch":
		err = runPrefetch(os.Args[2:])
	case "bench":
		err = runBench(os.Args[2:])
	case "replay":
		err = runReplay(os.Args[2:])
	case "version", "-v", "--version":
		fmt.Printf("opencloudxr %s (%s, %s/%s, %s)\n",
			version, commit, runtime.GOOS, runtime.GOARCH, runtime.Version())
		return
	case "help", "-h", "--help":
		printUsage()
		return
	default:
		fmt.Fprintf(os.Stderr, "opencloudxr: unknown command %q\n\n", os.Args[1])
		printUsage()
		os.Exit(2)
	}

	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}

func printUsage() {
	fmt.Print(`opencloudxr — Apple Silicon -> WebXR stereo streaming engine

Usage:
  opencloudxr <command> [flags]

Commands:
  serve         Start the WebTransport (HTTP/3) server + embedded WebXR viewer
  prefetch      Pre-download --url assets into the Mac asset cache (IS-82)
  probe         Probe Apple Silicon Metal, VideoToolbox, and dual-engine topology
  encode-check  Run a live hardware hevc.rtvc dual-eye encode sanity check
  doctor        Preflight checklist: hardware, LAN, ports, Chrome, macOS, ADB
  init-clinic   Provision clinic TLS CA/leaf certs and 0600 tokens (pure Go, no openssl)
  bench         Run an end-to-end Metal, VideoToolbox, Audio & Q72 wire benchmark
  replay        Replay a recorded 90 Hz 6-DoF trace to validate motion comfort & GPU/HEVC quality
  version       Print version and platform metadata

Run "opencloudxr <command> -h" for command-specific flags.
`)
}
