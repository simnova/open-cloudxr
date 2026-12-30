// Command usblink carries the viewer's WebTransport (UDP) over the USB cable,
// because `adb reverse` only forwards TCP. It runs on both ends:
//
//	headset: usblink -headset   UDP 127.0.0.1:4433 -> TCP 127.0.0.1:4434
//	host:    usblink            TCP 127.0.0.1:4434 -> UDP 127.0.0.1:4433
//
// with `adb reverse tcp:4434 tcp:4434` between them. Each TCP stream carries the
// datagrams of one browser socket, each behind a 2-byte length.
package main

import (
	"bufio"
	"encoding/binary"
	"flag"
	"io"
	"log"
	"net"
	"net/netip"
	"sync"
	"time"
)

const (
	udpAddr = "127.0.0.1:4433"
	tcpAddr = "127.0.0.1:4434"
	bufSize = 1 << 20
	// The server answers a live session far more often than this. After it, the
	// browser has closed its socket, which UDP does not report.
	idleLimit = time.Minute
)

func main() {
	headset := flag.Bool("headset", false, "run the headset end")
	flag.Parse()
	if *headset {
		udp, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(netip.MustParseAddrPort(udpAddr)))
		if err != nil {
			log.Fatal(err)
		}
		log.Fatal(runHeadset(udp, tcpAddr, idleLimit))
	}
	ln, err := net.Listen("tcp4", tcpAddr)
	if err != nil {
		log.Fatal(err)
	}
	log.Fatal(runHost(ln, udpAddr))
}

func runHeadset(udp *net.UDPConn, host string, idle time.Duration) error {
	_ = udp.SetReadBuffer(bufSize)
	_ = udp.SetWriteBuffer(bufSize)
	var mu sync.Mutex
	links := map[netip.AddrPort]net.Conn{}
	buf := make([]byte, 2+65535)
	for {
		n, from, err := udp.ReadFromUDPAddrPort(buf[2:])
		if err != nil {
			return err
		}
		mu.Lock()
		link := links[from]
		mu.Unlock()
		if link == nil {
			if link, err = net.Dial("tcp4", host); err != nil {
				log.Print(err) // the cable is out: drop it, QUIC sends it again
				continue
			}
			mu.Lock()
			links[from] = link
			mu.Unlock()
			go func(link net.Conn) {
				_ = readFrames(idleConn{link, idle}, func(p []byte) { _, _ = udp.WriteToUDPAddrPort(p, from) })
				_ = link.Close()
				mu.Lock()
				delete(links, from)
				mu.Unlock()
			}(link)
		}
		binary.BigEndian.PutUint16(buf, uint16(n))
		_, _ = link.Write(buf[:2+n])
	}
}

func runHost(ln net.Listener, server string) error {
	for {
		link, err := ln.Accept()
		if err != nil {
			return err
		}
		go serveLink(link, server)
	}
}

func serveLink(link net.Conn, server string) {
	defer func() { _ = link.Close() }()
	conn, err := net.Dial("udp4", server)
	if err != nil {
		log.Print(err)
		return
	}
	defer func() { _ = conn.Close() }()
	udp := conn.(*net.UDPConn)
	_ = udp.SetReadBuffer(bufSize)
	_ = udp.SetWriteBuffer(bufSize)
	go func() {
		buf := make([]byte, 2+65535)
		for {
			n, err := udp.Read(buf[2:])
			if err != nil {
				_ = link.Close()
				return
			}
			binary.BigEndian.PutUint16(buf, uint16(n))
			if _, err := link.Write(buf[:2+n]); err != nil {
				return
			}
		}
	}()
	_ = readFrames(link, func(p []byte) { _, _ = udp.Write(p) })
}

// idleConn fails a read that waits longer than idle.
type idleConn struct {
	net.Conn
	idle time.Duration
}

func (c idleConn) Read(p []byte) (int, error) {
	if err := c.SetReadDeadline(time.Now().Add(c.idle)); err != nil {
		return 0, err
	}
	return c.Conn.Read(p)
}

// readFrames calls fn with each datagram until the stream ends.
func readFrames(r io.Reader, fn func([]byte)) error {
	br := bufio.NewReaderSize(r, 1<<17)
	buf := make([]byte, 65535)
	for {
		var head [2]byte
		if _, err := io.ReadFull(br, head[:]); err != nil {
			return err
		}
		p := buf[:binary.BigEndian.Uint16(head[:])]
		if _, err := io.ReadFull(br, p); err != nil {
			return err
		}
		fn(p)
	}
}
