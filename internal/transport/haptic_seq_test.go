package transport

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/quic-go/webtransport-go"
)

// TestSendHapticAssignsServerWideSeq proves SendHaptic is the single
// authority for Q72H sequence numbers. The viewer drops any pulse whose seq
// is not higher than the last one for that hand, so pulses numbered by
// unrelated caller counters (a --url page restarting hapticSeq at 0 on
// reload, the dashboard test pulse deriving hapticsSent+1, ...) could
// starve vibration forever. Pulses sent here with caller seq 300, then 1,
// then 2, then a dashboard test pulse must arrive with strictly increasing
// server-assigned seq, and concurrent SendHaptic calls must never reuse a
// seq. This test is black-box (wire seqs only) and fails without the fix.
func TestSendHapticAssignsServerWideSeq(t *testing.T) {
	srv, err := NewServer(ServerConfig{
		HTTPAddr:     "127.0.0.1:0",
		WTAddr:       "127.0.0.1:0",
		Width:        1792,
		Height:       1792,
		DisableTrace: true,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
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

	// Receiver decodes every Q72H datagram the server sends us.
	received := make(chan HapticDatagram, 512)
	go func() {
		for {
			dg, rErr := sess.ReceiveDatagram(ctx)
			if rErr != nil {
				return
			}
			h, dErr := DecodeQ72H(dg)
			if dErr != nil {
				t.Errorf("DecodeQ72H: %v (datagram %q)", dErr, dg)
				continue
			}
			received <- h
		}
	}()

	recvN := func(n int) []HapticDatagram {
		t.Helper()
		out := make([]HapticDatagram, 0, n)
		timeout := time.After(10 * time.Second)
		for len(out) < n {
			select {
			case h := <-received:
				out = append(out, h)
			case <-timeout:
				t.Fatalf("timed out receiving haptic datagrams: got %d of %d (seqs %v)", len(out), n, hapticSeqs(out))
			}
		}
		return out
	}

	// Caller-supplied seqs that would starve the viewer if forwarded
	// unchanged: 300 followed by a page-reload restart at 1, 2.
	for _, callerSeq := range []uint32{300, 1, 2} {
		if !srv.SendHaptic(HapticDatagram{Hand: 1, Intensity: 140, Flags: 2, DurationMs: 30, Seq: callerSeq}) {
			t.Fatalf("SendHaptic(caller seq %d) returned false", callerSeq)
		}
	}

	// Dashboard test pulse: handleTestHaptic derives its seq from
	// hapticsSent+1 and must also be renumbered by SendHaptic.
	resp, err := http.Post("http://"+srv.HTTPAddr()+"/api/test-haptic", "application/json",
		bytes.NewReader([]byte(`{"hand":0,"intensity":180,"durationMs":60}`)))
	if err != nil {
		t.Fatalf("POST /api/test-haptic: %v", err)
	}
	var pulse struct {
		OK   bool  `json:"ok"`
		Sent bool  `json:"sent"`
		Hand uint8 `json:"hand"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&pulse); err != nil {
		_ = resp.Body.Close()
		t.Fatalf("decode test-haptic response: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !pulse.OK || !pulse.Sent {
		t.Fatalf("test-haptic status=%d resp=%+v, want 200 ok:true sent:true", resp.StatusCode, pulse)
	}

	got := recvN(4)
	for i, h := range got {
		if h.Seq == 0 {
			t.Fatalf("pulse %d arrived with seq 0", i)
		}
		if i > 0 && h.Seq <= got[i-1].Seq {
			t.Fatalf("seq not strictly increasing: pulse %d seq=%d after seq=%d (all seqs %v)", i, h.Seq, got[i-1].Seq, hapticSeqs(got))
		}
	}
	// Only Seq is overwritten; the rest of each pulse passes through.
	if got[0].Hand != 1 || got[0].Intensity != 140 || got[0].DurationMs != 30 {
		t.Fatalf("first pulse fields altered: %+v", got[0])
	}
	if got[3].Hand != 0 || got[3].Intensity != 180 || got[3].DurationMs != 60 {
		t.Fatalf("dashboard pulse fields altered: %+v", got[3])
	}
	lastSequential := got[len(got)-1].Seq

	// Concurrent callers (with garbage caller seqs) must never be assigned
	// the same server seq. Arrival order may differ from assignment order,
	// so uniqueness — not arrival monotonicity — is asserted here. Sends
	// run in barrier-released batches of 8 with each batch collected before
	// the next: a single 48-packet burst can overflow the loopback UDP
	// receive buffer under full-suite load and drop datagrams (QUIC
	// datagrams are unreliable), which would flake this test without
	// indicating a seq collision.
	const concurrent = 48
	const batchSize = 8
	var sendFailures atomic.Int32
	got = make([]HapticDatagram, 0, concurrent)
	for batch := 0; batch < concurrent/batchSize; batch++ {
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(batchSize)
		for i := 0; i < batchSize; i++ {
			go func(i int) {
				defer wg.Done()
				<-start
				if !srv.SendHaptic(HapticDatagram{Hand: uint8(i % 2), Intensity: 110, Flags: 1, DurationMs: 22, Seq: 9999}) {
					sendFailures.Add(1)
				}
			}(i)
		}
		close(start)
		wg.Wait()
		if n := sendFailures.Load(); n != 0 {
			t.Fatalf("%d concurrent SendHaptic calls returned false", n)
		}
		got = append(got, recvN(batchSize)...)
	}
	seen := make(map[uint32]bool, concurrent)
	for _, h := range got {
		if h.Seq == 0 {
			t.Fatalf("concurrent pulse arrived with seq 0 (seqs %v)", hapticSeqs(got))
		}
		if seen[h.Seq] {
			t.Fatalf("duplicate seq %d among concurrent pulses (seqs %v)", h.Seq, hapticSeqs(got))
		}
		if h.Seq <= lastSequential {
			t.Fatalf("concurrent pulse seq %d not above sequential last %d (seqs %v)", h.Seq, lastSequential, hapticSeqs(got))
		}
		seen[h.Seq] = true
	}
}

func hapticSeqs(hs []HapticDatagram) []uint32 {
	seqs := make([]uint32, len(hs))
	for i, h := range hs {
		seqs[i] = h.Seq
	}
	return seqs
}
