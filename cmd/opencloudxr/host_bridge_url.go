package main

import (
	"fmt"
	"net"
)

// hostBridgeURL is where the host Chromium reaches the URL bridge. It never
// leaves this machine: both addresses are on 127.0.0.1, so plain WS is fine.
func hostBridgeURL(httpAddr, bridgeAddr string) string {
	if bridgeAddr != "" {
		return "ws://" + bridgeAddr + "/api/url-bridge"
	}
	_, port, err := net.SplitHostPort(httpAddr)
	if err != nil {
		port = "8080"
	}
	return fmt.Sprintf("ws://127.0.0.1:%s/api/url-bridge", port)
}
