package urlbridge

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"strings"
	"testing"
	"time"
)

// encodeWSFrame builds a single unmasked (or masked) RFC 6455 frame for
// feeding WSConn.ReadMessage over net.Pipe.
func encodeWSFrame(fin bool, rsv byte, op byte, payload []byte) []byte {
	return encodeWSFrameMasked(fin, rsv, op, payload, false)
}

func encodeWSFrameMasked(fin bool, rsv byte, op byte, payload []byte, masked bool) []byte {
	b0 := (op & 0x0F) | ((rsv & 0x07) << 4)
	if fin {
		b0 |= 0x80
	}
	maskBit := byte(0)
	if masked {
		maskBit = 0x80
	}
	var hdr []byte
	switch n := len(payload); {
	case n < 126:
		hdr = []byte{b0, maskBit | byte(n)}
	case n <= 65535:
		hdr = []byte{b0, maskBit | 126, byte(n >> 8), byte(n)}
	default:
		hdr = make([]byte, 10)
		hdr[0] = b0
		hdr[1] = maskBit | 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
	}
	out := append([]byte{}, hdr...)
	if masked {
		key := [4]byte{0x11, 0x22, 0x33, 0x44}
		out = append(out, key[:]...)
		for i, b := range payload {
			out = append(out, b^key[i&3])
		}
		return out
	}
	return append(out, payload...)
}

func wsPipeServer(t *testing.T) (net.Conn, *WSConn) {
	t.Helper()
	raw, srvConn := net.Pipe()
	deadline := time.Now().Add(30 * time.Second)
	if err := raw.SetDeadline(deadline); err != nil {
		t.Fatalf("SetDeadline raw: %v", err)
	}
	if err := srvConn.SetDeadline(deadline); err != nil {
		t.Fatalf("SetDeadline srv: %v", err)
	}
	srv := &WSConn{conn: srvConn, br: bufio.NewReaderSize(srvConn, 64*1024)}
	return raw, srv
}

func writeFramesAsync(conn net.Conn, frames [][]byte) <-chan error {
	done := make(chan error, 1)
	go func() {
		for _, f := range frames {
			if _, err := conn.Write(f); err != nil {
				done <- err
				return
			}
		}
		done <- nil
	}()
	return done
}

// finishWriter closes the raw end so a writer blocked on a rejected frame
// unblocks, then waits for it.
func finishWriter(raw net.Conn, done <-chan error) {
	_ = raw.Close()
	<-done
}

func readRawFrame(r io.Reader) (byte, []byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, nil, err
	}
	op := hdr[0] & 0x0F
	masked := (hdr[1] & 0x80) != 0
	n := uint64(hdr[1] & 0x7F)
	switch n {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, nil, err
		}
		n = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, nil, err
		}
		n = binary.BigEndian.Uint64(ext[:])
	}
	var key [4]byte
	if masked {
		if _, err := io.ReadFull(r, key[:]); err != nil {
			return 0, nil, err
		}
	}
	payload := make([]byte, n)
	if n > 0 {
		if _, err := io.ReadFull(r, payload); err != nil {
			return 0, nil, err
		}
		if masked {
			for i := range payload {
				payload[i] ^= key[i&3]
			}
		}
	}
	return op, payload, nil
}

