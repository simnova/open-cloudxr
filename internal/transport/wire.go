package transport

import (
	"encoding/binary"
	"errors"
	"math"
)

// Wire packet sizes matching internal/viewer/web/q72-wire.mjs.
const (
	PoseLen     = 280
	InputLen    = 252
	CombinedLen = 4 + PoseLen + InputLen // 536-byte atomic Q72X (pose + hands/controllers)
	RTTLen      = 16
	HapticLen   = 20
	LTRLen      = 16
	FrameHdrLen = 176
	HVCCCap     = 16384
	AUCap       = 2097152
)

var (
	magicPose     = [4]byte{'Q', '7', '2', 'P'}
	magicInput    = [4]byte{'Q', '7', '2', 'I'}
	magicCombined = [4]byte{'Q', '7', '2', 'X'}
	magicRTT      = [4]byte{'Q', '7', '2', 'T'}
	magicHaptic   = [4]byte{'Q', '7', '2', 'H'}
	magicLTR      = [4]byte{'Q', '7', '2', 'L'}
	magicFrame    = [4]byte{'Q', '7', '2', 'F'}
	fourccHVC1    = [4]byte{'h', 'v', 'c', '1'}
)

// PoseFlagIDRRequest is set by the viewer when it needs an immediate keyframe.
const PoseFlagIDRRequest uint32 = 1

// PoseDatagram is a 280-byte headset-to-host 90 Hz stereo pose update.
type PoseDatagram struct {
	Seq      uint32
	SampleMs float64
	Flags    uint32
	Mats     [64]float32 // L camToWorld, L proj, R camToWorld, R proj (4× 4×4 column-major)
}

// DecodePose parses a 280-byte Q72P datagram.
func DecodePose(b []byte) (PoseDatagram, error) {
	if len(b) != PoseLen {
		return PoseDatagram{}, errors.New("wire: invalid pose length")
	}
	if [4]byte(b[0:4]) != magicPose {
		return PoseDatagram{}, errors.New("wire: invalid pose magic")
	}
	if binary.LittleEndian.Uint32(b[20:24]) != 0 {
		return PoseDatagram{}, errors.New("wire: pose reserved nonzero")
	}
	p := PoseDatagram{
		Seq:      binary.LittleEndian.Uint32(b[4:8]),
		SampleMs: math.Float64frombits(binary.LittleEndian.Uint64(b[8:16])),
		Flags:    binary.LittleEndian.Uint32(b[16:20]),
	}
	for i := 0; i < 64; i++ {
		off := 24 + i*4
		p.Mats[i] = math.Float32frombits(binary.LittleEndian.Uint32(b[off : off+4]))
	}
	return p, nil
}

// HandInput is one controller or articulated hand decoded from a Q72I datagram.
type HandInput struct {
	Mode    uint8
	Stick   [2]float32 // thumbstick X, Y in [-1, 1] unpacked from base+1..+2
	Buttons uint8      // Touch v3 button bitmask unpacked from base+3
	Grip    [3]float32
	Aim     [3]float32
	Trigger float32
	Squeeze float32
	Tips    [5][4]float32
}

// InputDatagram is a 252-byte headset-to-host 90 Hz IWSDK hand/controller +
// teleport target update (Q72I).
type InputDatagram struct {
	Seq        uint32
	TeleX      float32
	TeleZ      float32
	TeleActive bool
	Hands      [2]HandInput
}

// inputFiniteF32 reports whether v is finite (neither NaN nor ±Inf): an
// all-ones exponent encodes both. Named distinctly from other finite checks
// in this package to avoid a duplicate definition.
func inputFiniteF32(v float32) bool {
	return math.Float32bits(v)&0x7f800000 != 0x7f800000
}

