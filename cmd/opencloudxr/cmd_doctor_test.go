package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/simnova/open-cloudxr/internal/transport"
)

// writeDoctorTestCert mints a self-signed PEM cert/key pair with explicit
// validity and SANs so TLS checks stay hermetic (no network or clock deps).
func writeDoctorTestCert(t *testing.T, notBefore, notAfter time.Time, dns []string, ips []net.IP) (certPath, keyPath string) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(7),
		Subject:      pkix.Name{CommonName: "opencloudxr-doctor-test"},
		NotBefore:    notBefore,
		NotAfter:     notAfter,
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:     dns,
		IPAddresses:  ips,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatalf("CreateCertificate: %v", err)
	}
	keyDER, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		t.Fatalf("MarshalECPrivateKey: %v", err)
	}
	dir := t.TempDir()
	certPath = filepath.Join(dir, "cert.pem")
	keyPath = filepath.Join(dir, "key.pem")
	if err := os.WriteFile(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
		t.Fatalf("WriteFile cert: %v", err)
	}
	if err := os.WriteFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		t.Fatalf("WriteFile key: %v", err)
	}
	return certPath, keyPath
}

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

func doctorEP(iface, ip string) transport.LANEndpoint {
	return transport.LANEndpoint{Interface: iface, IP: net.ParseIP(ip)}
}

func TestCheckLANEndpointsSingleNonvirtualPasses(t *testing.T) {
	c := checkLANEndpoints([]transport.LANEndpoint{doctorEP("en0", "192.168.1.10")}, nil)
	if c.Status != doctorPass {
		t.Fatalf("single en0 = %s (%s), want PASS", c.Status, c.Detail)
	}
	for _, want := range []string{"primary:", "192.168.1.10 (en0)", "reachable via"} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("single en0 detail %q missing %q", c.Detail, want)
		}
	}
	if strings.Contains(c.Detail, "--advertise-ip 192.") {
		t.Fatalf("single en0 detail must not demand a pin: %s", c.Detail)
	}
}

func TestCheckLANEndpointsMultipleAndVirtualWarnWithSuggestion(t *testing.T) {
	// Input deliberately unranked (virtual first): the check ranks, so the
	// physical en0 endpoint becomes primary and utun the alternate.
	c := checkLANEndpoints([]transport.LANEndpoint{
		doctorEP("utun0", "192.168.44.2"),
		doctorEP("en0", "192.168.1.10"),
	}, nil)
	if c.Status != doctorWarn {
		t.Fatalf("multiple endpoints = %s (%s), want WARN", c.Status, c.Detail)
	}
	for _, want := range []string{
		"primary:", "192.168.1.10 (en0)", "alternates:", "192.168.44.2 (utun0)",
		"multiple LAN endpoints", "--advertise-ip 192.168.1.10",
	} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("multiple detail %q missing %q", c.Detail, want)
		}
	}

	// A lone tunnel endpoint is a virtual primary: still WARN + suggestion.
	c = checkLANEndpoints([]transport.LANEndpoint{doctorEP("utun0", "10.8.0.2")}, nil)
	if c.Status != doctorWarn {
		t.Fatalf("lone virtual = %s (%s), want WARN", c.Status, c.Detail)
	}
	for _, want := range []string{"primary:", "alternates: none", "virtual primary", "--advertise-ip 10.8.0.2"} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("virtual-primary detail %q missing %q", c.Detail, want)
		}
	}
}

func TestCheckLANEndpointsPinnedSinglePhysicalPasses(t *testing.T) {
	c := checkLANEndpoints([]transport.LANEndpoint{
		doctorEP("en0", "192.168.1.10"),
	}, net.ParseIP("192.168.1.10"))
	if c.Status != doctorPass {
		t.Fatalf("pinned single physical = %s (%s), want PASS", c.Status, c.Detail)
	}
	for _, want := range []string{"primary:", "192.168.1.10 (en0)", "alternates: none", "pinned"} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("pinned single physical detail %q missing %q", c.Detail, want)
		}
	}
}

