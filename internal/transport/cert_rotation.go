package transport

import (
	"bytes"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"slices"
	"time"
)

const (
	// ephemeralCertDays is the lifetime of a pinned certificate.
	ephemeralCertDays = 7
	// certRenewBefore is how long before expiry a pinned certificate is replaced.
	certRenewBefore = 24 * time.Hour
	// defaultCertCheckInterval is short so that a host waking from sleep, and a
	// replaced --cert/--key pair, are both handled promptly.
	defaultCertCheckInterval = time.Minute
)

// mintLANCert mints a pinned certificate covering the current LAN addresses.
func mintLANCert(now time.Time) (*EphemeralCert, error) {
	endpoints := DiscoverLANEndpoints()
	ips := make([]net.IP, 0, len(endpoints))
	for _, ep := range endpoints {
		ips = append(ips, ep.IP)
	}
	return generateEphemeralCertAt(ips, ephemeralCertDays, now)
}

// getCertificate serves the current certificate to each new TLS handshake.
// Established sessions are unaffected by a later swap.
func (s *Server) getCertificate(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	cert := s.cert.Load()
	if cert == nil {
		return nil, errors.New("transport: no server certificate")
	}
	return &cert.TLSCert, nil
}

// certRenewalLoop keeps the server certificate current until shutdown.
func (s *Server) certRenewalLoop() {
	ticker := time.NewTicker(s.cfg.certCheckInterval)
	defer ticker.Stop()
	lastWarning := ""
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
		}
		err := s.refreshCert(s.cfg.certClock())
		if err == nil {
			lastWarning = ""
			continue
		}
		// A bad pair stays on disk until the operator fixes it: warn once per
		// distinct problem, not on every check.
		if msg := err.Error(); msg != lastWarning {
			lastWarning = msg
			s.log.Warn("server certificate not updated; keeping the current one and retrying", "err", err)
		}
	}
}

// refreshCert installs a replacement certificate if one is due (pinned mode)
// or available on disk (CA mode). On error the current certificate stays.
func (s *Server) refreshCert(now time.Time) error {
	cur := s.cert.Load()
	if cur.CATrusted {
		return s.reloadCACert(cur, now)
	}
	if now.Before(cur.NotAfter.Add(-certRenewBefore)) {
		return nil
	}
	next, err := mintLANCert(now)
	if err != nil {
		return err
	}
	s.cert.Store(next)
	s.log.Info("server certificate renewed", "certHash", next.FingerprintHex, "notAfter", next.NotAfter)
	return nil
}

func (s *Server) reloadCACert(cur *EphemeralCert, now time.Time) error {
	next, err := LoadCertFile(s.cfg.CertFile, s.cfg.KeyFile)
	if err != nil {
		return err
	}
	// Comparing the chain is enough: LoadCertFile already proved that the key
	// matches the leaf.
	if slices.EqualFunc(next.TLSCert.Certificate, cur.TLSCert.Certificate, bytes.Equal) {
		return nil
	}
	if now.After(next.NotAfter) {
		return fmt.Errorf("transport: replacement certificate expired at %s", next.NotAfter.Format(time.RFC3339))
	}
	if notBefore := next.TLSCert.Leaf.NotBefore; now.Before(notBefore) {
		return fmt.Errorf("transport: replacement certificate is not valid until %s", notBefore.Format(time.RFC3339))
	}
	s.cert.Store(next)
	s.log.Info("server certificate reloaded from disk", "notAfter", next.NotAfter)
	return nil
}
