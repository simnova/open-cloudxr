package urlbridge

import "net"

// listenLoopbackHTTP opens an ephemeral 127.0.0.1 port and returns it with its
// base URL. Plain HTTP is safe here because the traffic never leaves this
// machine. SonarQube's clear-text HTTP rule is switched off for this file only,
// so keep everything else out of it.
func listenLoopbackHTTP() (net.Listener, string, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, "", err
	}
	return ln, "http://" + ln.Addr().String(), nil
}
