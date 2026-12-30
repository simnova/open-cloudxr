package transport

import (
	"net"
	"net/url"
	"reflect"
	"strings"
	"testing"
)

func lanEP(iface, ip string) LANEndpoint {
	return LANEndpoint{Interface: iface, IP: net.ParseIP(ip)}
}

func epKeys(eps []LANEndpoint) []string {
	out := make([]string, len(eps))
	for i, ep := range eps {
		out[i] = ep.Interface + "=" + ep.IP.String()
	}
	return out
}

func TestRankLANEndpointsNonvirtualRFC1918FirstVirtualLast(t *testing.T) {
	in := []LANEndpoint{
		lanEP("utun0", "192.168.1.20"), // virtual RFC1918: still last group
		lanEP("eth0", "8.8.8.8"),       // non-virtual other IPv4
		lanEP("en5", "10.0.0.5"),       // RFC1918, non-preferred name
		lanEP("wlan0", "192.168.1.30"), // RFC1918, preferred
		lanEP("en0", "192.168.1.10"),   // RFC1918, most preferred
		lanEP("en0", "172.16.0.9"),     // RFC1918, most preferred, smaller IP
		lanEP("docker0", "10.0.0.2"),   // virtual RFC1918
		lanEP("eth0", "192.168.1.40"),  // RFC1918, preferred (ahead of en5)
		lanEP("en1", "100.64.0.1"),     // CGNAT: other IPv4, not RFC1918
	}
	orig := make([]LANEndpoint, len(in))
	copy(orig, in)

	got := RankLANEndpoints(in)
	want := []string{
		"en0=172.16.0.9",
		"en0=192.168.1.10",
		"wlan0=192.168.1.30",
		"eth0=192.168.1.40",
		"en5=10.0.0.5",
		"eth0=8.8.8.8",
		"en1=100.64.0.1",
		"docker0=10.0.0.2",
		"utun0=192.168.1.20",
	}
	if !reflect.DeepEqual(epKeys(got), want) {
		t.Fatalf("ranked = %v, want %v", epKeys(got), want)
	}
	// Purity: input order untouched, and mutating the result (slice slots
	// and IP bytes) must not leak back into the input.
	if !reflect.DeepEqual(epKeys(in), epKeys(orig)) {
		t.Fatalf("input mutated: %v, want %v", epKeys(in), epKeys(orig))
	}
	got[0].Interface = "mutated0"
	got[0].IP[0] = 99
	if in[5].Interface != "en0" || in[5].IP.String() != "172.16.0.9" {
		t.Fatalf("result aliases input: in[5] = %v", epKeys(in)[5])
	}
}

func TestRankLANEndpointsNameThenIPDeterministicTies(t *testing.T) {
	in := []LANEndpoint{
		lanEP("en2", "192.168.1.2"),
		lanEP("en1", "192.168.1.99"),
		lanEP("en1", "192.168.1.10"),
		lanEP("en3", "192.168.1.1"),
	}
	want := []string{"en1=192.168.1.10", "en1=192.168.1.99", "en2=192.168.1.2", "en3=192.168.1.1"}
	if got := epKeys(RankLANEndpoints(in)); !reflect.DeepEqual(got, want) {
		t.Fatalf("ranked = %v, want %v", got, want)
	}
	// Reversed input must rank identically: ordering is a function of the
	// endpoints, not of discovery/input order.
	rev := make([]LANEndpoint, len(in))
	for i, ep := range in {
		rev[len(in)-1-i] = ep
	}
	if got := epKeys(RankLANEndpoints(rev)); !reflect.DeepEqual(got, want) {
		t.Fatalf("reversed-input ranked = %v, want %v", got, want)
	}
	if got := RankLANEndpoints(nil); got != nil {
		t.Fatalf("RankLANEndpoints(nil) = %v, want nil", got)
	}
}

