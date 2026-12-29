package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simnova/open-cloudxr/internal/transport"
)

var clinicTokenRe = regexp.MustCompile(`^[0-9a-f]{64}$`)

var clinicFileNames = []string{"ca.crt", "ca.key", "server.crt", "server.key", "session.token", "metrics.token"}

// runInitClinicCapture invokes init-clinic with captured writers so tests can
// assert no secret ever reaches stdout/stderr.
func runInitClinicCapture(args ...string) (stdout, stderr string, err error) {
	var outBuf, errBuf bytes.Buffer
	err = initClinicMain(args, &outBuf, &errBuf)
	return outBuf.String(), errBuf.String(), err
}

func clinicDir(t *testing.T) string {
	t.Helper()
	return filepath.Join(t.TempDir(), "clinic-config")
}

func parseClinicCert(t *testing.T, path string) *x509.Certificate {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "CERTIFICATE" {
		t.Fatalf("%s: no CERTIFICATE PEM block", path)
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatalf("parse %s: %v", path, err)
	}
	return cert
}

func parseClinicKey(t *testing.T, path string) *ecdsa.PrivateKey {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "PRIVATE KEY" {
		t.Fatalf("%s: no PRIVATE KEY PEM block", path)
	}
	priv, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		t.Fatalf("parse key %s: %v", path, err)
	}
	ecKey, ok := priv.(*ecdsa.PrivateKey)
	if !ok {
		t.Fatalf("%s: key is %T, want *ecdsa.PrivateKey", path, priv)
	}
	if ecKey.Params().BitSize != 256 {
		t.Fatalf("%s: key is %d bits, want P-256 (256)", path, ecKey.Params().BitSize)
	}
	return ecKey
}

func clinicCertHasDNS(cert *x509.Certificate, want string) bool {
	for _, dns := range cert.DNSNames {
		if dns == want {
			return true
		}
	}
	return false
}

func clinicCertHasIP(cert *x509.Certificate, want string) bool {
	ip := net.ParseIP(want)
	for _, san := range cert.IPAddresses {
		if san.Equal(ip) {
			return true
		}
	}
	return false
}

func assertClinicMode(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits are not meaningful on Windows")
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat %s: %v", path, err)
	}
	if got := info.Mode().Perm(); got != want {
		t.Fatalf("%s mode = %04o, want %04o", path, got, want)
	}
}

func snapshotClinicFiles(t *testing.T, dir string) map[string][]byte {
	t.Helper()
	snap := make(map[string][]byte, len(clinicFileNames))
	for _, name := range clinicFileNames {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		snap[name] = append([]byte(nil), data...)
	}
	return snap
}

func verifyClinicLeaf(t *testing.T, ca, leaf *x509.Certificate, dnsName string) {
	t.Helper()
	roots := x509.NewCertPool()
	roots.AddCert(ca)
	if _, err := leaf.Verify(x509.VerifyOptions{
		Roots:       roots,
		DNSName:     dnsName,
		KeyUsages:   []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		CurrentTime: time.Now(),
	}); err != nil {
		t.Fatalf("leaf verify (DNSName %q): %v", dnsName, err)
	}
}

func TestInitClinicDefaultsMatchSpec(t *testing.T) {
	if initClinicDefaultDir != "./clinic-config" {
		t.Fatalf("default dir = %q, want ./clinic-config", initClinicDefaultDir)
	}
	if initClinicDefaultCADays != 825 {
		t.Fatalf("default --ca-days = %d, want 825", initClinicDefaultCADays)
	}
	if initClinicDefaultLeafDays != 90 {
		t.Fatalf("default --leaf-days = %d, want 90", initClinicDefaultLeafDays)
	}
}

