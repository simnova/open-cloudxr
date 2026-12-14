package transport

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeTempPEMCertKey(t *testing.T) (string, string) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(42),
		Subject:      pkix.Name{CommonName: "opencloudxr-test.local"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(90 * 24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		DNSNames:     []string{"localhost"},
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
	certPath := filepath.Join(dir, "cert.pem")
	keyPath := filepath.Join(dir, "key.pem")
	if err := os.WriteFile(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
		t.Fatalf("WriteFile cert: %v", err)
	}
	if err := os.WriteFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		t.Fatalf("WriteFile key: %v", err)
	}
	return certPath, keyPath
}

func TestPhase1_CACertMode(t *testing.T) {
	certPath, keyPath := writeTempPEMCertKey(t)
	c, err := LoadCertFile(certPath, keyPath)
	if err != nil {
		t.Fatalf("LoadCertFile: %v", err)
	}
	if !c.CATrusted {
		t.Fatalf("expected CATrusted=true")
	}
	if c.FingerprintHex != "" {
		t.Fatalf("expected empty FingerprintHex in CA mode, got %q", c.FingerprintHex)
	}

	srv, err := NewServer(ServerConfig{
		HTTPAddr: ":0",
		WTAddr:   ":0",
		CertFile: certPath,
		KeyFile:  keyPath,
	})
	if err != nil {
		t.Fatalf("NewServer CA mode: %v", err)
	}
	if err := srv.Start(context.Background()); err != nil {
		t.Fatalf("srv.Start CA mode: %v", err)
	}
	defer func() {
		time.Sleep(15 * time.Millisecond)
		_ = srv.Shutdown(context.Background())
	}()

	st := srv.Status()
	if st.CertMode != "ca" || !st.CaTrusted || st.CertHash != "" {
		t.Fatalf("unexpected CA status: mode=%q caTrusted=%v hash=%q", st.CertMode, st.CaTrusted, st.CertHash)
	}
	for _, u := range srv.PairingURLs() {
		if !strings.HasPrefix(u, "https://") {
			t.Fatalf("CA pairing URL must use https://, got %q", u)
		}
		if strings.Contains(u, "hash=") {
			t.Fatalf("CA pairing URL must omit hash=, got %q", u)
		}
	}
}

func TestPhase1_TokenAuthAndTakeoverGuard(t *testing.T) {
	const secret = "clinical-session-secret-99"
	srv, err := NewServer(ServerConfig{
		HTTPAddr: ":0",
		WTAddr:   ":0",
		Token:    secret,
	})
	if err != nil {
		t.Fatalf("NewServer token mode: %v", err)
	}
	if err := srv.Start(context.Background()); err != nil {
		t.Fatalf("srv.Start CA mode: %v", err)
	}
	defer func() {
		time.Sleep(15 * time.Millisecond)
		_ = srv.Shutdown(context.Background())
	}()

	// Seed a known session generation so we verify unauthorized requests never touch it.
	srv.mu.Lock()
	srv.sessGen = 7
	srv.mu.Unlock()

	// 1. Missing/wrong token on /q72b must return 401 BEFORE Upgrade and leave sessGen untouched.
	for _, tc := range []struct {
		name string
		url  string
		hdr  string
	}{
		{"missing", "/q72b", ""},
		{"wrong_query", "/q72b?token=wrong", ""},
		{"wrong_header", "/q72b", "wrong"},
	} {
		req := httptest.NewRequest(http.MethodGet, tc.url, nil)
		if tc.hdr != "" {
			req.Header.Set("X-OpenCloudXR-Token", tc.hdr)
		}
		rr := httptest.NewRecorder()
		srv.handleWebTransport(rr, req)
		if rr.Code != http.StatusUnauthorized {
			t.Fatalf("%s: expected 401 on /q72b, got %d", tc.name, rr.Code)
		}
	}
	srv.mu.Lock()
	if srv.sessGen != 7 {
		srv.mu.Unlock()
		t.Fatalf("unauthorized /q72b mutated sessGen: got %d want 7", srv.sessGen)
	}
	srv.mu.Unlock()

	// 2. checkToken accepts X-OpenCloudXR-Token, Authorization: Bearer, and ?token=.
	for _, tc := range []struct {
		name string
		req  *http.Request
		want bool
	}{
		{"missing", httptest.NewRequest(http.MethodGet, "/api/status", nil), false},
		{"query_ok", httptest.NewRequest(http.MethodGet, "/api/status?token="+secret, nil), true},
		{"header_ok", func() *http.Request {
			r := httptest.NewRequest(http.MethodGet, "/api/status", nil)
			r.Header.Set("X-OpenCloudXR-Token", secret)
			return r
		}(), true},
		{"bearer_ok", func() *http.Request {
			r := httptest.NewRequest(http.MethodGet, "/api/status", nil)
			r.Header.Set("Authorization", "Bearer "+secret)
			return r
		}(), true},
		{"bearer_bad", func() *http.Request {
			r := httptest.NewRequest(http.MethodGet, "/api/status", nil)
			r.Header.Set("Authorization", "Bearer nope")
			return r
		}(), false},
	} {
		if got := srv.checkToken(tc.req); got != tc.want {
			t.Fatalf("checkToken(%s) = %v, want %v", tc.name, got, tc.want)
		}
	}

	// 3. Token must NEVER appear in /api/status JSON.
	raw, err := json.Marshal(srv.Status())
	if err != nil {
		t.Fatalf("Marshal Status: %v", err)
	}
	if strings.Contains(string(raw), secret) {
		t.Fatalf("auth token leaked into /api/status JSON: %s", string(raw))
	}
}

