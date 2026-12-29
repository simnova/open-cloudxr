package transport

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"log/slog"
	"math/big"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"
)

type rotationClock struct{ ns atomic.Int64 }

func (c *rotationClock) Now() time.Time  { return time.Unix(0, c.ns.Load()) }
func (c *rotationClock) Set(t time.Time) { c.ns.Store(t.UnixNano()) }

type rotationLog struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *rotationLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func (l *rotationLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

func rotationWait(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// rotationDial opens a WebTransport session pinned to hash, applying the same
// checks as serverCertificateHashes: exact hash, currently valid, <= 14 days.
func rotationDial(t *testing.T, srv *Server, hash string) (*webtransport.Session, error) {
	t.Helper()
	tr := &webtransport.Transport{TLSClientConfig: &tls.Config{
		InsecureSkipVerify: true, //nolint:gosec // the pin is verified below
		NextProtos:         []string{"h3"},
		VerifyPeerCertificate: func(raw [][]byte, _ [][]*x509.Certificate) error {
			sum := sha256.Sum256(raw[0])
			if hex.EncodeToString(sum[:]) != hash {
				return errors.New("pin mismatch")
			}
			leaf, err := x509.ParseCertificate(raw[0])
			if err != nil {
				return err
			}
			now := time.Now()
			if now.Before(leaf.NotBefore) || now.After(leaf.NotAfter) || leaf.NotAfter.Sub(leaf.NotBefore) > 14*24*time.Hour {
				return errors.New("pinned certificate outside its validity rules")
			}
			return nil
		},
	}}
	t.Cleanup(func() { _ = tr.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, sess, err := tr.Dial(ctx, "https://"+srv.WTAddr()+"/q72b", nil)
	return sess, err
}

func TestCertRotation_PinnedRenewsWithoutRestart(t *testing.T) {
	now := time.Now()
	clock := &rotationClock{}
	// The first certificate is six days and one hour old in real time, so both
	// it and its replacement are valid for the real client below.
	clock.Set(now.Add(-6*24*time.Hour - time.Hour))
	srv := startPhase9Server(t, ServerConfig{certClock: clock.Now, certCheckInterval: 2 * time.Millisecond})
	oldHash := srv.CertFingerprint()

	oldSess, err := rotationDial(t, srv, oldHash)
	if err != nil {
		t.Fatalf("dial before renewal: %v", err)
	}
	phase9WaitSessGen(t, srv, 1)

	// Just short of the threshold nothing changes.
	clock.Set(srv.cert.Load().NotAfter.Add(-certRenewBefore - time.Second))
	time.Sleep(30 * time.Millisecond)
	if got := srv.CertFingerprint(); got != oldHash {
		t.Fatal("certificate renewed before the threshold")
	}

	clock.Set(now)
	rotationWait(t, "renewal", func() bool { return srv.CertFingerprint() != oldHash })
	newHash := srv.CertFingerprint()

	_, body := phase9Get(t, "http://"+srv.HTTPAddr()+"/api/status", "")
	var st StatusSnapshot
	if err := json.Unmarshal([]byte(body), &st); err != nil {
		t.Fatalf("status JSON: %v", err)
	}
	if st.CertHash != newHash {
		t.Fatalf("status certHash = %q, want %q", st.CertHash, newHash)
	}
	urls := append(srv.PairingURLs(), st.PairingURLs...)
	for _, raw := range urls {
		u, err := url.Parse(raw)
		if err != nil || u.Query().Get("hash") != newHash {
			t.Fatalf("pairing URL %q does not carry the new hash (err=%v)", raw, err)
		}
	}
	if life := srv.cert.Load().NotAfter.Sub(now); life > MaxCertDays*24*time.Hour {
		t.Fatalf("renewed certificate lifetime %v exceeds MaxCertDays", life)
	}

	// The session opened before renewal still carries poses.
	if !srv.Connected() {
		t.Fatal("renewal dropped the existing session")
	}
	seq := uint32(0)
	rotationWait(t, "a pose on the pre-renewal session", func() bool {
		seq++
		if err := oldSess.SendDatagram(phase9PoseDatagram(seq, float64(seq))); err != nil {
			t.Fatalf("pre-renewal session closed: %v", err)
		}
		return srv.PosesReceived() > 0
	})

	if _, err := rotationDial(t, srv, oldHash); err == nil {
		t.Fatal("handshake still serves the old certificate")
	}
	if _, err := rotationDial(t, srv, newHash); err != nil {
		t.Fatalf("dial pinned to the new hash: %v", err)
	}
	phase9WaitSessGen(t, srv, 2)
}

func rotationWritePair(t *testing.T, certPath, keyPath string, notBefore, notAfter time.Time) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()),
		NotBefore:    notBefore,
		NotAfter:     notAfter,
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	for path, block := range map[string]*pem.Block{
		certPath: {Type: "CERTIFICATE", Bytes: der},
		keyPath:  {Type: "EC PRIVATE KEY", Bytes: keyDER},
	} {
		if err := os.WriteFile(path, pem.EncodeToMemory(block), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func rotationDiskHash(t *testing.T, certPath string) string {
	t.Helper()
	data, err := os.ReadFile(certPath)
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode(data)
	sum := sha256.Sum256(block.Bytes)
	return hex.EncodeToString(sum[:])
}

// rotationRequireServed checks the leaf on the HTTPS and WebTransport listeners.
func rotationRequireServed(t *testing.T, srv *Server, want string) {
	t.Helper()
	conn, err := tls.Dial("tcp", srv.HTTPAddr(), &tls.Config{InsecureSkipVerify: true}) //nolint:gosec // hermetic loopback test cert
	if err != nil {
		t.Fatalf("HTTPS dial: %v", err)
	}
	sum := sha256.Sum256(conn.ConnectionState().PeerCertificates[0].Raw)
	_ = conn.Close()
	if got := hex.EncodeToString(sum[:]); got != want {
		t.Fatalf("HTTPS leaf = %s, want %s", got, want)
	}

	tr := &webtransport.Transport{TLSClientConfig: &tls.Config{
		InsecureSkipVerify: true, //nolint:gosec // hermetic loopback test cert
		NextProtos:         []string{"h3"},
		VerifyPeerCertificate: func(raw [][]byte, _ [][]*x509.Certificate) error {
			if got := sha256.Sum256(raw[0]); hex.EncodeToString(got[:]) != want {
				return errors.New("unexpected leaf")
			}
			return nil
		},
	}}
	defer func() { _ = tr.Close() }()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := tr.Dial(ctx, "https://"+srv.WTAddr()+"/q72b", nil); err != nil {
		t.Fatalf("WebTransport dial: %v", err)
	}
}

func TestCertRotation_CABadReplacementKeepsCurrent(t *testing.T) {
	certPath, keyPath := writeTempPEMCertKey(t)
	srv := startPhase9Server(t, ServerConfig{CertFile: certPath, KeyFile: keyPath, certCheckInterval: time.Hour})
	want := rotationDiskHash(t, certPath)
	now := time.Now()
	if err := srv.refreshCert(now); err != nil {
		t.Fatalf("unchanged files: %v", err)
	}
	spare := filepath.Join(t.TempDir(), "spare.pem")

	for _, tc := range []struct {
		name    string
		replace func()
	}{
		{"expired", func() { rotationWritePair(t, certPath, keyPath, now.Add(-48*time.Hour), now.Add(-time.Hour)) }},
		{"not yet valid", func() { rotationWritePair(t, certPath, keyPath, now.Add(time.Hour), now.Add(48*time.Hour)) }},
		{"mismatched", func() { rotationWritePair(t, certPath, spare, now.Add(-time.Hour), now.Add(48*time.Hour)) }},
		{"garbage", func() { _ = os.WriteFile(certPath, []byte("not a certificate"), 0o600) }},
		{"missing", func() { _ = os.Remove(certPath) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.replace()
			if err := srv.refreshCert(now); err == nil {
				t.Fatal("bad replacement accepted")
			}
			rotationRequireServed(t, srv, want)
		})
	}
}

func TestCertRotation_CAReloadsFromDisk(t *testing.T) {
	certPath, keyPath := writeTempPEMCertKey(t)
	log := &rotationLog{}
	srv := startPhase9Server(t, ServerConfig{
		CertFile: certPath, KeyFile: keyPath, certCheckInterval: 2 * time.Millisecond,
		Logger: slog.New(slog.NewTextHandler(log, nil)),
	})
	oldHash := rotationDiskHash(t, certPath)
	rotationRequireServed(t, srv, oldHash)

	// A persistent problem is logged once, not on every check.
	if err := os.Remove(certPath); err != nil {
		t.Fatal(err)
	}
	const warning = "server certificate not updated"
	rotationWait(t, "the reload warning", func() bool { return strings.Contains(log.String(), warning) })
	time.Sleep(30 * time.Millisecond)
	if n := strings.Count(log.String(), warning); n != 1 {
		t.Fatalf("logged %d warnings for one problem, want 1", n)
	}

	rotationWritePair(t, certPath, keyPath, time.Now().Add(-time.Hour), time.Now().Add(90*24*time.Hour))
	rotationWait(t, "the reload", func() bool { return strings.Contains(log.String(), "reloaded from disk") })
	newHash := rotationDiskHash(t, certPath)
	if newHash == oldHash {
		t.Fatal("test pair did not change")
	}
	rotationRequireServed(t, srv, newHash)

	keyPEM, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(strings.TrimSpace(string(keyPEM)), "\n") {
		if strings.Contains(log.String(), line) {
			t.Fatal("log contains key material")
		}
	}
}

func TestCertRotation_CAWarnsOnceNearExpiryAndOnExpiry(t *testing.T) {
	base := time.Now()
	dir := t.TempDir()
	certPath := filepath.Join(dir, "cert.pem")
	keyPath := filepath.Join(dir, "key.pem")
	firstNotAfter := base.Add(30 * 24 * time.Hour)
	rotationWritePair(t, certPath, keyPath, base.Add(-time.Hour), firstNotAfter)

	clock := &rotationClock{}
	clock.Set(base) // 30 days remain: no warning yet.
	log := &rotationLog{}
	_ = startPhase9Server(t, ServerConfig{
		CertFile: certPath, KeyFile: keyPath, certCheckInterval: 2 * time.Millisecond,
		certClock: clock.Now,
		Logger:    slog.New(slog.NewTextHandler(log, nil)),
	})

	const nearWarning = "expires within 7 days"
	const expiredWarning = "server certificate expired"
	time.Sleep(30 * time.Millisecond)
	if strings.Contains(log.String(), nearWarning) || strings.Contains(log.String(), expiredWarning) {
		t.Fatalf("warned with 30 days remaining:\n%s", log.String())
	}

	// Entering the last 7 days warns once, not on every check.
	clock.Set(firstNotAfter.Add(-3 * 24 * time.Hour))
	rotationWait(t, "the near-expiry warning", func() bool { return strings.Contains(log.String(), nearWarning) })
	time.Sleep(30 * time.Millisecond)
	if n := strings.Count(log.String(), nearWarning); n != 1 {
		t.Fatalf("logged %d near-expiry warnings, want 1:\n%s", n, log.String())
	}
	if n := strings.Count(log.String(), expiredWarning); n != 0 {
		t.Fatalf("logged %d expired warnings before expiry, want 0", n)
	}

	// Expiring warns once more.
	clock.Set(firstNotAfter.Add(time.Hour))
	rotationWait(t, "the expired warning", func() bool { return strings.Contains(log.String(), expiredWarning) })
	time.Sleep(30 * time.Millisecond)
	if n := strings.Count(log.String(), expiredWarning); n != 1 {
		t.Fatalf("logged %d expired warnings, want 1:\n%s", n, log.String())
	}
	if n := strings.Count(log.String(), nearWarning); n != 1 {
		t.Fatalf("logged %d near-expiry warnings after expiry, want 1", n)
	}

	// A replacement pair re-arms the warnings for the new certificate.
	replacementNow := firstNotAfter.Add(time.Hour)
	secondNotAfter := replacementNow.Add(90 * 24 * time.Hour)
	rotationWritePair(t, certPath, keyPath, replacementNow.Add(-time.Hour), secondNotAfter)
	rotationWait(t, "the reload", func() bool { return strings.Contains(log.String(), "reloaded from disk") })
	time.Sleep(30 * time.Millisecond)
	if n := strings.Count(log.String(), nearWarning); n != 1 {
		t.Fatalf("replacement with 90 days remaining warned early, near count = %d", n)
	}
	clock.Set(secondNotAfter.Add(-3 * 24 * time.Hour))
	rotationWait(t, "the second near-expiry warning", func() bool {
		return strings.Count(log.String(), nearWarning) == 2
	})
	time.Sleep(30 * time.Millisecond)
	if n := strings.Count(log.String(), expiredWarning); n != 1 {
		t.Fatalf("logged %d expired warnings for the replacement, want 1", n)
	}

	keyPEM, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(strings.TrimSpace(string(keyPEM)), "\n") {
		if strings.Contains(log.String(), line) {
			t.Fatal("log contains key material")
		}
	}
}

func TestCertRotation_LoopStopsOnShutdown(t *testing.T) {
	srv, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0", certCheckInterval: time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	running := func() bool {
		buf := make([]byte, 1<<20)
		return strings.Contains(string(buf[:runtime.Stack(buf, true)]), "certRenewalLoop(")
	}
	rotationWait(t, "the renewal loop to start", running)
	if err := srv.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	if running() {
		t.Fatal("renewal loop still running after Shutdown")
	}
}