func TestRankLANEndpointsOtherIPv4BeforeIPv6BeforeVirtual(t *testing.T) {
	in := []LANEndpoint{
		lanEP("utun0", "fd00::10"),        // virtual IPv6: last
		lanEP("en0", "fd00::20"),          // non-virtual IPv6
		lanEP("en1", "203.0.113.7"),       // other IPv4 (TEST-NET-3)
		lanEP("en0", "192.168.0.42"),      // RFC1918 IPv4: first
		lanEP("bridge100", "192.168.0.9"), // virtual RFC1918 IPv4
	}
	want := []string{
		"en0=192.168.0.42",
		"en1=203.0.113.7",
		"en0=fd00::20",
		"bridge100=192.168.0.9",
		"utun0=fd00::10",
	}
	if got := epKeys(RankLANEndpoints(in)); !reflect.DeepEqual(got, want) {
		t.Fatalf("ranked = %v, want %v", got, want)
	}
}

func TestIsLikelyVirtualInterface(t *testing.T) {
	virtual := []string{
		"utun0", "utun5", "bridge0", "bridge100", "vmnet1", "vmnet8",
		"awdl0", "llw0", "docker0", "docker_gwbridge", "veth2a3b4c",
		"tailscale0", "wg0", "wg-quick0", "tun0", "tap0",
		"anpi0", "anpi1", "ap0", "ap1", "vboxnet0", "lo", "lo0", "LO0",
		"UTUN0", "Vmnet1", "DOCKER0",
		// Docker user-defined network bridges and libvirt bridges.
		"br-1a2b3c4d5e6f", "BR-1A2B3C4D5E6F", "virbr0", "virbr0-nic",
		// Container/LXD bridges and Windows hypervisor adapters.
		"podman0", "PODMAN0", "cni0", "lxcbr0", "lxdbr0", "LXDBR0",
		"VMware Network Adapter VMnet8", "vmware network adapter vmnet1",
		"VirtualBox Host-Only Network", "virtualbox host-only network",
	}
	for _, name := range virtual {
		if !IsLikelyVirtualInterface(name) {
			t.Fatalf("IsLikelyVirtualInterface(%q) = false, want true", name)
		}
	}
	physical := []string{
		"en0", "en1", "en5", "eth0", "eth1", "wlan0", "wlan1",
		"wlp3s0", "bond0", "enp0s3", "xutun0", "",
		// Host LAN bridges and Windows adapters are not Docker/libvirt
		// bridges or loopback, despite their "br"/"lo" prefixes.
		"br0", "br-lan", "br-1a2b3c4d5e6", "br-1a2b3c4d5e6f7", "br-1a2b3c4d5e6g",
		"Local Area Connection", "Local Area Connection 2",
		// Real adapters and possible host LAN bridges must stay
		// non-virtual (container/VM patterns above are narrow).
		"enp3s0", "wlp2s0", "Wi-Fi", "Ethernet", "Ethernet 2",
	}
	for _, name := range physical {
		if IsLikelyVirtualInterface(name) {
			t.Fatalf("IsLikelyVirtualInterface(%q) = true, want false", name)
		}
	}
}

func TestRankLANEndpointsDockerAndLibvirtBridgesBelowRealNIC(t *testing.T) {
	// Docker (br-<12 hex>) and libvirt (virbr0) bridges are RFC1918 too, but
	// a headset cannot reach them; the real NIC must rank first regardless
	// of input order (previously "br-..." sorted ahead of "enp...").
	in := []LANEndpoint{
		lanEP("enp3s0", "192.168.1.20"),
		lanEP("br-1a2b3c4d5e6f", "172.18.0.1"),
		lanEP("virbr0", "192.168.122.1"),
	}
	want := []string{
		"enp3s0=192.168.1.20",
		"br-1a2b3c4d5e6f=172.18.0.1",
		"virbr0=192.168.122.1",
	}
	if got := epKeys(RankLANEndpoints(in)); !reflect.DeepEqual(got, want) {
		t.Fatalf("ranked = %v, want %v", got, want)
	}
	rev := make([]LANEndpoint, len(in))
	for i, ep := range in {
		rev[len(in)-1-i] = ep
	}
	if got := epKeys(RankLANEndpoints(rev)); !reflect.DeepEqual(got, want) {
		t.Fatalf("reversed-input ranked = %v, want %v", got, want)
	}
}

