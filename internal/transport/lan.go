package transport

import (
	"bytes"
	"fmt"
	"net"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
)

// AdvertiseIPEnv is the environment variable providing the default
// --advertise-ip value for `opencloudxr serve`. When set to a valid IP,
// DiscoverLANEndpoints moves that endpoint to the front (or synthesizes it
// when it is not discovered) so PairingURLs[0] — the dashboard QR payload —
// and the advertised WebTransport URL in /api/status use the pinned IP.
const AdvertiseIPEnv = "OPENCLOUDXR_ADVERTISE_IP"

// LANEndpoint represents a local network interface usable for direct-IP pairing.
type LANEndpoint struct {
	Interface string
	IP        net.IP
}

// virtualInterfacePrefixes are interface-name prefixes that almost never
// route to a Quest on the clinic LAN: VPN tunnels (utun/wg/tun/tap/
// tailscale), hypervisor bridges (bridge/vmnet/vboxnet/docker/veth/virbr),
// Windows hypervisor adapters ("VMware Network Adapter ...",
// "VirtualBox Host-Only ..."), and Apple link-local radios
// (awdl/llw/anpi/ap). Loopback ("lo") is matched separately by
// isLoopbackInterfaceName so that names such as Windows'
// "Local Area Connection" are not misclassified by the "lo" prefix. Docker
// user-defined bridges ("br-<12 hex>") are matched separately by
// isDockerUserDefinedBridge so that a host LAN bridge such as "br0" or
// "br-lan" is not misclassified. Container/LXD bridges ("podman<N>",
// "cni<N>", "lxcbr<N>", "lxdbr<N>") are matched separately by
// isNumberedVirtualInterface so the digit suffix keeps the match narrow.
var virtualInterfacePrefixes = []string{
	"utun", "bridge", "vmnet", "awdl", "llw", "docker", "veth",
	"tailscale", "wg", "tun", "tap", "anpi", "ap", "vboxnet", "virbr",
	"vmware network adapter", "virtualbox host-only",
}

// virtualNumberedPrefixes are interface-name prefixes for container/LXD
// bridges that are virtual only when followed by digits ("podman0",
// "cni0", "lxcbr0", "lxdbr0"). Requiring the numeric suffix keeps the
// match narrow so unrelated names sharing a prefix stay non-virtual.
var virtualNumberedPrefixes = []string{"podman", "cni", "lxcbr", "lxdbr"}

// preferredInterfaceRank orders the usual physical LAN interfaces ahead of
// other non-virtual names within the same address category. Lower is better;
// names not listed share rank 3 and fall back to name/IP ordering.
var preferredInterfaceRank = map[string]int{
	"en0":   0,
	"wlan0": 1,
	"eth0":  2,
}

// isNumberedVirtualInterface reports whether the lowercased name is a
// container/LXD bridge: a virtualNumberedPrefixes prefix ("podman",
// "cni", "lxcbr", "lxdbr") followed by one or more digits, e.g.
// "podman0", "cni0", "lxcbr0", "lxdbr0".
func isNumberedVirtualInterface(n string) bool {
	for _, prefix := range virtualNumberedPrefixes {
		if !strings.HasPrefix(n, prefix) {
			continue
		}
		rest := n[len(prefix):]
		if rest == "" {
			continue
		}
		numbered := true
		for _, c := range rest {
			if c < '0' || c > '9' {
				numbered = false
				break
			}
		}
		if numbered {
			return true
		}
	}
	return false
}

