package transport

import (
	"context"
	"github.com/simnova/open-cloudxr/internal/urlbridge"
	"net"
	"net/http"
	"testing"
)

func TestPrivateBridgeListener(t *testing.T) {
	cert, key := writeTempPEMCertKey(t)
	srv := startPhase6Server(t, ServerConfig{CertFile: cert, KeyFile: key, Token: "session", BridgeToken: "bridge", URLBridgeHandler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })})
	addr := srv.BridgeAddr()
	host, _, splitErr := net.SplitHostPort(addr)
	if splitErr != nil || !net.ParseIP(host).IsLoopback() {
		t.Fatalf("not loopback: %q", addr)
	}
	for _, token := range []string{"bridge", "wrong", "session"} {
		resp, err := http.Get("http://" + addr + "/api/url-bridge?bridge_token=" + token)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		want := http.StatusUnauthorized
		if token == "bridge" {
			want = http.StatusNoContent
		}
		if resp.StatusCode != want {
			t.Fatalf("authorization got %d want %d", resp.StatusCode, want)
		}
	}
	for _, path := range []string{"/api/status", "/dashboard.html", "/", "/api/url-bridge"} {
		resp, err := http.Get("http://" + addr + path)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		want := http.StatusNotFound
		if path == "/api/url-bridge" {
			want = http.StatusUnauthorized
		}
		if resp.StatusCode != want {
			t.Fatalf("%s: got %d want %d", path, resp.StatusCode, want)
		}
	}
	if err := srv.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	conn, err := net.Dial("tcp", addr)
	if err == nil {
		conn.Close()
		t.Fatal("listener survived shutdown")
	}
}

func TestPrivateBridgeWebSocket(t *testing.T) {
	cert, key := writeTempPEMCertKey(t)
	srv := startPhase6Server(t, ServerConfig{CertFile: cert, KeyFile: key, URLBridgeHandler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := urlbridge.UpgradeWS(w, r)
		if err == nil {
			conn.Close()
		}
	})})
	conn, err := urlbridge.DialWS(context.Background(), urlbridge.WithBridgeToken("ws://"+srv.BridgeAddr()+"/api/url-bridge", srv.BridgeToken()))
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
}

func TestPlainHTTPBridgeUsesExistingListener(t *testing.T) {
	srv := startPhase6Server(t, ServerConfig{URLBridgeHandler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })})
	if srv.BridgeAddr() != "" {
		t.Fatal("plain HTTP unexpectedly opened a private listener")
	}
	resp, err := http.Get("http://" + srv.HTTPAddr() + "/api/url-bridge?bridge_token=" + srv.BridgeToken())
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("existing bridge got %d", resp.StatusCode)
	}
}
