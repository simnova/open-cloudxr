package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode"

	"github.com/simnova/open-cloudxr/internal/transport"
)

// init-clinic defaults. The CA outlives the leaf by design: rotating the
// short-lived leaf never requires reinstalling the CA on the headset.
const (
	initClinicDefaultDir      = "./clinic-config"
	initClinicDefaultCADays   = 825
	initClinicDefaultLeafDays = 90
	// initClinicMaxCADays bounds --ca-days well below the point where
	// time.Duration(days)*24*time.Hour overflows int64 nanoseconds
	// (~292 years), which would mint a CA already expired in the past.
	initClinicMaxCADays = 36500

	initClinicMaxDNSNameLen  = 253
	initClinicMaxDNSLabelLen = 63

	initClinicCertMode   os.FileMode = 0o644
	initClinicSecretMode os.FileMode = 0o600
	initClinicDirMode    os.FileMode = 0o700

	initClinicTokenBytes = 32
	initClinicSerialBits = 128
)

// Private-address ranges that are safe to advertise as LAN SANs.
var (
	initClinicCGNAT = mustCIDR("100.64.0.0/10") // RFC6598 carrier-grade NAT
	initClinicULA   = mustCIDR("fc00::/7")      // RFC4193 unique local IPv6
)

// initClinicOptions is the resolved flag set for one provisioning run.
type initClinicOptions struct {
	Dir         string
	DNSNames    []string
	ExtraIPs    []string
	AdvertiseIP string
	CADays      int
	LeafDays    int
	Force       bool
}

// initClinicFile is one generated artifact held in memory until the whole set
// is written, so a failure never leaves a half-rotated clinic config.
type initClinicFile struct {
	Name string
	Mode os.FileMode
	Data []byte
}

func runInitClinic(args []string) error {
	return initClinicMain(args, os.Stdout, os.Stderr)
}

// initClinicMain parses flags then provisions. It takes explicit writers so
// tests can assert that no secret ever reaches stdout/stderr.
func initClinicMain(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("init-clinic", flag.ContinueOnError)
	fs.SetOutput(stderr)
	dir := fs.String("dir", initClinicDefaultDir, "Directory for the clinic CA, leaf certificate, and tokens")
	dns := fs.String("dns", "", "Comma-separated extra DNS SANs (localhost is always included)")
	ips := fs.String("ip", "", "Comma-separated extra private LAN IP SANs (auto-detected LAN IPs, 127.0.0.1, and ::1 are always included)")
	advertiseIP := fs.String("advertise-ip", os.Getenv(transport.AdvertiseIPEnv), "Private LAN IP serve would advertise in the pairing URL/QR, included as a certificate IP SAN (default: "+transport.AdvertiseIPEnv+" env)")
	caDays := fs.Int("ca-days", initClinicDefaultCADays, "Clinic CA certificate lifetime in days")
	leafDays := fs.Int("leaf-days", initClinicDefaultLeafDays, "Server leaf certificate lifetime in days (must not exceed --ca-days)")
	force := fs.Bool("force", false, "Overwrite/rotate existing files in --dir")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("init-clinic: unexpected arguments: %s", strings.Join(fs.Args(), " "))
	}
	return initClinic(initClinicOptions{
		Dir:         *dir,
		DNSNames:    splitCSV(*dns),
		ExtraIPs:    splitCSV(*ips),
		AdvertiseIP: *advertiseIP,
		CADays:      *caDays,
		LeafDays:    *leafDays,
		Force:       *force,
	}, stdout, stderr)
}

