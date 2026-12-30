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
	"sync/atomic"
	"time"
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

	// defaultWSWriteTimeout bounds a single frame write (header + payload).
	// A host page that stops reading its socket must not block the 90 Hz
	// pose loop forever once the TCP buffers fill.
	defaultWSWriteTimeout = 2 * time.Second
)

// wsWriteTimeout is the per-frame write deadline used when a WSConn does
// not carry its own override. It is a var so tests can shrink the package
// default; production code should not assign it.
var wsWriteTimeout = defaultWSWriteTimeout

// WSConn is a minimal, zero-dependency RFC 6455 WebSocket connection used both
// for localhost Chrome DevTools Protocol (CDP) control and the high-throughput
// binary pose/HEVC bridge between Go and the host Chromium WebXR renderer.
type WSConn struct {
	conn     net.Conn
	br       *bufio.Reader
	isClient bool
	wmu      sync.Mutex
	// writeTimeout, when > 0, overrides wsWriteTimeout for this
	// connection. Tests use it to shrink the bound without mutating
	// package state. Zero means "use wsWriteTimeout".
	writeTimeout time.Duration
	// closed is set before the underlying connection is closed (by
	// Close or by a failed frame write) so later writes fail at once
	// instead of queueing on wmu behind a dead connection.
	closed atomic.Bool
}

// frameWriteTimeout returns the bounded deadline for one frame write.
func (c *WSConn) frameWriteTimeout() time.Duration {
	if c.writeTimeout > 0 {
		return c.writeTimeout
	}
	if wsWriteTimeout > 0 {
		return wsWriteTimeout
	}
	return defaultWSWriteTimeout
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

	// Bound the rest of the handshake by ctx: DialContext only covers the
	// TCP connect, so a peer that accepts but never answers the HTTP
	// upgrade would otherwise block the write/read below forever. A
	// watcher goroutine (one per dial, not per frame) closes the
	// connection if ctx is done before the handshake completes. No
	// socket deadline is set for the handshake, so none can remain on
	// the returned connection. cleanup linearizes the race at the
	// success boundary: once it has run (handshakeDone under hsMu,
	// watcher joined), a cancel can no longer close the connection.
	// The success path runs cleanup explicitly and then checks
	// whether the watcher already closed the connection, so the
	// boundary outcome is deterministic either way.
	var hsMu sync.Mutex
	handshakeDone := false
	watcherClosed := false
	stopWatch := make(chan struct{})
	watchDone := make(chan struct{})
	go func() {
		defer close(watchDone)
		select {
		case <-ctx.Done():
			hsMu.Lock()
			if !handshakeDone {
				watcherClosed = true
				_ = conn.Close()
			}
			hsMu.Unlock()
		case <-stopWatch:
		}
	}()
	var cleanupOnce sync.Once
	cleanup := func() {
		cleanupOnce.Do(func() {
			hsMu.Lock()
			handshakeDone = true
			hsMu.Unlock()
			close(stopWatch)
			<-watchDone
		})
	}
	defer cleanup()
	// fail closes the connection and, when ctx is the reason the
	// handshake aborted, surfaces the ctx error so callers can match
	// it with errors.Is.
	fail := func(err error) (*WSConn, error) {
		_ = conn.Close()
		if ctxErr := ctx.Err(); ctxErr != nil {
			return nil, fmt.Errorf("urlbridge: dial handshake: %w: %w", ctxErr, err)
		}
		return nil, err
	}

	var keyBytes [16]byte
	if _, randErr := rand.Read(keyBytes[:]); randErr != nil {
		return fail(randErr)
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
		return fail(fmt.Errorf("urlbridge: write upgrade request: %w", writeErr))
	}
	br := bufio.NewReaderSize(conn, 64*1024)
	statusLine, statusErr := br.ReadString('\n')
	if statusErr != nil {
		return fail(fmt.Errorf("urlbridge: read upgrade status: %w", statusErr))
	}
	if !strings.Contains(statusLine, "101") {
		return fail(fmt.Errorf("urlbridge: unexpected upgrade status: %s", strings.TrimSpace(statusLine)))
	}
	wantAccept := computeWSAccept(key)
	gotAccept := ""
	for {
		line, hdrErr := br.ReadString('\n')
		if hdrErr != nil {
			return fail(fmt.Errorf("urlbridge: read upgrade headers: %w", hdrErr))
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
		return fail(errors.New("urlbridge: invalid Sec-WebSocket-Accept"))
	}
	// Success boundary: join the watcher first, then report failure
	// only if the watcher won the race and closed the connection. A
	// cancel arriving after cleanup cannot close the connection
	// returned below, and no handshake deadline remains on it.
	cleanup()
	hsMu.Lock()
	closedByWatcher := watcherClosed
	hsMu.Unlock()
	if closedByWatcher {
		_ = conn.Close()
		return nil, fmt.Errorf("urlbridge: dial handshake: %w", ctx.Err())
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

	if c.closed.Load() {
		return fmt.Errorf("urlbridge: websocket write on closed connection: %w", net.ErrClosed)
	}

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

	payload := data
	if c.isClient {
		var maskKey [4]byte
		_, _ = rand.Read(maskKey[:])
		copy(hdr[off:off+4], maskKey[:])
		off += 4
		masked := make([]byte, n)
		for i := range data {
			masked[i] = data[i] ^ maskKey[i&3]
		}
		payload = masked
	}

	// One bounded deadline per frame, set while holding wmu so it
	// covers the header and payload writes below (and so time queued
	// behind another writer does not count against this frame). No
	// goroutine or allocation is added on this hot path. The deadline
	// is a write deadline only, refreshed by the next frame, so an
	// idle but healthy connection is never disturbed by it.
	if err := c.conn.SetWriteDeadline(time.Now().Add(c.frameWriteTimeout())); err != nil {
		return c.failWriteLocked(err)
	}
	if err := c.writeBytesLocked(hdr[:off]); err != nil {
		return err
	}
	if n > 0 {
		if err := c.writeBytesLocked(payload); err != nil {
			return err
		}
	}
	return nil
}

// writeBytesLocked writes all of b to the connection. The caller must
// hold wmu and have set the frame write deadline.
//
// A timed-out or short (partial) write leaves the frame stream corrupt
// — the peer may have received a prefix of the frame — so the
// connection is closed. That unblocks any blocked ReadMessage and,
// together with the closed flag, makes later writes fail at once.
func (c *WSConn) writeBytesLocked(b []byte) error {
	n, err := c.conn.Write(b)
	if err == nil && n != len(b) {
		err = io.ErrShortWrite
	}
	if err != nil {
		return c.failWriteLocked(err)
	}
	return nil
}

// failWriteLocked closes the connection after a failed frame write and
// returns the original error. The caller must hold wmu.
func (c *WSConn) failWriteLocked(err error) error {
	c.closed.Store(true)
	_ = c.conn.Close()
	return err
}

// Close closes the underlying TCP connection.
func (c *WSConn) Close() error {
	c.closed.Store(true)
	return c.conn.Close()
}
