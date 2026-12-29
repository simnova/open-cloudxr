// Package transport implements the WebTransport (HTTP/3) stereo streaming
// server, ephemeral ECDSA P-256 certificate pinning, LAN pairing discovery,
// and the Q72 wire protocol codec.
package transport

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"fmt"
	"math/big"
	"net"
	"time"
)

// MaxCertDays enforces the W3C WebTransport serverCertificateHashes lifetime
// ceiling (<= 14 days; capped at 13 for clock-skew headroom).
const MaxCertDays = 13

// EphemeralCert holds an in-memory self-signed ECDSA P-256 leaf certificate
// suitable for WebTransport direct-IP pinning without touching disk.
type EphemeralCert struct {
	TLSCert        tls.Certificate
	FingerprintHex string // 64-char lowercase hex SHA-256 of DER cert (empty in CA mode)
	CATrusted      bool   // true when loaded from a CA-signed --cert/--key pair (no pinning needed)
	NotAfter       time.Time
	IPSANs         []net.IP
}

// GenerateEphemeralCert mints an ECDSA P-256 leaf valid for days (default 7,
// max 13) covering loopback plus any supplied LAN IP addresses.
func GenerateEphemeralCert(ips []net.IP, days int) (*EphemeralCert, error) {
	return generateEphemeralCertAt(ips, days, time.Now())
}

// generateEphemeralCertAt is GenerateEphemeralCert with an explicit issue time.
func generateEphemeralCertAt(ips []net.IP, days int, now time.Time) (*EphemeralCert, error) {
	if days == 0 {
		days = 7
	}
	if days < 1 || days > MaxCertDays {
		return nil, fmt.Errorf("transport: cert lifetime %d days outside [1,%d]", days, MaxCertDays)
	}

	sanIPs := []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")}
	seen := map[string]bool{"127.0.0.1": true, "::1": true}
	for _, ip := range ips {
		if ip == nil {
			continue
		}
		if s := ip.String(); !seen[s] {
			seen[s] = true
			sanIPs = append(sanIPs, ip)
		}
	}

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("transport: generate ECDSA key: %w", err)
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, fmt.Errorf("transport: generate serial: %w", err)
	}

	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			Organization: []string{"opencloudxr"},
			CommonName:   "opencloudxr-direct-ip",
		},
		NotBefore:   now.Add(-5 * time.Minute),
		NotAfter:    now.Add(time.Duration(days) * 24 * time.Hour),
		KeyUsage:    x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses: sanIPs,
		DNSNames:    []string{"localhost"},
	}

	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, fmt.Errorf("transport: create cert: %w", err)
	}
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, fmt.Errorf("transport: parse cert: %w", err)
	}

	sum := sha256.Sum256(der)
	return &EphemeralCert{
		TLSCert: tls.Certificate{
			Certificate: [][]byte{der},
			PrivateKey:  key,
			Leaf:        leaf,
		},
		FingerprintHex: hex.EncodeToString(sum[:]),
		NotAfter:       leaf.NotAfter,
		IPSANs:         sanIPs,
	}, nil
}

// LoadCertFile loads a CA-signed certificate/key pair (PEM) from disk for
// --cert/--key mode. The browser validates the chain against the OS/Quest
// trust store, so no SHA-256 pin is advertised: CATrusted is set and
// FingerprintHex is intentionally empty.
func LoadCertFile(certPath, keyPath string) (*EphemeralCert, error) {
	tlsCert, err := tls.LoadX509KeyPair(certPath, keyPath)
	if err != nil {
		return nil, fmt.Errorf("transport: load cert/key pair: %w", err)
	}
	if len(tlsCert.Certificate) == 0 {
		return nil, fmt.Errorf("transport: cert/key pair %s contains no certificate", certPath)
	}
	leaf := tlsCert.Leaf
	if leaf == nil {
		leaf, err = x509.ParseCertificate(tlsCert.Certificate[0])
		if err != nil {
			return nil, fmt.Errorf("transport: parse leaf certificate: %w", err)
		}
		tlsCert.Leaf = leaf
	}
	return &EphemeralCert{
		TLSCert:        tlsCert,
		FingerprintHex: "",
		CATrusted:      true,
		NotAfter:       leaf.NotAfter,
		IPSANs:         leaf.IPAddresses,
	}, nil
}
