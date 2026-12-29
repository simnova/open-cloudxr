// Package urlbridge renders arbitrary external WebXR URLs (Three.js, Babylon.js,
// PlayCanvas, A-Frame, Gaussian Splatting, etc.) on the host desktop GPU via
// Chromium + an injected Virtual WebXR 1.0 runtime + dual hardware WebCodecs
// HEVC encoders, streaming stereo frames into opencloudxr's WebTransport server
// for 90 Hz rotational reprojection on Meta Quest 3.
package urlbridge

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // RFC 6455 WebSocket handshake requires SHA-1
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
)

const (
	wsGUID       = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	wsOpCont     = 0x0
	wsOpText     = 0x1
	wsOpBinary   = 0x2
	wsOpClose    = 0x8
	wsOpPing     = 0x9
	wsOpPong     = 0xA
	wsMaxPayload = 16 << 20 // 16 MiB safety bound per message
)

// WSConn is a minimal, zero-dependency RFC 6455 WebSocket connection used both
// for localhost Chrome DevTools Protocol (CDP) control and the high-throughput
// binary pose/HEVC bridge between Go and the host Chromium WebXR renderer.
type WSConn struct {
	conn     net.Conn
	br       *bufio.Reader
	isClient bool
	wmu      sync.Mutex
}

// UpgradeWS upgrades an incoming HTTP/1.1 request to a server-side WSConn.
func UpgradeWS(w http.ResponseWriter, r *http.Request) (*WSConn, error) {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		http.Error(w, "expected websocket upgrade", http.StatusBadRequest)
		return nil, errors.New("urlbridge: missing websocket upgrade header")
	}
	key := strings.TrimSpace(r.Header.Get("Sec-WebSocket-Key"))
	if key == "" {
		http.Error(w, "missing Sec-WebSocket-Key", http.StatusBadRequest)
		return nil, errors.New("urlbridge: missing Sec-WebSocket-Key")
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "hijack unsupported", http.StatusInternalServerError)
		return nil, errors.New("urlbridge: http.Hijacker unsupported")
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return nil, fmt.Errorf("urlbridge: hijack: %w", err)
	}
	accept := computeWSAccept(key)
	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
	if _, writeErr := rw.WriteString(resp); writeErr != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("urlbridge: write upgrade response: %w", writeErr)
	}
	if flushErr := rw.Flush(); flushErr != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("urlbridge: flush upgrade response: %w", flushErr)
	}
	return &WSConn{conn: conn, br: rw.Reader, isClient: false}, nil
}

// DialWS opens a client-side RFC 6455 WebSocket connection to a ws:// URL.
func DialWS(ctx context.Context, rawURL string) (*WSConn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, fmt.Errorf("urlbridge: parse ws url: %w", err)
	}
	if u.Scheme != "ws" {
		return nil, fmt.Errorf("urlbridge: unsupported ws scheme %q", u.Scheme)
	}
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", u.Host)
	if err != nil {
		return nil, fmt.Errorf("urlbridge: dial %s: %w", u.Host, err)
	}
	var keyBytes [16]byte
	if _, randErr := rand.Read(keyBytes[:]); randErr != nil {
		_ = conn.Close()
		return nil, randErr
	}
	key := base64.StdEncoding.EncodeToString(keyBytes[:])
	path := u.RequestURI()
	if path == "" {
		path = "/"
	}
	req := fmt.Sprintf(
		"GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
		path, u.Host, key,
	)
	if _, writeErr := io.WriteString(conn, req); writeErr != nil {
		_ = conn.Close()
		return nil, writeErr
	}
	br := bufio.NewReaderSize(conn, 64*1024)
	statusLine, statusErr := br.ReadString('\n')
	if statusErr != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("urlbridge: read upgrade status: %w", statusErr)
	}
	if !strings.Contains(statusLine, "101") {
		_ = conn.Close()
		return nil, fmt.Errorf("urlbridge: unexpected upgrade status: %s", strings.TrimSpace(statusLine))
	}
	wantAccept := computeWSAccept(key)
	gotAccept := ""
	for {
		line, hdrErr := br.ReadString('\n')
		if hdrErr != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("urlbridge: read upgrade headers: %w", hdrErr)
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			break
		}
		if k, v, ok := strings.Cut(line, ":"); ok && strings.EqualFold(strings.TrimSpace(k), "Sec-WebSocket-Accept") {
			gotAccept = strings.TrimSpace(v)
		}
	}
	if gotAccept != wantAccept {
		_ = conn.Close()
		return nil, errors.New("urlbridge: invalid Sec-WebSocket-Accept")
	}
	return &WSConn{conn: conn, br: br, isClient: true}, nil
}

