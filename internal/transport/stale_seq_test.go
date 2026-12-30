package transport

import (
	"encoding/binary"
	"math"
	"testing"
	"time"
)

// Out-of-order (late) QUIC datagrams must not move head pose or controller
// input state backwards within one headset session (OUT-STREAM-01).

func oooInputPacket(seq uint32, tele float32) []byte {
	raw := make([]byte, InputLen)
	copy(raw[0:4], magicInput[:])
	binary.LittleEndian.PutUint32(raw[4:8], seq)
	binary.LittleEndian.PutUint32(raw[8:12], math.Float32bits(tele))
	binary.LittleEndian.PutUint32(raw[12:16], math.Float32bits(tele))
	return raw
}

func oooPosePacket(p PoseDatagram) []byte {
	raw := make([]byte, PoseLen)
	copy(raw[0:4], magicPose[:])
	binary.LittleEndian.PutUint32(raw[4:8], p.Seq)
	binary.LittleEndian.PutUint64(raw[8:16], math.Float64bits(p.SampleMs))
	binary.LittleEndian.PutUint32(raw[16:20], p.Flags)
	for i, v := range p.Mats {
		binary.LittleEndian.PutUint32(raw[24+i*4:28+i*4], math.Float32bits(v))
	}
	return raw
}

func oooCombinedPacket(pose PoseDatagram, inSeq uint32, tele float32) []byte {
	comb := make([]byte, CombinedLen)
	copy(comb[0:4], magicCombined[:])
	copy(comb[4:4+PoseLen], oooPosePacket(pose))
	copy(comb[4+PoseLen:], oooInputPacket(inSeq, tele))
	return comb
}

func TestStalePoseLeavesLatestPoseCaptureLawAndTraceUnchanged(t *testing.T) {
	srv, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	if srv.trace == nil {
		t.Fatal("expected trace recorder enabled by default")
	}
	gen := srv.currentSessGen()

	pose12 := makePoseAtX(12, 0.11)
	srv.handlePose(gen, makePoseAtX(10, 0.09))
	time.Sleep(12 * time.Millisecond)
	srv.handlePose(gen, pose12)

	srv.mu.RLock()
	beforePose := srv.latestPose
	beforeLaw := srv.captureLaw
	beforeVel := srv.captureLaw.SmoothedVel()
	beforeHasPose := srv.hasPose
	srv.mu.RUnlock()
	beforeTrace := srv.trace.Status().Samples
	beforeReceived := srv.posesReceived.Load()
	if !beforeHasPose || beforePose != pose12 {
		t.Fatalf("pose 12 not installed: hasPose=%v seq=%d", beforeHasPose, beforePose.Seq)
	}
	if beforeVel[0] <= 0.1 {
		t.Fatalf("expected established +X velocity before stale pose, got %v", beforeVel)
	}

	// Pose 11 arrives after pose 12 (reordered). The sleep makes the arrival
	// gap a real dt, so without the seq check CaptureLaw would see the head
	// move backwards and reverse its smoothed velocity.
	time.Sleep(12 * time.Millisecond)
	srv.handlePose(gen, makePoseAtX(11, 0.10))

	srv.mu.RLock()
	afterPose, afterLaw, afterHasPose := srv.latestPose, srv.captureLaw, srv.hasPose
	srv.mu.RUnlock()
	if !afterHasPose || afterPose != beforePose {
		t.Fatalf("stale pose 11 replaced latestPose: seq=%d, want seq 12 pose", afterPose.Seq)
	}
	if afterLaw != beforeLaw {
		t.Fatalf("stale pose 11 mutated CaptureLaw: vel %v -> %v", beforeVel, afterLaw.SmoothedVel())
	}
	if got := srv.trace.Status().Samples; got != beforeTrace {
		t.Fatalf("stale pose 11 recorded trace sample: %d -> %d", beforeTrace, got)
	}
	if got := srv.posesReceived.Load(); got != beforeReceived {
		t.Fatalf("stale pose 11 incremented posesReceived %d -> %d", beforeReceived, got)
	}
}