func TestReadMessageRejectsMalformedFrames(t *testing.T) {
	cases := []struct {
		name    string
		frames  [][]byte
		wantErr string
	}{
		{
			name:    "continuation without fragmented message",
			frames:  [][]byte{encodeWSFrame(true, 0, wsOpCont, []byte("hi"))},
			wantErr: "continuation",
		},
		{
			name: "new text frame during unfinished binary message",
			frames: [][]byte{
				encodeWSFrame(false, 0, wsOpBinary, []byte("ab")),
				encodeWSFrame(true, 0, wsOpText, []byte("cd")),
			},
			wantErr: "new data frame during a fragmented message",
		},
		{
			name: "new binary frame during unfinished text message",
			frames: [][]byte{
				encodeWSFrame(false, 0, wsOpText, []byte("ab")),
				encodeWSFrame(true, 0, wsOpBinary, []byte("cd")),
			},
			wantErr: "new data frame during a fragmented message",
		},
		{
			name:    "reserved opcode 0x3",
			frames:  [][]byte{encodeWSFrame(true, 0, 0x3, []byte("hi"))},
			wantErr: "reserved opcode",
		},
		{
			name:    "reserved control opcode 0xb",
			frames:  [][]byte{encodeWSFrame(true, 0, 0xB, []byte("hi"))},
			wantErr: "reserved opcode",
		},
		{
			name:    "RSV1 set without negotiated extension",
			frames:  [][]byte{encodeWSFrame(true, 0x1, wsOpText, []byte("hi"))},
			wantErr: "RSV",
		},
		{
			name:    "all RSV bits set 0xf2",
			frames:  [][]byte{encodeWSFrame(true, 0x7, wsOpBinary, []byte("hi"))},
			wantErr: "RSV",
		},
		{
			name:    "fragmented ping",
			frames:  [][]byte{encodeWSFrame(false, 0, wsOpPing, []byte("hi"))},
			wantErr: "fragmented",
		},
		{
			name:    "fragmented pong",
			frames:  [][]byte{encodeWSFrame(false, 0, wsOpPong, []byte("hi"))},
			wantErr: "fragmented",
		},
		{
			name:    "fragmented close",
			frames:  [][]byte{encodeWSFrame(false, 0, wsOpClose, []byte{0x03, 0xe8})},
			wantErr: "fragmented",
		},
		{
			name:    "ping longer than 125 bytes",
			frames:  [][]byte{encodeWSFrame(true, 0, wsOpPing, bytes.Repeat([]byte("p"), 126))},
			wantErr: "exceeds 125",
		},
		{
			name:    "pong longer than 125 bytes",
			frames:  [][]byte{encodeWSFrame(true, 0, wsOpPong, bytes.Repeat([]byte("p"), 200))},
			wantErr: "exceeds 125",
		},
		{
			name:    "close longer than 125 bytes",
			frames:  [][]byte{encodeWSFrame(true, 0, wsOpClose, bytes.Repeat([]byte("c"), 126))},
			wantErr: "exceeds 125",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, srv := wsPipeServer(t)
			defer func() { _ = srv.Close() }()
			done := writeFramesAsync(raw, tc.frames)
			op, got, err := srv.ReadMessage()
			if err == nil {
				t.Fatalf("ReadMessage op=%d got=%q, want error containing %q", op, got, tc.wantErr)
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("ReadMessage err=%v, want substring %q", err, tc.wantErr)
			}
			if len(got) != 0 {
				t.Fatalf("ReadMessage payload=%q, want no payload on error", got)
			}
			finishWriter(raw, done)
		})
	}
}

func TestReadMessageValidFragmentationWithInterleavedPing(t *testing.T) {
	raw, srv := wsPipeServer(t)
	defer func() { _ = srv.Close() }()
	defer func() { _ = raw.Close() }()

	// The pong must be read concurrently: net.Pipe writes block until read.
	type pongResult struct {
		op      byte
		payload []byte
		err     error
	}
	pongCh := make(chan pongResult, 1)
	go func() {
		op, payload, err := readRawFrame(raw)
		pongCh <- pongResult{op: op, payload: payload, err: err}
	}()

	frames := [][]byte{
		encodeWSFrame(false, 0, wsOpBinary, []byte("ab")),
		encodeWSFrame(true, 0, wsOpPing, []byte("p")),
		encodeWSFrame(true, 0, wsOpCont, []byte("cd")),
	}
	done := writeFramesAsync(raw, frames)
	op, got, err := srv.ReadMessage()
	if err != nil {
		t.Fatalf("ReadMessage: %v", err)
	}
	if op != wsOpBinary || string(got) != "abcd" {
		t.Fatalf("ReadMessage op=%d got=%q, want binary %q", op, got, "abcd")
	}
	select {
	case pong := <-pongCh:
		if pong.err != nil {
			t.Fatalf("read pong: %v", pong.err)
		}
		if pong.op != wsOpPong || string(pong.payload) != "p" {
			t.Fatalf("pong op=%d payload=%q, want pong %q", pong.op, pong.payload, "p")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for pong")
	}
	<-done
}

func TestReadMessageValidFrames(t *testing.T) {
	cases := []struct {
		name        string
		frames      [][]byte
		wantOp      byte
		wantPayload string
	}{
		{
			name:        "single text",
			frames:      [][]byte{encodeWSFrame(true, 0, wsOpText, []byte("hello"))},
			wantOp:      wsOpText,
			wantPayload: "hello",
		},
		{
			name:        "single empty text",
			frames:      [][]byte{encodeWSFrame(true, 0, wsOpText, nil)},
			wantOp:      wsOpText,
			wantPayload: "",
		},
		{
			name:        "single empty binary",
			frames:      [][]byte{encodeWSFrame(true, 0, wsOpBinary, nil)},
			wantOp:      wsOpBinary,
			wantPayload: "",
		},
		{
			name: "valid fragmented text",
			frames: [][]byte{
				encodeWSFrame(false, 0, wsOpText, []byte("hel")),
				encodeWSFrame(false, 0, wsOpCont, []byte("lo ")),
				encodeWSFrame(true, 0, wsOpCont, []byte("world")),
			},
			wantOp:      wsOpText,
			wantPayload: "hello world",
		},
		{
			name: "fragmented binary with interleaved pong",
			frames: [][]byte{
				encodeWSFrame(false, 0, wsOpBinary, []byte("ab")),
				encodeWSFrame(true, 0, wsOpPong, []byte("x")),
				encodeWSFrame(true, 0, wsOpCont, []byte("cd")),
			},
			wantOp:      wsOpBinary,
			wantPayload: "abcd",
		},
		{
			name: "empty fragmented message",
			frames: [][]byte{
				encodeWSFrame(false, 0, wsOpBinary, nil),
				encodeWSFrame(true, 0, wsOpCont, nil),
			},
			wantOp:      wsOpBinary,
			wantPayload: "",
		},
		{
			name:        "masked text",
			frames:      [][]byte{encodeWSFrameMasked(true, 0, wsOpText, []byte("masked"), true)},
			wantOp:      wsOpText,
			wantPayload: "masked",
		},
		{
			name: "pong at 125 byte control limit before a message",
			frames: [][]byte{
				encodeWSFrame(true, 0, wsOpPong, bytes.Repeat([]byte("p"), 125)),
				encodeWSFrame(true, 0, wsOpText, []byte("after")),
			},
			wantOp:      wsOpText,
			wantPayload: "after",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, srv := wsPipeServer(t)
			defer func() { _ = srv.Close() }()
			done := writeFramesAsync(raw, tc.frames)
			op, got, err := srv.ReadMessage()
			if err != nil {
				t.Fatalf("ReadMessage: %v", err)
			}
			if op != tc.wantOp || string(got) != tc.wantPayload {
				t.Fatalf("ReadMessage op=%d got=%q, want op=%d %q", op, got, tc.wantOp, tc.wantPayload)
			}
			finishWriter(raw, done)
		})
	}
}

