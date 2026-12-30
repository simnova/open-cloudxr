package main

import (
	"bytes"
	"io"
	"net"
	"testing"
	"time"
)

func TestReadFramesKeepsDatagramsApart(t *testing.T) {
	var got []string
	err := readFrames(bytes.NewReader([]byte("\x00\x02hi\x00\x00\x00\x03abc\x00\x09cut")), func(p []byte) { got = append(got, string(p)) })
	if err != io.ErrUnexpectedEOF || len(got) != 3 || got[0] != "hi" || got[1] != "" || got[2] != "abc" {
		t.Fatalf("got %q, err %v", got, err)
	}
}

// Both ends together, with an echo server in place of opencloudxr.
func TestDatagramsCrossTheLinkAndBack(t *testing.T) {
	echo, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = echo.Close() }()
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, readErr := echo.ReadFrom(buf)
			if readErr != nil {
				return
			}
			_, _ = echo.WriteTo(append([]byte("re:"), buf[:n]...), from)
		}
	}()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	go func() { _ = runHost(ln, echo.LocalAddr().String()) }()
	udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = udp.Close() }()
	go func() { _ = runHeadset(udp, ln.Addr().String(), idleLimit) }()

	for _, name := range []string{"left", "right"} { // two browser sockets stay apart
		c, err := net.Dial("udp4", udp.LocalAddr().String())
		if err != nil {
			t.Fatal(err)
		}
		_ = c.SetDeadline(time.Now().Add(3 * time.Second))
		for _, msg := range []string{name, name + "-again"} {
			if _, err := c.Write([]byte(msg)); err != nil {
				t.Fatal(err)
			}
			buf := make([]byte, 64)
			n, err := c.Read(buf)
			if err != nil || string(buf[:n]) != "re:"+msg {
				t.Fatalf("sent %q, got %q, err %v", msg, buf[:n], err)
			}
		}
		_ = c.Close()
	}
}

// A browser that reconnects leaves its old socket behind without a word.
func TestQuietLinkIsClosed(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = udp.Close() }()
	go func() { _ = runHeadset(udp, ln.Addr().String(), 50*time.Millisecond) }()
	c, err := net.Dial("udp4", udp.LocalAddr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	if _, err = c.Write([]byte("hi")); err != nil {
		t.Fatal(err)
	}
	link, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = link.Close() }()
	_ = link.SetReadDeadline(time.Now().Add(3 * time.Second))
	if err := readFrames(link, func([]byte) {}); err != io.EOF {
		t.Fatalf("the quiet link was not closed: %v", err)
	}
}
