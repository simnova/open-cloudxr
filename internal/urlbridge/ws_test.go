package urlbridge

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestWebSocketRoundTripTextAndLargeBinary(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := UpgradeWS(w, r)
		if err != nil {
			return
		}
		defer func() { _ = ws.Close() }()
		for {
			op, msg, readErr := ws.ReadMessage()
			if readErr != nil {
				return
			}
			if op == wsOpText {
				_ = ws.WriteText(msg)
			} else {
				_ = ws.WriteBinary(msg)
			}
		}
	}))
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	cli, err := DialWS(context.Background(), wsURL)
	if err != nil {
		t.Fatalf("DialWS: %v", err)
	}
	defer func() { _ = cli.Close() }()

	if err = cli.WriteText([]byte(`{"hello":"opencloudxr"}`)); err != nil {
		t.Fatalf("WriteText: %v", err)
	}
	op, got, err := cli.ReadMessage()
	if err != nil || op != wsOpText || string(got) != `{"hello":"opencloudxr"}` {
		t.Fatalf("text echo mismatch: op=%d got=%q err=%v", op, got, err)
	}

	// Test >65 KiB payload (exercises 64-bit length framing)
	big := bytes.Repeat([]byte{0xA5, 0x5A, 0x3C, 0xC3}, 25000)
	if err = cli.WriteBinary(big); err != nil {
		t.Fatalf("WriteBinary: %v", err)
	}
	op, gotBig, err := cli.ReadMessage()
	if err != nil || op != wsOpBinary || !bytes.Equal(gotBig, big) {
		t.Fatalf("binary echo mismatch: op=%d len=%d err=%v", op, len(gotBig), err)
	}
}

func TestRewriteTargetURLSuperSplat(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"https://superspl.at/scene/86dd66c1", "https://superspl.at/s?id=86dd66c1&webgl="},
		{"https://www.superspl.at/view?id=86dd66c1", "https://superspl.at/s?id=86dd66c1&webgl="},
		{"https://superspl.at/s?id=86dd66c1", "https://superspl.at/s?id=86dd66c1&webgl="},
		{"https://fractalvr.org/", "https://fractalvr.org/"},
		{"https://evil.example/?next=https://superspl.at/scene/86dd66c1", "https://evil.example/?next=https://superspl.at/scene/86dd66c1"},
	}
	for _, tc := range cases {
		if got := RewriteTargetURL(tc.in); got != tc.want {
			t.Fatalf("RewriteTargetURL(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}