// initClinic provisions a CA, a LAN leaf, and two independent tokens. Every
// input is validated before the directory is touched, and all material is
// generated before any file is written.
func initClinic(opts initClinicOptions, stdout, _ io.Writer) error {
	dir := strings.TrimSpace(opts.Dir)
	if dir == "" {
		return errors.New("init-clinic: --dir must not be empty")
	}
	if opts.CADays < 1 {
		return fmt.Errorf("init-clinic: --ca-days must be >= 1, got %d", opts.CADays)
	}
	if opts.CADays > initClinicMaxCADays {
		return fmt.Errorf("init-clinic: --ca-days (%d) exceeds maximum of %d days", opts.CADays, initClinicMaxCADays)
	}
	if opts.LeafDays < 1 {
		return fmt.Errorf("init-clinic: --leaf-days must be >= 1, got %d", opts.LeafDays)
	}
	if opts.LeafDays > opts.CADays {
		return fmt.Errorf("init-clinic: --leaf-days (%d) must not exceed --ca-days (%d)", opts.LeafDays, opts.CADays)
	}

	// Validate every --dns entry before anything is written: a name that
	// can never match (URL, host:port, IP literal, malformed label, ...)
	// must fail here rather than land uselessly in the leaf DNS SANs.
	if err := validateClinicDNSNames(opts.DNSNames); err != nil {
		return err
	}

	// Validate addresses before creating anything on disk. The
	// advertised IP must pass the same private-LAN invariant as --ip so a
	// clinic leaf can never carry a publicly routable SAN by accident.
	advertiseIP, err := parseClinicAdvertiseIP(opts.AdvertiseIP)
	if err != nil {
		return err
	}
	sanIPs, err := initClinicSANs(opts.ExtraIPs, advertiseIP)
	if err != nil {
		return err
	}
	dnsNames := initClinicDNSNames(opts.DNSNames)

	caCertPEM, caKeyPEM, caCert, caKey, err := generateClinicCA(opts.CADays)
	if err != nil {
		return err
	}
	leafCertPEM, leafKeyPEM, err := generateClinicLeaf(caCert, caKey, dnsNames, sanIPs, opts.LeafDays)
	if err != nil {
		return err
	}
	sessionToken, err := randomClinicToken()
	if err != nil {
		return err
	}
	metricsToken, err := randomClinicToken()
	if err != nil {
		return err
	}
	for metricsToken == sessionToken {
		if metricsToken, err = randomClinicToken(); err != nil {
			return err
		}
	}

	files := []initClinicFile{
		{Name: "ca.crt", Mode: initClinicCertMode, Data: caCertPEM},
		{Name: "ca.key", Mode: initClinicSecretMode, Data: caKeyPEM},
		{Name: "server.crt", Mode: initClinicCertMode, Data: leafCertPEM},
		{Name: "server.key", Mode: initClinicSecretMode, Data: leafKeyPEM},
		{Name: "session.token", Mode: initClinicSecretMode, Data: []byte(sessionToken)},
		{Name: "metrics.token", Mode: initClinicSecretMode, Data: []byte(metricsToken)},
	}
	if err := writeInitClinicFiles(dir, files, opts.Force); err != nil {
		return err
	}

	writeInitClinicSummary(stdout, dir, dnsNames, sanIPs, advertiseIP)
	return nil
}

// initClinicSANs always includes loopback, adds usable auto-detected LAN
// addresses, then the validated advertised IP (deduplicated against the
// detected set), then validates every operator-supplied --ip entry
// (likewise deduplicated). Public addresses are rejected so a clinic
// config can never advertise a globally routable endpoint by accident.
func initClinicSANs(extra []string, advertiseIP net.IP) ([]net.IP, error) {
	var out []net.IP
	seen := map[string]bool{}
	add := func(ip net.IP) {
		if ip == nil {
			return
		}
		s := ip.String()
		if seen[s] {
			return
		}
		seen[s] = true
		out = append(out, ip)
	}

	add(net.ParseIP("127.0.0.1"))
	add(net.ParseIP("::1"))
	for _, ep := range transport.DiscoverLANEndpoints() {
		if validateClinicIP(ep.IP) == nil {
			add(ep.IP)
		}
	}
	// The advertised IP was already validated by parseClinicAdvertiseIP;
	// add() deduplicates it against detected and --ip entries alike.
	add(advertiseIP)
	for _, raw := range extra {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		ip := net.ParseIP(raw)
		if ip == nil {
			return nil, fmt.Errorf("init-clinic: invalid IP %q in --ip", raw)
		}
		if err := validateClinicIP(ip); err != nil {
			return nil, err
		}
		add(ip)
	}
	return out, nil
}

// parseClinicAdvertiseIP validates a --advertise-ip value (flag defaulting
// to the OPENCLOUDXR_ADVERTISE_IP env var). Empty input means no advertised
// IP (nil, nil). transport.ParseAdvertiseIP rejects invalid input,
// loopback, and link-local addresses (serve fails fast on those too);
// validateClinicIP then enforces the private-LAN invariant shared with
// --ip, rejecting publicly routable addresses a clinic leaf must never
// advertise. The intersection accepted here is therefore RFC1918/CGNAT
// IPv4 and ULA IPv6 unicast addresses.
func parseClinicAdvertiseIP(raw string) (net.IP, error) {
	ip, err := transport.ParseAdvertiseIP(raw)
	if err != nil {
		return nil, fmt.Errorf("init-clinic: --advertise-ip: %w", err)
	}
	if ip == nil {
		return nil, nil
	}
	if err := validateClinicIP(ip); err != nil {
		return nil, fmt.Errorf("init-clinic: --advertise-ip %s: %w", ip, err)
	}
	return ip, nil
}

