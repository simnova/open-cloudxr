// Package cloudxrmac implements the OPENCLOUDXR-v1 self-optimizing control
// plane (Grok R1 spec GROK-R1-ARCH.md, Sections 1-3): a 48-byte little-endian
// Quest->Mac 90 Hz feedback datagram plus the closed-loop controller
// (BOOT_PROBE -> WARMUP -> TRACK <-> STILL, RECOVERY, THERMAL, LINK_DOWN).
//
// Zero external dependencies; stdlib only.
package controller

import (
	"encoding/binary"
	"errors"
)

// Feedback wire layout: 48 bytes, little-endian, version 1 (Grok R1 Section 3).
// Spec fields occupy bytes 0..35 at the exact spec offsets; bytes 36..47 are
// RESERVED trailing zeros so the datagram matches the sealed 48-byte budget.
// 90 Hz x 48 bytes is ~35 kbit/s. The Mac keeps the newest seq; a missing
// datagram never stalls encode.
const (
	// FeedbackSize is the strict on-wire datagram size in bytes.
	FeedbackSize = 48
	// FeedbackVersion is the only accepted version value.
	FeedbackVersion = 1
)

// Loss-flag bits for Feedback.LossFlags (Section 3).
const (
	LossDecoderError uint8 = 1 << 0 // bit0 decoder error
	LossGap50        uint8 = 1 << 1 // bit1 gap > 50 ms
	LossIncompleteAU uint8 = 1 << 2 // bit2 incomplete access unit
	LossBorderClamp  uint8 = 1 << 3 // bit3 border clamp (ATW coverage miss)
)

// Errors for strict datagram validation.
var (
	ErrFeedbackSize    = errors.New("cloudxrmac: feedback datagram must be exactly 48 bytes")
	ErrFeedbackVersion = errors.New("cloudxrmac: feedback version != 1")
)

// Feedback is the decoded Quest->Mac 90 Hz telemetry vector.
// Fixed-point scales: *_x10 fields divide by 10 for physical units.
type Feedback struct {
	Seq                   uint32 // u32 seq
	CaptureEpochPresented uint32 // u32 captureEpochPresented
	RttMsX10              uint16 // u16 rttMs_x10
	AgeAtDrawMsX10        uint16 // u16 ageAtDrawMs_x10
	DecodeLagMsX10        uint16 // u16 decodeLagMs_x10
	PoseToSubmitMsX10     uint16 // u16 poseToSubmitMs_x10
	YawRateDpsX10         int16  // i16 yawRate_dps_x10
	PitchRateDpsX10       int16  // i16 pitchRate_dps_x10
	AUBytesL              uint32 // u32 auBytesL
	AUBytesR              uint32 // u32 auBytesR
	LtrAckToken           uint32 // u32 ltrAckToken (0 if none)
	LossFlags             uint8  // u8 lossFlags
	EyesPresented         uint8  // u8 eyesPresented (0, 1, or 2)
	StillArtifactVote     uint8  // u8 stillArtifactVote (0 ok, 1 static-ROI energy high while auBytes low)
	Version               uint8  // u8 version (1)
}

// Physical-unit accessors.
func (f *Feedback) RttMs() float64          { return float64(f.RttMsX10) / 10 }
func (f *Feedback) AgeAtDrawMs() float64    { return float64(f.AgeAtDrawMsX10) / 10 }
func (f *Feedback) DecodeLagMs() float64    { return float64(f.DecodeLagMsX10) / 10 }
func (f *Feedback) PoseToSubmitMs() float64 { return float64(f.PoseToSubmitMsX10) / 10 }
func (f *Feedback) YawRateDps() float64     { return float64(f.YawRateDpsX10) / 10 }
func (f *Feedback) PitchRateDps() float64   { return float64(f.PitchRateDpsX10) / 10 }