func TestCheckLANEndpointsPinnedMultipleOrVirtualWarns(t *testing.T) {
	// Multiple endpoints WARN even when the primary is pinned (pinned
	// detail retained, --advertise-ip suggestion still shown).
	c := checkLANEndpoints([]transport.LANEndpoint{
		doctorEP("utun0", "192.168.44.2"),
		doctorEP("en0", "192.168.1.10"),
	}, net.ParseIP("192.168.1.10"))
	if c.Status != doctorWarn {
		t.Fatalf("pinned multiple = %s (%s), want WARN", c.Status, c.Detail)
	}
	for _, want := range []string{
		"primary:", "192.168.1.10 (en0)", "pinned via --advertise-ip",
		"alternates:", "192.168.44.2 (utun0)", "multiple LAN endpoints",
		"--advertise-ip 192.168.1.10",
	} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("pinned multiple detail %q missing %q", c.Detail, want)
		}
	}

	// A lone pinned virtual primary also WARNs.
	c = checkLANEndpoints([]transport.LANEndpoint{
		doctorEP("utun0", "10.8.0.2"),
	}, net.ParseIP("10.8.0.2"))
	if c.Status != doctorWarn {
		t.Fatalf("pinned lone virtual = %s (%s), want WARN", c.Status, c.Detail)
	}
	for _, want := range []string{
		"primary:", "10.8.0.2 (utun0)", "pinned via --advertise-ip",
		"alternates: none", "virtual primary", "--advertise-ip 10.8.0.2",
	} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("pinned lone virtual detail %q missing %q", c.Detail, want)
		}
	}

	// A pinned virtual primary among multiple endpoints WARNs on both counts.
	c = checkLANEndpoints([]transport.LANEndpoint{
		doctorEP("en0", "192.168.1.10"),
		doctorEP("utun0", "192.168.44.2"),
	}, net.ParseIP("192.168.44.2"))
	if c.Status != doctorWarn {
		t.Fatalf("pinned virtual multiple = %s (%s), want WARN", c.Status, c.Detail)
	}
	for _, want := range []string{
		"primary:", "192.168.44.2 (utun0)", "pinned via --advertise-ip",
		"alternates:", "192.168.1.10 (en0)", "multiple LAN endpoints",
		"virtual primary", "--advertise-ip 192.168.44.2",
	} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("pinned virtual multiple detail %q missing %q", c.Detail, want)
		}
	}

	c = checkLANEndpoints(nil, nil)
	if c.Status != doctorWarn || c.ID != "lan" {
		t.Fatalf("no endpoints = %s (%s), want WARN lan", c.Status, c.Detail)
	}
}

func TestAdvertisedIPForDoctorExplicitEmptyAndInvalid(t *testing.T) {
	// A valid env pin is present throughout: neither an explicit empty
	// flag nor an explicit invalid flag may fall through to it.
	t.Setenv(transport.AdvertiseIPEnv, "192.0.2.123")

	// Valid explicit pin wins.
	ip, err := advertisedIPForDoctor("10.0.0.5")
	if err != nil || ip == nil || ip.String() != "10.0.0.5" {
		t.Fatalf("advertisedIPForDoctor(valid) = (%v, %v), want (10.0.0.5, nil)", ip, err)
	}

	// Explicit --advertise-ip="" is respected: no pin, despite the env var.
	// (runDoctor seeds the flag default from the env, so an explicit ""
	// overwriting that default must mean auto-discovery.)
	ip, err = advertisedIPForDoctor("")
	if err != nil || ip != nil {
		t.Fatalf("advertisedIPForDoctor(\"\") = (%v, %v), want (nil, nil) with env set", ip, err)
	}
	// The resolved empty pin grades as unpinned auto-discovery.
	c := checkLANEndpoints([]transport.LANEndpoint{doctorEP("en0", "192.168.1.10")}, ip)
	if c.Status != doctorPass || strings.Contains(c.Detail, "pinned") {
		t.Fatalf("explicit-empty LAN check = %s (%s), want PASS unpinned", c.Status, c.Detail)
	}

	// Explicit invalid value is an error (surfaced as WARN by the caller),
	// never a silent fall-through to the valid env pin.
	for _, raw := range []string{"bogus", "127.0.0.1"} {
		ip, err = advertisedIPForDoctor(raw)
		if err == nil || ip != nil {
			t.Fatalf("advertisedIPForDoctor(%q) = (%v, %v), want (nil, error)", raw, ip, err)
		}
		if !strings.Contains(err.Error(), raw) {
			t.Fatalf("advertisedIPForDoctor(%q) err = %v, want it to name the value", raw, err)
		}
	}
}

