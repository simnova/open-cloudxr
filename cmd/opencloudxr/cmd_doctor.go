package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simnova/open-cloudxr/internal/encoder"
	"github.com/simnova/open-cloudxr/internal/transport"
	"github.com/simnova/open-cloudxr/internal/urlbridge"
)

// Doctor status values rendered as [PASS]/[WARN]/[FAIL].
const (
	doctorPass = "PASS"
	doctorWarn = "WARN"
	doctorFail = "FAIL"
)

// doctorCheck is one checklist row.
type doctorCheck struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Status string `json:"status"` // PASS | WARN | FAIL
	Detail string `json:"detail"`
}

// doctorReport is the machine-readable `doctor --json` payload.
type doctorReport struct {
	Version   string        `json:"version"`
	OS        string        `json:"os"`
	Arch      string        `json:"arch"`
	Overall   string        `json:"overall"`
	ElapsedMs float64       `json:"elapsed_ms"`
	Checks    []doctorCheck `json:"checks"`
}

// doctorOptions tunes the probe without adding flags surface.
type doctorOptions struct {
	HTTPAddr     string
	WTAddr       string
	ChromeBin    string
	ProbeTimeout time.Duration
	ADBTimeout   time.Duration
}

func runDoctor(args []string) error {
	fs := flag.NewFlagSet("doctor", flag.ContinueOnError)
	asJSON := fs.Bool("json", false, "Emit machine-readable JSON report")
	httpAddr := fs.String("http", ":8080", "TCP address to probe for the embedded viewer")
	wtAddr := fs.String("wt", ":4433", "UDP address to probe for WebTransport")
	chromeBin := fs.String("chrome-bin", "", "Explicit Chrome/Chromium binary for --url mode")
	if err := fs.Parse(args); err != nil {
		return err
	}

	rep := collectDoctorReport(doctorOptions{
		HTTPAddr:     *httpAddr,
		WTAddr:       *wtAddr,
		ChromeBin:    *chromeBin,
		ProbeTimeout: 6000 * time.Millisecond,
		ADBTimeout:   800 * time.Millisecond,
	})

	if *asJSON {
		b, err := json.MarshalIndent(rep, "", "  ")
		if err != nil {
			return err
		}
		fmt.Println(string(b))
	} else {
		fmt.Print(formatDoctorHuman(rep))
	}

	if rep.Overall == doctorFail {
		return errors.New("doctor: one or more required checks failed")
	}
	return nil
}

// collectDoctorReport runs all checks concurrently. Every check except the
// VideoToolbox topology arm finishes in <300 ms; the hardware arm is bounded
// by opts.ProbeTimeout (full ProbeHardware needs ~4-5 s: 90-frame solo+dual
// bursts for both llrc and plain arms, see ProbeTopology kFrames=90).
func collectDoctorReport(opts doctorOptions) doctorReport {
	start := time.Now()
	if opts.ProbeTimeout <= 0 {
		opts.ProbeTimeout = 6000 * time.Millisecond
	}
	if opts.ADBTimeout <= 0 {
		opts.ADBTimeout = 800 * time.Millisecond
	}

	checks := make([]doctorCheck, 7)
	var wg sync.WaitGroup
	wg.Add(7)
	go func() { defer wg.Done(); checks[0] = checkHardware(opts.ProbeTimeout) }()
	go func() { defer wg.Done(); checks[1] = checkLAN() }()
	go func() { defer wg.Done(); checks[2] = checkPortBind("tcp", opts.HTTPAddr) }()
	go func() { defer wg.Done(); checks[3] = checkPortBind("udp", opts.WTAddr) }()
	go func() { defer wg.Done(); checks[4] = checkChrome(opts.ChromeBin) }()
	go func() { defer wg.Done(); checks[5] = checkMacOSVersion() }()
	go func() { defer wg.Done(); checks[6] = checkADB(opts.ADBTimeout) }()
	wg.Wait()

	return doctorReport{
		Version:   version,
		OS:        runtime.GOOS + "/" + runtime.GOARCH,
		Arch:      runtime.GOARCH,
		Overall:   doctorOverall(checks),
		ElapsedMs: float64(time.Since(start).Microseconds()) / 1000.0,
		Checks:    checks,
	}
}