func TestInitClinicGeneratesValidChainFilesAndSummary(t *testing.T) {
	dir := clinicDir(t)
	certPath := filepath.Join(dir, "server.crt")
	keyPath := filepath.Join(dir, "server.key")
	sessionPath := filepath.Join(dir, "session.token")
	metricsPath := filepath.Join(dir, "metrics.token")

	stdout, stderr, err := runInitClinicCapture(
		"--dir", dir,
		"--dns", "clinic.test,mac-clinic.lan,localhost",
		"--ip", "192.168.99.7,10.99.0.5,100.99.0.5,fd00::99,fe80::99",
	)
	if err != nil {
		t.Fatalf("init-clinic: %v (stderr: %s)", err, stderr)
	}
	if stderr != "" {
		t.Fatalf("success wrote to stderr: %q", stderr)
	}

	// Modes: dir 0700, certs 0644, keys/tokens 0600.
	assertClinicMode(t, dir, 0o700)
	assertClinicMode(t, filepath.Join(dir, "ca.crt"), 0o644)
	assertClinicMode(t, certPath, 0o644)
	assertClinicMode(t, filepath.Join(dir, "ca.key"), 0o600)
	assertClinicMode(t, keyPath, 0o600)
	assertClinicMode(t, sessionPath, 0o600)
	assertClinicMode(t, metricsPath, 0o600)

	ca := parseClinicCert(t, filepath.Join(dir, "ca.crt"))
	leaf := parseClinicCert(t, certPath)
	caKey := parseClinicKey(t, filepath.Join(dir, "ca.key"))
	leafKey := parseClinicKey(t, keyPath)

	// Keys match their certificates.
	assertKeyMatchesCert(t, "ca.key", ca, caKey)
	assertKeyMatchesCert(t, "server.key", leaf, leafKey)

	// CA constraints.
	if !ca.IsCA || !ca.BasicConstraintsValid {
		t.Fatalf("CA IsCA=%v BasicConstraintsValid=%v, want true/true", ca.IsCA, ca.BasicConstraintsValid)
	}
	if ca.MaxPathLen != 0 || !ca.MaxPathLenZero {
		t.Fatalf("CA MaxPathLen=%d MaxPathLenZero=%v, want 0/true", ca.MaxPathLen, ca.MaxPathLenZero)
	}
	if want := x509.KeyUsageCertSign | x509.KeyUsageCRLSign; ca.KeyUsage != want {
		t.Fatalf("CA KeyUsage = %v, want CertSign|CRLSign (%v)", ca.KeyUsage, want)
	}
	if ca.SerialNumber.Sign() <= 0 || ca.SerialNumber.BitLen() != 128 {
		t.Fatalf("CA serial sign=%d bitlen=%d, want positive 128-bit", ca.SerialNumber.Sign(), ca.SerialNumber.BitLen())
	}
	if d := ca.NotAfter.Sub(ca.NotBefore); d < 825*24*time.Hour || d >= 826*24*time.Hour {
		t.Fatalf("CA lifetime = %s, want ~825 days", d)
	}

	// Leaf constraints.
	if leaf.IsCA || !leaf.BasicConstraintsValid {
		t.Fatalf("leaf IsCA=%v BasicConstraintsValid=%v, want false/true", leaf.IsCA, leaf.BasicConstraintsValid)
	}
	if want := x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment; leaf.KeyUsage != want {
		t.Fatalf("leaf KeyUsage = %v, want DigitalSignature|KeyEncipherment (%v)", leaf.KeyUsage, want)
	}
	if len(leaf.ExtKeyUsage) != 1 || leaf.ExtKeyUsage[0] != x509.ExtKeyUsageServerAuth {
		t.Fatalf("leaf ExtKeyUsage = %v, want [ServerAuth]", leaf.ExtKeyUsage)
	}
	if leaf.SerialNumber.Sign() <= 0 || leaf.SerialNumber.BitLen() != 128 {
		t.Fatalf("leaf serial sign=%d bitlen=%d, want positive 128-bit", leaf.SerialNumber.Sign(), leaf.SerialNumber.BitLen())
	}
	if leaf.SerialNumber.Cmp(ca.SerialNumber) == 0 {
		t.Fatal("CA and leaf serials must differ")
	}
	if d := leaf.NotAfter.Sub(leaf.NotBefore); d < 90*24*time.Hour || d >= 91*24*time.Hour {
		t.Fatalf("leaf lifetime = %s, want ~90 days", d)
	}
	if leaf.NotAfter.After(ca.NotAfter) {
		t.Fatal("leaf outlives CA")
	}

	// Leaf SANs: localhost + flagged DNS; loopback + flagged private IPs.
	for _, dns := range []string{"localhost", "clinic.test", "mac-clinic.lan"} {
		if !clinicCertHasDNS(leaf, dns) {
			t.Fatalf("leaf DNS SANs %v missing %q", leaf.DNSNames, dns)
		}
	}
	localhostCount := 0
	for _, dns := range leaf.DNSNames {
		if dns == "localhost" {
			localhostCount++
		}
	}
	if localhostCount != 1 {
		t.Fatalf("leaf has %d localhost SANs, want exactly 1 (DNSNames=%v)", localhostCount, leaf.DNSNames)
	}
	for _, ip := range []string{"127.0.0.1", "::1", "192.168.99.7", "10.99.0.5", "100.99.0.5", "fd00::99", "fe80::99"} {
		if !clinicCertHasIP(leaf, ip) {
			t.Fatalf("leaf IP SANs %v missing %s", leaf.IPAddresses, ip)
		}
	}

	// Chain: leaf signed by CA, verifies for ServerAuth by DNS and IP.
	if err = leaf.CheckSignatureFrom(ca); err != nil {
		t.Fatalf("leaf.CheckSignatureFrom(CA): %v", err)
	}
	verifyClinicLeaf(t, ca, leaf, "localhost")
	verifyClinicLeaf(t, ca, leaf, "192.168.99.7")
	verifyClinicLeaf(t, ca, leaf, "clinic.test")

	// Tokens: 64 lowercase hex chars (32 bytes), distinct.
	sessionRaw, err := os.ReadFile(sessionPath)
	if err != nil {
		t.Fatal(err)
	}
	metricsRaw, err := os.ReadFile(metricsPath)
	if err != nil {
		t.Fatal(err)
	}
	sessionTok := strings.TrimSpace(string(sessionRaw))
	metricsTok := strings.TrimSpace(string(metricsRaw))
	for name, tok := range map[string]string{"session": sessionTok, "metrics": metricsTok} {
		if !clinicTokenRe.MatchString(tok) {
			t.Fatalf("%s token %q is not 64 lowercase hex chars", name, tok)
		}
		raw, derr := hex.DecodeString(tok)
		if derr != nil || len(raw) != 32 {
			t.Fatalf("%s token decodes to %d bytes (err %v), want 32", name, len(raw), derr)
		}
	}
	if sessionTok == metricsTok {
		t.Fatal("session and metrics tokens must differ")
	}

	// No secrets in stdout/stderr: raw tokens or PEM private-key bytes.
	combined := stdout + stderr
	for _, secret := range []string{sessionTok, metricsTok,
		string(mustReadClinic(t, filepath.Join(dir, "ca.key"))),
		string(mustReadClinic(t, keyPath))} {
		if secret != "" && strings.Contains(combined, secret) {
			t.Fatal("init-clinic output leaked a token or private key")
		}
	}
	if strings.Contains(combined, "BEGIN PRIVATE KEY") || strings.Contains(combined, "BEGIN EC PRIVATE KEY") {
		t.Fatal("init-clinic output leaked PEM private-key material")
	}

	// Summary: full paths + modes, Quest steps, exact doctor/serve commands.
	for _, name := range clinicFileNames {
		if !strings.Contains(stdout, filepath.Join(dir, name)) {
			t.Fatalf("summary missing generated path for %s:\n%s", name, stdout)
		}
	}
	for _, want := range []string{"0644", "0600", "NEVER copy to Quest 3", "never leaves", "Install a certificate", "CA certificate", "ca.crt"} {
		if !strings.Contains(stdout, want) {
			t.Fatalf("summary missing %q:\n%s", want, stdout)
		}
	}
	doctorCmd := "opencloudxr doctor --cert " + certPath + " --key " + keyPath + " --token-file " + sessionPath
	if !strings.Contains(stdout, doctorCmd) {
		t.Fatalf("summary missing exact doctor command %q:\n%s", doctorCmd, stdout)
	}
	serveCmd := "opencloudxr serve --cert " + certPath + " --key " + keyPath + " --token-file " + sessionPath + " --no-trace"
	if !strings.Contains(stdout, serveCmd) {
		t.Fatalf("summary missing exact serve command %q:\n%s", serveCmd, stdout)
	}

	// Generated files pass doctor's TLS & auth checks (and serve's resolve),
	// unless an auto-discovered LAN IP is uncovered by the leaf's IP SANs:
	// DNS SANs cannot validate the IP-literal URL, so that case WARNs.
	// PASS when no (uncovered) LAN IP is discovered.
	tlsCheck := checkTLS(doctorOptions{CertFile: certPath, KeyFile: keyPath})
	if autoIP, _ := effectiveAdvertiseIPForCert(""); autoIP != nil && !certHasIP(leaf.IPAddresses, autoIP) {
		if tlsCheck.Status != doctorWarn {
			t.Fatalf("doctor TLS check = %s (%s), want WARN for uncovered auto LAN IP %s", tlsCheck.Status, tlsCheck.Detail, autoIP)
		}
	} else if tlsCheck.Status != doctorPass {
		t.Fatalf("doctor TLS check = %s (%s), want PASS", tlsCheck.Status, tlsCheck.Detail)
	}
	tok, origin, mode, known, err := inspectSessionToken("", sessionPath)
	if err != nil {
		t.Fatalf("inspectSessionToken: %v", err)
	}
	authCheck := checkAuth(doctorOptions{
		CertFile: certPath, KeyFile: keyPath,
		Token: tok, TokenOrigin: origin, TokenFileMode: mode, TokenFileModeKnown: known,
	})
	if authCheck.Status != doctorPass {
		t.Fatalf("doctor auth check = %s (%s), want PASS", authCheck.Status, authCheck.Detail)
	}
	resolved, resolvedOrigin, err := resolveSessionToken("", sessionPath)
	if err != nil || resolved != sessionTok || resolvedOrigin != tokenOriginFile {
		t.Fatalf("resolveSessionToken = (%q,%v,%v), want generated token from file", resolved, resolvedOrigin, err)
	}
	if strings.Contains(tlsCheck.Detail+authCheck.Detail, sessionTok) {
		t.Fatal("doctor check detail leaked the session token")
	}
}

