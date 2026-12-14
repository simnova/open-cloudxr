package transport

import (
	"encoding/binary"
	"errors"
	"math"
	"sync"
)

// Q72A (Mac -> Quest speaker downlink) and Q72M (Quest -> Mac microphone uplink)
// audio datagram constants. Total datagram size is capped at 1172 bytes so audio
// never fragments over QUIC/WebTransport UDP.
const (
	AudioHdrLen      = 16
	AudioMaxDatagram = 1172
	AudioMaxPayload  = AudioMaxDatagram - AudioHdrLen
	AudioSampleRate  = 48000

	AudioCodecPCM16 uint8 = 0 // 16-bit signed LE PCM (mono <= 10ms, stereo <= 5ms)
	AudioCodecMuLaw uint8 = 1 // G.711 u-law 8-bit/sample (stereo 10ms = 960B, mono 20ms = 960B)
	AudioCodecADPCM uint8 = 2 // IMA-ADPCM 4-bit/sample
	AudioCodecOpus  uint8 = 3 // Opus packet passthrough (10/20ms from WebCodecs)

	AudioFlagStereo   uint8 = 1 << 0
	AudioFlagPLCOK    uint8 = 1 << 1
	AudioFlagVAD      uint8 = 1 << 1 // same bit position on Q72M uplink
	AudioFlagChimeMix uint8 = 1 << 2
	audioReservedMask uint8 = ^uint8(AudioFlagStereo | AudioFlagPLCOK | AudioFlagChimeMix)
)

var (
	magicAudioDown = [4]byte{'Q', '7', '2', 'A'}
	magicAudioMic  = [4]byte{'Q', '7', '2', 'M'}

	muLawOnce sync.Once
	ulaw2lin  [256]int16
	lin2ulaw  [8192]byte // 14-bit signed value >> 1 mapped via biased magnitude
)

// PCM16RMS returns the normalized root-mean-square level (0..1) of mono PCM16
// samples. It is one allocation-free pass used by the host Q72M level meter;
// it never runs on the 90 Hz stereo video path.
func PCM16RMS(samples []int16) float32 {
	if len(samples) == 0 {
		return 0
	}
	var sum float64
	for _, s := range samples {
		f := float64(s) / 32768
		sum += f * f
	}
	return float32(math.Sqrt(sum / float64(len(samples))))
}

// AudioHeader is the 16-byte little-endian header shared by Q72A and Q72M.
type AudioHeader struct {
	Seq          uint32
	RTPTs        uint32
	Codec        uint8
	Flags        uint8
	SamplesPerCh uint16
}

// IsAudioDownlink reports whether b starts with the Q72A magic and valid length.
func IsAudioDownlink(b []byte) bool {
	return len(b) >= AudioHdrLen && len(b) <= AudioMaxDatagram && [4]byte(b[0:4]) == magicAudioDown
}

// IsAudioUplink reports whether b starts with the Q72M magic and valid length.
func IsAudioUplink(b []byte) bool {
	return len(b) >= AudioHdrLen && len(b) <= AudioMaxDatagram && [4]byte(b[0:4]) == magicAudioMic
}

func validAudioSamples(sp uint16) bool {
	return sp == 240 || sp == 480 || sp == 960
}

func validateAudioPayload(codec, flags uint8, sp uint16, payloadLen int) error {
	if !validAudioSamples(sp) {
		return errors.New("wire: invalid audio samplesPerCh")
	}
	if flags&audioReservedMask != 0 {
		return errors.New("wire: audio reserved flag bits nonzero")
	}
	if payloadLen == 0 || payloadLen > AudioMaxPayload {
		return errors.New("wire: audio payload length out of bounds")
	}
	channels := 1
	if flags&AudioFlagStereo != 0 {
		channels = 2
	}
	switch codec {
	case AudioCodecPCM16:
		if payloadLen != int(sp)*channels*2 {
			return errors.New("wire: pcm16 payload length mismatch")
		}
	case AudioCodecMuLaw:
		if payloadLen != int(sp)*channels {
			return errors.New("wire: mulaw payload length mismatch")
		}
	case AudioCodecADPCM:
		if payloadLen < channels*4 {
			return errors.New("wire: adpcm payload too short")
		}
	case AudioCodecOpus:
		// Variable-bitrate Opus packet bounded by AudioMaxPayload.
	default:
		return errors.New("wire: unknown audio codec")
	}
	return nil
}

// EncodeQ72A serializes a Mac->Quest speaker audio datagram into a caller-owned
// stack buffer with zero heap allocations.
func EncodeQ72A(dst *[1200]byte, hdr AudioHeader, payload []byte) (int, error) {
	if hdr.Seq == 0 {
		return 0, errors.New("wire: audio seq must be >= 1")
	}
	if err := validateAudioPayload(hdr.Codec, hdr.Flags, hdr.SamplesPerCh, len(payload)); err != nil {
		return 0, err
	}
	copy(dst[0:4], magicAudioDown[:])
	binary.LittleEndian.PutUint32(dst[4:8], hdr.Seq)
	binary.LittleEndian.PutUint32(dst[8:12], hdr.RTPTs)
	dst[12] = hdr.Codec
	dst[13] = hdr.Flags
	binary.LittleEndian.PutUint16(dst[14:16], hdr.SamplesPerCh)
	copy(dst[16:16+len(payload)], payload)
	return AudioHdrLen + len(payload), nil
}