// isDockerUserDefinedBridge reports whether the lowercased name is a Docker
// user-defined network bridge: "br-" followed by exactly 12 hex characters
// (the truncated network ID Docker uses, e.g. "br-1a2b3c4d5e6f"). Shorter or
// longer "br-..." names, and "br0"/"br-lan", do not match: those can be the
// host's real LAN bridge.
func isDockerUserDefinedBridge(n string) bool {
	const prefix = "br-"
	if len(n) != len(prefix)+12 || !strings.HasPrefix(n, prefix) {
		return false
	}
	for _, c := range n[len(prefix):] {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// isLoopbackInterfaceName reports whether the lowercased name is a loopback
// interface: "lo" optionally followed by digits ("lo", "lo0", "LO0" before
// lowercasing), or a "loopback ..." name (e.g. Windows' "Loopback
// Pseudo-Interface 1"). A bare "lo" prefix check would also misclassify
// Windows' physical "Local Area Connection" adapters.
func isLoopbackInterfaceName(n string) bool {
	if strings.HasPrefix(n, "loopback") {
		return true
	}
	if n == "lo" {
		return true
	}
	if !strings.HasPrefix(n, "lo") || len(n) == len("lo") {
		return false
	}
	for _, c := range n[len("lo"):] {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

// IsLikelyVirtualInterface reports whether name looks like a virtual,
// tunnel, hypervisor-bridge, container/LXD bridge, or loopback interface
// rather than a physical LAN NIC. Matching is a case-insensitive prefix
// check against virtualInterfacePrefixes (e.g. "utun0", "vmnet8",
// "docker0", "virbr0", "VMware Network Adapter VMnet8",
// "VirtualBox Host-Only Network"), plus container/LXD bridges
// ("podman0", "cni0", "lxcbr0", "lxdbr0", matched as a prefix followed
// by digits), Docker user-defined bridges ("br-<12 hex>"), and loopback
// names ("lo0"), which are matched exactly rather than by prefix.
func IsLikelyVirtualInterface(name string) bool {
	n := strings.ToLower(strings.TrimSpace(name))
	if n == "" {
		return false
	}
	if isDockerUserDefinedBridge(n) || isLoopbackInterfaceName(n) || isNumberedVirtualInterface(n) {
		return true
	}
	for _, prefix := range virtualInterfacePrefixes {
		if strings.HasPrefix(n, prefix) {
			return true
		}
	}
	return false
}

func preferredRank(name string) int {
	if r, ok := preferredInterfaceRank[strings.ToLower(strings.TrimSpace(name))]; ok {
		return r
	}
	return 3
}

// isRFC1918IPv4 reports strict RFC1918 membership (10/8, 172.16/12,
// 192.168/16). It deliberately avoids net.IP.IsPrivate, which also covers
// the RFC 6598 shared (CGNAT 100.64/10) and RFC 4193 ranges.
func isRFC1918IPv4(ip net.IP) bool {
	v4 := ip.To4()
	if v4 == nil {
		return false
	}
	switch {
	case v4[0] == 10:
		return true
	case v4[0] == 172 && v4[1] >= 16 && v4[1] <= 31:
		return true
	case v4[0] == 192 && v4[1] == 168:
		return true
	}
	return false
}

// endpointCategory buckets addresses for ranking within the non-virtual
// (or within the virtual) group:
//
//	0: RFC1918 IPv4 (clinic/home LAN — the Quest pairing target)
//	1: other routable IPv4 (public, CGNAT, ...)
//	2: other IPv6 (ULA/global)
//	3: loopback / link-local / unspecified / multicast / invalid
func endpointCategory(ep LANEndpoint) int {
	ip := ep.IP
	if ip == nil {
		return 3
	}
	if v4 := ip.To4(); v4 != nil {
		if isRFC1918IPv4(v4) {
			return 0
		}
		if v4.IsLoopback() || v4.IsLinkLocalUnicast() || v4.IsUnspecified() || v4.IsMulticast() {
			return 3
		}
		return 1
	}
	if ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() || ip.IsMulticast() {
		return 3
	}
	if ip.To16() == nil {
		return 3
	}
	return 2
}

func cloneIP(ip net.IP) net.IP {
	if ip == nil {
		return nil
	}
	out := make(net.IP, len(ip))
	copy(out, ip)
	return out
}

func cloneEndpoint(ep LANEndpoint) LANEndpoint {
	return LANEndpoint{Interface: ep.Interface, IP: cloneIP(ep.IP)}
}

// compareLANIPs is a deterministic total order over IPs: nil sorts last,
// IPv4 compares by its 4 bytes, everything else by its 16 bytes (falling
// back to the String form so equal-byte representations still order stably
// regardless of input permutation).
func compareLANIPs(a, b net.IP) int {
	if a == nil && b == nil {
		return 0
	}
	if a == nil {
		return 1
	}
	if b == nil {
		return -1
	}
	if a4, b4 := a.To4(), b.To4(); a4 != nil && b4 != nil {
		if c := bytes.Compare(a4, b4); c != 0 {
			return c
		}
	} else if c := bytes.Compare(a.To16(), b.To16()); c != 0 {
		return c
	}
	return strings.Compare(a.String(), b.String())
}

// compareLANEndpoints implements the ranking: non-virtual before virtual;
// within each group RFC1918 IPv4, then other IPv4, then IPv6, then the
// rest; preferred physical names (en0/wlan0/eth0) first; then interface
// name, then IP, deterministically.
func compareLANEndpoints(a, b LANEndpoint) int {
	aVirt, bVirt := IsLikelyVirtualInterface(a.Interface), IsLikelyVirtualInterface(b.Interface)
	if aVirt != bVirt {
		if aVirt {
			return 1
		}
		return -1
	}
	if ca, cb := endpointCategory(a), endpointCategory(b); ca != cb {
		if ca < cb {
			return -1
		}
		return 1
	}
	if pa, pb := preferredRank(a.Interface), preferredRank(b.Interface); pa != pb {
		if pa < pb {
			return -1
		}
		return 1
	}
	if c := strings.Compare(a.Interface, b.Interface); c != 0 {
		return c
	}
	return compareLANIPs(a.IP, b.IP)
}

// RankLANEndpoints returns a sorted copy of eps; the input slice (and its
// IPs) is never mutated. Non-virtual RFC1918 IPv4 endpoints rank first
// (preferring en0/wlan0/eth0), other non-virtual IPv4 next, and virtual
// interfaces (see IsLikelyVirtualInterface) last. Ties break
// deterministically by interface name, then IP.
func RankLANEndpoints(eps []LANEndpoint) []LANEndpoint {
	if eps == nil {
		return nil
	}
	out := make([]LANEndpoint, len(eps))
	for i, ep := range eps {
		out[i] = cloneEndpoint(ep)
	}
	slices.SortStableFunc(out, compareLANEndpoints)
	return out
}

// ParseAdvertiseIP validates an operator-supplied advertise IP (the
// --advertise-ip flag / OPENCLOUDXR_ADVERTISE_IP value). Empty input is
// "no override" (nil, nil). Bracketed IPv6 ("[fd00::1]") is accepted.
// Hostnames, host:port forms, zones, unspecified, multicast, loopback,
// and link-local (unicast or multicast) addresses are rejected: the result
// must be a plain unicast IPv4 or IPv6 address usable verbatim in a pairing
// URL. IPv4 results are normalized to the 4-byte form.
func ParseAdvertiseIP(raw string) (net.IP, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, nil
	}
	if strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]") && len(s) >= 2 {
		s = s[1 : len(s)-1]
	}
	if strings.Contains(s, "%") {
		return nil, fmt.Errorf("invalid advertise IP %q: IPv6 zones are not supported", raw)
	}
	ip := net.ParseIP(s)
	if ip == nil {
		return nil, fmt.Errorf("invalid advertise IP %q: not an IPv4 or IPv6 address", raw)
	}
	if ip.IsLoopback() {
		return nil, fmt.Errorf("invalid advertise IP %q: loopback addresses are not reachable from the Quest; use a LAN address", raw)
	}
	if ip.IsLinkLocalUnicast() {
		return nil, fmt.Errorf("invalid advertise IP %q: link-local unicast addresses are not routable from the Quest; use a LAN address", raw)
	}
	if ip.IsLinkLocalMulticast() {
		return nil, fmt.Errorf("invalid advertise IP %q: link-local multicast addresses are not unicast LAN addresses", raw)
	}
	if ip.IsUnspecified() || ip.IsMulticast() {
		return nil, fmt.Errorf("invalid advertise IP %q: must be a unicast address", raw)
	}
	if v4 := ip.To4(); v4 != nil {
		return cloneIP(v4), nil
	}
	return cloneIP(ip.To16()), nil
}

// AdvertisedIPFromEnv returns the validated OPENCLOUDXR_ADVERTISE_IP value,
// or (nil, nil) when unset/empty.
func AdvertisedIPFromEnv() (net.IP, error) {
	return ParseAdvertiseIP(os.Getenv(AdvertiseIPEnv))
}

func advertisedIPFromEnv() net.IP {
	ip, err := ParseAdvertiseIP(os.Getenv(AdvertiseIPEnv))
	if err != nil {
		return nil
	}
	return ip
}

// PrioritizeAdvertisedEndpoint returns a ranked copy of eps with the
// endpoint matching advertised moved to the front. When no endpoint
// matches, a synthetic endpoint for advertised (empty Interface) is
// prepended, so an operator-pinned IP — including an IPv6 address that
// DiscoverLANEndpoints' IPv4 scan cannot see — is always advertised first.
// A nil advertised returns the plain ranked copy. The input is not mutated.
func PrioritizeAdvertisedEndpoint(eps []LANEndpoint, advertised net.IP) []LANEndpoint {
	return prioritizeAdvertised(eps, advertised, "")
}

func prioritizeAdvertised(eps []LANEndpoint, advertised net.IP, syntheticInterface string) []LANEndpoint {
	ranked := RankLANEndpoints(eps)
	if advertised == nil {
		return ranked
	}
	for i, ep := range ranked {
		if ep.IP.Equal(advertised) {
			moveToFront := LANEndpoint{Interface: ep.Interface, IP: cloneIP(ep.IP)}
			rest := make([]LANEndpoint, 0, len(ranked)-1)
			for j, other := range ranked {
				if j != i {
					rest = append(rest, other)
				}
			}
			out := make([]LANEndpoint, 0, len(ranked))
			out = append(out, moveToFront)
			out = append(out, rest...)
			return out
		}
	}
	head := LANEndpoint{Interface: syntheticInterface, IP: cloneIP(normalizeAdvertiseIP(advertised))}
	out := make([]LANEndpoint, 0, len(ranked)+1)
	out = append(out, head)
	out = append(out, ranked...)
	return out
}

func normalizeAdvertiseIP(ip net.IP) net.IP {
	if v4 := ip.To4(); v4 != nil {
		return v4
	}
	return ip.To16()
}

// interfaceNameForIP best-effort maps an IP to the interface that owns it
// (any family, including IPv6). Used to label a synthetic advertised
// endpoint. Returns "" when the IP is not assigned locally.
func interfaceNameForIP(want net.IP) string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	for _, iface := range ifaces {
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			var ip net.IP
			switch v := a.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip != nil && ip.Equal(want) {
				return iface.Name
			}
		}
	}
	return ""
}

