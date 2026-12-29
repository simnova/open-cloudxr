package transport

import (
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestGenerateEphemeralCert(t *testing.T) {
	c, err := GenerateEphemeralCert([]net.IP{net.ParseIP("192.168.1.50")}, 7)
	if err != nil {
		t.Fatalf("GenerateEphemeralCert: %v", err)
	}
	if len(c.FingerprintHex) != 64 {
		t.Fatalf("fingerprint len = %d, want 64", len(c.FingerprintHex))
	}
	if len(c.IPSANs) < 3 {
		t.Fatalf("expected loopback + LAN IP SANs, got %v", c.IPSANs)
	}
	if _, err := GenerateEphemeralCert(nil, MaxCertDays+1); err == nil {
		t.Fatal("expected error for cert lifetime > MaxCertDays")
	}
}

func TestGenerateEphemeralCert_DefaultLifetimeAndBounds(t *testing.T) {
	before := time.Now()
	c, err := GenerateEphemeralCert(nil, 0)
	if err != nil {
		t.Fatalf("GenerateEphemeralCert(days=0): %v", err)
	}
	after := time.Now()

	const wantDays = 7
	minNotAfter := before.Add(wantDays*24*time.Hour - 2*time.Second)
	maxNotAfter := after.Add(wantDays*24*time.Hour + 2*time.Second)
	if c.NotAfter.Before(minNotAfter) || c.NotAfter.After(maxNotAfter) {
		t.Fatalf("NotAfter=%v want within [%v, %v] for default %d-day lifetime", c.NotAfter, minNotAfter, maxNotAfter, wantDays)
	}

	for _, days := range []int{-1, MaxCertDays + 1} {
		if _, err := GenerateEphemeralCert(nil, days); err == nil {
			t.Fatalf("expected error for cert lifetime days=%d", days)
		}
	}
}

func TestGenerateEphemeralCert_Properties(t *testing.T) {
	c, err := GenerateEphemeralCert([]net.IP{net.ParseIP("192.168.1.50")}, 7)
	if err != nil {
		t.Fatalf("GenerateEphemeralCert: %v", err)
	}
	if c.CATrusted {
		t.Fatal("CATrusted = true, want false for ephemeral cert")
	}
	if len(c.FingerprintHex) != 64 {
		t.Fatalf("fingerprint len = %d, want 64", len(c.FingerprintHex))
	}
	for i, r := range c.FingerprintHex {
		if (r < '0' || r > '9') && (r < 'a' || r > 'f') {
			t.Fatalf("fingerprint[%d]=%q is not lowercase hex: %q", i, r, c.FingerprintHex)
		}
	}

	hasIPv4Loopback := false
	hasIPv6Loopback := false
	for _, ip := range c.IPSANs {
		if ip.Equal(net.ParseIP("127.0.0.1")) {
			hasIPv4Loopback = true
		}
		if ip.Equal(net.ParseIP("::1")) {
			hasIPv6Loopback = true
		}
	}
	if !hasIPv4Loopback || !hasIPv6Loopback {
		t.Fatalf("expected loopback SANs 127.0.0.1 and ::1, got %v", c.IPSANs)
	}
}

func TestLoadCertFile(t *testing.T) {
	t.Run("missing paths", func(t *testing.T) {
		dir := t.TempDir()
		missingCert := filepath.Join(dir, "missing-cert.pem")
		missingKey := filepath.Join(dir, "missing-key.pem")
		if _, err := LoadCertFile(missingCert, missingKey); err == nil {
			t.Fatal("expected error for missing cert/key paths")
		}
	})

	t.Run("invalid PEM content", func(t *testing.T) {
		dir := t.TempDir()
		certPath := filepath.Join(dir, "cert.pem")
		keyPath := filepath.Join(dir, "key.pem")
		if err := os.WriteFile(certPath, []byte("not a valid pem cert"), 0o600); err != nil {
			t.Fatalf("write cert: %v", err)
		}
		if err := os.WriteFile(keyPath, []byte("not a valid pem key"), 0o600); err != nil {
			t.Fatalf("write key: %v", err)
		}
		if _, err := LoadCertFile(certPath, keyPath); err == nil {
			t.Fatal("expected error for invalid PEM content")
		}
	})
}