// validateClinicIP accepts only loopback, RFC1918, RFC6598 CGNAT, IPv6
// link-local, and IPv6 ULA addresses.
func validateClinicIP(ip net.IP) error {
	if ip == nil {
		return errors.New("init-clinic: empty IP address")
	}
	if ip.IsUnspecified() || ip.IsMulticast() {
		return fmt.Errorf("init-clinic: IP %s is not a usable unicast address", ip)
	}
	if ip.IsLoopback() {
		return nil
	}
	if v4 := ip.To4(); v4 != nil {
		if v4.IsPrivate() || initClinicCGNAT.Contains(v4) {
			return nil
		}
		return fmt.Errorf("init-clinic: IP %s is publicly routable; --ip only accepts loopback, RFC1918 (10/8, 172.16/12, 192.168/16), CGNAT 100.64/10, IPv6 link-local, or ULA fc00::/7; instead issuing/renewing a CA-signed leaf cert covering %s is required for a public address", ip, ip)
	}
	if ip.IsLinkLocalUnicast() || initClinicULA.Contains(ip) {
		return nil
	}
	return fmt.Errorf("init-clinic: IP %s is publicly routable; --ip only accepts loopback, RFC1918 (10/8, 172.16/12, 192.168/16), CGNAT 100.64/10, IPv6 link-local, or ULA fc00::/7; instead issuing/renewing a CA-signed leaf cert covering %s is required for a public address", ip, ip)
}

// validateClinicDNSNames validates each operator-supplied --dns entry
// (trimmed, empties skipped exactly as initClinicDNSNames skips them)
// before any certificate is generated or any file is written.
func validateClinicDNSNames(names []string) error {
	for _, raw := range names {
		name := strings.TrimSpace(raw)
		if name == "" {
			continue
		}
		if err := validateClinicDNSName(name); err != nil {
			return err
		}
	}
	return nil
}

// validateClinicDNSName rejects a --dns entry that cannot work as a DNS
// SAN: URL schemes, ports, paths, whitespace, empty or over-long labels,
// over-long names, hyphen-edged labels, and characters outside letters,
// digits, and hyphen. A leading "*." wildcard label is the one exception
// to the character rule. An IP literal is rejected with guidance to use
// --ip instead, where it becomes a proper IP SAN.
func validateClinicDNSName(name string) error {
	if name == "" {
		return fmt.Errorf("init-clinic: --dns %q is empty", name)
	}
	if ip := net.ParseIP(name); ip != nil {
		return fmt.Errorf("init-clinic: --dns %q is an IP address (%s); use --ip %q instead", name, ip, name)
	}
	if strings.HasPrefix(name, "[") && strings.HasSuffix(name, "]") {
		if ip := net.ParseIP(name[1 : len(name)-1]); ip != nil {
			return fmt.Errorf("init-clinic: --dns %q is an IP address (%s); use --ip %q instead", name, ip, strings.Trim(name, "[]"))
		}
	}
	if strings.Contains(name, "://") {
		return fmt.Errorf("init-clinic: --dns %q contains a URL scheme; use a bare DNS name without scheme, port, or path", name)
	}
	if strings.Contains(name, "/") {
		return fmt.Errorf("init-clinic: --dns %q contains a path separator \"/\"; use a bare DNS name without scheme, port, or path", name)
	}
	if strings.Contains(name, ":") {
		if host, _, err := net.SplitHostPort(name); err == nil && net.ParseIP(host) != nil {
			return fmt.Errorf("init-clinic: --dns %q is an IP address with a port; use --ip %q instead", name, host)
		}
		return fmt.Errorf("init-clinic: --dns %q contains a \":\" (port or URL scheme separator); use a bare DNS name without scheme, port, or path", name)
	}
	for _, r := range name {
		if unicode.IsSpace(r) {
			return fmt.Errorf("init-clinic: --dns %q contains whitespace; use a bare DNS name without spaces", name)
		}
	}
	if len(name) > initClinicMaxDNSNameLen {
		return fmt.Errorf("init-clinic: --dns %q is %d characters, exceeding the maximum DNS name length of %d", name, len(name), initClinicMaxDNSNameLen)
	}
	host := strings.TrimPrefix(name, "*.")
	for _, label := range strings.Split(host, ".") {
		if label == "" {
			return fmt.Errorf("init-clinic: --dns %q contains an empty label", name)
		}
		if len(label) > initClinicMaxDNSLabelLen {
			return fmt.Errorf("init-clinic: --dns %q has a label %q over %d characters", name, label, initClinicMaxDNSLabelLen)
		}
		if strings.HasPrefix(label, "-") || strings.HasSuffix(label, "-") {
			return fmt.Errorf("init-clinic: --dns %q has a label %q that starts or ends with a hyphen", name, label)
		}
		for _, r := range label {
			if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' {
				continue
			}
			return fmt.Errorf("init-clinic: --dns %q contains invalid character %q; DNS labels may only contain letters, digits, and hyphen", name, r)
		}
	}
	return nil
}

