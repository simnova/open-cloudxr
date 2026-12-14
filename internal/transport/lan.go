package transport

import (
	"fmt"
	"net"
	"net/url"
)

// LANEndpoint represents a local network interface usable for direct-IP pairing.
type LANEndpoint struct {
	Interface string
	IP        net.IP
}

// DiscoverLANEndpoints lists active non-loopback IPv4 interfaces on this host.
func DiscoverLANEndpoints() []LANEndpoint {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var out []LANEndpoint
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			v4 := ipNet.IP.To4()
			if v4 == nil || v4.IsLoopback() || v4.IsLinkLocalUnicast() {
				continue
			}
			out = append(out, LANEndpoint{Interface: iface.Name, IP: v4})
		}
	}
	return out
}

// PairingURL builds the zero-ADB Quest Browser URL that auto-fills both the
// WebTransport endpoint and its pinned SHA-256 certificate hash. An empty
// certHashHex selects CA mode: the viewer is served over https:// and no
// hash pin is advertised (the browser validates the CA chain instead).
func PairingURL(ip string, httpPort, wtPort int, certHashHex string) string {
	return pairingURL(ip, httpPort, wtPort, certHashHex, certHashHex == "" /* caTrusted */, "")
}

// pairingURL is PairingURL with explicit CA/trust and optional-auth-token
// control. When token is non-empty it is appended as ?token= so a scanned
// QR pairing URL authenticates the viewer and WebTransport handshake
// seamlessly. Callers that must never leak the token (e.g. /api/status)
// pass token == "".
func pairingURL(ip string, httpPort, wtPort int, certHashHex string, caTrusted bool, token string) string {
	wtURL := fmt.Sprintf("https://%s:%d/q72b", ip, wtPort)
	q := url.Values{}
	q.Set("wt", wtURL)
	scheme := "http"
	if caTrusted {
		scheme = "https"
	} else {
		q.Set("hash", certHashHex)
	}
	if token != "" {
		q.Set("token", token)
	}
	return fmt.Sprintf("%s://%s:%d/?%s", scheme, ip, httpPort, q.Encode())
}