func TestPhase1_DisableTracePrivacyMode(t *testing.T) {
	srv, err := NewServer(ServerConfig{
		HTTPAddr:     ":0",
		WTAddr:       ":0",
		DisableTrace: true,
		ActiveURL:    func() string { return "https://clinic.example.org/vr?patient_id=12345&token=abc" },
	})
	if err != nil {
		t.Fatalf("NewServer DisableTrace: %v", err)
	}
	if err := srv.Start(context.Background()); err != nil {
		t.Fatalf("srv.Start CA mode: %v", err)
	}
	defer func() {
		time.Sleep(15 * time.Millisecond)
		_ = srv.Shutdown(context.Background())
	}()

	if srv.trace != nil {
		t.Fatalf("expected srv.trace == nil when DisableTrace=true")
	}
	st := srv.Status()
	if strings.Contains(st.ActiveURL, "patient_id") || strings.Contains(st.ActiveURL, "token") || strings.Contains(st.ActiveURL, "?") {
		t.Fatalf("expected query string stripped from ActiveURL in --no-trace mode, got %q", st.ActiveURL)
	}

	// /api/trace/status -> disabled:true
	rr := httptest.NewRecorder()
	srv.handleTraceStatus(rr, httptest.NewRequest(http.MethodGet, "/api/trace/status", nil))
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"disabled":true`) {
		t.Fatalf("unexpected /api/trace/status: code=%d body=%s", rr.Code, rr.Body.String())
	}

	// POST /api/trace/save -> 503
	rr2 := httptest.NewRecorder()
	srv.handleTraceSave(rr2, httptest.NewRequest(http.MethodPost, "/api/trace/save", strings.NewReader("{}")))
	if rr2.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 on /api/trace/save when DisableTrace=true, got %d", rr2.Code)
	}
}

func TestPhase1_StaleSessGenDatagramIgnored(t *testing.T) {
	srv, err := NewServer(ServerConfig{
		HTTPAddr:     ":0",
		WTAddr:       ":0",
		DisableTrace: true,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	if err := srv.Start(context.Background()); err != nil {
		t.Fatalf("srv.Start CA mode: %v", err)
	}
	defer func() {
		time.Sleep(15 * time.Millisecond)
		_ = srv.Shutdown(context.Background())
	}()

	srv.mu.Lock()
	srv.sessGen = 5
	srv.mu.Unlock()

	var mats [64]float32
	for _, off := range []int{0, 16, 32, 48} {
		mats[off+0], mats[off+5], mats[off+10], mats[off+15] = 1, 1, 1, 1
	}
	pose := PoseDatagram{
		Seq:      99,
		SampleMs: 1234.5,
		Mats:     mats,
	}
	// Stale sessGen (4 != 5) must be ignored and must not update latestPose or posesReceived.
	srv.handlePose(4, pose)
	if srv.PosesReceived() != 0 {
		t.Fatalf("stale sessGen pose was accepted: posesReceived=%d", srv.PosesReceived())
	}
	// Current sessGen (5 == 5) must be accepted.
	srv.handlePose(5, pose)
	if srv.PosesReceived() != 1 {
		t.Fatalf("current sessGen pose was rejected: posesReceived=%d", srv.PosesReceived())
	}
}