func initClinicDNSNames(extra []string) []string {
	out := []string{"localhost"}
	seen := map[string]bool{"localhost": true}
	for _, raw := range extra {
		name := strings.TrimSpace(raw)
		if name == "" {
			continue
		}
		key := strings.ToLower(name)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, name)
	}
	return out
}

// generateClinicCA mints a path-length-0 signing CA (ECDSA P-256).
func generateClinicCA(days int) (certPEM, keyPEM []byte, cert *x509.Certificate, key *ecdsa.PrivateKey, err error) {
	key, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("init-clinic: generate CA key: %w", err)
	}
	serial, err := randomClinicSerial()
	if err != nil {
		return nil, nil, nil, nil, err
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{Organization: []string{"opencloudxr"}, CommonName: "opencloudxr clinic CA"},
		NotBefore:             now.Add(-5 * time.Minute),
		NotAfter:              now.Add(time.Duration(days) * 24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		MaxPathLen:            0,
		MaxPathLenZero:        true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("init-clinic: create CA certificate: %w", err)
	}
	cert, err = x509.ParseCertificate(der)
	if err != nil {
		return nil, nil, nil, nil, fmt.Errorf("init-clinic: parse CA certificate: %w", err)
	}
	keyPEM, err = marshalClinicKey(key)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	certPEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	return certPEM, keyPEM, cert, key, nil
}

// generateClinicLeaf mints the LAN server certificate signed by caCert.
func generateClinicLeaf(caCert *x509.Certificate, caKey *ecdsa.PrivateKey, dns []string, ips []net.IP, days int) (certPEM, keyPEM []byte, err error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, fmt.Errorf("init-clinic: generate leaf key: %w", err)
	}
	serial, err := randomClinicSerial()
	if err != nil {
		return nil, nil, err
	}
	now := time.Now()
	notAfter := now.Add(time.Duration(days) * 24 * time.Hour)
	if notAfter.After(caCert.NotAfter) {
		notAfter = caCert.NotAfter
	}
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{Organization: []string{"opencloudxr"}, CommonName: "opencloudxr clinic server"},
		NotBefore:             now.Add(-5 * time.Minute),
		NotAfter:              notAfter,
		IsCA:                  false,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:              dns,
		IPAddresses:           ips,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, caCert, &key.PublicKey, caKey)
	if err != nil {
		return nil, nil, fmt.Errorf("init-clinic: create leaf certificate: %w", err)
	}
	keyPEM, err = marshalClinicKey(key)
	if err != nil {
		return nil, nil, err
	}
	certPEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	return certPEM, keyPEM, nil
}

func marshalClinicKey(key *ecdsa.PrivateKey) ([]byte, error) {
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, fmt.Errorf("init-clinic: marshal private key: %w", err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), nil
}

// randomClinicSerial returns a positive serial with exactly 128 bits: the
// top bit is set so the value never degenerates to a shorter serial.
func randomClinicSerial() (*big.Int, error) {
	limit := new(big.Int).Lsh(big.NewInt(1), initClinicSerialBits-1)
	n, err := rand.Int(rand.Reader, limit)
	if err != nil {
		return nil, fmt.Errorf("init-clinic: generate serial: %w", err)
	}
	n.SetBit(n, initClinicSerialBits-1, 1)
	return n, nil
}

// randomClinicToken returns 32 random bytes as 64 lowercase hex characters.
func randomClinicToken() (string, error) {
	buf := make([]byte, initClinicTokenBytes)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", fmt.Errorf("init-clinic: generate token: %w", err)
	}
	return hex.EncodeToString(buf), nil
}

