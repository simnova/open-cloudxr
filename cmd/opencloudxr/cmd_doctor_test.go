package main

import (
	"encoding/json"
	"net"
	"strings"
	"testing"
	"time"
)

func TestParseMacOSVersion(t *testing.T) {
	for _, tc := range []struct {
		in              string
		maj, min, patch int
		ok              bool
	}{
		{"14.2", 14, 2, 0, true},
		{"14.2.1", 14, 2, 1, true},
		{"15.1", 15, 1, 0, true},
		{"27.0.1", 27, 0, 1, true},
		{"14", 0, 0, 0, false},
		{"", 0, 0, 0, false},
		{"14.2.1.3", 0, 0, 0, false},
		{"abc", 0, 0, 0, false},
		{"14.x", 0, 0, 0, false},
	} {
		maj, min, patch, err := parseMacOSVersion(tc.in)
		if tc.ok && err != nil {
			t.Fatalf("parseMacOSVersion(%q) unexpected err: %v", tc.in, err)
		}
		if !tc.ok && err == nil {
			t.Fatalf("parseMacOSVersion(%q) expected error", tc.in)
		}
		if tc.ok && (maj != tc.maj || min != tc.min || patch != tc.patch) {
			t.Fatalf("parseMacOSVersion(%q) = (%d,%d,%d), want (%d,%d,%d)",
				tc.in, maj, min, patch, tc.maj, tc.min, tc.patch)
		}
	}
}

func TestDoctorOverallPrecedence(t *testing.T) {
	pass := []doctorCheck{{Status: doctorPass}, {Status: doctorPass}}
	if got := doctorOverall(pass); got != doctorPass {
		t.Fatalf("overall(all pass) = %s", got)
	}
	warn := []doctorCheck{{Status: doctorPass}, {Status: doctorWarn}}
	if got := doctorOverall(warn); got != doctorWarn {
		t.Fatalf("overall(warn) = %s", got)
	}
	fail := []doctorCheck{{Status: doctorWarn}, {Status: doctorFail}}
	if got := doctorOverall(fail); got != doctorFail {
		t.Fatalf("overall(fail) = %s", got)
	}
}

func TestProbeBindableOccupiedAndFree(t *testing.T) {
	// Hold a TCP port, then the probe must report it as occupied.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Skipf("no loopback: %v", err)
	}
	defer func() { _ = ln.Close() }()
	if err := probeBindable("tcp", ln.Addr().String()); err == nil {
		t.Fatalf("expected occupied TCP %s to fail probe", ln.Addr())
	}
	if err := probeBindable("tcp", "127.0.0.1:0"); err != nil {
		t.Fatalf("ephemeral TCP probe failed: %v", err)
	}
	if err := probeBindable("udp", "127.0.0.1:0"); err != nil {
		t.Fatalf("ephemeral UDP probe failed: %v", err)
	}
	if err := probeBindable("unix", "/tmp/x"); err == nil {
		t.Fatal("expected error for unsupported network")
	}

	// checkPortBind surfaces FAIL (not error) on occupied ports.
	c := checkPortBind("tcp", ln.Addr().String())
	if c.Status != doctorFail {
		t.Fatalf("checkPortBind occupied = %s (%s)", c.Status, c.Detail)
	}
}

func TestCheckChromeExplicitMissingIsFail(t *testing.T) {
	c := checkChrome("/nonexistent/chrome-binary-xyz")
	if c.Status != doctorFail {
		t.Fatalf("explicit missing chrome = %s (%s)", c.Status, c.Detail)
	}
}

func TestCheckLANNoPanic(t *testing.T) {
	c := checkLAN()
	if c.Status != doctorPass && c.Status != doctorWarn {
		t.Fatalf("checkLAN status = %q", c.Status)
	}
}

func TestCheckADBIsNeverFail(t *testing.T) {
	c := checkADB(300 * time.Millisecond)
	if c.Status == doctorFail {
		t.Fatalf("checkADB must be informational, got FAIL: %s", c.Detail)
	}
}

func TestCollectDoctorReportFastAndJSON(t *testing.T) {
	start := time.Now()
	rep := collectDoctorReport(doctorOptions{
		HTTPAddr:     "127.0.0.1:0", // always free; keeps test hermetic
		WTAddr:       "127.0.0.1:0",
		ProbeTimeout: 1200 * time.Millisecond,
		ADBTimeout:   300 * time.Millisecond,
	})
	if dt := time.Since(start); dt > 2*time.Second {
		t.Fatalf("doctor exceeded 2s budget: %s", dt)
	}
	if len(rep.Checks) != 7 {
		t.Fatalf("expected 7 checks, got %d", len(rep.Checks))
	}
	if rep.Overall != doctorOverall(rep.Checks) {
		t.Fatalf("overall mismatch: %s vs %s", rep.Overall, doctorOverall(rep.Checks))
	}
	b, err := json.Marshal(rep)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"overall"`, `"hardware"`, `"port-tcp"`, `"port-udp"`, `"chrome"`, `"macos"`, `"adb"`} {
		if !strings.Contains(string(b), want) {
			t.Fatalf("json missing %s: %s", want, b)
		}
	}
	h := formatDoctorHuman(rep)
	if !strings.Contains(h, "[PASS]") && !strings.Contains(h, "[WARN]") && !strings.Contains(h, "[FAIL]") {
		t.Fatalf("human output missing checklist rows:\n%s", h)
	}
}