// DecodeInput parses a 252-byte Q72I input datagram with zero heap allocations.
//
// Non-finite floats are sanitized rather than reported as an error, so that
// DecodeCombined can still deliver a valid pose and the other hand: a hand
// with any non-finite float is reset to its zero value, and a non-finite
// teleport target clears TeleX/TeleZ and TeleActive. A single bad packet
// must not poison downstream consumers (e.g. spatial audio) indefinitely.
func DecodeInput(b []byte) (InputDatagram, error) {
	if len(b) != InputLen {
		return InputDatagram{}, errors.New("wire: invalid input length")
	}
	if [4]byte(b[0:4]) != magicInput {
		return InputDatagram{}, errors.New("wire: invalid input magic")
	}
	readF32 := func(off int) float32 {
		return math.Float32frombits(binary.LittleEndian.Uint32(b[off : off+4]))
	}
	out := InputDatagram{
		Seq:        binary.LittleEndian.Uint32(b[4:8]),
		TeleX:      readF32(8),
		TeleZ:      readF32(12),
		TeleActive: binary.LittleEndian.Uint32(b[16:20])&1 != 0,
	}
	if !inputFiniteF32(out.TeleX) || !inputFiniteF32(out.TeleZ) {
		out.TeleX, out.TeleZ, out.TeleActive = 0, 0, false
	}
	for i := 0; i < 2; i++ {
		base := 20 + i*116
		h := &out.Hands[i]
		h.Mode = b[base]
		h.Stick = [2]float32{
			float32(int8(b[base+1])) / 127.0,
			float32(int8(b[base+2])) / 127.0,
		}
		h.Buttons = b[base+3]
		h.Grip = [3]float32{readF32(base + 4), readF32(base + 8), readF32(base + 12)}
		h.Aim = [3]float32{readF32(base + 16), readF32(base + 20), readF32(base + 24)}
		h.Trigger = readF32(base + 28)
		h.Squeeze = readF32(base + 32)
		for f := 0; f < 5; f++ {
			foff := base + 36 + f*16
			h.Tips[f] = [4]float32{readF32(foff), readF32(foff + 4), readF32(foff + 8), readF32(foff + 12)}
		}
		handFinite := inputFiniteF32(h.Trigger) && inputFiniteF32(h.Squeeze)
		for _, v := range h.Grip {
			handFinite = handFinite && inputFiniteF32(v)
		}
		for _, v := range h.Aim {
			handFinite = handFinite && inputFiniteF32(v)
		}
		for f := 0; f < 5; f++ {
			for _, v := range h.Tips[f] {
				handFinite = handFinite && inputFiniteF32(v)
			}
		}
		if !handFinite {
			*h = HandInput{}
		}
	}
	return out, nil
}

// DecodeCombined parses a 536-byte atomic Q72X datagram carrying both a 280-byte
// Q72P stereo pose and a 252-byte Q72I IWSDK hand/controller update in a single
// UDP datagram with zero heap allocations.
func DecodeCombined(b []byte) (PoseDatagram, InputDatagram, error) {
	if len(b) != CombinedLen {
		return PoseDatagram{}, InputDatagram{}, errors.New("wire: invalid combined length")
	}
	if [4]byte(b[0:4]) != magicCombined {
		return PoseDatagram{}, InputDatagram{}, errors.New("wire: invalid combined magic")
	}
	pose, err := DecodePose(b[4 : 4+PoseLen])
	if err != nil {
		return PoseDatagram{}, InputDatagram{}, err
	}
	in, err := DecodeInput(b[4+PoseLen : CombinedLen])
	if err != nil {
		return PoseDatagram{}, InputDatagram{}, err
	}
	return pose, in, nil
}

// IsRTTPing reports whether b is a valid 16-byte Q72T RTT echo probe.
func IsRTTPing(b []byte) bool {
	return len(b) == RTTLen && [4]byte(b[0:4]) == magicRTT
}

// HapticDatagram is a 20-byte host-to-headset Q72H controller rumble pulse.
type HapticDatagram struct {
	Hand       uint8  // 0=left, 1=right
	Intensity  uint8  // 0..255
	Flags      uint8  // bit0=strong, bit1=weak
	DurationMs uint32 // 0..4000
	Seq        uint32
}

// IsHapticDownlink reports whether b is a valid 20-byte Q72H haptic datagram.
func IsHapticDownlink(b []byte) bool {
	return len(b) == HapticLen && [4]byte(b[0:4]) == magicHaptic
}

// EncodeQ72H serializes a Q72H haptic pulse into a 20-byte little-endian buffer.
func EncodeQ72H(h HapticDatagram) ([HapticLen]byte, error) {
	var out [HapticLen]byte
	if h.Hand > 1 {
		return out, errors.New("wire: haptic hand must be 0 or 1")
	}
	dur := h.DurationMs
	if dur > 4000 {
		dur = 4000
	}
	copy(out[0:4], magicHaptic[:])
	out[4] = 1 // ver
	out[5] = h.Hand
	out[6] = h.Intensity
	out[7] = h.Flags
	binary.LittleEndian.PutUint32(out[8:12], dur)
	binary.LittleEndian.PutUint32(out[12:16], h.Seq)
	return out, nil
}

// DecodeQ72H parses a 20-byte Q72H haptic pulse datagram with zero allocations.
func DecodeQ72H(b []byte) (HapticDatagram, error) {
	if !IsHapticDownlink(b) {
		return HapticDatagram{}, errors.New("wire: invalid Q72H datagram")
	}
	if b[4] != 1 || b[5] > 1 {
		return HapticDatagram{}, errors.New("wire: invalid Q72H version or hand")
	}
	return HapticDatagram{
		Hand:       b[5],
		Intensity:  b[6],
		Flags:      b[7],
		DurationMs: binary.LittleEndian.Uint32(b[8:12]),
		Seq:        binary.LittleEndian.Uint32(b[12:16]),
	}, nil
}

// LTRDatagram is a 16-byte viewer-to-host Q72L LTR ACK datagram.
// Eye: 0=left, 1=right. Flags bit 0 (LTRFlagAck) acknowledges token.
// Token is the VideoToolbox LTR acknowledgement token echoed back.
type LTRDatagram struct {
	Eye   uint8
	Flags uint8
	Token uint64
}

// LTRFlagAck marks a Q72L datagram as an LTR token acknowledgement.
const LTRFlagAck uint8 = 1

