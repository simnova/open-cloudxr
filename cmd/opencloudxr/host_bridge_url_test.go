package main

import "testing"

func TestHostBridgeURL(t *testing.T) {
	if got := hostBridgeURL("invalid", ""); got != "ws://127.0.0.1:8080/api/url-bridge" {
		t.Fatal(got)
	}
	for _, tc := range []struct{ bridge, want string }{
		{"", "ws://127.0.0.1:8081/api/url-bridge"},
		{"127.0.0.1:4321", "ws://127.0.0.1:4321/api/url-bridge"},
	} {
		if got := hostBridgeURL("0.0.0.0:8081", tc.bridge); got != tc.want {
			t.Fatalf("got %s want %s", got, tc.want)
		}
	}
}