func mustReadClinic(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return data
}

func assertKeyMatchesCert(t *testing.T, name string, cert *x509.Certificate, key *ecdsa.PrivateKey) {
	t.Helper()
	certDER, err := x509.MarshalPKIXPublicKey(cert.PublicKey)
	if err != nil {
		t.Fatalf("%s: marshal cert public key: %v", name, err)
	}
	keyDER, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatalf("%s: marshal key public key: %v", name, err)
	}
	if !bytes.Equal(certDER, keyDER) {
		t.Fatalf("%s: private key does not match certificate public key", name)
	}
}

func TestInitClinicSecondRunWithoutForceFailsAndLeavesBytesUnchanged(t *testing.T) {
	dir := clinicDir(t)
	args := []string{"--dir", dir, "--dns", "clinic.test"}
	stdout, stderr, err := runInitClinicCapture(args...)
	if err != nil {
		t.Fatalf("first run: %v (stderr %s)", err, stderr)
	}
	_ = stdout
	before := snapshotClinicFiles(t, dir)
	oldSession := strings.TrimSpace(string(before["session.token"]))
	oldMetrics := strings.TrimSpace(string(before["metrics.token"]))

	out2, errOut2, err := runInitClinicCapture(args...)
	if err == nil {
		t.Fatal("second run without --force must fail")
	}
	if !strings.Contains(strings.ToLower(err.Error()), "refusing to overwrite") {
		t.Fatalf("second run error = %v, want refusal to overwrite", err)
	}
	combined := out2 + errOut2 + err.Error()
	for _, secret := range []string{oldSession, oldMetrics} {
		if strings.Contains(combined, secret) {
			t.Fatal("refused second run leaked a token")
		}
	}

	for _, name := range clinicFileNames {
		after, rerr := os.ReadFile(filepath.Join(dir, name))
		if rerr != nil {
			t.Fatalf("read %s after refused run: %v", name, rerr)
		}
		if !bytes.Equal(before[name], after) {
			t.Fatalf("%s changed bytes on refused second run", name)
		}
	}
}

func TestInitClinicPreexistingFileBlocksRunAndNothingElseIsWritten(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "clinic-config")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := []byte("sentinel-do-not-touch")
	sentinelPath := filepath.Join(dir, "session.token")
	if err := os.WriteFile(sentinelPath, sentinel, 0o600); err != nil {
		t.Fatal(err)
	}

	_, _, err := runInitClinicCapture("--dir", dir)
	if err == nil {
		t.Fatal("run with pre-existing session.token must fail without --force")
	}
	got, rerr := os.ReadFile(sentinelPath)
	if rerr != nil {
		t.Fatal(rerr)
	}
	if !bytes.Equal(got, sentinel) {
		t.Fatalf("pre-existing session.token was modified: %q", got)
	}
	for _, name := range clinicFileNames {
		if name == "session.token" {
			continue
		}
		if _, serr := os.Lstat(filepath.Join(dir, name)); !os.IsNotExist(serr) {
			t.Fatalf("%s was written despite the refused run (stat err=%v)", name, serr)
		}
	}
	// The clinic dir itself is tightened to 0700 even when refused.
	assertClinicMode(t, dir, 0o700)
}

