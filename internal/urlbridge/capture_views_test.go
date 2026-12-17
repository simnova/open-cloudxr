package urlbridge

import (
	"context"
	"encoding/binary"
	"math"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func captureViewsMessage(pairID uint64, version byte) []byte {
	msg := make([]byte, captureViewsMessageLen)
	msg[0] = 0x08
	msg[1] = version
	binary.LittleEndian.PutUint64(msg[8:16], pairID)
	for i := 0; i < 64; i++ {
		binary.LittleEndian.PutUint32(msg[16+i*4:20+i*4], math.Float32bits(float32(i)*0.5-3))
	}
	return msg
}

type captureViewsCall struct {
	pairID uint64
	views  [64]float32
}

func TestParseCaptureViewsMessage(t *testing.T) {
	pairID, views, ok := parseCaptureViewsMessage(captureViewsMessage(0x1122334455667788, 1))
	if !ok || pairID != 0x1122334455667788 {
		t.Fatalf("parse: ok=%v pairID=%x", ok, pairID)
	}
	for i := 0; i < 64; i++ {
		if want := float32(i)*0.5 - 3; views[i] != want {
			t.Fatalf("views[%d] = %v, want %v", i, views[i], want)
		}
	}
	good := captureViewsMessage(1, 1)
	for label, msg := range map[string][]byte{
		"short":   good[:captureViewsMessageLen-1],
		"long":    append(append([]byte(nil), good...), 0),
		"version": captureViewsMessage(1, 2),
		"type":    func() []byte { m := append([]byte(nil), good...); m[0] = 0x02; return m }(),
	} {
		if _, _, ok := parseCaptureViewsMessage(msg); ok {
			t.Fatalf("%s message accepted", label)
		}
	}
}

func TestBridgeHandlerForwardsCaptureViews(t *testing.T) {
	calls := make(chan captureViewsCall, 4)
	bridge, err := New(Config{
		TargetURL: "https://example.com/",
		OnCaptureViews: func(pairID uint64, views [64]float32) {
			calls <- captureViewsCall{pairID, views}
		},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	srv := httptest.NewServer(bridge.Handler())
	defer srv.Close()

	cli, err := DialWS(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http"))
	if err != nil {
		t.Fatalf("DialWS: %v", err)
	}
	defer func() { _ = cli.Close() }()

	write := func(msg []byte) {
		t.Helper()
		if err := cli.WriteBinary(msg); err != nil {
			t.Fatalf("WriteBinary: %v", err)
		}
	}
	next := func() captureViewsCall {
		t.Helper()
		select {
		case call := <-calls:
			return call
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for OnCaptureViews")
			return captureViewsCall{}
		}
	}

	write(captureViewsMessage(42, 1))
	if call := next(); call.pairID != 42 || call.views[63] != float32(63)*0.5-3 {
		t.Fatalf("capture views call = %+v", call)
	}

	// Malformed echoes are dropped; a following valid one proves ordering.
	write(captureViewsMessage(43, 2))
	write(captureViewsMessage(44, 1)[:captureViewsMessageLen-1])
	write(captureViewsMessage(45, 1))
	if call := next(); call.pairID != 45 {
		t.Fatalf("capture views call after malformed = %+v, want pair 45", call)
	}
	// Ensure no extra callbacks for the malformed messages.
	select {
	case call := <-calls:
		t.Fatalf("unexpected capture views call: %+v", call)
	case <-time.After(50 * time.Millisecond):
	}
}
