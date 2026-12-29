package transport

import (
	"net/http"
	"testing"
)

func TestClientIP(t *testing.T) {
	tests := []struct {
		name       string
		remoteAddr string
		want       string
	}{
		// Plain addresses (no port).
		{name: "plain IPv4", remoteAddr: "192.0.2.1", want: "192.0.2.1"},
		{name: "plain IPv4 loopback", remoteAddr: "127.0.0.1", want: "127.0.0.1"},
		{name: "plain IPv6", remoteAddr: "2001:db8::1", want: "2001:db8::1"},
		{name: "plain IPv6 loopback", remoteAddr: "::1", want: "::1"},
		{name: "expanded IPv6 is normalized", remoteAddr: "2001:0DB8:0000:0000:0000:0000:0000:0001", want: "2001:db8::1"},
		{name: "expanded IPv6 loopback is normalized", remoteAddr: "0:0:0:0:0:0:0:1", want: "::1"},

		// Host:port forms.
		{name: "IPv4 with port", remoteAddr: "192.0.2.1:54321", want: "192.0.2.1"},
		{name: "IPv4 loopback with port", remoteAddr: "127.0.0.1:8080", want: "127.0.0.1"},
		{name: "hostname with port", remoteAddr: "example.com:8080", want: "example.com"},

		// Bracketed IPv6 forms.
		{name: "bracketed IPv6 with port", remoteAddr: "[2001:db8::1]:443", want: "2001:db8::1"},
		{name: "bracketed IPv6 loopback with port", remoteAddr: "[::1]:8080", want: "::1"},
		{name: "bracketed IPv6 without port", remoteAddr: "[2001:db8::1]", want: "2001:db8::1"},
		{name: "bracketed IPv6 loopback without port", remoteAddr: "[::1]", want: "::1"},

		// Malformed RemoteAddr falls back to the trimmed raw value.
		{name: "malformed plain string", remoteAddr: "not-an-ip", want: "not-an-ip"},
		{name: "malformed IPv4", remoteAddr: "999.999.999.999", want: "999.999.999.999"},
		{name: "malformed IPv4 with port", remoteAddr: "999.999.999.999:80", want: "999.999.999.999"},
		{name: "malformed bracketed string", remoteAddr: "[not-an-ip]", want: "not-an-ip"},
		{name: "malformed host with port", remoteAddr: "not-an-ip:1234", want: "not-an-ip"},
		{name: "empty", remoteAddr: "", want: ""},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req := &http.Request{RemoteAddr: tc.remoteAddr}
			if got := clientIP(req); got != tc.want {
				t.Errorf("clientIP(RemoteAddr=%q) = %q, want %q", tc.remoteAddr, got, tc.want)
			}
		})
	}
}

func TestIsLoopbackRemote(t *testing.T) {
	tests := []struct {
		name   string
		remote string
		want   bool
	}{
		// Loopback IPv4, with and without port.
		{name: "IPv4 loopback plain", remote: "127.0.0.1", want: true},
		{name: "IPv4 loopback with port", remote: "127.0.0.1:8080", want: true},
		{name: "IPv4 loopback range with port", remote: "127.5.0.9:8080", want: true},

		// Loopback IPv6, plain, bracketed, and expanded.
		{name: "IPv6 loopback plain", remote: "::1", want: true},
		{name: "IPv6 loopback bracketed with port", remote: "[::1]:8080", want: true},
		{name: "IPv6 loopback bracketed without port", remote: "[::1]", want: true},
		{name: "IPv6 loopback expanded plain", remote: "0:0:0:0:0:0:0:1", want: true},
		{name: "IPv6 loopback expanded bracketed with port", remote: "[0:0:0:0:0:0:0:1]:443", want: true},

		// Non-loopback IPv4, with and without port.
		{name: "IPv4 plain", remote: "192.0.2.1", want: false},
		{name: "IPv4 with port", remote: "192.0.2.1:8080", want: false},
		{name: "IPv4 unspecified with port", remote: "0.0.0.0:8080", want: false},

		// Non-loopback IPv6, plain and bracketed.
		{name: "IPv6 plain", remote: "2001:db8::1", want: false},
		{name: "IPv6 bracketed with port", remote: "[2001:db8::1]:443", want: false},
		{name: "IPv6 bracketed without port", remote: "[2001:db8::1]", want: false},
		{name: "IPv6 unspecified plain", remote: "::", want: false},

		// Hostnames are not resolved, and malformed input is not loopback.
		{name: "hostname with port", remote: "localhost:8080", want: false},
		{name: "malformed IPv4 with port", remote: "999.999.999.999:80", want: false},
		{name: "malformed plain string", remote: "not-an-ip", want: false},
		{name: "empty", remote: "", want: false},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := isLoopbackRemote(tc.remote); got != tc.want {
				t.Errorf("isLoopbackRemote(%q) = %v, want %v", tc.remote, got, tc.want)
			}
		})
	}
}