func TestInitClinicForceRotatesAllFiles(t *testing.T) {
	dir := clinicDir(t)
	args := []string{"--dir", dir, "--dns", "clinic.test", "--ip", "192.168.99.7"}
	if _, stderr, err := runInitClinicCapture(args...); err != nil {
		t.Fatalf("first run: %v (stderr %s)", err, stderr)
	}
	before := snapshotClinicFiles(t, dir)

	stdout, stderr, err := runInitClinicCapture(append(args, "--force")...)
	if err != nil {
		t.Fatalf("--force run: %v (stderr %s)", err, stderr)
	}
	after := snapshotClinicFiles(t, dir)
	for _, name := range clinicFileNames {
		if bytes.Equal(before[name], after[name]) {
			t.Fatalf("--force did not rotate %s", name)
		}
	}
	oldSession := strings.TrimSpace(string(before["session.token"]))
	newSession := strings.TrimSpace(string(after["session.token"]))
	newMetrics := strings.TrimSpace(string(after["metrics.token"]))
	if newSession == newMetrics {
		t.Fatal("rotated session and metrics tokens must differ")
	}
	if !clinicTokenRe.MatchString(newSession) || !clinicTokenRe.MatchString(newMetrics) {
		t.Fatalf("rotated tokens malformed: %q / %q", newSession, newMetrics)
	}
	if strings.Contains(stdout+stderr, newSession) || strings.Contains(stdout+stderr, newMetrics) {
		t.Fatal("--force output leaked a rotated token")
	}
	if newSession == oldSession {
		t.Fatal("--force did not rotate the session token value")
	}

	// Rotated chain still verifies and keeps correct modes.
	assertClinicMode(t, filepath.Join(dir, "ca.key"), 0o600)
	assertClinicMode(t, filepath.Join(dir, "server.crt"), 0o644)
	assertClinicMode(t, filepath.Join(dir, "session.token"), 0o600)
	ca := parseClinicCert(t, filepath.Join(dir, "ca.crt"))
	leaf := parseClinicCert(t, filepath.Join(dir, "server.crt"))
	verifyClinicLeaf(t, ca, leaf, "localhost")
	if leaf.SerialNumber.Cmp(ca.SerialNumber) == 0 {
		t.Fatal("rotated CA/leaf serials collide")
	}

	tlsCheck := checkTLS(doctorOptions{
		CertFile: filepath.Join(dir, "server.crt"),
		KeyFile:  filepath.Join(dir, "server.key"),
	})
	// As above: WARN when an auto-discovered LAN IP is uncovered by the
	// leaf (DNS cannot validate an IP literal), else PASS.
	if autoIP, _ := effectiveAdvertiseIPForCert(""); autoIP != nil && !certHasIP(leaf.IPAddresses, autoIP) {
		if tlsCheck.Status != doctorWarn {
			t.Fatalf("doctor TLS check after rotation = %s (%s), want WARN for uncovered auto LAN IP %s", tlsCheck.Status, tlsCheck.Detail, autoIP)
		}
	} else if tlsCheck.Status != doctorPass {
		t.Fatalf("doctor TLS check after rotation = %s (%s), want PASS", tlsCheck.Status, tlsCheck.Detail)
	}
}

func TestInitClinicRejectsPublicIPWithoutWritingFiles(t *testing.T) {
	publicIPs := []string{
		"8.8.8.8",
		"1.1.1.1",
		"203.0.113.10",
		"172.32.0.1",
		"100.128.0.1",
		"2606:4700:4700::1111",
		"2001:4860:4860::8888",
	}
	for _, ip := range publicIPs {
		t.Run(ip, func(t *testing.T) {
			dir := clinicDir(t)
			stdout, stderr, err := runInitClinicCapture("--dir", dir, "--ip", ip)
			if err == nil {
				t.Fatalf("--ip %s (public) must be rejected", ip)
			}
			if !strings.Contains(strings.ToLower(err.Error()), "public") {
				t.Fatalf("--ip %s error = %v, want clear publicly-routable message", ip, err)
			}
			if stdout != "" {
				t.Fatalf("rejected run printed summary to stdout: %q", stdout)
			}
			if strings.Contains(stderr, "BEGIN PRIVATE KEY") {
				t.Fatal("rejected run leaked key material to stderr")
			}
			if _, serr := os.Stat(dir); !os.IsNotExist(serr) {
				t.Fatalf("--ip %s rejection created %s (stat err=%v); no files may be written", ip, dir, serr)
			}
		})
	}

	t.Run("mixed valid and public", func(t *testing.T) {
		dir := clinicDir(t)
		_, _, err := runInitClinicCapture("--dir", dir, "--ip", "192.168.1.10,8.8.8.8")
		if err == nil {
			t.Fatal("mixed --ip with a public address must be rejected")
		}
		if _, serr := os.Stat(dir); !os.IsNotExist(serr) {
			t.Fatalf("mixed rejection created %s (stat err=%v)", dir, serr)
		}
	})

	t.Run("invalid ip string", func(t *testing.T) {
		dir := clinicDir(t)
		_, _, err := runInitClinicCapture("--dir", dir, "--ip", "not-an-ip")
		if err == nil || !strings.Contains(err.Error(), "invalid IP") {
			t.Fatalf("invalid --ip error = %v, want invalid IP error", err)
		}
		if _, serr := os.Stat(dir); !os.IsNotExist(serr) {
			t.Fatalf("invalid --ip rejection created %s (stat err=%v)", dir, serr)
		}
	})
}

func TestInitClinicRejectsLeafLongerThanCAWithoutWriting(t *testing.T) {
	dir := clinicDir(t)
	_, _, err := runInitClinicCapture("--dir", dir, "--ca-days", "10", "--leaf-days", "90")
	if err == nil {
		t.Fatal("--leaf-days > --ca-days must be rejected")
	}
	if _, serr := os.Stat(dir); !os.IsNotExist(serr) {
		t.Fatalf("rejected run created %s (stat err=%v)", dir, serr)
	}
}