func TestRankLANEndpointsRealAdapterBeatsContainerAndVMAdapters(t *testing.T) {
	// Each pair is a real LAN adapter plus a container/VM adapter that
	// previously ranked first (they tied on address type and won
	// alphabetically). The real adapter must rank first in both input
	// orders.
	pairs := []struct {
		name string
		real LANEndpoint
		virt LANEndpoint
	}{
		{"podman", lanEP("wlp2s0", "192.168.1.20"), lanEP("podman0", "10.88.0.1")},
		{"lxd", lanEP("wlp2s0", "192.168.1.20"), lanEP("lxdbr0", "10.20.0.1")},
		{"cni", lanEP("enp3s0", "192.168.1.20"), lanEP("cni0", "10.42.0.1")},
		{"vmware", lanEP("Wi-Fi", "192.168.1.20"), lanEP("VMware Network Adapter VMnet8", "192.168.80.1")},
		{"virtualbox", lanEP("Wi-Fi", "192.168.1.20"), lanEP("VirtualBox Host-Only Network", "192.168.56.1")},
		{"lxcbr", lanEP("enp3s0", "192.168.1.20"), lanEP("lxcbr0", "10.3.0.1")},
	}
	for _, tc := range pairs {
		want := []string{
			tc.real.Interface + "=" + tc.real.IP.String(),
			tc.virt.Interface + "=" + tc.virt.IP.String(),
		}
		for _, in := range [][]LANEndpoint{
			{tc.real, tc.virt},
			{tc.virt, tc.real},
		} {
			if got := epKeys(RankLANEndpoints(in)); !reflect.DeepEqual(got, want) {
				t.Fatalf("%s: ranked %v = %v, want %v", tc.name, epKeys(in), got, want)
			}
		}
		// A virtual adapter is still returned when it is the only one.
		if got := epKeys(RankLANEndpoints([]LANEndpoint{tc.virt})); !reflect.DeepEqual(got, want[1:]) {
			t.Fatalf("%s: virtual-only ranked = %v, want %v", tc.name, got, want[1:])
		}
		// An explicit --advertise-ip pin on the virtual adapter still
		// overrides the ranking.
		got := PrioritizeAdvertisedEndpoint([]LANEndpoint{tc.real, tc.virt}, tc.virt.IP)
		if len(got) == 0 || epKeys(got[:1])[0] != want[1] {
			t.Fatalf("%s: advertise-pinned ranked = %v, want first %q", tc.name, epKeys(got), want[1])
		}
	}
}

func TestParseAdvertiseIP(t *testing.T) {
	valid := []struct {
		in   string
		want string
	}{
		{"192.168.1.42", "192.168.1.42"},
		{"  10.0.0.7  ", "10.0.0.7"},
		{"fd00::42", "fd00::42"},
		{"[fd00::42]", "fd00::42"},
		{"2001:db8::1", "2001:db8::1"},
	}
	for _, tc := range valid {
		ip, err := ParseAdvertiseIP(tc.in)
		if err != nil {
			t.Fatalf("ParseAdvertiseIP(%q) err: %v", tc.in, err)
		}
		if ip == nil || ip.String() != tc.want {
			t.Fatalf("ParseAdvertiseIP(%q) = %v, want %s", tc.in, ip, tc.want)
		}
	}
	if ip, err := ParseAdvertiseIP(""); ip != nil || err != nil {
		t.Fatalf("ParseAdvertiseIP(empty) = (%v, %v), want (nil, nil)", ip, err)
	}
	invalid := []string{
		"not-an-ip", "example.com", "localhost", "192.168.1.999",
		"256.256.256.256", "192.168.1", "1.2.3.4:8080", "[fd00::1]:4433",
		"0.0.0.0", "::", "224.0.0.1", "fd00::1%en0",
		// Loopback and link-local addresses can never be reached by a
		// Quest on the clinic LAN, so they are not valid pins.
		"127.0.0.1", "::1", "169.254.1.1", "fe80::1", "ff02::1",
	}
	for _, in := range invalid {
		if ip, err := ParseAdvertiseIP(in); err == nil {
			t.Fatalf("ParseAdvertiseIP(%q) = %v, want error", in, ip)
		}
	}
	// Rejection messages must say why loopback/link-local pins are invalid.
	for in, want := range map[string]string{
		"127.0.0.1":   "loopback",
		"::1":         "loopback",
		"169.254.1.1": "link-local unicast",
		"fe80::1":     "link-local unicast",
		"ff02::1":     "link-local multicast",
		"224.0.0.1":   "link-local multicast",
	} {
		if _, err := ParseAdvertiseIP(in); err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("ParseAdvertiseIP(%q) err = %v, want mention of %q", in, err, want)
		}
	}
}

