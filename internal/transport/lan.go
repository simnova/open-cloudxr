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
// WebTransport endpoint and its pinned SHA-256 certificate hash.
func PairingURL(ip string, httpPort, wtPort int, certHashHex string) string {
	wtURL := fmt.Sprintf("https://%s:%d/q72b", ip, wtPort)
	q := url.Values{}
	q.Set("wt", wtURL)
	q.Set("hash", certHashHex)
	return fmt.Sprintf("http://%s:%d/?%s", ip, httpPort, q.Encode())
}
