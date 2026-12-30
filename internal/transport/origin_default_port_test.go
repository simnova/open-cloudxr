package transport

import (
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// fakeListener reports a fixed Addr port without binding it, so default
// ports 80/443 can be exercised without privilege.
type fakeListener struct {
	addr net.Addr
}

func (l fakeListener) Accept() (net.Conn, error) { return nil, net.ErrClosed }
func (l fakeListener) Close() error              { return nil }
func (l fakeListener) Addr() net.Addr            { return l.addr }

func fakeListenerOnPort(port int) fakeListener {
	return fakeListener{addr: &net.TCPAddr{IP: net.ParseIP("127.0.0.1"), Port: port}}
}

func newOriginTestServer(t *testing.T, boundPort int) *Server {
	t.Helper()
	srv, err := NewServer(ServerConfig{
		HTTPAddr: "127.0.0.1:0",
		WTAddr:   "127.0.0.1:0",
		Token:    "origin-default-port-token-0123456789",
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	if boundPort != 0 {
		srv.httpLn = fakeListenerOnPort(boundPort)
	}
	return srv
}

func TestOriginAllowedDefaultPorts(t *testing.T) {
	cases := []struct {
		name      string
		boundPort int
		origin    string
		want      bool
	}{
		{"443 https port-less", 443, "https://localhost", true},
		{"443 https explicit", 443, "https://localhost:443", true},
		{"443 https loopback ip port-less", 443, "https://127.0.0.1", true},
		{"80 http port-less", 80, "http://localhost", true},
		{"80 http explicit", 80, "http://localhost:80", true},
		{"443 http port-less defaults 80", 443, "http://localhost", false},
		{"80 https port-less defaults 443", 80, "https://localhost", false},
		{"8080 http port-less", 8080, "http://localhost", false},
		{"8080 https port-less", 8080, "https://localhost", false},
		{"8080 http explicit", 8080, "http://localhost:8080", true},
		{"443 foreign https port-less", 443, "https://evil.example", false},
		{"443 foreign https explicit", 443, "https://evil.example:443", false},
		{"80 foreign http port-less", 80, "http://evil.example", false},
		{"80 foreign http explicit", 80, "http://evil.example:80", false},
		{"unbound http port-less", 0, "http://localhost", false},
		{"unbound https port-less", 0, "https://localhost", false},
		{"unbound https explicit still allowed", 0, "https://localhost:443", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := newOriginTestServer(t, tc.boundPort)
			if got := srv.originAllowed(tc.origin); got != tc.want {
				t.Fatalf("bound %d originAllowed(%q) = %v, want %v", tc.boundPort, tc.origin, got, tc.want)
			}
		})
	}
}

func TestOriginAllowedDefaultPortUnlockOn443(t *testing.T) {
	const token = "origin-default-port-token-0123456789"
	srv := newOriginTestServer(t, 443)

	req := httptest.NewRequest(http.MethodPost, "/api/auth/unlock", strings.NewReader(`{"token":"`+token+`"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", "https://localhost")
	rr := httptest.NewRecorder()
	srv.handleAuthUnlock(rr, req)

	if rr.Code == http.StatusForbidden {
		t.Fatalf("unlock on 443 with port-less https Origin = 403, want success")
	}
	if rr.Code != http.StatusOK {
		t.Fatalf("unlock on 443 with port-less https Origin = %d, want 200 (body %q)", rr.Code, rr.Body.String())
	}
}