func TestStaleInputAloneDoesNotReplaceNewer(t *testing.T) {
	srv, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	gen := srv.currentSessGen()

	srv.onDatagram(nil, gen, oooInputPacket(12, 12))
	srv.mu.RLock()
	before := srv.latestInput
	has := srv.hasInput
	srv.mu.RUnlock()
	if !has || before.Seq != 12 || before.TeleX != 12 {
		t.Fatalf("input 12 not installed: has=%v %+v", has, before)
	}
	beforeReceived := srv.inputsReceived.Load()

	srv.onDatagram(nil, gen, oooInputPacket(11, 11))
	srv.mu.RLock()
	after, afterHas := srv.latestInput, srv.hasInput
	srv.mu.RUnlock()
	if !afterHas || after != before {
		t.Fatalf("stale input 11 replaced newer input: %+v, want seq 12 / tele 12", after)
	}
	if got := srv.inputsReceived.Load(); got != beforeReceived {
		t.Fatalf("stale input 11 incremented inputsReceived %d -> %d", beforeReceived, got)
	}

	// Positive control: a genuinely newer input is still accepted.
	srv.onDatagram(nil, gen, oooInputPacket(13, 13))
	srv.mu.RLock()
	latest := srv.latestInput
	srv.mu.RUnlock()
	if latest.Seq != 13 || latest.TeleX != 13 {
		t.Fatalf("input 13 not accepted after stale drop: %+v", latest)
	}
}

func TestStaleInputInCombinedPacketDoesNotReplaceNewer(t *testing.T) {
	srv, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	gen := srv.currentSessGen()

	srv.onDatagram(nil, gen, oooCombinedPacket(makePoseAtX(12, 0.11), 12, 12))

	// Fresh pose (13) but stale input (11): pose moves on, input stays at 12.
	srv.onDatagram(nil, gen, oooCombinedPacket(makePoseAtX(13, 0.121), 11, 11))
	srv.mu.RLock()
	poseSeq, in := srv.latestPose.Seq, srv.latestInput
	srv.mu.RUnlock()
	if poseSeq != 13 {
		t.Fatalf("combined fresh pose 13 not accepted: pose seq = %d", poseSeq)
	}
	if in.Seq != 12 || in.TeleX != 12 {
		t.Fatalf("combined stale input 11 replaced newer input: %+v, want seq 12 / tele 12", in)
	}

	// Stale pose (11) but fresh input (13): the checks are independent.
	srv.onDatagram(nil, gen, oooCombinedPacket(makePoseAtX(11, 0.10), 13, 13))
	srv.mu.RLock()
	poseSeq, in = srv.latestPose.Seq, srv.latestInput
	srv.mu.RUnlock()
	if poseSeq != 13 {
		t.Fatalf("combined stale pose 11 replaced newer pose: pose seq = %d, want 13", poseSeq)
	}
	if in.Seq != 13 || in.TeleX != 13 {
		t.Fatalf("combined fresh input 13 not accepted: %+v", in)
	}
}

func TestPoseSeqWrapFromMaxToOneIsAccepted(t *testing.T) {
	srv, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	gen := srv.currentSessGen()

	srv.handlePose(gen, makePoseAtX(0xffffffff, 0))
	srv.handlePose(gen, makePoseAtX(1, 0.011))
	srv.mu.RLock()
	seq := srv.latestPose.Seq
	srv.mu.RUnlock()
	if seq != 1 {
		t.Fatalf("pose seq 1 after 0xffffffff not accepted: latest seq = %d", seq)
	}

	// The pre-wrap maximum arriving late after the wrap is older, not newer.
	srv.handlePose(gen, makePoseAtX(0xffffffff, 0))
	srv.mu.RLock()
	seq = srv.latestPose.Seq
	srv.mu.RUnlock()
	if seq != 1 {
		t.Fatalf("late pre-wrap pose replaced wrapped pose: latest seq = %d, want 1", seq)
	}
}