// checkHardware probes Metal + dual hevc.rtvc + thermal via encoder.ProbeHardware.
func checkHardware(timeout time.Duration) doctorCheck {
	if runtime.GOOS != "darwin" {
		return doctorCheck{ID: "hardware", Name: "Hardware encoder",
			Status: doctorWarn, Detail: fmt.Sprintf("%s/%s: native Metal + VideoToolbox requires macOS Apple Silicon (--url mode still works)", runtime.GOOS, runtime.GOARCH)}
	}
	type res struct {
		prof *encoder.CapabilityProfile
		err  error
	}
	ch := make(chan res, 1)
	go func() {
		prof, _, err := encoder.ProbeHardware()
		ch <- res{prof: prof, err: err}
	}()
	select {
	case r := <-ch:
		if r.err != nil || r.prof == nil {
			return doctorCheck{ID: "hardware", Name: "Hardware encoder",
				Status: doctorFail, Detail: fmt.Sprintf("ProbeHardware failed: %v", r.err)}
		}
		p := r.prof
		if !p.HEVC1792.Available {
			return doctorCheck{ID: "hardware", Name: "Hardware encoder",
				Status: doctorFail, Detail: fmt.Sprintf("hevc 1792x1792 unavailable (createStatus=%d, topology=%s)", p.HEVC1792.CreateStatus, p.Topology.Verdict)}
		}
		dual := p.Topology.LLRC.Verdict != "" && p.Topology.LLRC.Verdict != "solo-fallback"
		detail := fmt.Sprintf("%s, hevc.rtvc dual-eye %s (solo p50 %.2f ms, dual %.2f/%.2f ms), thermal %s",
			p.Device.BrandString, p.Topology.Verdict,
			p.Topology.LLRC.SoloP50Ms, p.Topology.LLRC.DualS1P50Ms, p.Topology.LLRC.DualS2P50Ms,
			p.Thermal.StateName)
		if p.Thermal.State >= 2 {
			return doctorCheck{ID: "hardware", Name: "Hardware encoder", Status: doctorWarn, Detail: detail + " (thermally throttled)"}
		}
		if !dual {
			return doctorCheck{ID: "hardware", Name: "Hardware encoder", Status: doctorWarn, Detail: detail + " (no dual-engine speedup)"}
		}
		return doctorCheck{ID: "hardware", Name: "Hardware encoder", Status: doctorPass, Detail: detail}
	case <-time.After(timeout):
		return doctorCheck{ID: "hardware", Name: "Hardware encoder",
			Status: doctorWarn, Detail: fmt.Sprintf("probe timed out after %s (thermals or background GPU load?)", timeout)}
	}
}

// checkLAN lists active non-loopback IPv4 interfaces.
func checkLAN() doctorCheck {
	eps := transport.DiscoverLANEndpoints()
	if len(eps) == 0 {
		return doctorCheck{ID: "lan", Name: "LAN discovery",
			Status: doctorWarn, Detail: "no non-loopback IPv4 interface found (Quest 3 pairing needs Wi-Fi)"}
	}
	ips := make([]string, 0, len(eps))
	for _, ep := range eps {
		ips = append(ips, ep.IP.String()+" ("+ep.Interface+")")
	}
	return doctorCheck{ID: "lan", Name: "LAN discovery",
		Status: doctorPass, Detail: "reachable via " + strings.Join(ips, ", ")}
}

// checkPortBind verifies TCP/UDP bindability with an ephemeral listen+close
// probe that never steals the port (racy only if a rival binds in between).
func checkPortBind(network, addr string) doctorCheck {
	id := "port-tcp"
	name := "TCP " + addr
	if network == "udp" {
		id = "port-udp"
		name = "UDP " + addr
	}
	if err := probeBindable(network, addr); err != nil {
		return doctorCheck{ID: id, Name: name, Status: doctorFail,
			Detail: fmt.Sprintf("cannot bind %s %s: %v (already serving?)", network, addr, err)}
	}
	return doctorCheck{ID: id, Name: name, Status: doctorPass,
		Detail: fmt.Sprintf("%s %s free", network, addr)}
}

// probeBindable listens on addr then closes immediately.
func probeBindable(network, addr string) error {
	switch network {
	case "tcp":
		ln, err := net.Listen("tcp", addr)
		if err != nil {
			return err
		}
		return ln.Close()
	case "udp":
		uaddr, err := net.ResolveUDPAddr("udp", addr)
		if err != nil {
			return err
		}
		c, err := net.ListenUDP("udp", uaddr)
		if err != nil {
			return err
		}
		return c.Close()
	default:
		return fmt.Errorf("unsupported network %q", network)
	}
}

// checkChrome resolves the --url mode browser binary.
func checkChrome(explicit string) doctorCheck {
	bin, err := urlbridge.FindChromeBin(explicit)
	if err != nil {
		if explicit != "" {
			return doctorCheck{ID: "chrome", Name: "Chrome/Chromium",
				Status: doctorFail, Detail: err.Error()}
		}
		return doctorCheck{ID: "chrome", Name: "Chrome/Chromium",
			Status: doctorWarn, Detail: "no Chrome/Chromium found (--url mode needs --chrome-bin)"}
	}
	return doctorCheck{ID: "chrome", Name: "Chrome/Chromium",
		Status: doctorPass, Detail: "found " + bin}
}