// DiscoverLANEndpoints lists active non-loopback IPv4 interfaces on this host,
// ranked by RankLANEndpoints. When OPENCLOUDXR_ADVERTISE_IP holds a valid IP
// it is prioritized to the front (see PrioritizeAdvertisedEndpoint), which
// is what makes serve's --advertise-ip steer the advertised WebTransport URL
// and the dashboard QR (PairingURLs[0]) without changing this API. An
// invalid env value is ignored here; `serve` validates it up front and
// fails fast.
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
			out = append(out, LANEndpoint{Interface: iface.Name, IP: cloneIP(v4)})
		}
	}
	advertised := advertisedIPFromEnv()
	if advertised == nil {
		return RankLANEndpoints(out)
	}
	ranked := RankLANEndpoints(out)
	for _, ep := range ranked {
		if ep.IP.Equal(advertised) {
			return prioritizeAdvertised(out, advertised, "")
		}
	}
	return prioritizeAdvertised(out, advertised, interfaceNameForIP(advertised))
}

// formatLANHostPort renders ip:port for use in a URL authority, bracketing
// IPv6 literals (including stripping any brackets the caller supplied) via
// net.JoinHostPort, and %-escaping an IPv6 zone separator as %25 per URL
// rules.
func formatLANHostPort(ip string, port int) string {
	h := strings.TrimSpace(ip)
	if len(h) >= 2 && h[0] == '[' && h[len(h)-1] == ']' {
		h = h[1 : len(h)-1]
	}
	s := net.JoinHostPort(h, strconv.Itoa(port))
	if strings.HasPrefix(s, "[") {
		if i := strings.IndexByte(s, ']'); i >= 0 {
			s = strings.Replace(s[:i], "%", "%25", 1) + s[i:]
		}
	}
	return s
}

// WebTransportURL builds the https://<ip>:<port>/q72b endpoint URL for ip,
// bracketing IPv6 literals correctly. ip may be a bare IPv4/IPv6 literal
// or a bracketed IPv6 literal.
func WebTransportURL(ip string, wtPort int) string {
	return "https://" + formatLANHostPort(ip, wtPort) + "/q72b"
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
	wtURL := WebTransportURL(ip, wtPort)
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
	return fmt.Sprintf("%s://%s/?%s", scheme, formatLANHostPort(ip, httpPort), q.Encode())
}