func TestPrioritizeAdvertisedEndpoint(t *testing.T) {
	eps := []LANEndpoint{
		lanEP("utun0", "192.168.44.2"), // virtual, would rank last
		lanEP("en0", "192.168.1.10"),
		lanEP("en1", "10.0.0.5"),
	}
	orig := epKeys(eps)

	// Explicit pin wins even over the ranking (virtual pinned by hand).
	got := PrioritizeAdvertisedEndpoint(eps, net.ParseIP("192.168.44.2"))
	want := []string{"utun0=192.168.44.2", "en0=192.168.1.10", "en1=10.0.0.5"}
	if !reflect.DeepEqual(epKeys(got), want) {
		t.Fatalf("pinned ranked = %v, want %v", epKeys(got), want)
	}
	// Unknown (e.g. IPv6 / NAT) pin is synthesized at the front.
	got = PrioritizeAdvertisedEndpoint(eps, net.ParseIP("fd00::99"))
	want = []string{"=fd00::99", "en0=192.168.1.10", "en1=10.0.0.5", "utun0=192.168.44.2"}
	if !reflect.DeepEqual(epKeys(got), want) {
		t.Fatalf("synthetic ranked = %v, want %v", epKeys(got), want)
	}
	// No pin: plain ranking, input untouched.
	got = PrioritizeAdvertisedEndpoint(eps, nil)
	want = []string{"en0=192.168.1.10", "en1=10.0.0.5", "utun0=192.168.44.2"}
	if !reflect.DeepEqual(epKeys(got), want) {
		t.Fatalf("unpinned ranked = %v, want %v", epKeys(got), want)
	}
	if !reflect.DeepEqual(epKeys(eps), orig) {
		t.Fatalf("input mutated: %v, want %v", epKeys(eps), orig)
	}
}

func TestPrioritizeAdvertisedEndpointVirtualBridgeStillWins(t *testing.T) {
	// An explicit --advertise-ip / OPENCLOUDXR_ADVERTISE_IP pin wins even
	// when it belongs to a (now correctly classified) virtual bridge,
	// ahead of the real NIC that would otherwise rank first.
	eps := []LANEndpoint{
		lanEP("br-1a2b3c4d5e6f", "172.18.0.1"),
		lanEP("virbr0", "192.168.122.1"),
		lanEP("enp3s0", "192.168.1.20"),
	}
	for _, pin := range []struct {
		ip   string
		want string
	}{
		{"172.18.0.1", "br-1a2b3c4d5e6f=172.18.0.1"},
		{"192.168.122.1", "virbr0=192.168.122.1"},
	} {
		got := PrioritizeAdvertisedEndpoint(eps, net.ParseIP(pin.ip))
		if len(got) == 0 || epKeys(got[:1])[0] != pin.want {
			t.Fatalf("pinned %s ranked = %v, want first %q", pin.ip, epKeys(got), pin.want)
		}
		if got[1].Interface != "enp3s0" {
			t.Fatalf("pinned %s ranked = %v, want real NIC second", pin.ip, epKeys(got))
		}
	}
}