// DecodeQ72A validates and parses a Q72A datagram without copying its payload.
func DecodeQ72A(b []byte) (AudioHeader, []byte, error) {
	if !IsAudioDownlink(b) {
		return AudioHeader{}, nil, errors.New("wire: invalid Q72A datagram")
	}
	hdr := AudioHeader{
		Seq:          binary.LittleEndian.Uint32(b[4:8]),
		RTPTs:        binary.LittleEndian.Uint32(b[8:12]),
		Codec:        b[12],
		Flags:        b[13],
		SamplesPerCh: binary.LittleEndian.Uint16(b[14:16]),
	}
	if hdr.Seq == 0 {
		return AudioHeader{}, nil, errors.New("wire: audio seq must be >= 1")
	}
	payload := b[AudioHdrLen:]
	if err := validateAudioPayload(hdr.Codec, hdr.Flags, hdr.SamplesPerCh, len(payload)); err != nil {
		return AudioHeader{}, nil, err
	}
	return hdr, payload, nil
}

// EncodeQ72M serializes a Quest->Mac microphone audio datagram into a caller-owned
// stack buffer with zero heap allocations.
func EncodeQ72M(dst *[1200]byte, hdr AudioHeader, payload []byte) (int, error) {
	if hdr.Seq == 0 {
		return 0, errors.New("wire: mic seq must be >= 1")
	}
	if hdr.Flags&AudioFlagStereo != 0 {
		return 0, errors.New("wire: Q72M uplink must be mono")
	}
	if err := validateAudioPayload(hdr.Codec, hdr.Flags, hdr.SamplesPerCh, len(payload)); err != nil {
		return 0, err
	}
	copy(dst[0:4], magicAudioMic[:])
	binary.LittleEndian.PutUint32(dst[4:8], hdr.Seq)
	binary.LittleEndian.PutUint32(dst[8:12], hdr.RTPTs)
	dst[12] = hdr.Codec
	dst[13] = hdr.Flags
	binary.LittleEndian.PutUint16(dst[14:16], hdr.SamplesPerCh)
	copy(dst[16:16+len(payload)], payload)
	return AudioHdrLen + len(payload), nil
}

// DecodeQ72M validates and parses a Q72M microphone datagram without copying its payload.
func DecodeQ72M(b []byte) (AudioHeader, []byte, error) {
	if !IsAudioUplink(b) {
		return AudioHeader{}, nil, errors.New("wire: invalid Q72M datagram")
	}
	hdr := AudioHeader{
		Seq:          binary.LittleEndian.Uint32(b[4:8]),
		RTPTs:        binary.LittleEndian.Uint32(b[8:12]),
		Codec:        b[12],
		Flags:        b[13],
		SamplesPerCh: binary.LittleEndian.Uint16(b[14:16]),
	}
	if hdr.Seq == 0 {
		return AudioHeader{}, nil, errors.New("wire: mic seq must be >= 1")
	}
	if hdr.Flags&AudioFlagStereo != 0 {
		return AudioHeader{}, nil, errors.New("wire: Q72M uplink must be mono")
	}
	payload := b[AudioHdrLen:]
	if err := validateAudioPayload(hdr.Codec, hdr.Flags, hdr.SamplesPerCh, len(payload)); err != nil {
		return AudioHeader{}, nil, err
	}
	return hdr, payload, nil
}

func initMuLawTables() {
	muLawOnce.Do(func() {
		const bias = 0x84
		const clip = 32635
		for u := 0; u < 256; u++ {
			v := ^byte(u)
			sign := v & 0x80
			exp := (v >> 4) & 0x07
			mant := v & 0x0F
			sample := int32(((int(mant) << 3) + bias) << exp)
			sample -= bias
			if sign != 0 {
				sample = -sample
			}
			ulaw2lin[u] = int16(sample)
		}
		for i := 0; i < 8192; i++ {
			mag := i << 2
			if mag > clip {
				mag = clip
			}
			mag += bias
			exp := uint8(7)
			for mask := 0x4000; (mag&mask) == 0 && exp > 0; mask >>= 1 {
				exp--
			}
			mant := uint8((mag >> (exp + 3)) & 0x0F)
			lin2ulaw[i] = (exp << 4) | mant
		}
	})
}

// LinearToMuLaw converts one signed 16-bit PCM sample to G.711 u-law (0 allocs).
func LinearToMuLaw(s int16) byte {
	initMuLawTables()
	var sign byte
	mag := int(s)
	if mag < 0 {
		sign = 0x80
		mag = -mag
	}
	idx := mag >> 2
	if idx > 8191 {
		idx = 8191
	}
	return ^(sign | lin2ulaw[idx])
}

// MuLawToLinear converts one G.711 u-law byte to a signed 16-bit PCM sample (0 allocs).
func MuLawToLinear(u byte) int16 {
	initMuLawTables()
	return ulaw2lin[u]
}

// EncodeMuLawStereo encodes interleaved [L0, R0, L1, R1, ...] PCM16 samples into
// G.711 u-law bytes in dst with zero heap allocations.
func EncodeMuLawStereo(dst []byte, pcmInterleaved []int16) int {
	initMuLawTables()
	n := len(pcmInterleaved)
	if len(dst) < n {
		n = len(dst)
	}
	for i := 0; i < n; i++ {
		var sign byte
		mag := int(pcmInterleaved[i])
		if mag < 0 {
			sign = 0x80
			mag = -mag
		}
		idx := mag >> 2
		if idx > 8191 {
			idx = 8191
		}
		dst[i] = ^(sign | lin2ulaw[idx])
	}
	return n
}

// DecodeMuLawStereo decodes G.711 u-law bytes into PCM16 samples with zero allocs.
func DecodeMuLawStereo(dst []int16, src []byte) int {
	initMuLawTables()
	n := len(src)
	if len(dst) < n {
		n = len(dst)
	}
	for i := 0; i < n; i++ {
		dst[i] = ulaw2lin[src[i]]
	}
	return n
}