// IsLTRDatagram reports whether b is a valid-sized Q72L LTR datagram.
func IsLTRDatagram(b []byte) bool {
	return len(b) == LTRLen && [4]byte(b[0:4]) == magicLTR
}

// EncodeQ72L serializes a Q72L LTR ACK into a 16-byte little-endian buffer.
// Layout: [0:4]='Q72L', [4]=Eye (0/1), [5]=Flags, [6:8]=0, [8:16]=uint64 Token (LE).
func EncodeQ72L(l LTRDatagram) ([LTRLen]byte, error) {
	var out [LTRLen]byte
	if l.Eye > 1 {
		return out, errors.New("wire: LTR eye must be 0 or 1")
	}
	copy(out[0:4], magicLTR[:])
	out[4] = l.Eye
	out[5] = l.Flags
	// out[6:8] reserved = 0
	binary.LittleEndian.PutUint64(out[8:16], l.Token)
	return out, nil
}

// DecodeQ72L parses a 16-byte Q72L LTR ACK datagram with zero allocations.
func DecodeQ72L(b []byte) (LTRDatagram, error) {
	if !IsLTRDatagram(b) {
		return LTRDatagram{}, errors.New("wire: invalid Q72L datagram")
	}
	if b[4] > 1 {
		return LTRDatagram{}, errors.New("wire: invalid Q72L eye")
	}
	// reserved bytes [6:8] must be zero for forward-compat strictness
	if b[6] != 0 || b[7] != 0 {
		return LTRDatagram{}, errors.New("wire: Q72L reserved nonzero")
	}
	return LTRDatagram{
		Eye:   b[4],
		Flags: b[5],
		Token: binary.LittleEndian.Uint64(b[8:16]),
	}, nil
}

// FrameHeader is the 176-byte Q72F header prepended to each unidirectional
// HEVC eye stream before optional hvcC bytes and the AVCC access unit.
type FrameHeader struct {
	PoseSeq      uint32
	PrevEncoded  uint32
	Eye          uint8
	IsKey        bool
	TopDown      bool
	IsLTRRefresh bool
	HasLTRToken  bool
	LTRToken     uint32
	SampleMs     float64
	Width        uint16
	Height       uint16
	HVCCLen      uint32
	AULen        uint32
	Epoch        uint32
	CamToWorld   [16]float32
	Proj         [16]float32
}

// IdentityMat4 returns a 4x4 column-major identity matrix.
func IdentityMat4() [16]float32 {
	return [16]float32{
		1, 0, 0, 0,
		0, 1, 0, 0,
		0, 0, 1, 0,
		0, 0, 0, 1,
	}
}

// Encode serializes FrameHeader into a 176-byte little-endian Q72F header.
func (h FrameHeader) Encode() ([FrameHdrLen]byte, error) {
	var out [FrameHdrLen]byte
	if h.PoseSeq == 0 {
		return out, errors.New("wire: poseSeq must be >= 1")
	}
	if h.Eye > 1 {
		return out, errors.New("wire: eye must be 0 or 1")
	}
	if h.Epoch == 0 {
		return out, errors.New("wire: epoch must be >= 1")
	}
	if h.HVCCLen > HVCCCap || h.AULen == 0 || h.AULen > AUCap {
		return out, errors.New("wire: payload lengths out of bounds")
	}
	if h.IsKey && h.HVCCLen == 0 {
		return out, errors.New("wire: keyframe requires hvcC")
	}
	if !h.IsKey && h.HVCCLen != 0 {
		return out, errors.New("wire: delta frame must omit hvcC")
	}

	copy(out[0:4], magicFrame[:])
	binary.LittleEndian.PutUint32(out[4:8], h.PoseSeq)
	binary.LittleEndian.PutUint32(out[8:12], h.PrevEncoded)
	out[12] = h.Eye
	var flags byte
	if h.IsKey {
		flags |= 1
	}
	if h.TopDown {
		flags |= 2
	}
	if h.IsLTRRefresh {
		flags |= 4
	}
	if h.HasLTRToken {
		flags |= 8
	}
	out[13] = flags
	binary.LittleEndian.PutUint64(out[16:24], math.Float64bits(h.SampleMs))
	binary.LittleEndian.PutUint16(out[24:26], h.Width)
	binary.LittleEndian.PutUint16(out[26:28], h.Height)
	binary.LittleEndian.PutUint32(out[28:32], h.HVCCLen)
	binary.LittleEndian.PutUint32(out[32:36], h.AULen)
	binary.LittleEndian.PutUint32(out[36:40], h.Epoch)
	copy(out[40:44], fourccHVC1[:])
	if h.HasLTRToken {
		binary.LittleEndian.PutUint32(out[44:48], h.LTRToken)
	}
	for i := 0; i < 16; i++ {
		binary.LittleEndian.PutUint32(out[48+i*4:52+i*4], math.Float32bits(h.CamToWorld[i]))
		binary.LittleEndian.PutUint32(out[112+i*4:116+i*4], math.Float32bits(h.Proj[i]))
	}
	return out, nil
}