func TestPairingURLIPv6Formatting(t *testing.T) {
	const hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

	raw := PairingURL("fd00::42", 8080, 4433, hash)
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("parse pairing URL %q: %v", raw, err)
	}
	if u.Scheme != "http" || u.Host != "[fd00::42]:8080" || u.Hostname() != "fd00::42" {
		t.Fatalf("IPv6 pairing URL = %q, want http host [fd00::42]:8080", raw)
	}
	if wt := u.Query().Get("wt"); wt != "https://[fd00::42]:4433/q72b" {
		t.Fatalf("IPv6 wt = %q, want https://[fd00::42]:4433/q72b", wt)
	}
	if u.Query().Get("hash") != hash {
		t.Fatalf("IPv6 pairing URL lost hash: %q", raw)
	}
	// Bracketed input must not double-bracket; loopback IPv6 also brackets.
	if got := WebTransportURL("[fd00::42]", 4433); got != "https://[fd00::42]:4433/q72b" {
		t.Fatalf("WebTransportURL(bracketed) = %q", got)
	}
	if got := WebTransportURL("::1", 4433); got != "https://[::1]:4433/q72b" {
		t.Fatalf("WebTransportURL(::1) = %q", got)
	}
	// IPv4 stays unbracketed and unchanged.
	raw4 := PairingURL("192.168.1.10", 8080, 4433, hash)
	u4, err := url.Parse(raw4)
	if err != nil {
		t.Fatalf("parse IPv4 pairing URL %q: %v", raw4, err)
	}
	if u4.Host != "192.168.1.10:8080" || u4.Query().Get("wt") != "https://192.168.1.10:4433/q72b" {
		t.Fatalf("IPv4 pairing URL = %q", raw4)
	}
	// CA mode (empty hash): https scheme, no hash param, IPv6 still bracketed.
	rawCA := PairingURL("fd00::42", 8080, 4433, "")
	uCA, err := url.Parse(rawCA)
	if err != nil {
		t.Fatalf("parse CA pairing URL %q: %v", rawCA, err)
	}
	if uCA.Scheme != "https" || uCA.Host != "[fd00::42]:8080" || uCA.Query().Get("hash") != "" {
		t.Fatalf("CA IPv6 pairing URL = %q", rawCA)
	}
}

func TestDiscoverLANEndpointsAdvertiseEnvPriority(t *testing.T) {
	// No override: discovery is already in ranked order (idempotent rank).
	t.Setenv(AdvertiseIPEnv, "")
	eps := DiscoverLANEndpoints()
	if got := epKeys(eps); !reflect.DeepEqual(got, epKeys(RankLANEndpoints(eps))) {
		t.Fatalf("DiscoverLANEndpoints not ranked: %v vs %v", got, epKeys(RankLANEndpoints(eps)))
	}

	// A synthetic, valid-but-unassigned pin is advertised first.
	t.Setenv(AdvertiseIPEnv, "192.0.2.123")
	eps = DiscoverLANEndpoints()
	if len(eps) == 0 || eps[0].IP.String() != "192.0.2.123" {
		t.Fatalf("AdvertiseIPEnv pin not first: %v", epKeys(eps))
	}

	// An IPv6 pin is advertised first even though discovery scans IPv4.
	t.Setenv(AdvertiseIPEnv, "fd00::123")
	eps = DiscoverLANEndpoints()
	if len(eps) == 0 || eps[0].IP.String() != "fd00::123" {
		t.Fatalf("IPv6 AdvertiseIPEnv pin not first: %v", epKeys(eps))
	}

	// Invalid env is ignored by discovery (serve fails fast instead).
	t.Setenv(AdvertiseIPEnv, "bogus")
	eps = DiscoverLANEndpoints()
	for _, ep := range eps {
		if ep.IP.String() == "bogus" || strings.Contains(ep.IP.String(), "bogus") {
			t.Fatalf("invalid env leaked into discovery: %v", epKeys(eps))
		}
	}
	if len(eps) > 0 && eps[0].IP.String() == "192.0.2.123" {
		t.Fatalf("previous pin still advertised after invalid env: %v", epKeys(eps))
	}
}