func TestReadMessageCloseReturnsEOF(t *testing.T) {
	raw, srv := wsPipeServer(t)
	defer func() { _ = srv.Close() }()
	done := writeFramesAsync(raw, [][]byte{
		encodeWSFrame(true, 0, wsOpClose, []byte{0x03, 0xe8}),
	})
	op, got, err := srv.ReadMessage()
	if !errors.Is(err, io.EOF) {
		t.Fatalf("ReadMessage err=%v, want io.EOF", err)
	}
	if op != wsOpClose {
		t.Fatalf("ReadMessage op=%d, want close opcode %d", op, wsOpClose)
	}
	if len(got) != 0 {
		t.Fatalf("ReadMessage payload=%q, want none on close", got)
	}
	finishWriter(raw, done)
}

func TestReadMessagePayloadCap(t *testing.T) {
	t.Run("over cap header rejected without payload", func(t *testing.T) {
		raw, srv := wsPipeServer(t)
		defer func() { _ = srv.Close() }()
		hdr := make([]byte, 10)
		hdr[0] = 0x80 | wsOpBinary
		hdr[1] = 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(wsMaxPayload)+1)
		done := writeFramesAsync(raw, [][]byte{hdr})
		_, got, err := srv.ReadMessage()
		if err == nil {
			t.Fatalf("ReadMessage got %d bytes, want cap error", len(got))
		}
		if !strings.Contains(err.Error(), "cap") {
			t.Fatalf("ReadMessage err=%v, want cap error", err)
		}
		if len(got) != 0 {
			t.Fatalf("ReadMessage payload len=%d, want none on error", len(got))
		}
		finishWriter(raw, done)
	})

	t.Run("exactly at cap accepted", func(t *testing.T) {
		raw, srv := wsPipeServer(t)
		defer func() { _ = srv.Close() }()
		payload := make([]byte, wsMaxPayload)
		for i := range payload {
			payload[i] = byte(i % 251)
		}
		done := writeFramesAsync(raw, [][]byte{encodeWSFrame(true, 0, wsOpBinary, payload)})
		op, got, err := srv.ReadMessage()
		if err != nil {
			t.Fatalf("ReadMessage: %v", err)
		}
		if op != wsOpBinary || !bytes.Equal(got, payload) {
			t.Fatalf("ReadMessage op=%d len=%d, want binary cap-sized payload", op, len(got))
		}
		finishWriter(raw, done)
	})
}