func TestCollectDoctorReportInvalidAdvertiseIPWarns(t *testing.T) {
	// Even with a valid env pin set, an invalid explicit --advertise-ip
	// must produce a WARN LAN diagnostic naming the bad value instead of
	// silently grading against the env pin.
	t.Setenv(transport.AdvertiseIPEnv, "192.0.2.123")
	rep := collectDoctorReport(doctorOptions{
		HTTPAddr:     "127.0.0.1:0",
		WTAddr:       "127.0.0.1:0",
		AdvertiseIP:  "bogus",
		ProbeTimeout: 1200 * time.Millisecond,
		ADBTimeout:   300 * time.Millisecond,
	})
	var lan *doctorCheck
	for i := range rep.Checks {
		if rep.Checks[i].ID == "lan" {
			lan = &rep.Checks[i]
		}
	}
	if lan == nil {
		t.Fatal("report has no lan check")
	}
	if lan.Status != doctorWarn {
		t.Fatalf("invalid --advertise-ip lan = %s (%s), want WARN", lan.Status, lan.Detail)
	}
	for _, want := range []string{"invalid --advertise-ip", "bogus"} {
		if !strings.Contains(lan.Detail, want) {
			t.Fatalf("invalid --advertise-ip lan detail %q missing %q", lan.Detail, want)
		}
	}
	if strings.Contains(lan.Detail, "pinned via") {
		t.Fatalf("invalid --advertise-ip must not fall through to env pin: %s", lan.Detail)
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
	if len(rep.Checks) != 9 {
		t.Fatalf("expected 9 checks, got %d", len(rep.Checks))
	}
	if rep.Overall != doctorOverall(rep.Checks) {
		t.Fatalf("overall mismatch: %s vs %s", rep.Overall, doctorOverall(rep.Checks))
	}
	b, err := json.Marshal(rep)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"overall"`, `"hardware"`, `"port-tcp"`, `"port-udp"`, `"chrome"`, `"macos"`, `"adb"`, `"tls"`, `"auth"`} {
		if !strings.Contains(string(b), want) {
			t.Fatalf("json missing %s: %s", want, b)
		}
	}
	h := formatDoctorHuman(rep)
	if !strings.Contains(h, "[PASS]") && !strings.Contains(h, "[WARN]") && !strings.Contains(h, "[FAIL]") {
		t.Fatalf("human output missing checklist rows:\n%s", h)
	}
}

func TestCheckTLSEphemeralDefaultPasses(t *testing.T) {
	c := checkTLS(doctorOptions{})
	if c.Status != doctorPass {
		t.Fatalf("ephemeral default = %s (%s)", c.Status, c.Detail)
	}
	for _, want := range []string{"7-day", "14-day"} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("ephemeral detail missing %q: %s", want, c.Detail)
		}
	}
	if a := checkAuth(doctorOptions{}); a.Status != doctorPass {
		t.Fatalf("ephemeral auth = %s (%s)", a.Status, a.Detail)
	}
}

func TestCheckTLSValidCACertPasses(t *testing.T) {
	cert, key := writeDoctorTestCert(t,
		time.Now().Add(-time.Hour), time.Now().Add(90*24*time.Hour),
		[]string{"localhost"}, []net.IP{net.ParseIP("127.0.0.1")})
	c := checkTLS(doctorOptions{CertFile: cert, KeyFile: key})
	if c.Status != doctorPass {
		t.Fatalf("valid CA cert = %s (%s)", c.Status, c.Detail)
	}
	if !strings.Contains(c.Detail, "DNS: localhost") {
		t.Fatalf("valid CA detail missing DNS SAN: %s", c.Detail)
	}

	const secret = "doctor-secret-token"
	a := checkAuth(doctorOptions{CertFile: cert, KeyFile: key, Token: secret})
	if a.Status != doctorPass {
		t.Fatalf("token with CA cert = %s (%s)", a.Status, a.Detail)
	}
	if strings.Contains(a.Detail, secret) {
		t.Fatalf("auth token leaked into doctor detail: %s", a.Detail)
	}
}

func TestCheckTLSExpiredCACertFails(t *testing.T) {
	cert, key := writeDoctorTestCert(t,
		time.Now().Add(-2*time.Hour), time.Now().Add(-time.Hour),
		[]string{"localhost"}, nil)
	c := checkTLS(doctorOptions{CertFile: cert, KeyFile: key})
	if c.Status != doctorFail {
		t.Fatalf("expired CA cert = %s (%s), want FAIL", c.Status, c.Detail)
	}
	if !strings.Contains(c.Detail, "expired") {
		t.Fatalf("expired detail = %s", c.Detail)
	}
}

func TestCheckTLSExpiringSoonWarns(t *testing.T) {
	cert, key := writeDoctorTestCert(t,
		time.Now().Add(-time.Hour), time.Now().Add(3*24*time.Hour),
		[]string{"localhost"}, nil)
	c := checkTLS(doctorOptions{CertFile: cert, KeyFile: key})
	if c.Status != doctorWarn {
		t.Fatalf("expiring CA cert = %s (%s), want WARN", c.Status, c.Detail)
	}
	if !strings.Contains(c.Detail, "7 days") {
		t.Fatalf("expiring detail = %s", c.Detail)
	}
}

func TestCheckTLSMismatchedKeyFails(t *testing.T) {
	certA, _ := writeDoctorTestCert(t,
		time.Now().Add(-time.Hour), time.Now().Add(90*24*time.Hour),
		[]string{"localhost"}, nil)
	_, keyB := writeDoctorTestCert(t,
		time.Now().Add(-time.Hour), time.Now().Add(90*24*time.Hour),
		[]string{"localhost"}, nil)
	c := checkTLS(doctorOptions{CertFile: certA, KeyFile: keyB})
	if c.Status != doctorFail {
		t.Fatalf("mismatched cert/key = %s (%s), want FAIL", c.Status, c.Detail)
	}
}

func TestCheckTLSNoSANWarns(t *testing.T) {
	cert, key := writeDoctorTestCert(t,
		time.Now().Add(-time.Hour), time.Now().Add(90*24*time.Hour), nil, nil)
	c := checkTLS(doctorOptions{CertFile: cert, KeyFile: key})
	if c.Status != doctorWarn {
		t.Fatalf("no-SAN cert = %s (%s), want WARN", c.Status, c.Detail)
	}
}

func TestCheckAuthMissingTokenWithCACertWarns(t *testing.T) {
	cert, key := writeDoctorTestCert(t,
		time.Now().Add(-time.Hour), time.Now().Add(90*24*time.Hour),
		[]string{"localhost"}, nil)
	a := checkAuth(doctorOptions{CertFile: cert, KeyFile: key})
	if a.Status != doctorWarn {
		t.Fatalf("CA cert without token = %s (%s), want WARN", a.Status, a.Detail)
	}
	if !strings.Contains(a.Detail, "--token") {
		t.Fatalf("missing-token detail must recommend --token: %s", a.Detail)
	}
}

func TestCheckAuthWarnsOnShortAndCLIToken(t *testing.T) {
	short := checkAuth(doctorOptions{Token: "short"})
	if short.Status != doctorWarn || !strings.Contains(short.Detail, "at least 16") {
		t.Fatalf("short token = %s (%s), want WARN about length", short.Status, short.Detail)
	}
	flagTok := checkAuth(doctorOptions{Token: "0123456789abcdef", TokenOrigin: tokenOriginFlag})
	if flagTok.Status != doctorWarn {
		t.Fatalf("--token origin = %s (%s), want WARN", flagTok.Status, flagTok.Detail)
	}
	for _, want := range []string{"--token-file", "OPENCLOUDXR_TOKEN"} {
		if !strings.Contains(flagTok.Detail, want) {
			t.Fatalf("--token warning missing %q: %s", want, flagTok.Detail)
		}
	}
	if strings.Contains(flagTok.Detail, "0123456789abcdef") {
		t.Fatalf("doctor leaked the token value: %s", flagTok.Detail)
	}
}

func TestCheckAuthTokenFilePermissions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits are not meaningful on Windows")
	}
	dir := t.TempDir()
	private := filepath.Join(dir, "private.token")
	if err := os.WriteFile(private, []byte("0123456789abcdef\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	open := filepath.Join(dir, "open.token")
	if err := os.WriteFile(open, []byte("0123456789abcdef\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	got, origin, mode, known, err := inspectSessionToken("", private)
	if err != nil || got != "0123456789abcdef" || origin != tokenOriginFile || !known || mode.Perm() != 0o600 {
		t.Fatalf("inspect private token = (%q,%v,%04o,%v,%v)", got, origin, mode, known, err)
	}
	if c := checkAuth(doctorOptions{Token: got, TokenOrigin: origin, TokenFileMode: mode, TokenFileModeKnown: known}); c.Status != doctorPass {
		t.Fatalf("private token file = %s (%s), want PASS", c.Status, c.Detail)
	}

	got, origin, mode, known, err = inspectSessionToken("", open)
	if err != nil {
		t.Fatalf("inspect open token: %v", err)
	}
	c := checkAuth(doctorOptions{Token: got, TokenOrigin: origin, TokenFileMode: mode, TokenFileModeKnown: known})
	if c.Status != doctorWarn || !strings.Contains(c.Detail, "chmod 600") {
		t.Fatalf("world-readable token file = %s (%s), want WARN", c.Status, c.Detail)
	}
}

func TestDoctorCheckADBAndMacOSVersionPaths(t *testing.T) {
	// Exercise macOSProductVersion (returns version on macOS, error on Linux).
	_, _ = macOSProductVersion(time.Second)

	// Exercise checkADB with a stub adb binary on PATH (portable across Linux/macOS).
	dir := t.TempDir()
	stub := filepath.Join(dir, "adb")
	if err := os.WriteFile(stub, []byte("#!/bin/sh\necho 'List of devices attached'\necho 'FAKE123\tdevice model:Quest_3'\n"), 0o700); err != nil {
		t.Fatalf("write stub adb: %v", err)
	}
	t.Setenv("PATH", dir)
	c := checkADB(2 * time.Second)
	if c.Status != doctorPass {
		t.Fatalf("checkADB with stub = %s (%s), want PASS", c.Status, c.Detail)
	}
}