func computeWSAccept(key string) string {
	//nolint:gosec // RFC 6455 mandates SHA-1 for Sec-WebSocket-Accept
	h := sha1.Sum([]byte(key + wsGUID))
	return base64.StdEncoding.EncodeToString(h[:])
}

// ReadMessage reads one complete text or binary WebSocket message, handling
// fragmented frames and automatic ping/pong responses.
func (c *WSConn) ReadMessage() (byte, []byte, error) {
	var msgOp byte
	var out []byte
	fragmented := false
	for {
		var hdr [2]byte
		if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
			return 0, nil, err
		}
		fin := (hdr[0] & 0x80) != 0
		rsv := hdr[0] & 0x70
		op := hdr[0] & 0x0F
		masked := (hdr[1] & 0x80) != 0
		n := uint64(hdr[1] & 0x7F)
		switch n {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return 0, nil, err
			}
			n = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return 0, nil, err
			}
			n = binary.BigEndian.Uint64(ext[:])
		}
		if rsv != 0 {
			return 0, nil, fmt.Errorf("urlbridge: websocket frame has nonzero RSV bits 0x%x with no negotiated extension", rsv>>4)
		}
		switch op {
		case wsOpCont, wsOpText, wsOpBinary, wsOpClose, wsOpPing, wsOpPong:
		default:
			return 0, nil, fmt.Errorf("urlbridge: websocket frame has reserved opcode 0x%x", op)
		}
		switch {
		case op >= wsOpClose:
			if !fin {
				return 0, nil, fmt.Errorf("urlbridge: websocket control frame (opcode 0x%x) is fragmented", op)
			}
			if n > 125 {
				return 0, nil, fmt.Errorf("urlbridge: websocket control frame (opcode 0x%x) payload %d bytes exceeds 125", op, n)
			}
		case op == wsOpCont:
			if !fragmented {
				return 0, nil, errors.New("urlbridge: websocket continuation frame without a fragmented message in progress")
			}
		case fragmented:
			return 0, nil, errors.New("urlbridge: websocket new data frame during a fragmented message")
		}
		if op < wsOpClose && (n > wsMaxPayload || uint64(len(out))+n > wsMaxPayload) {
			return 0, nil, errors.New("urlbridge: websocket payload exceeds cap")
		}
		var maskKey [4]byte
		if masked {
			if _, err := io.ReadFull(c.br, maskKey[:]); err != nil {
				return 0, nil, err
			}
		}
		chunk := make([]byte, int(n))
		if n > 0 {
			if _, err := io.ReadFull(c.br, chunk); err != nil {
				return 0, nil, err
			}
			if masked {
				for i := range chunk {
					chunk[i] ^= maskKey[i&3]
				}
			}
		}
		switch op {
		case wsOpClose:
			return wsOpClose, nil, io.EOF
		case wsOpPing:
			_ = c.writeFrame(wsOpPong, chunk)
			continue
		case wsOpPong:
			continue
		case wsOpText, wsOpBinary:
			msgOp = op
			out = append(out, chunk...)
			fragmented = !fin
		case wsOpCont:
			out = append(out, chunk...)
			fragmented = !fin
		default:
			continue
		}
		if fin {
			return msgOp, out, nil
		}
	}
}

// WriteText writes a complete UTF-8 text WebSocket frame.
func (c *WSConn) WriteText(data []byte) error {
	return c.writeFrame(wsOpText, data)
}

// WriteBinary writes a complete binary WebSocket frame.
func (c *WSConn) WriteBinary(data []byte) error {
	return c.writeFrame(wsOpBinary, data)
}

func (c *WSConn) writeFrame(opcode byte, data []byte) error {
	c.wmu.Lock()
	defer c.wmu.Unlock()

	var hdr [14]byte
	hdr[0] = 0x80 | (opcode & 0x0F)
	maskBit := byte(0)
	if c.isClient {
		maskBit = 0x80
	}
	n := len(data)
	off := 2
	switch {
	case n < 126:
		hdr[1] = maskBit | byte(n)
	case n <= 65535:
		hdr[1] = maskBit | 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		off = 4
	default:
		hdr[1] = maskBit | 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		off = 10
	}

	if c.isClient {
		var maskKey [4]byte
		_, _ = rand.Read(maskKey[:])
		copy(hdr[off:off+4], maskKey[:])
		off += 4
		masked := make([]byte, n)
		for i := range data {
			masked[i] = data[i] ^ maskKey[i&3]
		}
		if _, err := c.conn.Write(hdr[:off]); err != nil {
			return err
		}
		if n > 0 {
			_, err := c.conn.Write(masked)
			return err
		}
		return nil
	}

	if _, err := c.conn.Write(hdr[:off]); err != nil {
		return err
	}
	if n > 0 {
		_, err := c.conn.Write(data)
		return err
	}
	return nil
}

// Close closes the underlying TCP connection.
func (c *WSConn) Close() error {
	return c.conn.Close()
}