func TestValidateClinicIPAllowlist(t *testing.T) {
	allowed := []string{
		"127.0.0.1", "::1",
		"10.0.0.1", "10.255.255.254",
		"172.16.0.1", "172.31.255.254",
		"192.168.0.1", "192.168.255.254",
		"100.64.0.1", "100.127.255.254",
		"fe80::1", "febf::1",
		"fc00::1", "fd00::1", "fdff::1",
	}
	for _, s := range allowed {
		ip := net.ParseIP(s)
		if ip == nil {
			t.Fatalf("ParseIP(%q) = nil", s)
		}
		if err := validateClinicIP(ip); err != nil {
			t.Errorf("validateClinicIP(%s) = %v, want allowed", s, err)
		}
	}

	rejected := []string{
		"8.8.8.8", "1.1.1.1", "11.0.0.1",
		"172.15.0.1", "172.32.0.1",
		"192.167.0.1",
		"100.63.255.255", "100.128.0.1",
		"169.254.1.1", // IPv4 link-local is not in the spec allowlist
		"0.0.0.0", "::",
		"224.0.0.1", "ff02::1",
		"2606:4700:4700::1111", "2001:db8::1",
	}
	for _, s := range rejected {
		ip := net.ParseIP(s)
		if ip == nil {
			t.Fatalf("ParseIP(%q) = nil", s)
		}
		if err := validateClinicIP(ip); err == nil {
			t.Errorf("validateClinicIP(%s) = nil, want rejected", s)
		}
	}
	if err := validateClinicIP(nil); err == nil {
		t.Error("validateClinicIP(nil) = nil, want rejected")
	}
}

func TestInitClinicConcurrentRunsCreateExactlyOneConsistentSet(t *testing.T) {
	dir := clinicDir(t)
	const runners = 8
	errs := make([]error, runners)
	var wg sync.WaitGroup
	for i := 0; i < runners; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			var outBuf, errBuf bytes.Buffer
			errs[i] = initClinicMain([]string{"--dir", dir}, &outBuf, &errBuf)
		}(i)
	}
	wg.Wait()

	ok := 0
	for _, err := range errs {
		if err == nil {
			ok++
		}
	}
	if ok != 1 {
		t.Fatalf("expected exactly 1 successful concurrent run, got %d (%v)", ok, errs)
	}

	// The surviving files must be one internally consistent CA/leaf/token set:
	// no loser may have rolled back or overwritten part of the winner's material.
	ca := parseClinicCert(t, filepath.Join(dir, "ca.crt"))
	leaf := parseClinicCert(t, filepath.Join(dir, "server.crt"))
	verifyClinicLeaf(t, ca, leaf, "localhost")

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	seen := make(map[string]bool, len(entries))
	for _, e := range entries {
		seen[e.Name()] = true
	}
	for _, name := range clinicFileNames {
		if !seen[name] {
			t.Fatalf("missing %s after concurrent runs (files: %v)", name, entries)
		}
	}
	if len(seen) != len(clinicFileNames) {
		t.Fatalf("unexpected files after concurrent runs: %v", entries)
	}
}

func clinicCertIPCount(cert *x509.Certificate, want string) int {
	ip := net.ParseIP(want)
	n := 0
	for _, san := range cert.IPAddresses {
		if san.Equal(ip) {
			n++
		}
	}
	return n
}

// parseClinicAdvertiseIP is the intersection of transport.ParseAdvertiseIP
// (rejects invalid/loopback/link-local) and the private-LAN invariant
// behind --ip (rejects publicly routable addresses).
func TestParseClinicAdvertiseIP(t *testing.T) {
	if ip, err := parseClinicAdvertiseIP(""); ip != nil || err != nil {
		t.Fatalf("parseClinicAdvertiseIP(empty) = (%v, %v), want (nil, nil)", ip, err)
	}
	allowed := map[string]string{
		"192.168.99.10": "192.168.99.10",
		"10.99.0.5":     "10.99.0.5",
		"172.31.0.5":    "172.31.0.5",
		"100.99.0.5":    "100.99.0.5", // RFC6598 CGNAT, as --ip allows
		"fd00::99":      "fd00::99",   // IPv6 ULA
		"[fd00::98]":    "fd00::98",   // bracketed IPv6, as ParseAdvertiseIP allows
	}
	for raw, want := range allowed {
		ip, err := parseClinicAdvertiseIP(raw)
		if err != nil || ip == nil || ip.String() != want {
			t.Fatalf("parseClinicAdvertiseIP(%q) = (%v, %v), want (%s, nil)", raw, ip, err, want)
		}
	}
	rejected := []struct {
		raw     string
		wantErr string
	}{
		{"8.8.8.8", "public"},
		{"1.1.1.1", "public"},
		{"203.0.113.10", "public"},
		{"2606:4700:4700::1111", "public"},
		{"127.0.0.1", "loopback"},
		{"::1", "loopback"},
		{"169.254.1.1", "link-local"},
		{"fe80::1", "link-local"}, // link-local is fine for --ip, never for --advertise-ip
		{"0.0.0.0", "unicast"},
		{"224.0.0.1", "unicast"},
		{"not-an-ip", "invalid advertise IP"},
		{"192.168.1.1:443", "invalid advertise IP"},
		{"clinic.local", "invalid advertise IP"},
	}
	for _, tc := range rejected {
		ip, err := parseClinicAdvertiseIP(tc.raw)
		if err == nil || ip != nil {
			t.Fatalf("parseClinicAdvertiseIP(%q) = (%v, %v), want (nil, error)", tc.raw, ip, err)
		}
		if !strings.Contains(err.Error(), tc.wantErr) {
			t.Fatalf("parseClinicAdvertiseIP(%q) err = %v, want substring %q", tc.raw, err, tc.wantErr)
		}
		if !strings.Contains(err.Error(), "--advertise-ip") {
			t.Fatalf("parseClinicAdvertiseIP(%q) err = %v, want it to name --advertise-ip", tc.raw, err)
		}
	}
}