// MarshalFeedback encodes fb into out (must hold >= 48 bytes) with zero heap
// allocation. It writes the 12 reserved trailing bytes as zero. Strict: fb
// Version must equal 1.
func MarshalFeedback(fb *Feedback, out []byte) error {
	if len(out) < FeedbackSize {
		return ErrFeedbackSize
	}
	if fb.Version != FeedbackVersion {
		return ErrFeedbackVersion
	}
	binary.LittleEndian.PutUint32(out[0:4], fb.Seq)
	binary.LittleEndian.PutUint32(out[4:8], fb.CaptureEpochPresented)
	binary.LittleEndian.PutUint16(out[8:10], fb.RttMsX10)
	binary.LittleEndian.PutUint16(out[10:12], fb.AgeAtDrawMsX10)
	binary.LittleEndian.PutUint16(out[12:14], fb.DecodeLagMsX10)
	binary.LittleEndian.PutUint16(out[14:16], fb.PoseToSubmitMsX10)
	binary.LittleEndian.PutUint16(out[16:18], uint16(fb.YawRateDpsX10))
	binary.LittleEndian.PutUint16(out[18:20], uint16(fb.PitchRateDpsX10))
	binary.LittleEndian.PutUint32(out[20:24], fb.AUBytesL)
	binary.LittleEndian.PutUint32(out[24:28], fb.AUBytesR)
	binary.LittleEndian.PutUint32(out[28:32], fb.LtrAckToken)
	out[32] = fb.LossFlags
	out[33] = fb.EyesPresented
	out[34] = fb.StillArtifactVote
	out[35] = fb.Version
	for i := 36; i < FeedbackSize; i++ {
		out[i] = 0
	}
	return nil
}

// UnmarshalFeedback decodes exactly 48 bytes into out with zero heap
// allocation (pure LittleEndian loads and struct stores). Strict: len(b) must
// equal 48 and version must equal 1. Reserved trailing bytes are ignored for
// forward compatibility.
func UnmarshalFeedback(b []byte, out *Feedback) error {
	if len(b) != FeedbackSize {
		return ErrFeedbackSize
	}
	if b[35] != FeedbackVersion {
		return ErrFeedbackVersion
	}
	out.Seq = binary.LittleEndian.Uint32(b[0:4])
	out.CaptureEpochPresented = binary.LittleEndian.Uint32(b[4:8])
	out.RttMsX10 = binary.LittleEndian.Uint16(b[8:10])
	out.AgeAtDrawMsX10 = binary.LittleEndian.Uint16(b[10:12])
	out.DecodeLagMsX10 = binary.LittleEndian.Uint16(b[12:14])
	out.PoseToSubmitMsX10 = binary.LittleEndian.Uint16(b[14:16])
	out.YawRateDpsX10 = int16(binary.LittleEndian.Uint16(b[16:18]))
	out.PitchRateDpsX10 = int16(binary.LittleEndian.Uint16(b[18:20]))
	out.AUBytesL = binary.LittleEndian.Uint32(b[20:24])
	out.AUBytesR = binary.LittleEndian.Uint32(b[24:28])
	out.LtrAckToken = binary.LittleEndian.Uint32(b[28:32])
	out.LossFlags = b[32]
	out.EyesPresented = b[33]
	out.StillArtifactVote = b[34]
	out.Version = b[35]
	return nil
}

// MarshalFeedbackAlloc is the allocating convenience wrapper (encode path may
// allocate; the 90 Hz decode path must use UnmarshalFeedback).
func MarshalFeedbackAlloc(fb Feedback) ([FeedbackSize]byte, error) {
	var out [FeedbackSize]byte
	if err := MarshalFeedback(&fb, out[:]); err != nil {
		return out, err
	}
	return out, nil
}

// UnmarshalFeedbackAlloc is the allocating convenience wrapper.
func UnmarshalFeedbackAlloc(b []byte) (Feedback, error) {
	var out Feedback
	if err := UnmarshalFeedback(b, &out); err != nil {
		return Feedback{}, err
	}
	return out, nil
}