func TestPoseAndInputSeqOneAcceptedOnNewSession(t *testing.T) {
	srv, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	oldGen := srv.currentSessGen()
	srv.handlePose(oldGen, makePoseAtX(9999, 0))
	srv.onDatagram(nil, oldGen, oooInputPacket(9999, 99))

	// Mirror handleWebTransport's new-connection reset of pose/input state:
	// a restarted viewer legitimately begins again at seq 1.
	srv.mu.Lock()
	srv.sessGen++
	srv.sessFirstPose = false
	srv.hasPose = false
	srv.hasInput = false
	srv.latestPose = PoseDatagram{}
	srv.latestInput = InputDatagram{}
	srv.captureLaw.Reset()
	srv.mu.Unlock()

	gen := srv.currentSessGen()
	srv.handlePose(gen, makePoseAtX(1, 0))
	srv.onDatagram(nil, gen, oooInputPacket(1, 1))
	srv.mu.RLock()
	poseSeq, hasPose := srv.latestPose.Seq, srv.hasPose
	in, hasInput := srv.latestInput, srv.hasInput
	srv.mu.RUnlock()
	if !hasPose || poseSeq != 1 {
		t.Fatalf("pose seq 1 on new session not accepted: has=%v seq=%d", hasPose, poseSeq)
	}
	if !hasInput || in.Seq != 1 || in.TeleX != 1 {
		t.Fatalf("input seq 1 on new session not accepted: has=%v %+v", hasInput, in)
	}
}

func TestInjectPoseIsNotSubjectToStaleSeqDrop(t *testing.T) {
	srv, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	// Replay injection (--replay-trace) is locally generated, not reordered
	// by the network, so the stale-seq check must not apply to it.
	srv.InjectPose(makePoseAtX(12, 0.11))
	srv.InjectPose(makePoseAtX(11, 0.10))
	srv.mu.RLock()
	seq := srv.latestPose.Seq
	srv.mu.RUnlock()
	if seq != 11 {
		t.Fatalf("InjectPose with decreasing seq was dropped: latest seq = %d, want 11", seq)
	}
}

func TestLatePoseWithIDRFlagStillRequestsIDR(t *testing.T) {
	var idrCalls int
	srv, err := NewServer(ServerConfig{
		HTTPAddr:     "127.0.0.1:0",
		WTAddr:       "127.0.0.1:0",
		OnIDRRequest: func() { idrCalls++ },
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srv.targetBitrateBps.Store(15_000_000) // healthy: 600 ms pose-flag cooldown
	gen := srv.currentSessGen()

	srv.handlePose(gen, makePoseAtX(10, 0.09)) // first live pose: connect IDR
	srv.handlePose(gen, makePoseAtX(12, 0.11))
	if idrCalls != 1 {
		t.Fatalf("idrCalls after poses 10/12 = %d, want 1", idrCalls)
	}

	// Cooldown has elapsed: a late pose 11 carrying the IDR flag must still
	// request a keyframe even though its pose data is dropped as stale.
	srv.mu.Lock()
	srv.lastIDRTime = time.Now().Add(-650 * time.Millisecond)
	srv.mu.Unlock()
	late := makePoseAtX(11, 0.10)
	late.Flags = PoseFlagIDRRequest
	srv.handlePose(gen, late)
	if idrCalls != 2 {
		t.Fatalf("late IDR-flag pose did not trigger OnIDRRequest: idrCalls = %d, want 2", idrCalls)
	}
	srv.mu.RLock()
	seq := srv.latestPose.Seq
	srv.mu.RUnlock()
	if seq != 12 {
		t.Fatalf("late IDR-flag pose replaced latestPose: seq = %d, want 12", seq)
	}

	// And the existing cooldown still applies to the next stale IDR flag.
	lateOlder := makePoseAtX(10, 0.09)
	lateOlder.Flags = PoseFlagIDRRequest
	srv.handlePose(gen, lateOlder)
	if idrCalls != 2 {
		t.Fatalf("stale IDR flag inside cooldown re-triggered IDR: idrCalls = %d, want 2", idrCalls)
	}
}
