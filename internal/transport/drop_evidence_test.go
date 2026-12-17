package transport

import (
	"testing"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

// Queue-pressure path end to end: filling sendCh then sending one more delta
// must bump FramesDropped and the queue cause only, keep the total invariant,
// and surface queue depth + waiting-for-key in Status.
func TestDropEvidenceQueuePressure(t *testing.T) {
	s, err := NewServer(ServerConfig{})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	for i := 0; i < 16; i++ {
		s.SendEyeFrame(encoder.EncodedFrame{Eye: 0, PairID: uint64(i + 1), AU: []byte{0x01}})
	}
	st := s.Status()
	if st.SendQueueDepth[0] != 16 {
		t.Fatalf("SendQueueDepth[0] = %d, want 16", st.SendQueueDepth[0])
	}
	s.SendEyeFrame(encoder.EncodedFrame{Eye: 0, PairID: 999, AU: []byte{0x01}})
	st = s.Status()
	if st.FramesDropped[0] != 1 {
		t.Fatalf("FramesDropped[0] = %d, want 1", st.FramesDropped[0])
	}
	if st.FramesDroppedQueue[0] != 1 {
		t.Fatalf("FramesDroppedQueue[0] = %d, want 1", st.FramesDroppedQueue[0])
	}
	for eye := 0; eye < 2; eye++ {
		sum := st.FramesDroppedQueue[eye] + st.FramesDroppedAwaitKey[eye] +
			st.FramesDroppedAdmission[eye] + st.FramesDroppedBadHeader[eye] +
			st.FramesDroppedNet[eye]
		if sum != st.FramesDropped[eye] {
			t.Fatalf("eye %d: cause sum %d != total %d", eye, sum, st.FramesDropped[eye])
		}
	}
	if st.FramesDroppedAwaitKey[0] != 0 || st.FramesDroppedAdmission[0] != 0 ||
		st.FramesDroppedBadHeader[0] != 0 || st.FramesDroppedNet[0] != 0 {
		t.Fatalf("non-queue causes nonzero: %+v", st)
	}
	if !st.EyeWaitingKey[0] {
		t.Fatalf("EyeWaitingKey[0] = false after queue drop, want true")
	}
	if st.SendQueueDepth[0] != 16 {
		t.Fatalf("SendQueueDepth[0] = %d, want 16 (still full)", st.SendQueueDepth[0])
	}
}

// All five cause buckets share one helper so the seven callsites stay
// consistent; the cause breakdown must always sum to the total.
func TestDropEvidenceCauseTotal(t *testing.T) {
	s, err := NewServer(ServerConfig{})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	s.countDrop(1, dropCauseQueue, 2)
	s.countDrop(1, dropCauseAwaitKey, 3)
	s.countDrop(1, dropCauseAdmission, 1)
	s.countDrop(1, dropCauseBadHeader, 1)
	s.countDrop(1, dropCauseNet, 4)
	st := s.Status()
	if st.FramesDropped[1] != 11 {
		t.Fatalf("FramesDropped[1] = %d, want 11", st.FramesDropped[1])
	}
	if st.FramesDroppedQueue[1] != 2 || st.FramesDroppedAwaitKey[1] != 3 ||
		st.FramesDroppedAdmission[1] != 1 || st.FramesDroppedBadHeader[1] != 1 ||
		st.FramesDroppedNet[1] != 4 {
		t.Fatalf("cause mismatch: %+v", st)
	}
	sum := st.FramesDroppedQueue[1] + st.FramesDroppedAwaitKey[1] +
		st.FramesDroppedAdmission[1] + st.FramesDroppedBadHeader[1] + st.FramesDroppedNet[1]
	if sum != st.FramesDropped[1] {
		t.Fatalf("cause sum %d != total %d", sum, st.FramesDropped[1])
	}
	if st.FramesDropped[0] != 0 {
		t.Fatalf("FramesDropped[0] = %d, want 0", st.FramesDropped[0])
	}
}
