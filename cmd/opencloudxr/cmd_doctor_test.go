package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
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

	"github.com/simnova/open-cloudxr/internal/assetcache"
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
		HTTPAddr:      "127.0.0.1:0",
		WTAddr:        "127.0.0.1:0",
		AdvertiseIP:   "bogus",
		AssetCacheDir: t.TempDir(),
		ProbeTimeout:  1200 * time.Millisecond,
		ADBTimeout:    300 * time.Millisecond,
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
		HTTPAddr:      "127.0.0.1:0", // always free; keeps test hermetic
		WTAddr:        "127.0.0.1:0",
		AssetCacheDir: t.TempDir(), // empty cache: WARN, never FAIL on its own
		ProbeTimeout:  1200 * time.Millisecond,
		ADBTimeout:    300 * time.Millisecond,
	})
	if dt := time.Since(start); dt > 2*time.Second {
		t.Fatalf("doctor exceeded 2s budget: %s", dt)
	}
	if len(rep.Checks) != 11 {
		t.Fatalf("expected 11 checks, got %d", len(rep.Checks))
	}
	if rep.AssetCache == nil {
		t.Fatal("report missing structured asset_cache status")
	}
	if rep.AssetCache.EntryCount != 0 || !rep.AssetCache.Exists || !rep.AssetCache.Writable {
		t.Fatalf("report asset_cache = %+v, want exists/writable empty-cache status", rep.AssetCache)
	}
	if rep.Overall != doctorOverall(rep.Checks) {
		t.Fatalf("overall mismatch: %s vs %s", rep.Overall, doctorOverall(rep.Checks))
	}
	b, err := json.Marshal(rep)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"overall"`, `"hardware"`, `"port-tcp"`, `"port-udp"`, `"chrome"`, `"macos"`, `"adb"`, `"tls"`, `"auth"`, `"metrics-auth"`, `"asset-cache"`, `"asset_cache"`, `"entry_count"`, `"total_bytes"`, `"orphaned_temp_files"`, `"exists"`, `"writable"`} {
		if !strings.Contains(string(b), want) {
			t.Fatalf("json missing %s: %s", want, b)
		}
	}
	h := formatDoctorHuman(rep)
	if !strings.Contains(h, "[PASS]") && !strings.Contains(h, "[WARN]") && !strings.Contains(h, "[FAIL]") {
		t.Fatalf("human output missing checklist rows:\n%s", h)
	}
	if !strings.Contains(h, "Metrics token") {
		t.Fatalf("human output missing metrics-auth row:\n%s", h)
	}
	if !strings.Contains(h, "Asset cache") || !strings.Contains(h, "orphaned_temp_files: 0") {
		t.Fatalf("human output missing asset-cache structured summary:\n%s", h)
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

func TestCheckTLSValidCACertPassesOnlyWithoutDiscoveredLANIP(t *testing.T) {
	cert, key := writeDoctorTestCert(t,
		time.Now().Add(-time.Hour), time.Now().Add(90*24*time.Hour),
		[]string{"localhost"}, []net.IP{net.ParseIP("127.0.0.1")})
	c := checkTLS(doctorOptions{CertFile: cert, KeyFile: key})
	// No explicit --advertise-ip: a DNS SAN cannot validate the
	// auto-discovered IP-literal pairing URL, so a leaf that does not
	// cover the top LAN IP WARNs when one is discovered; with no
	// discovered (uncovered) LAN IP there is no IP to grade and the
	// valid cert PASSes.
	if autoIP, _ := effectiveAdvertiseIPForCert(""); autoIP != nil && !autoIP.Equal(net.ParseIP("127.0.0.1")) {
		if c.Status != doctorWarn {
			t.Fatalf("valid CA cert with uncovered auto LAN IP %s and DNS SANs = %s (%s), want WARN", autoIP, c.Status, c.Detail)
		}
		if !strings.Contains(c.Detail, "auto-discovered LAN IP "+autoIP.String()) {
			t.Fatalf("valid CA auto-missing detail %q missing auto IP %s", c.Detail, autoIP)
		}
	} else if c.Status != doctorPass {
		t.Fatalf("valid CA cert with no uncovered discovered LAN IP = %s (%s), want PASS", c.Status, c.Detail)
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
	// Severity is WARN either way: with a discovered LAN IP the
	// auto-coverage WARN (DNS cannot validate the IP literal) is
	// returned before expiry-soon grading; without one, the expiry
	// WARN surfaces.
	if c.Status != doctorWarn {
		t.Fatalf("expiring CA cert = %s (%s), want WARN", c.Status, c.Detail)
	}
	if autoIP, _ := effectiveAdvertiseIPForCert(""); autoIP != nil {
		if !strings.Contains(c.Detail, "auto-discovered LAN IP "+autoIP.String()) {
			t.Fatalf("expiring detail = %s, want auto-coverage WARN naming %s", c.Detail, autoIP)
		}
	} else if !strings.Contains(c.Detail, "7 days") {
		t.Fatalf("expiring detail = %s, want 7-day expiry WARN", c.Detail)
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

func TestCheckMetricsAuthUnsetPasses(t *testing.T) {
	c := checkMetricsAuth(doctorOptions{})
	if c.ID != "metrics-auth" || c.Name != "Metrics token" {
		t.Fatalf("unexpected check identity: %+v", c)
	}
	if c.Status != doctorPass {
		t.Fatalf("unset metrics token = %s (%s), want PASS", c.Status, c.Detail)
	}
	for _, want := range []string{"falls back to session-token policy", "OPENCLOUDXR_METRICS_TOKEN"} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("unset detail missing %q: %s", want, c.Detail)
		}
	}
}

func TestCheckMetricsAuthWarnsOnWeakToken(t *testing.T) {
	const secret = "short-metrics"
	c := checkMetricsAuth(doctorOptions{MetricsToken: secret, MetricsTokenOrigin: tokenOriginEnv})
	if c.Status != doctorWarn {
		t.Fatalf("weak metrics token = %s (%s), want WARN", c.Status, c.Detail)
	}
	if !strings.Contains(c.Detail, "at least 16") {
		t.Fatalf("weak metrics detail missing length warning: %s", c.Detail)
	}
	if strings.Contains(c.Detail, secret) {
		t.Fatalf("metrics token value leaked: %s", c.Detail)
	}
}

func TestCheckMetricsAuthWarnsOnFlagSuppliedToken(t *testing.T) {
	const secret = "0123456789abcdef-metrics"
	c := checkMetricsAuth(doctorOptions{MetricsToken: secret, MetricsTokenOrigin: tokenOriginFlag})
	if c.Status != doctorWarn {
		t.Fatalf("flag metrics token = %s (%s), want WARN", c.Status, c.Detail)
	}
	for _, want := range []string{"--metrics-token", "OPENCLOUDXR_METRICS_TOKEN", "ps"} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("flag metrics detail missing %q: %s", want, c.Detail)
		}
	}
	if strings.Contains(c.Detail, secret) {
		t.Fatalf("metrics token value leaked: %s", c.Detail)
	}
}

func TestCheckMetricsAuthPassesWhenEnvSuppliedAndStrong(t *testing.T) {
	const secret = "0123456789abcdef-metrics"
	c := checkMetricsAuth(doctorOptions{MetricsToken: secret, MetricsTokenOrigin: tokenOriginEnv})
	if c.Status != doctorPass {
		t.Fatalf("env metrics token = %s (%s), want PASS", c.Status, c.Detail)
	}
	if !strings.Contains(c.Detail, "env") {
		t.Fatalf("env metrics detail missing source: %s", c.Detail)
	}
	if strings.Contains(c.Detail, secret) {
		t.Fatalf("metrics token value leaked: %s", c.Detail)
	}
}

func TestCheckMetricsAuthWarnsWhenSameAsSessionToken(t *testing.T) {
	const secret = "0123456789abcdef-shared"
	c := checkMetricsAuth(doctorOptions{
		Token:              secret,
		TokenOrigin:        tokenOriginEnv,
		MetricsToken:       secret,
		MetricsTokenOrigin: tokenOriginEnv,
	})
	if c.Status != doctorWarn {
		t.Fatalf("same-as-session metrics token = %s (%s), want WARN", c.Status, c.Detail)
	}
	for _, want := range []string{"matches session token", "read-only/session boundary"} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("same-as-session detail missing %q: %s", want, c.Detail)
		}
	}
	if strings.Contains(c.Detail, secret) {
		t.Fatalf("metrics token value leaked: %s", c.Detail)
	}
}

func TestInspectMetricsTokenPrecedence(t *testing.T) {
	t.Setenv(envMetricsToken, "env-metrics-token-0123456789")
	tok, origin := inspectMetricsToken("flag-metrics-token-0123456789")
	if tok != "flag-metrics-token-0123456789" || origin != tokenOriginFlag {
		t.Fatalf("flag precedence = (%q,%v)", tok, origin)
	}
	tok, origin = inspectMetricsToken("")
	if tok != "env-metrics-token-0123456789" || origin != tokenOriginEnv {
		t.Fatalf("env fallback = (%q,%v)", tok, origin)
	}
	t.Setenv(envMetricsToken, "")
	tok, origin = inspectMetricsToken("")
	if tok != "" || origin != tokenOriginNone {
		t.Fatalf("unset = (%q,%v)", tok, origin)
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

func TestEffectiveAdvertiseIPForCert(t *testing.T) {
	// Explicit values (flag, or env already folded into the flag default
	// by runDoctor) win and count as explicit.
	ip, explicit := effectiveAdvertiseIPForCert("192.168.99.10")
	if !explicit || ip == nil || ip.String() != "192.168.99.10" {
		t.Fatalf("explicit valid = (%v, %v), want (192.168.99.10, true)", ip, explicit)
	}
	// Invalid explicit: no IP to grade (the LAN check WARNs on it), but
	// still explicit so it never silently becomes the auto address.
	ip, explicit = effectiveAdvertiseIPForCert("bogus")
	if !explicit || ip != nil {
		t.Fatalf("explicit invalid = (%v, %v), want (nil, true)", ip, explicit)
	}
	// Empty/blank: the top-ranked auto-discovered LAN endpoint, if any.
	ranked := transport.RankLANEndpoints(transport.DiscoverLANEndpoints())
	for _, raw := range []string{"", "  "} {
		ip, explicit = effectiveAdvertiseIPForCert(raw)
		if explicit {
			t.Fatalf("effectiveAdvertiseIPForCert(%q) explicit = true, want false", raw)
		}
		if len(ranked) == 0 {
			if ip != nil {
				t.Fatalf("effectiveAdvertiseIPForCert(%q) = %v with no LAN endpoints, want nil", raw, ip)
			}
		} else if ip == nil || !ip.Equal(ranked[0].IP) {
			t.Fatalf("effectiveAdvertiseIPForCert(%q) = %v, want top LAN IP %s", raw, ip, ranked[0].IP)
		}
	}
}

func TestCertAdvertiseCoverageSeverities(t *testing.T) {
	wantIP := net.ParseIP("192.168.99.10")
	otherIP := net.ParseIP("127.0.0.1")
	leafWith := func(dns []string, ips []net.IP) *x509.Certificate {
		return &x509.Certificate{DNSNames: dns, IPAddresses: ips}
	}

	// Missing explicit IP: FAIL, even when DNS SANs are present.
	cases := []struct {
		name     string
		leaf     *x509.Certificate
		ip       net.IP
		explicit bool
		applies  bool
		status   string
		detail   string
	}{
		{"explicit missing dns+ip", leafWith([]string{"localhost"}, []net.IP{otherIP}), wantIP, true, true, doctorFail, "192.168.99.10"},
		{"explicit missing dns only", leafWith([]string{"localhost"}, nil), wantIP, true, true, doctorFail, "explicit --advertise-ip"},
		{"explicit missing ip only", leafWith(nil, []net.IP{otherIP}), wantIP, true, true, doctorFail, "IP SANs"},
		{"explicit covered", leafWith([]string{"localhost"}, []net.IP{wantIP}), wantIP, true, false, "", ""},
		{"explicit covered ip only", leafWith(nil, []net.IP{wantIP}), wantIP, true, false, "", ""},
		{"auto missing ip only", leafWith(nil, []net.IP{otherIP}), wantIP, false, true, doctorWarn, "auto-discovered LAN IP 192.168.99.10"},
		{"auto missing no sans", leafWith(nil, nil), wantIP, false, true, doctorWarn, "auto-discovered"},
		// Auto + DNS SANs: still WARN -- a DNS SAN cannot validate an
		// IP-literal pairing URL.
		{"auto missing dns present", leafWith([]string{"localhost"}, []net.IP{otherIP}), wantIP, false, true, doctorWarn, "auto-discovered LAN IP 192.168.99.10"},
		{"auto missing dns only", leafWith([]string{"localhost"}, nil), wantIP, false, true, doctorWarn, "auto-discovered LAN IP 192.168.99.10"},
		{"auto covered", leafWith(nil, []net.IP{wantIP}), wantIP, false, false, "", ""},
		{"nil ip", leafWith(nil, []net.IP{otherIP}), nil, true, false, "", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			check, applies := certAdvertiseCoverage(tc.leaf, tc.ip, tc.explicit)
			if applies != tc.applies {
				t.Fatalf("applies = %v (%+v), want %v", applies, check, tc.applies)
			}
			if !tc.applies {
				return
			}
			if check.ID != "tls" || check.Name != "TLS certificate" {
				t.Fatalf("check identity = (%q, %q), want (tls, TLS certificate)", check.ID, check.Name)
			}
			if check.Status != tc.status {
				t.Fatalf("status = %s (%s), want %s", check.Status, check.Detail, tc.status)
			}
			if tc.detail != "" && !strings.Contains(check.Detail, tc.detail) {
				t.Fatalf("detail %q missing %q", check.Detail, tc.detail)
			}
		})
	}
	if _, applies := certAdvertiseCoverage(nil, wantIP, true); applies {
		t.Fatal("nil leaf must not apply")
	}
}

func TestCheckTLSAdvertiseSANCoverage(t *testing.T) {
	notBefore := time.Now().Add(-time.Hour)
	notAfter := time.Now().Add(90 * 24 * time.Hour)

	// Explicit --advertise-ip not in the IP SANs: FAIL.
	cert, key := writeDoctorTestCert(t, notBefore, notAfter,
		[]string{"localhost"}, []net.IP{net.ParseIP("127.0.0.1")})
	c := checkTLS(doctorOptions{CertFile: cert, KeyFile: key, AdvertiseIP: "192.168.99.10"})
	if c.Status != doctorFail {
		t.Fatalf("explicit advertise IP missing from SANs = %s (%s), want FAIL", c.Status, c.Detail)
	}
	for _, want := range []string{"192.168.99.10", "IP SAN"} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("explicit-missing detail %q missing %q", c.Detail, want)
		}
	}

	// Explicit --advertise-ip covered by an IP SAN: the existing DNS
	// expectations are preserved and the cert passes.
	cert, key = writeDoctorTestCert(t, notBefore, notAfter,
		[]string{"localhost"}, []net.IP{net.ParseIP("192.168.99.10")})
	c = checkTLS(doctorOptions{CertFile: cert, KeyFile: key, AdvertiseIP: "192.168.99.10"})
	if c.Status != doctorPass {
		t.Fatalf("explicit advertise IP covered = %s (%s), want PASS", c.Status, c.Detail)
	}

	// Explicit IP-only certificate covered by the explicit IP: PASS,
	// even though the IP is not a host LAN address (the explicit pin,
	// not LAN matching, is what serve will advertise).
	cert, key = writeDoctorTestCert(t, notBefore, notAfter,
		nil, []net.IP{net.ParseIP("192.168.99.10")})
	c = checkTLS(doctorOptions{CertFile: cert, KeyFile: key, AdvertiseIP: "192.168.99.10"})
	if c.Status != doctorPass {
		t.Fatalf("explicit-covered IP-only cert = %s (%s), want PASS", c.Status, c.Detail)
	}

	// Auto (no --advertise-ip): an IP-only certificate whose IP SANs do
	// not cover the advertised LAN address WARNs rather than FAILs.
	// (Hosts with no LAN endpoint still WARN via the pre-existing
	// no-DNS/no-LAN-IP grading, so the status assertion is hermetic.)
	cert, key = writeDoctorTestCert(t, notBefore, notAfter,
		nil, []net.IP{net.ParseIP("127.0.0.1")})
	c = checkTLS(doctorOptions{CertFile: cert, KeyFile: key})
	if c.Status != doctorWarn {
		t.Fatalf("auto advertise IP uncovered IP-only cert = %s (%s), want WARN", c.Status, c.Detail)
	}
	if !strings.Contains(c.Detail, "IP SAN") {
		t.Fatalf("auto-uncovered detail %q missing IP SAN guidance", c.Detail)
	}

	// Auto + DNS SANs present: still WARN when a LAN IP is discovered
	// and not covered by an IP SAN -- DNS cannot validate the
	// IP-literal pairing URL. PASS is allowed only when no (uncovered)
	// LAN IP is discovered.
	cert, key = writeDoctorTestCert(t, notBefore, notAfter,
		[]string{"localhost"}, []net.IP{net.ParseIP("127.0.0.1")})
	c = checkTLS(doctorOptions{CertFile: cert, KeyFile: key})
	if autoIP, _ := effectiveAdvertiseIPForCert(""); autoIP != nil && !autoIP.Equal(net.ParseIP("127.0.0.1")) {
		if c.Status != doctorWarn {
			t.Fatalf("DNS-present auto advertise IP uncovered cert = %s (%s), want WARN", c.Status, c.Detail)
		}
		for _, want := range []string{"auto-discovered LAN IP " + autoIP.String(), "IP SAN"} {
			if !strings.Contains(c.Detail, want) {
				t.Fatalf("DNS-present auto-missing detail %q missing %q", c.Detail, want)
			}
		}
	} else if c.Status != doctorPass {
		t.Fatalf("DNS-present auto cert with no uncovered discovered LAN IP = %s (%s), want PASS", c.Status, c.Detail)
	}

	// Invalid explicit --advertise-ip: coverage is skipped here (the
	// LAN check owns that diagnostic) and the otherwise-valid DNS cert
	// keeps its PASS.
	cert, key = writeDoctorTestCert(t, notBefore, notAfter,
		[]string{"localhost"}, []net.IP{net.ParseIP("127.0.0.1")})
	c = checkTLS(doctorOptions{CertFile: cert, KeyFile: key, AdvertiseIP: "bogus"})
	if c.Status != doctorPass {
		t.Fatalf("invalid explicit advertise IP = %s (%s), want PASS (LAN check WARNs separately)", c.Status, c.Detail)
	}
}

// Regression: the missing-SAN remediation must carry --force plus the
// rotation explanation (rotation regenerates CA/tokens and headsets
// need new ca.crt) for private IPs init-clinic can cover, bracket IPv6
// in https:// literals, and -- for public IPs init-clinic rejects --
// instead advise issuing/renewing a CA-signed leaf cert covering the IP
// rather than a futile init-clinic re-run.
func TestCertAdvertiseCoverageRemediationForcePublicLeafAndIPv6Brackets(t *testing.T) {
	leaf := func() *x509.Certificate {
		return &x509.Certificate{DNSNames: []string{"localhost"}, IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}}
	}

	// Private explicit: --force rotation hint, bare IPv4 https literal.
	check, applies := certAdvertiseCoverage(leaf(), net.ParseIP("192.168.99.10"), true)
	if !applies || check.Status != doctorFail {
		t.Fatalf("private explicit = (%+v, %v), want FAIL applies", check, applies)
	}
	for _, want := range []string{
		"https://192.168.99.10", "--force", "--advertise-ip 192.168.99.10",
		"rotation regenerates the CA/tokens", "headsets need new ca.crt",
	} {
		if !strings.Contains(check.Detail, want) {
			t.Fatalf("private explicit detail %q missing %q", check.Detail, want)
		}
	}

	// Private auto: same remediation, WARN severity.
	check, applies = certAdvertiseCoverage(leaf(), net.ParseIP("192.168.99.10"), false)
	if !applies || check.Status != doctorWarn {
		t.Fatalf("private auto = (%+v, %v), want WARN applies", check, applies)
	}
	for _, want := range []string{"auto-discovered LAN IP 192.168.99.10", "--force", "headsets need new ca.crt"} {
		if !strings.Contains(check.Detail, want) {
			t.Fatalf("private auto detail %q missing %q", check.Detail, want)
		}
	}

	// IPv6 ULA: https literal must be bracketed.
	check, applies = certAdvertiseCoverage(leaf(), net.ParseIP("fd00::99"), true)
	if !applies {
		t.Fatal("ipv6 explicit must apply")
	}
	if !strings.Contains(check.Detail, "https://[fd00::99]") {
		t.Fatalf("ipv6 detail %q missing bracketed https://[fd00::99]", check.Detail)
	}
	if strings.Contains(check.Detail, "https://fd00::99") {
		t.Fatalf("ipv6 detail %q contains unbracketed https literal", check.Detail)
	}
	if !strings.Contains(check.Detail, "--force") {
		t.Fatalf("ipv6 private detail %q missing --force hint", check.Detail)
	}

	// Public IPv4/IPv6: no init-clinic re-run hint; issuing/renewing a
	// CA-signed leaf cert covering the IP instead.
	for _, pub := range []string{"8.8.8.8", "2606:4700:4700::1111"} {
		for _, explicit := range []bool{true, false} {
			check, applies = certAdvertiseCoverage(leaf(), net.ParseIP(pub), explicit)
			if !applies {
				t.Fatalf("public %s explicit=%v must apply", pub, explicit)
			}
			for _, want := range []string{"CA-signed leaf cert covering " + pub, "issuing/renewing", "CA-signed leaf"} {
				if !strings.Contains(check.Detail, want) {
					t.Fatalf("public %s explicit=%v detail %q missing %q", pub, explicit, check.Detail, want)
				}
			}
			if strings.Contains(check.Detail, "re-run init-clinic") {
				t.Fatalf("public %s detail %q must not advise re-running init-clinic (it rejects public IPs)", pub, check.Detail)
			}
			if strings.Contains(check.Detail, "--force") {
				t.Fatalf("public %s detail %q must not advise init-clinic --force (init-clinic rejects public IPs)", pub, check.Detail)
			}
			if net.ParseIP(pub).To4() == nil && !strings.Contains(check.Detail, "https://["+pub+"]") {
				t.Fatalf("public ipv6 detail %q missing bracketed https literal", check.Detail)
			}
		}
	}

	// Direct httpsHostLiteral bracketing.
	if got := httpsHostLiteral(net.ParseIP("fd00::1")); got != "[fd00::1]" {
		t.Fatalf("httpsHostLiteral(ipv6) = %q, want [fd00::1]", got)
	}
	if got := httpsHostLiteral(net.ParseIP("192.168.1.10")); got != "192.168.1.10" {
		t.Fatalf("httpsHostLiteral(ipv4) = %q, want bare IPv4", got)
	}
}

// Regression: a cert that is BOTH missing the advertised IP SAN and
// expiring within 7 days must keep the expires-within-7-days warning
// alongside the SAN warning -- the SAN coverage early return used to
// suppress it. Severity stays the worst of the two (FAIL explicit).
func TestCheckTLSMissingSANAndExpiringSoonKeepsBothWarnings(t *testing.T) {
	notBefore := time.Now().Add(-time.Hour)
	expiringSoon := time.Now().Add(3 * 24 * time.Hour)
	longLived := time.Now().Add(90 * 24 * time.Hour)

	// Explicit missing SAN + expiring soon: FAIL carrying both texts.
	cert, key := writeDoctorTestCert(t, notBefore, expiringSoon,
		[]string{"localhost"}, []net.IP{net.ParseIP("127.0.0.1")})
	c := checkTLS(doctorOptions{CertFile: cert, KeyFile: key, AdvertiseIP: "192.168.99.10"})
	if c.Status != doctorFail {
		t.Fatalf("explicit missing + expiring = %s (%s), want FAIL", c.Status, c.Detail)
	}
	for _, want := range []string{"do not cover explicit --advertise-ip 192.168.99.10", "IP SAN", "expires in", "renew within 7 days", "7 days", "--force", "headsets need new ca.crt"} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("explicit missing + expiring detail %q missing %q", c.Detail, want)
		}
	}

	// Explicit missing SAN + long-lived: FAIL with SAN text only, no
	// expiry warning (guards against always appending expiry).
	cert, key = writeDoctorTestCert(t, notBefore, longLived,
		[]string{"localhost"}, []net.IP{net.ParseIP("127.0.0.1")})
	c = checkTLS(doctorOptions{CertFile: cert, KeyFile: key, AdvertiseIP: "192.168.99.10"})
	if c.Status != doctorFail {
		t.Fatalf("explicit missing + long-lived = %s (%s), want FAIL", c.Status, c.Detail)
	}
	if strings.Contains(c.Detail, "expires in") || strings.Contains(c.Detail, "renew within 7 days") {
		t.Fatalf("long-lived detail %q must not carry an expiry warning", c.Detail)
	}

	// Covered + expiring soon: WARN with expiry only (no SAN complaint).
	cert, key = writeDoctorTestCert(t, notBefore, expiringSoon,
		[]string{"localhost"}, []net.IP{net.ParseIP("192.168.99.10")})
	c = checkTLS(doctorOptions{CertFile: cert, KeyFile: key, AdvertiseIP: "192.168.99.10"})
	if c.Status != doctorWarn {
		t.Fatalf("covered + expiring = %s (%s), want WARN", c.Status, c.Detail)
	}
	if !strings.Contains(c.Detail, "expires in") || !strings.Contains(c.Detail, "renew within 7 days") {
		t.Fatalf("covered + expiring detail %q missing expiry warning", c.Detail)
	}
	if strings.Contains(c.Detail, "do not cover") {
		t.Fatalf("covered + expiring detail %q must not claim missing SAN coverage", c.Detail)
	}

	// Auto missing SAN + expiring soon (when a LAN IP is discovered):
	// WARN carrying both the auto SAN text and the expiry warning.
	cert, key = writeDoctorTestCert(t, notBefore, expiringSoon,
		[]string{"localhost"}, []net.IP{net.ParseIP("127.0.0.1")})
	c = checkTLS(doctorOptions{CertFile: cert, KeyFile: key})
	if autoIP, _ := effectiveAdvertiseIPForCert(""); autoIP != nil && !autoIP.Equal(net.ParseIP("127.0.0.1")) {
		if c.Status != doctorWarn {
			t.Fatalf("auto missing + expiring = %s (%s), want WARN", c.Status, c.Detail)
		}
		for _, want := range []string{"auto-discovered LAN IP " + autoIP.String(), "expires in", "renew within 7 days"} {
			if !strings.Contains(c.Detail, want) {
				t.Fatalf("auto missing + expiring detail %q missing %q", c.Detail, want)
			}
		}
	} else if c.Status != doctorWarn || !strings.Contains(c.Detail, "expires in") {
		// No (uncovered) auto LAN IP on this host: the expiry warning
		// alone must still surface.
		t.Fatalf("auto expiring with no uncovered LAN IP = %s (%s), want WARN expiry", c.Status, c.Detail)
	}

	// IPv6 explicit missing + expiring: bracketed https literal and
	// both warnings together.
	cert, key = writeDoctorTestCert(t, notBefore, expiringSoon,
		[]string{"localhost"}, []net.IP{net.ParseIP("127.0.0.1")})
	c = checkTLS(doctorOptions{CertFile: cert, KeyFile: key, AdvertiseIP: "fd00::99"})
	if c.Status != doctorFail {
		t.Fatalf("ipv6 explicit missing + expiring = %s (%s), want FAIL", c.Status, c.Detail)
	}
	for _, want := range []string{"https://[fd00::99]", "expires in", "renew within 7 days"} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("ipv6 missing + expiring detail %q missing %q", c.Detail, want)
		}
	}
	if strings.Contains(c.Detail, "https://fd00::99") {
		t.Fatalf("ipv6 detail %q contains unbracketed https literal", c.Detail)
	}
}

// writeFakeAssetCache lays out a minimal well-formed cache under root with
// the given bodies (one origin subdir, content-addressed blobs + index),
// returning the entry count and total indexed bytes.
func writeFakeAssetCache(t *testing.T, root string, bodies map[string][]byte) (int64, int64) {
	t.Helper()
	originDir := filepath.Join(root, "0123456789abcdef")
	if err := os.MkdirAll(originDir, 0o700); err != nil {
		t.Fatal(err)
	}
	idx := make(map[string]assetcache.Entry, len(bodies))
	var total int64
	for rawURL, body := range bodies {
		sum := sha256.Sum256(body)
		name := hex.EncodeToString(sum[:])
		if err := os.WriteFile(filepath.Join(originDir, name), body, 0o600); err != nil {
			t.Fatal(err)
		}
		idx[rawURL] = assetcache.Entry{URL: rawURL, File: name, SHA256: name, Bytes: int64(len(body))}
		total += int64(len(body))
	}
	raw, err := json.Marshal(idx)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(originDir, "index.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return int64(len(bodies)), total
}

func TestCheckAssetCacheMissingAndEmptyWarnNotFail(t *testing.T) {
	// Missing dir (writable parent): WARN with remediation, exists=false
	// in the structured status — never a doctor FAIL on its own.
	missing := filepath.Join(t.TempDir(), "no-cache-here")
	c := checkAssetCache(missing)
	if c.ID != "asset-cache" || c.Name != "Asset cache" || c.Status != doctorWarn {
		t.Fatalf("missing cache check = %+v, want WARN asset-cache", c)
	}
	if c.AssetCache == nil || c.AssetCache.Dir != missing || c.AssetCache.Exists || !c.AssetCache.Writable ||
		c.AssetCache.EntryCount != 0 || c.AssetCache.TotalBytes != 0 || c.AssetCache.OrphanedTempFiles != 0 {
		t.Fatalf("missing cache structured status = %+v", c.AssetCache)
	}
	for _, want := range []string{missing, "exists: false", "writable: true", "opencloudxr prefetch"} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("missing cache detail %q missing %q", c.Detail, want)
		}
	}
	if !strings.Contains(c.AssetCache.Remediation, "opencloudxr prefetch") {
		t.Fatalf("missing cache remediation = %q, want prefetch hint", c.AssetCache.Remediation)
	}
	if doctorOverall([]doctorCheck{c}) == doctorFail {
		t.Fatalf("empty/missing cache alone must not FAIL doctor overall: %s", c.Detail)
	}

	// Existing but empty dir: same WARN verdict, exists=true.
	empty := t.TempDir()
	c = checkAssetCache(empty)
	if c.Status != doctorWarn || c.AssetCache == nil || !c.AssetCache.Exists || !c.AssetCache.Writable {
		t.Fatalf("empty cache check = (%s, %+v), want WARN exists/writable", c.Status, c.AssetCache)
	}
	if !strings.Contains(c.Detail, "empty") || !strings.Contains(c.Detail, "opencloudxr prefetch") {
		t.Fatalf("empty cache detail = %q, want empty + prefetch remediation", c.Detail)
	}

	// No flag: the OPENCLOUDXR_ASSET_CACHE_DIR env default resolves the
	// same way prefetch resolves it.
	envDir := filepath.Join(t.TempDir(), "env-cache")
	t.Setenv(assetcache.EnvCacheDir, envDir)
	c = checkAssetCache("")
	if c.AssetCache == nil || c.AssetCache.Dir != envDir {
		t.Fatalf("env-defaulted cache dir = %+v, want %s", c.AssetCache, envDir)
	}
}

func TestCheckAssetCachePopulatedPassesWithCounts(t *testing.T) {
	root := t.TempDir()
	bodies := map[string][]byte{
		"http://127.0.0.1:5173/a.glb": []byte("alpha glb bytes"),
		"http://127.0.0.1:5173/b.glb": []byte("beta glb bytes, longer"),
	}
	entries, total := writeFakeAssetCache(t, root, bodies)
	c := checkAssetCache(root)
	if c.Status != doctorPass {
		t.Fatalf("populated cache = %s (%s), want PASS", c.Status, c.Detail)
	}
	if c.AssetCache.EntryCount != entries || c.AssetCache.TotalBytes != total ||
		c.AssetCache.OrphanedTempFiles != 0 || c.AssetCache.CorruptEntries != 0 || c.AssetCache.CorruptIndexes != 0 {
		t.Fatalf("structured status = %+v, want entries=%d total=%d clean", c.AssetCache, entries, total)
	}
	for _, want := range []string{root, "exists: true", "writable: true",
		"entries: 2", "orphaned_temp_files: 0"} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("populated detail %q missing %q", c.Detail, want)
		}
	}
}

func TestCheckAssetCacheOrphanedTempsWarn(t *testing.T) {
	root := t.TempDir()
	writeFakeAssetCache(t, root, map[string][]byte{
		"http://127.0.0.1:5173/a.glb": []byte("kept body"),
	})
	originDir := filepath.Join(root, "0123456789abcdef")
	for _, tmp := range []string{"index-123.tmp", "dl-456.part", "leftover.tmp"} {
		if err := os.WriteFile(filepath.Join(originDir, tmp), []byte("partial"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	c := checkAssetCache(root)
	if c.Status != doctorWarn {
		t.Fatalf("orphaned temps = %s (%s), want WARN (not FAIL)", c.Status, c.Detail)
	}
	if c.AssetCache.OrphanedTempFiles != 3 || c.AssetCache.EntryCount != 1 {
		t.Fatalf("structured status = %+v, want 3 orphaned temps, 1 entry", c.AssetCache)
	}
	for _, want := range []string{"orphaned_temp_files: 3", "interrupted"} {
		if !strings.Contains(c.Detail, want) {
			t.Fatalf("orphaned detail %q missing %q", c.Detail, want)
		}
	}
}

// A .part file locked by a running download (serve --url / prefetch holds
// a lock on its own .part file while streaming) is live work, not a
// leftover: doctor must exclude it from the orphan count, must not warn
// that it is safe to remove, and must not delete anything. An unlocked
// .part in the same cache still warns as orphaned.
func TestCheckAssetCacheLockedPartIsNotOrphaned(t *testing.T) {
	root := t.TempDir()
	writeFakeAssetCache(t, root, map[string][]byte{
		"http://127.0.0.1:5173/a.glb": []byte("kept body"),
	})
	originDir := filepath.Join(root, "0123456789abcdef")
	livePart := filepath.Join(originDir, "dl-live.part")
	if err := os.WriteFile(livePart, []byte("streaming"), 0o600); err != nil {
		t.Fatal(err)
	}
	release := holdLockedPartForDoctorTest(t, livePart)

	// Only the live download's .part: no orphan warning at all.
	c := checkAssetCache(root)
	if c.Status != doctorPass {
		t.Fatalf("cache with only a locked .part = %s (%s), want PASS", c.Status, c.Detail)
	}
	if c.AssetCache.OrphanedTempFiles != 0 || c.AssetCache.ActiveTempFiles != 1 {
		t.Fatalf("structured status = %+v, want 0 orphaned, 1 active", c.AssetCache)
	}
	for _, banned := range []string{"safe to remove", "interrupted", "orphaned temporary"} {
		if strings.Contains(c.Detail, banned) {
			t.Fatalf("locked .part detail %q must not contain %q", c.Detail, banned)
		}
	}
	if !strings.Contains(c.Detail, "in use by a running download") {
		t.Fatalf("locked .part detail %q missing in-use note", c.Detail)
	}
	if _, err := os.Stat(livePart); err != nil {
		t.Fatalf("doctor disturbed the live .part file: %v", err)
	}

	// Add a genuinely abandoned .part next to the live one: only the
	// abandoned one counts (and warns) as orphaned.
	deadPart := filepath.Join(originDir, "dl-abandoned.part")
	if err := os.WriteFile(deadPart, []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}
	c = checkAssetCache(root)
	if c.Status != doctorWarn {
		t.Fatalf("locked + unlocked .part = %s (%s), want WARN", c.Status, c.Detail)
	}
	if c.AssetCache.OrphanedTempFiles != 1 || c.AssetCache.ActiveTempFiles != 1 {
		t.Fatalf("structured status = %+v, want 1 orphaned, 1 active", c.AssetCache)
	}
	if !strings.Contains(c.Detail, "orphaned_temp_files: 1") || !strings.Contains(c.Detail, "interrupted") {
		t.Fatalf("mixed detail %q missing the orphan warning for the unlocked file", c.Detail)
	}
	for _, p := range []string{livePart, deadPart} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("doctor deleted temporary file %s: %v", p, err)
		}
	}

	// Once the download releases its lock, its .part is provably free
	// and doctor counts it as orphaned like any other leftover.
	release()
	c = checkAssetCache(root)
	if c.Status != doctorWarn || c.AssetCache.OrphanedTempFiles != 2 || c.AssetCache.ActiveTempFiles != 0 {
		t.Fatalf("after release = %s (%+v), want WARN with 2 orphaned, 0 active", c.Status, c.AssetCache)
	}
}

func TestCheckAssetCacheCorruptFails(t *testing.T) {
	// Corrupt index: FAIL (the cache would be rebuilt empty on open, but
	// only after discarding every indexed entry, so doctor surfaces it).
	root := t.TempDir()
	originDir := filepath.Join(root, "0123456789abcdef")
	if err := os.MkdirAll(originDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(originDir, "index.json"), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	c := checkAssetCache(root)
	if c.Status != doctorFail || c.AssetCache.CorruptIndexes != 1 {
		t.Fatalf("corrupt index = %s (%+v), want FAIL corrupt_indexes=1", c.Status, c.AssetCache)
	}
	if !strings.Contains(c.Detail, "corrupt") {
		t.Fatalf("corrupt index detail = %q, want corrupt named", c.Detail)
	}

	// Index entry whose blob is missing/wrong-sized: FAIL corrupt entry.
	root = t.TempDir()
	writeFakeAssetCache(t, root, map[string][]byte{
		"http://127.0.0.1:5173/a.glb": []byte("doomed body"),
		"http://127.0.0.1:5173/b.glb": []byte("short"),
	})
	// Shrink a.glb's blob so its indexed size no longer matches.
	sum := sha256.Sum256([]byte("doomed body"))
	blob := filepath.Join(root, "0123456789abcdef", hex.EncodeToString(sum[:]))
	if err := os.WriteFile(blob, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	c = checkAssetCache(root)
	if c.Status != doctorFail || c.AssetCache.CorruptEntries != 1 {
		t.Fatalf("size-mismatched blob = %s (%+v: %s), want FAIL corrupt_entries=1", c.Status, c.AssetCache, c.Detail)
	}
}

func TestCheckAssetCacheNotADirectoryAndUnwritableFail(t *testing.T) {
	// A regular file at the cache path: FAIL.
	filePath := filepath.Join(t.TempDir(), "cache-is-a-file")
	if err := os.WriteFile(filePath, []byte("not a dir"), 0o600); err != nil {
		t.Fatal(err)
	}
	c := checkAssetCache(filePath)
	if c.Status != doctorFail || c.AssetCache == nil || !c.AssetCache.Exists {
		t.Fatalf("file-as-cache = %s (%+v), want FAIL exists", c.Status, c.AssetCache)
	}
	if !strings.Contains(c.Detail, "not a directory") {
		t.Fatalf("file-as-cache detail = %q, want not-a-directory", c.Detail)
	}

	// Read-only dir: FAIL unwritable. Root bypasses mode bits with a
	// real create probe, so skip when running as root.
	if os.Geteuid() == 0 {
		t.Skip("root ignores directory write permission bits")
	}
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits are not meaningful on Windows")
	}
	ro := t.TempDir()
	if err := os.Chmod(ro, 0o500); err != nil {
		t.Skipf("chmod unavailable: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(ro, 0o700) })
	c = checkAssetCache(ro)
	if c.Status != doctorFail || c.AssetCache.Writable {
		t.Fatalf("read-only cache dir = %s (%+v), want FAIL not writable", c.Status, c.AssetCache)
	}
	if !strings.Contains(c.Detail, "not writable") {
		t.Fatalf("read-only detail = %q, want not-writable guidance", c.Detail)
	}
}
