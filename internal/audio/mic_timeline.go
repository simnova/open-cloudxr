package audio

import (
	"errors"
	"sync"
)

const (
	// micTimelineMaxFillSamples caps a single silence fill at one hour of
	// 48 kHz audio. Larger forward jumps re-anchor instead of writing an
	// unbounded burst of zeros into the recording.
	micTimelineMaxFillSamples = 48_000 * 3600
	// micTimelineBackwardSamples is the backward jump (one second of
	// 48 kHz audio) that is treated as a new timeline rather than a late
	// or reordered packet.
	micTimelineBackwardSamples = 48_000
	// micTimelineLateStreakLimit is the number of consecutive late packets
	// after which the timeline re-anchors on the current packet. The
	// packet that reaches the limit is written, so at most four late
	// packets are dropped while distinguishing reordering from a restart.
	micTimelineLateStreakLimit = 5
	// micTimelineFillBlockSamples bounds each silence-fill write.
	micTimelineFillBlockSamples = 4_800
)

// micTimelineWriter is the subset of MicSink the timeline needs.
type micTimelineWriter interface {
	WritePCM16(samples []int16) (int, error)
}

// MicTimeline sits in front of a MicSink and keeps a --mic-out recording in
// real time. It consumes the Q72M sequence number and RTP timestamp (which
// counts 48 kHz samples and wraps as uint32) alongside each packet:
//
//   - a forward gap (lost packets, or a clinician-muted period whose packets
//     the caller dropped before the sink) is filled with that many zero
//     samples, in bounded blocks, before the packet is written;
//   - a duplicate or slightly late/reordered packet is dropped;
//   - a new headset page re-anchors without filling: on seq 1 (the viewer
//     restarts at seq 1, rtpTs 0), on a backward jump over 1 s, or on the
//     fifth consecutive late packet, so a restart never loses speech;
//   - a forward jump over the one-hour fill cap re-anchors without filling.
//
// Filling only happens when the output is a regular file. For a FIFO or pipe
// the timeline applies the same anchor/drop rules but writes no silence, so
// a live reader is never delayed by a burst catching up on lost time.
// Every method is safe for concurrent use.
type MicTimeline struct {
	mu         sync.Mutex
	sink       micTimelineWriter
	fill       bool
	anchored   bool
	expected   uint32 // next on-time RTP timestamp (wraps naturally)
	lastSeq    uint32
	lastRTP    uint32
	lateStreak int
	zeroBlock  []int16
}

// NewMicTimeline wraps sink. Silence filling is enabled only when sink's
// output is a regular file (see MicSink.IsRegularFile).
func NewMicTimeline(sink *MicSink) *MicTimeline {
	if sink == nil {
		return &MicTimeline{zeroBlock: make([]int16, micTimelineFillBlockSamples)}
	}
	return newMicTimeline(sink, sink.IsRegularFile())
}

func newMicTimeline(sink micTimelineWriter, fill bool) *MicTimeline {
	return &MicTimeline{
		sink:      sink,
		fill:      fill,
		zeroBlock: make([]int16, micTimelineFillBlockSamples),
	}
}

// Write records one decoded mono packet at its RTP timestamp. It returns
// the number of packet samples written: len(samples) when the packet is
// written (after any silence fill), or 0 when the packet is dropped as a
// duplicate/late packet. An empty packet is a no-op.
func (t *MicTimeline) Write(seq, rtpTs uint32, samples []int16) (int, error) {
	if len(samples) == 0 {
		return 0, nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.sink == nil {
		return 0, errors.New("audio: mic timeline has no sink")
	}

	// Exact retransmit of the most recently written packet: always a
	// duplicate, never evidence of a new timeline (it also covers a
	// duplicated first packet, which would otherwise look like a seq-1
	// restart). It does not count toward the late streak.
	if t.anchored && seq == t.lastSeq && rtpTs == t.lastRTP {
		return 0, nil
	}

	// First packet, or a new headset page restarting at seq 1: anchor on
	// this packet without filling, so its speech is never lost to a gap
	// measured against the previous page's timestamps.
	if !t.anchored || seq == 1 {
		return t.reanchorLocked(seq, rtpTs, samples)
	}

	// Signed wrap-aware distance from the next on-time timestamp. Correct
	// for gaps/jumps below ~12.4 hours (2^31 samples), far above the
	// one-hour fill cap.
	delta := int32(rtpTs - t.expected)
	switch {
	case delta == 0:
		return t.writeLocked(seq, rtpTs, samples)
	case delta > 0:
		if uint32(delta) > micTimelineMaxFillSamples {
			// Over-cap forward jump: re-anchor rather than fill.
			return t.reanchorLocked(seq, rtpTs, samples)
		}
		if t.fill {
			if err := t.writeZerosLocked(uint32(delta)); err != nil {
				return 0, err
			}
		}
		return t.writeLocked(seq, rtpTs, samples)
	default: // delta < 0: late, duplicate or reordered
		if delta < -micTimelineBackwardSamples {
			// Backward jump over 1 s: a restarted/new timeline.
			return t.reanchorLocked(seq, rtpTs, samples)
		}
		t.lateStreak++
		if t.lateStreak >= micTimelineLateStreakLimit {
			return t.reanchorLocked(seq, rtpTs, samples)
		}
		return 0, nil
	}
}

// reanchorLocked writes the packet with no fill and anchors the timeline on it.
func (t *MicTimeline) reanchorLocked(seq, rtpTs uint32, samples []int16) (int, error) {
	n, err := t.sink.WritePCM16(samples)
	if err != nil {
		return n, err
	}
	t.anchored = true
	t.expected = rtpTs + uint32(len(samples))
	t.lastSeq = seq
	t.lastRTP = rtpTs
	t.lateStreak = 0
	return n, nil
}

// writeLocked writes an on-time (or gap-filled) packet and advances the anchor.
func (t *MicTimeline) writeLocked(seq, rtpTs uint32, samples []int16) (int, error) {
	n, err := t.sink.WritePCM16(samples)
	if err != nil {
		return n, err
	}
	t.expected = rtpTs + uint32(len(samples))
	t.lastSeq = seq
	t.lastRTP = rtpTs
	t.lateStreak = 0
	return n, nil
}

func (t *MicTimeline) writeZerosLocked(count uint32) error {
	for count > 0 {
		block := count
		if block > uint32(len(t.zeroBlock)) {
			block = uint32(len(t.zeroBlock))
		}
		if _, err := t.sink.WritePCM16(t.zeroBlock[:block]); err != nil {
			return err
		}
		count -= block
	}
	return nil
}
