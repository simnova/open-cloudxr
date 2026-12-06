package transport

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

// TestPersistentQ72SStreamsLoopback proves that 150 stereo pairs (300 eye frames)
// flow end-to-end over real QUIC/WebTransport using ONLY 2 persistent Q72S uni-streams
// (1 Left + 1 Right), with exact Q72F framing and zero per-frame stream opens.
func TestPersistentQ72SStreamsLoopback(t *testing.T) {
	srv, err := NewServer(ServerConfig{
		HTTPAddr: "127.0.0.1:0",
		WTAddr:   "127.0.0.1:0",
		Width:    1792,
		Height:   1792,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err = srv.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer shutCancel()
		_ = srv.Shutdown(shutCtx)
	}()

	tr := &webtransport.Transport{
		TLSClientConfig: &tls.Config{
			InsecureSkipVerify: true,
			NextProtos:         []string{"h3"},
		},
	}
	defer func() { _ = tr.Close() }()
	_, sess, err := tr.Dial(ctx, "https://"+srv.WTAddr()+"/q72b", nil)
	if err != nil {
		t.Fatalf("webtransport Dial: %v", err)
	}
	defer func() { _ = sess.CloseWithError(0, "done") }()

	// Wait for server to register the WebTransport session.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if srv.Status().Connected {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !srv.Status().Connected {
		t.Fatal("server never registered WebTransport client")
	}

	const totalPairs = 150
	var streamsOpened atomic.Int32
	var received [2]atomic.Int32
	var lastSeq [2]atomic.Uint32
	doneCh := make(chan struct{})
	var doneOnce sync.Once

	// Client stream acceptor matching q72-viewer.mjs consumeEyeStream('Q72S').
	go func() {
		for {
			str, aErr := sess.AcceptUniStream(ctx)
			if aErr != nil {
				return
			}
			streamsOpened.Add(1)
			go func(s *webtransport.ReceiveStream) {
				var magic [4]byte
				if _, rErr := io.ReadFull(s, magic[:]); rErr != nil {
					return
				}
				if string(magic[:]) != "Q72S" {
					t.Errorf("expected persistent Q72S magic, got %q", string(magic[:]))
					return
				}
				var hdrBuf [FrameHdrLen]byte
				for {
					if _, rErr := io.ReadFull(s, hdrBuf[:]); rErr != nil {
						return
					}
					if string(hdrBuf[0:4]) != "Q72F" {
						t.Errorf("bad Q72F record magic: %q", string(hdrBuf[0:4]))
						return
					}
					poseSeq := binary.LittleEndian.Uint32(hdrBuf[4:8])
					eye := int(hdrBuf[12])
					hvccLen := binary.LittleEndian.Uint32(hdrBuf[28:32])
					auLen := binary.LittleEndian.Uint32(hdrBuf[32:36])
					if hvccLen > 0 {
						if _, rErr := io.CopyN(io.Discard, s, int64(hvccLen)); rErr != nil {
							return
						}
					}
					if _, rErr := io.CopyN(io.Discard, s, int64(auLen)); rErr != nil {
						return
					}
					if eye < 0 || eye > 1 {
						t.Errorf("invalid eye %d", eye)
						return
					}
					prev := lastSeq[eye].Swap(poseSeq)
					if poseSeq <= prev {
						t.Errorf("eye %d out-of-order poseSeq %d <= %d", eye, poseSeq, prev)
						return
					}
					received[eye].Add(1)
					if received[0].Load() >= totalPairs && received[1].Load() >= totalPairs {
						doneOnce.Do(func() { close(doneCh) })
					}
				}
			}(str)
		}
	}()

	// Pump 150 stereo pairs through the server (pair 0 = IDR with hvcC, pairs 1..149 = deltas).
	hvcc := []byte{0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08}
	auKey := make([]byte, 12000)
	auDelta := make([]byte, 4000)
	for i := 0; i < totalPairs; i++ {
		pid := uint64(i + 1)
		srv.PrepareStereoPair(pid)
		isKey := i == 0
		for eye := 0; eye < 2; eye++ {
			au := auDelta
			var desc []byte
			if isKey {
				au = auKey
				desc = hvcc
			}
			srv.SendEyeFrame(encoder.EncodedFrame{
				PairID:     pid,
				Eye:        eye,
				IsKey:      isKey,
				TopDown:    true,
				PTSMicros:  int64(i) * 11111,
				CodecEpoch: 1,
				HVCC:       desc,
				AU:         au,
			})
		}
		time.Sleep(2 * time.Millisecond)
	}

	select {
	case <-doneCh:
	case <-time.After(8 * time.Second):
		t.Fatalf("timed out waiting for persistent Q72S frames: got L=%d R=%d (streams=%d)",
			received[0].Load(), received[1].Load(), streamsOpened.Load())
	}

	if got := streamsOpened.Load(); got != 2 {
		t.Fatalf("expected exactly 2 persistent Q72S streams (1 L + 1 R) for %d stereo pairs, got %d", totalPairs, got)
	}
}