// checkMacOSVersion gates CoreAudio Process Tap system-audio on macOS >= 14.2.
func checkMacOSVersion() doctorCheck {
	if runtime.GOOS != "darwin" {
		return doctorCheck{ID: "macos", Name: "macOS version",
			Status: doctorWarn, Detail: fmt.Sprintf("%s: --system-audio Process Tap requires macOS 14.2+", runtime.GOOS)}
	}
	out, err := macOSProductVersion(1500 * time.Millisecond)
	if err != nil {
		return doctorCheck{ID: "macos", Name: "macOS version",
			Status: doctorWarn, Detail: "sw_vers unavailable: " + err.Error()}
	}
	maj, min, patch, err := parseMacOSVersion(out)
	if err != nil {
		return doctorCheck{ID: "macos", Name: "macOS version",
			Status: doctorWarn, Detail: "unparseable version " + strconv.Quote(out)}
	}
	ver := fmt.Sprintf("%d.%d.%d", maj, min, patch)
	if maj > 14 || (maj == 14 && min >= 2) {
		return doctorCheck{ID: "macos", Name: "macOS version",
			Status: doctorPass, Detail: "macOS " + ver + " (system-audio Process Tap supported)"}
	}
	return doctorCheck{ID: "macos", Name: "macOS version",
		Status: doctorWarn, Detail: "macOS " + ver + " < 14.2 (--system-audio unavailable, spatial fallback)"}
}

// macOSProductVersion returns `sw_vers -productVersion` (or sysctl fallback).
func macOSProductVersion(timeout time.Duration) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	if out, err := exec.CommandContext(ctx, "sw_vers", "-productVersion").Output(); err == nil {
		if v := strings.TrimSpace(string(out)); v != "" {
			return v, nil
		}
	}
	out, err := exec.CommandContext(ctx, "sysctl", "-n", "kern.osproductversion").Output()
	if err != nil {
		return "", err
	}
	if v := strings.TrimSpace(string(out)); v != "" {
		return v, nil
	}
	return "", errors.New("empty version")
}

// parseMacOSVersion parses "14.2", "14.2.1", "15.1" into (major, minor, patch).
func parseMacOSVersion(s string) (major, minor, patch int, err error) {
	s = strings.TrimSpace(s)
	parts := strings.Split(s, ".")
	if len(parts) < 2 || len(parts) > 3 {
		return 0, 0, 0, fmt.Errorf("invalid macOS version %q", s)
	}
	nums := make([]int, 3)
	for i, p := range parts {
		n, convErr := strconv.Atoi(strings.TrimSpace(p))
		if convErr != nil || n < 0 || n > 99 {
			return 0, 0, 0, fmt.Errorf("invalid macOS version %q", s)
		}
		nums[i] = n
	}
	return nums[0], nums[1], nums[2], nil
}

// checkADB is informational only: it never returns FAIL.
func checkADB(timeout time.Duration) doctorCheck {
	if _, err := exec.LookPath("adb"); err != nil {
		return doctorCheck{ID: "adb", Name: "ADB headset",
			Status: doctorWarn, Detail: "adb not on PATH (optional; Quest Browser pairing needs no ADB)"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "adb", "devices", "-l").Output()
	if err != nil {
		var ee *exec.ExitError
		stderr := ""
		if errors.As(err, &ee) {
			stderr = strings.TrimSpace(string(bytes.TrimSpace(ee.Stderr)))
		}
		return doctorCheck{ID: "adb", Name: "ADB headset",
			Status: doctorWarn, Detail: strings.TrimSpace("adb query failed: " + stderr + " " + err.Error())}
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	n := 0
	for _, ln := range lines[1:] {
		ln = strings.TrimSpace(ln)
		if ln == "" || strings.HasPrefix(ln, "*") || strings.HasPrefix(ln, "List ") {
			continue
		}
		if strings.Contains(ln, "device") && !strings.Contains(ln, "offline") && !strings.Contains(ln, "unauthorized") {
			n++
		}
	}
	if n > 0 {
		return doctorCheck{ID: "adb", Name: "ADB headset",
			Status: doctorPass, Detail: fmt.Sprintf("%d device(s) connected", n)}
	}
	return doctorCheck{ID: "adb", Name: "ADB headset",
		Status: doctorWarn, Detail: "no headset attached (optional; Quest Browser pairing needs no ADB)"}
}

// doctorOverall folds rows: any FAIL -> FAIL, else any WARN -> WARN, else PASS.
func doctorOverall(checks []doctorCheck) string {
	overall := doctorPass
	for _, c := range checks {
		switch c.Status {
		case doctorFail:
			return doctorFail
		case doctorWarn:
			overall = doctorWarn
		}
	}
	return overall
}

func formatDoctorHuman(rep doctorReport) string {
	var b strings.Builder
	fmt.Fprintf(&b, "opencloudxr doctor (%s, %s) [%s]\n", rep.Version, rep.OS, rep.Overall)
	for _, c := range rep.Checks {
		fmt.Fprintf(&b, "  [%s] %-16s %s\n", c.Status, c.Name, c.Detail)
	}
	switch rep.Overall {
	case doctorPass:
		b.WriteString("  All checks passed. Run: opencloudxr serve --test-pattern\n")
	case doctorWarn:
		b.WriteString("  Warnings only. Native serve works; --url/--system-audio may be limited.\n")
	default:
		b.WriteString("  FAIL: fix failing rows above, then re-run doctor.\n")
	}
	fmt.Fprintf(&b, "  (%.0f ms)\n", rep.ElapsedMs)
	return b.String()
}
