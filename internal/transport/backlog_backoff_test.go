package transport

import (
	"context"
	"testing"
	"time"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

// A link too slow for the encoder fills the send queue again and again. Every
// dropped backlog has to reach the bitrate control, or the rate never falls.
func TestDroppedBacklogIsReported(t *testing.T) {
	srv := newMetricsHealthSummaryServer(t, ServerConfig{})
	srv.start = time.Now().Add(-time.Minute)
	for i := range cap(srv.sendCh[0]) {
		srv.SendEyeFrame(encoder.EncodedFrame{Eye: 0, PairID: uint64(i + 1), AU: []byte{1}})
	}
	ctx, cancel := context.WithCancel(context.Background())
	srv.ctx = ctx
	done := make(chan struct{})
	go func() { srv.pairSendLoop(); close(done) }()
	defer func() { cancel(); <-done }()
	for deadline := time.Now().Add(2 * time.Second); srv.netDrops[0].Load() == 0; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the dropped backlog was not reported")
		}
	}
}

// Backlogs that keep coming have to start the hold in aimdTick.
func TestRepeatedBacklogStartsTheHold(t *testing.T) {
	srv := newMetricsHealthSummaryServer(t, ServerConfig{})
	srv.start = time.Now().Add(-time.Minute)
	ctx, cancel := context.WithCancel(context.Background())
	srv.ctx = ctx
	done := make(chan struct{})
	go func() { srv.pairSendLoop(); close(done) }()
	defer func() { cancel(); <-done }()
	for deadline := time.Now().Add(5 * time.Second); srv.backlogMs.Load() == 0; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("repeated backlogs did not start the hold")
		}
		for range cap(srv.sendCh[0]) {
			select {
			case srv.sendCh[0] <- encoder.EncodedFrame{Eye: 0, AU: []byte{1}}:
			default:
			}
		}
	}
}

func TestOneStallIsNotASlowLink(t *testing.T) {
	var fast, slow backlogTracker
	for start := int64(1); start < 60_000; start += 3000 {
		if fast.again(start) || fast.again(start+200) || fast.again(start+400) {
			t.Fatal("stalls 3 s apart were taken for a slow link")
		}
	}
	if slow.again(1) || slow.again(300) || !slow.again(900) {
		t.Fatal("backlogs that keep coming were not taken for a slow link")
	}
}

func TestBacklogLowersBitrateForASecondThenStops(t *testing.T) {
	srv := bcNewServer(t, 15, nil)
	bcConnectFakeSession(srv)
	bcSetFeedback(srv, false)
	tr := newBCTicker(srv)
	for range 30 { // past the controller's warm-up
		tr.mustTick(t)
	}
	before := tr.mustTick(t)
	srv.backlogMs.Store(int64(tr.now))
	var after uint32
	for range 10 {
		after = tr.mustTick(t)
	}
	if ratio := float64(after) / float64(before); ratio < 0.84 || ratio > 0.89 {
		t.Fatalf("one second after a backlog the bitrate is %.2f of %d, want about 0.86", ratio, before)
	}
	if again := tr.mustTick(t); again < after {
		t.Fatalf("the bitrate still falls after the back-off ended: %d then %d", after, again)
	}
}