// writeInitClinicFiles stages the directory then writes every artifact.
// Without --force each file is created with O_EXCL: an existing file is never
// opened, truncated, or renamed over, so its bytes stay untouched.
func writeInitClinicFiles(dir string, files []initClinicFile, force bool) error {
	if err := ensureClinicDir(dir); err != nil {
		return err
	}

	if !force {
		var existing []string
		for _, f := range files {
			p := filepath.Join(dir, f.Name)
			if _, err := os.Lstat(p); err == nil {
				existing = append(existing, f.Name)
			} else if !errors.Is(err, os.ErrNotExist) {
				return fmt.Errorf("init-clinic: inspect %s: %w", p, err)
			}
		}
		if len(existing) > 0 {
			return fmt.Errorf("init-clinic: refusing to overwrite existing files in %s (use --force to rotate): %s", dir, strings.Join(existing, ", "))
		}
	}

	if force {
		for _, f := range files {
			if err := writeClinicFileReplace(filepath.Join(dir, f.Name), f.Data, f.Mode); err != nil {
				return err
			}
		}
		return nil
	}

	var created []string
	for _, f := range files {
		p := filepath.Join(dir, f.Name)
		if err := writeClinicFileExclusive(p, f.Data, f.Mode); err != nil {
			// Roll back only files this run created; pre-existing files were
			// never opened and remain byte-for-byte intact.
			for i := len(created) - 1; i >= 0; i-- {
				_ = os.Remove(created[i])
			}
			return err
		}
		created = append(created, p)
	}
	return nil
}

func ensureClinicDir(dir string) error {
	info, err := os.Stat(dir)
	if err == nil {
		if !info.IsDir() {
			return fmt.Errorf("init-clinic: %s is not a directory", dir)
		}
		// An explicit clinic dir holds private keys/tokens: tighten a
		// pre-existing directory to 0700 as well (never group/world access).
		if err = os.Chmod(dir, initClinicDirMode); err != nil {
			return fmt.Errorf("init-clinic: chmod directory %s: %w", dir, err)
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("init-clinic: stat %s: %w", dir, err)
	}
	if err := os.MkdirAll(dir, initClinicDirMode); err != nil {
		return fmt.Errorf("init-clinic: create directory %s: %w", dir, err)
	}
	// MkdirAll honors umask; force the private mode explicitly.
	if err := os.Chmod(dir, initClinicDirMode); err != nil {
		return fmt.Errorf("init-clinic: chmod directory %s: %w", dir, err)
	}
	return nil
}

func writeClinicFileExclusive(path string, data []byte, mode os.FileMode) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return fmt.Errorf("init-clinic: refusing to overwrite %s (use --force)", path)
		}
		return fmt.Errorf("init-clinic: create %s: %w", path, err)
	}
	cleanup := true
	defer func() {
		_ = f.Close()
		if cleanup {
			_ = os.Remove(path)
		}
	}()
	if err := f.Chmod(mode); err != nil {
		return fmt.Errorf("init-clinic: chmod %s: %w", path, err)
	}
	if _, err := f.Write(data); err != nil {
		return fmt.Errorf("init-clinic: write %s: %w", path, err)
	}
	if err := f.Sync(); err != nil {
		return fmt.Errorf("init-clinic: sync %s: %w", path, err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("init-clinic: close %s: %w", path, err)
	}
	cleanup = false
	return nil
}

