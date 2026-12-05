package controller

import (
	"encoding/binary"
	"math"
)

// Backward-compatible 48-byte feedback datagram extension using the 12 reserved
// trailer bytes (offsets 36..47) of OPENCLOUDXR-v1 feedback.go / feedback.mjs.
//
// Bytes 0..35: identical to OPENCLOUDXR-v1 (version == 1).
// Bytes 36..47 (12 bytes LE):
//   36..37: i16 gazeXNormX10000  (-10000..+10000 -> u = 0.5 + val/20000 in [0,1])
//   38..39: i16 gazeYNormX10000  (-10000..+10000 -> v = 0.5 + val/20000 in [0,1])
//   40..41: u16 gazeConfidenceX10000 (0..10000 -> [0.0, 1.0]; 0 = no eye tracker)
//   42..43: u16 foveationKX1000      (0..1500  -> k in [0.0, 1.5])
//   44:     u8  foveationTier        (0=OFF, 1=ADAPTIVE_FIXED, 2=EYE_TRACKED)
//   45:     u8  gazeFlags            (bit0=eyeTrackerPresent, bit1=gazeValid, bit2=saccade)
//   46..47: u16 reserved             (must be 0 on encode)
//
// Zero-filled trailer bytes (legacy v1 senders) decode cleanly as:
//   center=(0.5, 0.5), confidence=0, k=0, tier=0, flags=0.

const (
	FovTierOff           uint8 = 0
	FovTierAdaptiveFixed uint8 = 1
	FovTierEyeTracked    uint8 = 2

	GazeFlagTrackerPresent uint8 = 1 << 0
	GazeFlagValid          uint8 = 1 << 1
	GazeFlagSaccade        uint8 = 1 << 2
)

type GazeExtension struct {
	GazeU          float64 // normalized [0,1], 0.5 = center
	GazeV          float64 // normalized [0,1], 0.5 = center
	GazeConfidence float64 // [0,1]
	FoveationK     float64 // [0,1.5]
	Tier           uint8
	Flags          uint8
}

func clampF(v, lo, hi float64) float64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// EncodeGazeTrailer writes bytes 36..47 into an existing 48-byte feedback packet.
func EncodeGazeTrailer(pkt []byte, g GazeExtension) error {
	if len(pkt) != FeedbackSize {
		return ErrFeedbackSize
	}
	if pkt[35] != FeedbackVersion {
		return ErrFeedbackVersion
	}
	gx := int16(math.Round((clampF(g.GazeU, 0, 1) - 0.5) * 20000.0))
	gy := int16(math.Round((clampF(g.GazeV, 0, 1) - 0.5) * 20000.0))
	conf := uint16(math.Round(clampF(g.GazeConfidence, 0, 1) * 10000.0))
	kx := uint16(math.Round(clampF(g.FoveationK, 0, 1.5) * 1000.0))
	binary.LittleEndian.PutUint16(pkt[36:38], uint16(gx))
	binary.LittleEndian.PutUint16(pkt[38:40], uint16(gy))
	binary.LittleEndian.PutUint16(pkt[40:42], conf)
	binary.LittleEndian.PutUint16(pkt[42:44], kx)
	pkt[44] = g.Tier
	pkt[45] = g.Flags
	binary.LittleEndian.PutUint16(pkt[46:48], 0)
	return nil
}

// DecodeGazeTrailer reads bytes 36..47 from a 48-byte feedback packet.
func DecodeGazeTrailer(pkt []byte) (GazeExtension, error) {
	if len(pkt) != FeedbackSize {
		return GazeExtension{}, ErrFeedbackSize
	}
	if pkt[35] != FeedbackVersion {
		return GazeExtension{}, ErrFeedbackVersion
	}
	gx := int16(binary.LittleEndian.Uint16(pkt[36:38]))
	gy := int16(binary.LittleEndian.Uint16(pkt[38:40]))
	conf := binary.LittleEndian.Uint16(pkt[40:42])
	kx := binary.LittleEndian.Uint16(pkt[42:44])
	return GazeExtension{
		GazeU:          clampF(0.5+float64(gx)/20000.0, 0, 1),
		GazeV:          clampF(0.5+float64(gy)/20000.0, 0, 1),
		GazeConfidence: clampF(float64(conf)/10000.0, 0, 1),
		FoveationK:     clampF(float64(kx)/1000.0, 0, 1.5),
		Tier:           pkt[44],
		Flags:          pkt[45],
	}, nil
}
