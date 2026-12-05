package transport

import (
	"net"
	"testing"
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