// writeClinicFileReplace atomically swaps path via a same-directory temp file,
// so --force never exposes a truncated or partially written artifact.
func writeClinicFileReplace(path string, data []byte, mode os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".init-clinic-*")
	if err != nil {
		return fmt.Errorf("init-clinic: create temp file for %s: %w", path, err)
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		_ = tmp.Close()
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(mode); err != nil {
		return fmt.Errorf("init-clinic: chmod temp file for %s: %w", path, err)
	}
	if _, err := tmp.Write(data); err != nil {
		return fmt.Errorf("init-clinic: write temp file for %s: %w", path, err)
	}
	if err := tmp.Sync(); err != nil {
		return fmt.Errorf("init-clinic: sync temp file for %s: %w", path, err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("init-clinic: close temp file for %s: %w", path, err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("init-clinic: replace %s: %w", path, err)
	}
	cleanup = false
	return nil
}

func writeInitClinicSummary(w io.Writer, dir string, dns []string, ips []net.IP, advertiseIP net.IP) {
	certPath := filepath.Join(dir, "server.crt")
	keyPath := filepath.Join(dir, "server.key")
	sessionPath := filepath.Join(dir, "session.token")
	metricsPath := filepath.Join(dir, "metrics.token")

	caCertPath := filepath.Join(dir, "ca.crt")
	caKeyPath := filepath.Join(dir, "ca.key")

	_, _ = fmt.Fprintf(w, "opencloudxr init-clinic: clinic TLS material ready in %s\n\n", dir)
	_, _ = fmt.Fprintf(w, "Generated files:\n")
	_, _ = fmt.Fprintf(w, "  %s %04o  %s\n", caCertPath, initClinicCertMode, "clinic CA certificate (copy ONLY this file to Quest 3)")
	_, _ = fmt.Fprintf(w, "  %s %04o  %s\n", caKeyPath, initClinicSecretMode, "clinic CA private key (stays on this Mac host; NEVER copy to Quest 3; ca.key never leaves this host)")
	_, _ = fmt.Fprintf(w, "  %s %04o  %s\n", certPath, initClinicCertMode, "server leaf certificate (signed by ca.crt)")
	_, _ = fmt.Fprintf(w, "  %s %04o  %s\n", keyPath, initClinicSecretMode, "server leaf private key")
	_, _ = fmt.Fprintf(w, "  %s %04o  %s\n", sessionPath, initClinicSecretMode, "session auth token (64 hex chars)")
	_, _ = fmt.Fprintf(w, "  %s %04o  %s\n", metricsPath, initClinicSecretMode, "read-only metrics token (64 hex chars)")

	ipStrs := make([]string, len(ips))
	for i, ip := range ips {
		ipStrs[i] = ip.String()
	}
	_, _ = fmt.Fprintf(w, "\nSANs: DNS %s; IP %s\n", strings.Join(dns, ", "), strings.Join(ipStrs, ", "))

	_, _ = fmt.Fprintf(w, "\nQuest 3 CA install (once per headset):\n")
	_, _ = fmt.Fprintf(w, "  1. Copy ONLY ca.crt to the headset (USB/adb push or a local file share).\n")
	_, _ = fmt.Fprintf(w, "  2. Settings -> Security -> Encryption & credentials -> Install a certificate -> CA certificate.\n")
	_, _ = fmt.Fprintf(w, "  3. Pick ca.crt and confirm.\n")
	_, _ = fmt.Fprintf(w, "  Quest Browser/WebView trust user-installed CAs for HTTPS; apps that pin\n")
	_, _ = fmt.Fprintf(w, "  certificates may still reject this CA. Never copy ca.key or either token to the headset.\n")

	// An explicitly supplied --advertise-ip (flag, or the
	// OPENCLOUDXR_ADVERTISE_IP env var the flag defaults from) must be
	// carried into both printed commands so doctor/serve grade and
	// advertise exactly the address this leaf was minted to cover.
	advertiseArg := ""
	if advertiseIP != nil {
		advertiseArg = " --advertise-ip " + advertiseIP.String()
	}
	_, _ = fmt.Fprintf(w, "\nPreflight:\n")
	_, _ = fmt.Fprintf(w, "  opencloudxr doctor --cert %s --key %s --token-file %s%s\n",
		shellQuotePath(certPath), shellQuotePath(keyPath), shellQuotePath(sessionPath), advertiseArg)
	_, _ = fmt.Fprintf(w, "\nServe:\n")
	_, _ = fmt.Fprintf(w, "  OPENCLOUDXR_METRICS_TOKEN=\"$(cat %s)\" opencloudxr serve --cert %s --key %s --token-file %s --no-trace%s\n",
		shellQuotePath(metricsPath), shellQuotePath(certPath), shellQuotePath(keyPath), shellQuotePath(sessionPath), advertiseArg)
}

func splitCSV(s string) []string {
	parts := strings.Split(s, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// shellQuotePath keeps printed commands copy-pasteable even when --dir
// contains spaces or shell metacharacters.
func shellQuotePath(p string) string {
	if p == "" {
		return "''"
	}
	if !strings.ContainsAny(p, " \t\n'\"\\$`;&|<>()*?[]{}!~#") {
		return p
	}
	return "'" + strings.ReplaceAll(p, "'", `'\''`) + "'"
}

func mustCIDR(s string) *net.IPNet {
	_, n, err := net.ParseCIDR(s)
	if err != nil {
		panic("init-clinic: bad CIDR " + s + ": " + err.Error())
	}
	return n
}