func TestInitClinicAdvertiseIPFlagEnvAndSAN(t *testing.T) {
	// Explicit --advertise-ip joins the leaf IP SANs.
	t.Run("flag", func(t *testing.T) {
		t.Setenv(transport.AdvertiseIPEnv, "")
		dir := clinicDir(t)
		stdout, stderr, err := runInitClinicCapture("--dir", dir, "--advertise-ip", "192.168.99.10")
		if err != nil {
			t.Fatalf("init-clinic --advertise-ip: %v (stderr: %s)", err, stderr)
		}
		leaf := parseClinicCert(t, filepath.Join(dir, "server.crt"))
		if !clinicCertHasIP(leaf, "192.168.99.10") {
			t.Fatalf("leaf IP SANs %v missing --advertise-ip 192.168.99.10", leaf.IPAddresses)
		}
		if !strings.Contains(stdout, "192.168.99.10") {
			t.Fatalf("summary missing advertised IP SAN:\n%s", stdout)
		}
	})

	// With no flag, OPENCLOUDXR_ADVERTISE_IP supplies the default.
	t.Run("env default", func(t *testing.T) {
		t.Setenv(transport.AdvertiseIPEnv, "192.168.99.9")
		dir := clinicDir(t)
		_, stderr, err := runInitClinicCapture("--dir", dir)
		if err != nil {
			t.Fatalf("init-clinic with env advertise IP: %v (stderr: %s)", err, stderr)
		}
		leaf := parseClinicCert(t, filepath.Join(dir, "server.crt"))
		if !clinicCertHasIP(leaf, "192.168.99.9") {
			t.Fatalf("leaf IP SANs %v missing env --advertise-ip 192.168.99.9", leaf.IPAddresses)
		}
	})

	// IPv6 ULA advertise IPs are included (bracketed form also accepted).
	t.Run("ipv6 ula", func(t *testing.T) {
		t.Setenv(transport.AdvertiseIPEnv, "")
		dir := clinicDir(t)
		_, stderr, err := runInitClinicCapture("--dir", dir, "--advertise-ip", "[fd00::99]")
		if err != nil {
			t.Fatalf("init-clinic --advertise-ip [fd00::99]: %v (stderr: %s)", err, stderr)
		}
		leaf := parseClinicCert(t, filepath.Join(dir, "server.crt"))
		if !clinicCertHasIP(leaf, "fd00::99") {
			t.Fatalf("leaf IP SANs %v missing fd00::99", leaf.IPAddresses)
		}
	})

	// The advertised IP is deduplicated against --ip entries.
	t.Run("dedup with --ip", func(t *testing.T) {
		t.Setenv(transport.AdvertiseIPEnv, "")
		dir := clinicDir(t)
		_, stderr, err := runInitClinicCapture("--dir", dir,
			"--advertise-ip", "192.168.99.7",
			"--ip", "192.168.99.7,192.168.99.7,10.99.0.5")
		if err != nil {
			t.Fatalf("init-clinic dedup: %v (stderr: %s)", err, stderr)
		}
		leaf := parseClinicCert(t, filepath.Join(dir, "server.crt"))
		if got := clinicCertIPCount(leaf, "192.168.99.7"); got != 1 {
			t.Fatalf("leaf has %d SANs for 192.168.99.7, want exactly 1 (IPAddresses=%v)", got, leaf.IPAddresses)
		}
		if got := clinicCertIPCount(leaf, "10.99.0.5"); got != 1 {
			t.Fatalf("leaf has %d SANs for 10.99.0.5, want exactly 1", got)
		}
	})

	// ... and against auto-detected LAN IPs already in the SAN set.
	t.Run("dedup with detected", func(t *testing.T) {
		t.Setenv(transport.AdvertiseIPEnv, "")
		eps := transport.RankLANEndpoints(transport.DiscoverLANEndpoints())
		if len(eps) == 0 {
			t.Skip("no LAN endpoint on this host to deduplicate against")
		}
		detected := eps[0].IP.String()
		dir := clinicDir(t)
		_, stderr, err := runInitClinicCapture("--dir", dir, "--advertise-ip", detected, "--ip", detected)
		if err != nil {
			t.Fatalf("init-clinic detected dedup: %v (stderr: %s)", err, stderr)
		}
		leaf := parseClinicCert(t, filepath.Join(dir, "server.crt"))
		if got := clinicCertIPCount(leaf, detected); got != 1 {
			t.Fatalf("leaf has %d SANs for detected %s, want exactly 1 (IPAddresses=%v)", got, detected, leaf.IPAddresses)
		}
	})
}

func TestInitClinicRejectsInvalidAdvertiseIPWithoutWritingFiles(t *testing.T) {
	rejected := []struct {
		name    string
		args    []string
		env     string
		wantErr string
	}{
		{"public ipv4 flag", []string{"--advertise-ip", "8.8.8.8"}, "", "public"},
		{"public ipv6 flag", []string{"--advertise-ip", "2606:4700:4700::1111"}, "", "public"},
		{"loopback flag", []string{"--advertise-ip", "127.0.0.1"}, "", "loopback"},
		{"ipv6 loopback flag", []string{"--advertise-ip", "::1"}, "", "loopback"},
		{"link-local ipv4 flag", []string{"--advertise-ip", "169.254.1.1"}, "", "link-local"},
		{"link-local ipv6 flag", []string{"--advertise-ip", "fe80::1"}, "", "link-local"},
		{"invalid flag", []string{"--advertise-ip", "not-an-ip"}, "", "invalid advertise IP"},
		{"public env default", nil, "8.8.8.8", "public"},
		{"invalid env default", nil, "bogus", "invalid advertise IP"},
		{"loopback env default", nil, "127.0.0.1", "loopback"},
	}
	for _, tc := range rejected {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv(transport.AdvertiseIPEnv, tc.env)
			dir := clinicDir(t)
			args := append([]string{"--dir", dir}, tc.args...)
			stdout, stderr, err := runInitClinicCapture(args...)
			if err == nil {
				t.Fatalf("%s: must be rejected", tc.name)
			}
			if !strings.Contains(strings.ToLower(err.Error()), strings.ToLower(tc.wantErr)) {
				t.Fatalf("%s error = %v, want substring %q", tc.name, err, tc.wantErr)
			}
			if !strings.Contains(err.Error(), "--advertise-ip") {
				t.Fatalf("%s error = %v, want it to name --advertise-ip", tc.name, err)
			}
			if stdout != "" {
				t.Fatalf("%s: rejected run printed summary to stdout: %q", tc.name, stdout)
			}
			if strings.Contains(stderr, "BEGIN PRIVATE KEY") {
				t.Fatal("rejected run leaked key material to stderr")
			}
			if _, serr := os.Stat(dir); !os.IsNotExist(serr) {
				t.Fatalf("%s rejection created %s (stat err=%v); no files may be written", tc.name, dir, serr)
			}
		})
	}
}

