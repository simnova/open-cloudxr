package urlbridge

import (
	"context"
	"strings"
	"testing"
)

func TestValidateTargetURL(t *testing.T) {
	cases := []struct {
		name        string
		url         string
		wantErr     bool
		errContains string
	}{
		// https:// is allowed for any non-empty hostname.
		{"https public host", "https://example.com/app", false, ""},
		{"https port path query fragment", "https://example.com:8443/x?y=1#z", false, ""},
		{"https ipv4", "https://192.0.2.10/", false, ""},
		{"https ipv6", "https://[2001:db8::1]/app", false, ""},
		{"https uppercase", "HTTPS://Example.COM/App", false, ""},
		{"https supersplat", "https://superspl.at/scene/86dd66c1", false, ""},

		// http:// is allowed only on loopback for local dev servers.
		{"http localhost", "http://localhost:3000/", false, ""},
		{"http localhost no port", "http://localhost/", false, ""},
		{"http 127.0.0.1", "http://127.0.0.1:8080/app", false, ""},
		{"http ipv6 loopback", "http://[::1]:9000/app", false, ""},
		{"http uppercase loopback", "HTTP://LOCALHOST:3000/", false, ""},

		// Remote plaintext http:// fails closed.
		{"http remote host", "http://example.com/app", true, "https://"},
		{"http remote ip", "http://192.0.2.10/app", true, "https://"},
		{"http loopback lookalike", "http://127.0.0.1.evil.com/app", true, "https://"},
		{"http localhost lookalike", "http://localhost.evil.com/app", true, "https://"},
		{"http userinfo trick", "http://localhost@evil.com/app", true, "https://"},

		// Every other scheme is rejected.
		{"file", "file:///etc/passwd", true, "scheme"},
		{"javascript", "javascript:alert(1)", true, "scheme"},
		{"data", "data:text/html,<h1>hi</h1>", true, "scheme"},
		{"chrome", "chrome://settings", true, "scheme"},
		{"no scheme", "example.com/app", true, "scheme"},
		{"scheme relative", "//example.com/app", true, "scheme"},

		// Empty and malformed URLs.
		{"empty", "", true, ""},
		{"whitespace", "   \t\n ", true, ""},
		{"https missing host", "https://", true, "hostname"},
		{"http missing host", "http://", true, "hostname"},
		{"malformed ipv6", "http://[::1", true, ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateTargetURL(tc.url)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("ValidateTargetURL(%q) = nil, want error", tc.url)
				}
				if tc.errContains != "" && !strings.Contains(err.Error(), tc.errContains) {
					t.Fatalf("ValidateTargetURL(%q) error = %q, want substring %q", tc.url, err, tc.errContains)
				}
				return
			}
			if err != nil {
				t.Fatalf("ValidateTargetURL(%q) = %v, want nil", tc.url, err)
			}
		})
	}
}

func TestNewFailsClosedOnUnsafeTargetURL(t *testing.T) {
	for _, target := range []string{
		"http://example.com/app",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"data:text/html,x",
		"chrome://settings",
		"",
	} {
		if _, err := New(Config{TargetURL: target}); err == nil {
			t.Fatalf("New accepted %q; want fail-closed error", target)
		}
	}

	// The remote-http error must explain the https:// requirement.
	_, err := New(Config{TargetURL: "http://example.com/app"})
	if err == nil || !strings.Contains(err.Error(), "https://") {
		t.Fatalf("New(remote http) error = %v, want an explanation mentioning https://", err)
	}
}

func TestNewAcceptsHTTPSAndLoopbackHTTP(t *testing.T) {
	for _, target := range []string{
		"https://example.com/app",
		"http://localhost:3000/",
		"http://127.0.0.1:8080/app",
		"http://[::1]:9000/app",
	} {
		b, err := New(Config{TargetURL: target})
		if err != nil {
			t.Fatalf("New(%q): %v", target, err)
		}
		if b == nil {
			t.Fatalf("New(%q) = nil bridge, want non-nil", target)
		}
	}
}

func TestNewTrimsAndRewritesTargetURL(t *testing.T) {
	b, err := New(Config{TargetURL: "  https://superspl.at/scene/86dd66c1  "})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if got, want := b.CurrentURL(), "https://superspl.at/s?id=86dd66c1&webgl="; got != want {
		t.Fatalf("CurrentURL() = %q, want %q", got, want)
	}
}

func TestNavigateFailsClosedOnUnsafeTargetURL(t *testing.T) {
	b, err := New(Config{TargetURL: "https://example.com/"})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	for _, target := range []string{"http://example.com/app", "file:///etc/passwd", "javascript:alert(1)"} {
		if _, err := b.Navigate(context.Background(), target); err == nil {
			t.Fatalf("Navigate accepted %q; want fail-closed error", target)
		}
	}
}
