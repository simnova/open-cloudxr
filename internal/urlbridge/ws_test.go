package urlbridge

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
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

// acceptOne starts a loopback listener on port 0 and accepts one
// connection in the background, delivering it on the returned channel.
// The accepted connection is never read from or written to by the
// helper, simulating a peer that accepts and then hangs.
func acceptOne(t *testing.T) (addr string, accepted <-chan net.Conn, cleanup func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	ch := make(chan net.Conn, 1)
	go func() {
		c, acceptErr := ln.Accept()
		if acceptErr == nil {
			ch <- c
		}
	}()
	return ln.Addr().String(), ch, func() { _ = ln.Close() }
}

// TestWSWriteDeadlinePeerNeverReads proves a frame write to a peer that
// never reads its socket returns within the write bound instead of
// blocking forever, that the blocked reader unblocks when the timed-out
// write closes the connection, and that a later write fails fast.
func TestWSWriteDeadlinePeerNeverReads(t *testing.T) {
	addr, accepted, cleanup := acceptOne(t)
	defer cleanup()

	raw, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { _ = raw.Close() }()
	hung := <-accepted
	defer func() { _ = hung.Close() }() // accepted, then never read from

	cli := &WSConn{conn: raw, br: bufio.NewReaderSize(raw, 64*1024), writeTimeout: 150 * time.Millisecond}
	defer func() { _ = cli.Close() }()

	// A reader blocked in ReadMessage must return once the timed-out
	// write closes the connection.
	readErr := make(chan error, 1)
	go func() {
		_, _, err := cli.ReadMessage()
		readErr <- err
	}()

	// 32 MiB far exceeds the loopback socket buffers, so without a
	// write deadline this write blocks forever.
	writeErr := make(chan error, 1)
	start := time.Now()
	go func() { writeErr <- cli.WriteBinary(make([]byte, 32<<20)) }()
	select {
	case err := <-writeErr:
		if err == nil {
			t.Fatal("WriteBinary to hung peer succeeded, want timeout error")
		}
		if elapsed := time.Since(start); elapsed > 5*time.Second {
			t.Fatalf("WriteBinary took %v to fail, want within the write bound", elapsed)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("WriteBinary still blocked after 10s on hung peer")
	}

	select {
	case err := <-readErr:
		if err == nil {
			t.Fatal("ReadMessage returned nil error after write timeout closed the connection")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("ReadMessage still blocked after write timeout closed the connection")
	}

	// Later writes fail at once rather than waiting again.
	start = time.Now()
	if err := cli.WriteBinary([]byte("x")); err == nil {
		t.Fatal("second WriteBinary after timeout succeeded, want fast failure")
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("second WriteBinary took %v to fail, want fail-fast", elapsed)
	}
}

// TestDialWSHonoursContextDuringUpgrade proves DialWS returns promptly
// with a ctx error when the peer accepts the TCP connection but never
// answers the HTTP upgrade, for both explicit cancel and expiry.
func TestDialWSHonoursContextDuringUpgrade(t *testing.T) {
	t.Run("cancel", func(t *testing.T) {
		addr, accepted, cleanup := acceptOne(t)
		defer cleanup()

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		dialErr := make(chan error, 1)
		go func() {
			_, err := DialWS(ctx, "ws://"+addr)
			dialErr <- err
		}()
		hung := <-accepted
		defer func() { _ = hung.Close() }() // accept but never reply

		time.Sleep(100 * time.Millisecond) // let DialWS block on the upgrade read
		start := time.Now()
		cancel()
		select {
		case err := <-dialErr:
			if err == nil {
				t.Fatal("DialWS succeeded against a peer that never replies")
			}
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("DialWS err=%v, want context.Canceled", err)
			}
			if elapsed := time.Since(start); elapsed > 5*time.Second {
				t.Fatalf("DialWS took %v to return after cancel, want prompt", elapsed)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("DialWS still blocked 10s after ctx cancel")
		}
	})

	t.Run("timeout", func(t *testing.T) {
		addr, accepted, cleanup := acceptOne(t)
		defer cleanup()

		ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
		defer cancel()
		dialErr := make(chan error, 1)
		start := time.Now()
		go func() {
			_, err := DialWS(ctx, "ws://"+addr)
			dialErr <- err
		}()
		hung := <-accepted
		defer func() { _ = hung.Close() }() // accept but never reply

		select {
		case err := <-dialErr:
			if err == nil {
				t.Fatal("DialWS succeeded against a peer that never replies")
			}
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("DialWS err=%v, want context.DeadlineExceeded", err)
			}
			if elapsed := time.Since(start); elapsed > 5*time.Second {
				t.Fatalf("DialWS took %v to return after ctx expiry, want prompt", elapsed)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("DialWS still blocked 10s after ctx expiry")
		}
	})
}

// TestWSWriteIdlePastDeadlineAndDialCleanup proves an idle but healthy
// connection is never closed by the write deadline: after a successful
// write, idling past the per-frame deadline (and past the dial ctx
// deadline, then cancelling the dial ctx) still allows the next write
// and read to succeed. This also proves no handshake deadline remains
// on the connection after DialWS returns and that cancelling the dial
// ctx does not close it.
func TestWSWriteIdlePastDeadlineAndDialCleanup(t *testing.T) {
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

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	cli, err := DialWS(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"))
	if err != nil {
		t.Fatalf("DialWS: %v", err)
	}
	defer func() { _ = cli.Close() }()
	cli.writeTimeout = 120 * time.Millisecond

	echo := func(want string) {
		t.Helper()
		if err := cli.WriteText([]byte(want)); err != nil {
			t.Fatalf("WriteText(%q): %v", want, err)
		}
		op, got, err := cli.ReadMessage()
		if err != nil || op != wsOpText || string(got) != want {
			t.Fatalf("echo mismatch: op=%d got=%q err=%v, want %q", op, got, err, want)
		}
	}

	echo("before-idle")

	// Idle past both the dial ctx deadline and the per-frame write
	// deadline, then cancel the dial ctx: none of these may close or
	// poison the healthy connection.
	time.Sleep(350 * time.Millisecond)
	cancel()

	echo("after-idle")
}