// Regression: an explicitly supplied --advertise-ip (flag, or the
// OPENCLOUDXR_ADVERTISE_IP env var the flag defaults from) must appear
// as --advertise-ip <ip> in BOTH printed summary commands, so the
// copy-pasted doctor/serve invocations grade and advertise the exact
// address the leaf was minted to cover. With no advertise IP the
// printed commands must not mention the flag at all.
func TestInitClinicSummaryIncludesAdvertiseIPInDoctorAndServeCommands(t *testing.T) {
	assertCommands := func(t *testing.T, stdout, dir, ip string) {
		t.Helper()
		certPath := filepath.Join(dir, "server.crt")
		keyPath := filepath.Join(dir, "server.key")
		sessionPath := filepath.Join(dir, "session.token")
		doctorCmd := "opencloudxr doctor --cert " + certPath + " --key " + keyPath + " --token-file " + sessionPath + " --advertise-ip " + ip
		if !strings.Contains(stdout, doctorCmd) {
			t.Fatalf("summary missing doctor command %q:\n%s", doctorCmd, stdout)
		}
		serveCmd := "opencloudxr serve --cert " + certPath + " --key " + keyPath + " --token-file " + sessionPath + " --no-trace --advertise-ip " + ip
		if !strings.Contains(stdout, serveCmd) {
			t.Fatalf("summary missing serve command %q:\n%s", serveCmd, stdout)
		}
	}

	t.Run("explicit flag in both commands", func(t *testing.T) {
		t.Setenv(transport.AdvertiseIPEnv, "")
		dir := clinicDir(t)
		stdout, stderr, err := runInitClinicCapture("--dir", dir, "--advertise-ip", "192.168.99.10")
		if err != nil {
			t.Fatalf("init-clinic --advertise-ip: %v (stderr: %s)", err, stderr)
		}
		assertCommands(t, stdout, dir, "192.168.99.10")
	})

	t.Run("env default in both commands", func(t *testing.T) {
		t.Setenv(transport.AdvertiseIPEnv, "192.168.99.9")
		dir := clinicDir(t)
		stdout, stderr, err := runInitClinicCapture("--dir", dir)
		if err != nil {
			t.Fatalf("init-clinic with env advertise IP: %v (stderr: %s)", err, stderr)
		}
		assertCommands(t, stdout, dir, "192.168.99.9")
	})

	t.Run("bracketed ipv6 flag in both commands", func(t *testing.T) {
		t.Setenv(transport.AdvertiseIPEnv, "")
		dir := clinicDir(t)
		stdout, stderr, err := runInitClinicCapture("--dir", dir, "--advertise-ip", "[fd00::99]")
		if err != nil {
			t.Fatalf("init-clinic --advertise-ip [fd00::99]: %v (stderr: %s)", err, stderr)
		}
		assertCommands(t, stdout, dir, "fd00::99")
	})

	t.Run("no advertise ip omits flag", func(t *testing.T) {
		t.Setenv(transport.AdvertiseIPEnv, "")
		dir := clinicDir(t)
		stdout, stderr, err := runInitClinicCapture("--dir", dir)
		if err != nil {
			t.Fatalf("init-clinic without advertise IP: %v (stderr: %s)", err, stderr)
		}
		if strings.Contains(stdout, "--advertise-ip") {
			t.Fatalf("summary must not print --advertise-ip when none was supplied:\n%s", stdout)
		}
	})
}

// Regression: a public IP rejected by init-clinic must tell the operator
// to issue/renew a CA-signed leaf cert covering that IP, instead of
// leaving them with a dead-end "publicly routable" refusal (init-clinic
// itself only ever mints private-LAN leaves).
func TestInitClinicPublicIPRejectionAdvisesCASignedLeaf(t *testing.T) {
	for _, ip := range []string{"8.8.8.8", "2606:4700:4700::1111"} {
		vErr := validateClinicIP(net.ParseIP(ip))
		if vErr == nil {
			t.Fatalf("validateClinicIP(%s) = nil, want rejection", ip)
		}
		if err := vErr; !strings.Contains(err.Error(), "CA-signed leaf cert covering "+ip) || !strings.Contains(err.Error(), "issuing/renewing") {
			t.Fatalf("validateClinicIP(%s) err = %v, want issuing/renewing a CA-signed leaf cert covering %s advice", ip, err, ip)
		}
		for _, tc := range []struct {
			name string
			flag string
		}{
			{"--ip", "--ip"},
			{"--advertise-ip", "--advertise-ip"},
		} {
			t.Run(ip+" via "+tc.name, func(t *testing.T) {
				t.Setenv(transport.AdvertiseIPEnv, "")
				dir := clinicDir(t)
				stdout, _, err := runInitClinicCapture("--dir", dir, tc.flag, ip)
				if err == nil {
					t.Fatalf("%s %s must be rejected", tc.flag, ip)
				}
				for _, want := range []string{"publicly routable", "CA-signed leaf cert covering " + ip, "issuing/renewing", "CA-signed leaf"} {
					if !strings.Contains(err.Error(), want) {
						t.Fatalf("%s %s error = %v, want substring %q", tc.flag, ip, err, want)
					}
				}
				if stdout != "" {
					t.Fatalf("rejected run printed summary to stdout: %q", stdout)
				}
				if _, serr := os.Stat(dir); !os.IsNotExist(serr) {
					t.Fatalf("rejection created %s (stat err=%v); no files may be written", dir, serr)
				}
			})
		}
	}
}