func TestNormalizePairingCode(t *testing.T) {
	tests := []struct {
		name string
		raw  string
		want string
	}{
		// Already normalized.
		{name: "uppercase plain", raw: "ABCD2345", want: "ABCD2345"},
		{name: "digits only", raw: "01234567", want: "01234567"},
		{name: "letters only", raw: "ABCDEFGH", want: "ABCDEFGH"},

		// Case-insensitivity.
		{name: "lowercase", raw: "abcd2345", want: "ABCD2345"},
		{name: "mixed case", raw: "AbCd2345", want: "ABCD2345"},

		// Hyphen and space stripping, including surrounding whitespace.
		{name: "hyphenated", raw: "ABCD-2345", want: "ABCD2345"},
		{name: "space separated", raw: "ABCD 2345", want: "ABCD2345"},
		{name: "multiple separators", raw: "AB-CD--23 45", want: "ABCD2345"},
		{name: "surrounding whitespace and hyphen", raw: "  abcd-2345  ", want: "ABCD2345"},

		// Crockford ambiguity mapping: O->0, I/L->1 (after uppercasing).
		{name: "O I L mapped", raw: "OILQ2345", want: "011Q2345"},
		{name: "lowercase o i l mapped", raw: "oilq2345", want: "011Q2345"},
		{name: "mapped characters in middle", raw: "12OIL456", want: "12011456"},
		{name: "all O mapped to zero", raw: "OOOOOOOO", want: "00000000"},
		{name: "all I mapped to one", raw: "IIIIIIII", want: "11111111"},
		{name: "all L mapped to one", raw: "LLLLLLLL", want: "11111111"},

		// Invalid characters: U is excluded from Crockford base32, and
		// only '-' and ' ' (not other whitespace) are stripped.
		{name: "invalid U", raw: "ABCD234U", want: ""},
		{name: "invalid exclamation", raw: "ABCD234!", want: ""},
		{name: "invalid asterisk", raw: "ABCD234*", want: ""},
		{name: "internal tab is not stripped", raw: "ABCD\t2345", want: ""},

		// Wrong length.
		{name: "empty", raw: "", want: ""},
		{name: "spaces only", raw: "   ", want: ""},
		{name: "separators only", raw: "--------", want: ""},
		{name: "too short", raw: "ABC123", want: ""},
		{name: "seven characters", raw: "ABCD234", want: ""},
		{name: "seven characters hyphenated", raw: "ABCD-234", want: ""},
		{name: "too long", raw: "ABCD23456", want: ""},
		{name: "too long hyphenated", raw: "ABCD-23456", want: ""},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := normalizePairingCode(tc.raw); got != tc.want {
				t.Errorf("normalizePairingCode(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}

func TestFormatPairingCode(t *testing.T) {
	tests := []struct {
		name string
		code string
		want string
	}{
		{name: "eight characters", code: "ABCD2345", want: "ABCD-2345"},
		{name: "digits", code: "01234567", want: "0123-4567"},
		{name: "letters", code: "ABCDEFGH", want: "ABCD-EFGH"},
		{name: "lowercase preserved", code: "abcd2345", want: "abcd-2345"},

		// Anything other than exactly 8 characters is returned unchanged.
		{name: "empty", code: "", want: ""},
		{name: "too short", code: "ABC", want: "ABC"},
		{name: "seven characters", code: "ABCD234", want: "ABCD234"},
		{name: "too long", code: "ABCD23456", want: "ABCD23456"},
		{name: "already hyphenated", code: "ABCD-2345", want: "ABCD-2345"},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := formatPairingCode(tc.code); got != tc.want {
				t.Errorf("formatPairingCode(%q) = %q, want %q", tc.code, got, tc.want)
			}
		})
	}
}
