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

func TestBridgeHandlerForwardsPageTiming(t *testing.T) {
	type call struct {
		pairID             uint64
		eye, queued        int
		wait, render, encd float32
	}
	calls := make(chan call, 2)
	bridge, err := New(Config{
		TargetURL: "https://example.com/",
		OnPageTiming: func(pairID uint64, eye, queued int, waitMs, renderMs, encodeMs float32) {
			calls <- call{pairID, eye, queued, waitMs, renderMs, encodeMs}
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

	msg := make([]byte, 28)
	msg[0], msg[1], msg[2] = 0x09, 1, 2
	binary.LittleEndian.PutUint64(msg[8:], 42)
	for i, v := range []float32{1.5, 2.5, 25} {
		binary.LittleEndian.PutUint32(msg[16+4*i:], math.Float32bits(v))
	}
	for _, m := range [][]byte{msg[:27], msg} { // the short one must be dropped
		if err := cli.WriteBinary(m); err != nil {
			t.Fatalf("WriteBinary: %v", err)
		}
	}
	select {
	case got := <-calls:
		if want := (call{42, 1, 2, 1.5, 2.5, 25}); got != want {
			t.Fatalf("got %+v, want %+v", got, want)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnPageTiming")
	}
	if len(calls) != 0 {
		t.Fatal("the short message was reported too")
	}
}