func TestInitClinicDNSNamesAcceptedAndRejected(t *testing.T) {
	label63 := strings.Repeat("a", 63) + ".local"
	name253 := strings.Repeat("a", 63) + "." + strings.Repeat("b", 63) + "." +
		strings.Repeat("c", 63) + "." + strings.Repeat("d", 61)
	if len(name253) != 253 {
		t.Fatalf("test fixture name253 is %d chars, want 253", len(name253))
	}
	accepted := []string{
		"localhost",
		"clinic.local",
		"clinic-vr.local",
		"mac-clinic.lan",
		"myhost",
		"*.clinic.local",
		label63,
		name253,
	}
	for _, dns := range accepted {
		t.Run("accept "+dns, func(t *testing.T) {
			t.Setenv(transport.AdvertiseIPEnv, "")
			dir := clinicDir(t)
			_, stderr, err := runInitClinicCapture("--dir", dir, "--dns", dns)
			if err != nil {
				t.Fatalf("--dns %q must be accepted: %v (stderr: %s)", dns, err, stderr)
			}
			leaf := parseClinicCert(t, filepath.Join(dir, "server.crt"))
			if !clinicCertHasDNS(leaf, dns) {
				t.Fatalf("leaf DNS SANs %v missing accepted --dns %q", leaf.DNSNames, dns)
			}
		})
	}

	longLabel := strings.Repeat("a", 64) + ".local"
	longName := strings.Repeat("a", 63) + "." + strings.Repeat("b", 63) + "." +
		strings.Repeat("c", 63) + "." + strings.Repeat("d", 63)
	rejected := []struct {
		name    string
		dns     string
		wantErr string
	}{
		{"url scheme with port", "https://clinic.local:8443", "scheme"},
		{"reproduced mixed list", "https://clinic.local:8443,192.168.1.5,bad name", "scheme"},
		{"port", "clinic.local:8443", "port"},
		{"path", "clinic.local/admin", "path"},
		{"whitespace", "bad name", "whitespace"},
		{"ipv4 literal", "192.168.1.5", "--ip"},
		{"ipv6 literal", "::1", "--ip"},
		{"empty label middle", "clinic..local", "empty label"},
		{"empty label leading", ".clinic.local", "empty label"},
		{"empty label trailing", "clinic.local.", "empty label"},
		{"label too long", longLabel, "63"},
		{"name too long", longName, "253"},
		{"label starts with hyphen", "-clinic.local", "hyphen"},
		{"label ends with hyphen", "clinic-.local", "hyphen"},
		{"underscore", "bad_name.local", "invalid character"},
		{"misplaced wildcard", "clinic.*.local", "invalid character"},
		{"partial wildcard", "*clinic.local", "invalid character"},
	}
	for _, tc := range rejected {
		t.Run("reject "+tc.name, func(t *testing.T) {
			t.Setenv(transport.AdvertiseIPEnv, "")
			dir := clinicDir(t)
			stdout, _, err := runInitClinicCapture("--dir", dir, "--dns", tc.dns)
			if err == nil {
				t.Fatalf("--dns %q must be rejected", tc.dns)
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("--dns %q error = %v, want substring %q", tc.dns, err, tc.wantErr)
			}
			if !strings.Contains(err.Error(), "--dns") {
				t.Fatalf("--dns %q error = %v, want it to name --dns", tc.dns, err)
			}
			if stdout != "" {
				t.Fatalf("rejected --dns %q run printed summary to stdout: %q", tc.dns, stdout)
			}
			if _, serr := os.Stat(dir); !os.IsNotExist(serr) {
				t.Fatalf("rejected --dns %q created %s (stat err=%v); no files may be written", tc.dns, dir, serr)
			}
		})
	}
}

func TestInitClinicCADaysLimit(t *testing.T) {
	if initClinicMaxCADays != 36500 {
		t.Fatalf("initClinicMaxCADays = %d, want 36500", initClinicMaxCADays)
	}
	for _, days := range []string{"36501", "200000"} {
		t.Run("reject "+days, func(t *testing.T) {
			t.Setenv(transport.AdvertiseIPEnv, "")
			dir := clinicDir(t)
			stdout, _, err := runInitClinicCapture("--dir", dir, "--ca-days", days, "--leaf-days", "1")
			if err == nil {
				t.Fatalf("--ca-days %s must be rejected", days)
			}
			for _, want := range []string{"--ca-days", "36500"} {
				if !strings.Contains(err.Error(), want) {
					t.Fatalf("--ca-days %s error = %v, want substring %q", days, err, want)
				}
			}
			if stdout != "" {
				t.Fatalf("rejected --ca-days %s run printed summary to stdout: %q", days, stdout)
			}
			if _, serr := os.Stat(dir); !os.IsNotExist(serr) {
				t.Fatalf("rejected --ca-days %s created %s (stat err=%v); no files may be written", days, dir, serr)
			}
		})
	}

	t.Run("accept boundary 36500", func(t *testing.T) {
		t.Setenv(transport.AdvertiseIPEnv, "")
		dir := clinicDir(t)
		_, stderr, err := runInitClinicCapture("--dir", dir, "--ca-days", "36500", "--leaf-days", "1")
		if err != nil {
			t.Fatalf("--ca-days 36500 must be accepted: %v (stderr: %s)", err, stderr)
		}
		ca := parseClinicCert(t, filepath.Join(dir, "ca.crt"))
		if d := ca.NotAfter.Sub(ca.NotBefore); d < 36500*24*time.Hour || d >= 36501*24*time.Hour {
			t.Fatalf("CA lifetime = %s, want ~36500 days", d)
		}
		if ca.NotAfter.Before(time.Now().Add(36499 * 24 * time.Hour)) {
			t.Fatalf("CA NotAfter %s overflowed into the past", ca.NotAfter)
		}
	})
}
