package urlbridge

import (
	"encoding/binary"
	"testing"
)

func TestEncodeControlPacketAutoDRS(t *testing.T) {
	pkt := encodeControlPacket(9, 0, ctrlFlagAuto, 0, 0, AutoDRSOn)
	if pkt[0] != 0x05 || pkt[1] != 1 {
		t.Fatalf("header = %x %x", pkt[0], pkt[1])
	}
	if pkt[3] != ctrlFlagAuto {
		t.Fatalf("flags = %d, want bit2 (%d)", pkt[3], ctrlFlagAuto)
	}
	if binary.LittleEndian.Uint32(pkt[4:8]) != 9 {
		t.Fatalf("seq = %d", binary.LittleEndian.Uint32(pkt[4:8]))
	}
	if pkt[14] != AutoDRSOn {
		t.Fatalf("byte14 = %d, want on", pkt[14])
	}
	// Legacy readers that stop at 14 still see a 24-byte packet.
	if len(pkt) != 24 {
		t.Fatalf("len = %d", len(pkt))
	}

	// Manual override: scale bit + auto bit, mode = paused, scale at u16le @ 12.
	manual := encodeControlPacket(10, 0, ctrlFlagScale|ctrlFlagAuto, 0, 80, AutoDRSPaused)
	if manual[3] != ctrlFlagScale|ctrlFlagAuto {
		t.Fatalf("manual flags = %d", manual[3])
	}
	if binary.LittleEndian.Uint16(manual[12:14]) != 80 {
		t.Fatalf("scale = %d", binary.LittleEndian.Uint16(manual[12:14]))
	}
	if manual[14] != AutoDRSPaused {
		t.Fatalf("byte14 = %d, want paused", manual[14])
	}
	// Bitrate flag alone must not look like an auto command.
	if ctrlFlagBitrate&ctrlFlagAuto != 0 || ctrlFlagScale&ctrlFlagAuto != 0 {
		t.Fatal("auto flag collides with bitrate or scale")
	}
}

func TestEncodeControlPacketBitrateAutoOffMixed(t *testing.T) {
	t.Run("bitrate flag", func(t *testing.T) {
		const seq = uint32(0x01020304)
		const bpsPerEye = uint32(0x11223344)
		pkt := encodeControlPacket(seq, 0x03, ctrlFlagBitrate, bpsPerEye, 0, AutoDRSOff)

		if len(pkt) != 24 {
			t.Fatalf("len = %d, want 24", len(pkt))
		}
		if pkt[0] != 0x05 || pkt[1] != 1 {
			t.Fatalf("header = %x %x, want 05 01", pkt[0], pkt[1])
		}
		if pkt[2] != 0x03 {
			t.Fatalf("eyeMask = %#x, want 0x03", pkt[2])
		}
		if pkt[3] != ctrlFlagBitrate {
			t.Fatalf("flags = %#x, want ctrlFlagBitrate (%#x)", pkt[3], ctrlFlagBitrate)
		}
		if got := binary.LittleEndian.Uint32(pkt[4:8]); got != seq {
			t.Fatalf("seq = %#x, want %#x", got, seq)
		}
		// bpsPerEye at bytes 8-11, little-endian.
		if pkt[8] != 0x44 || pkt[9] != 0x33 || pkt[10] != 0x22 || pkt[11] != 0x11 {
			t.Fatalf("bps bytes = % x, want 44 33 22 11", pkt[8:12])
		}
		if got := binary.LittleEndian.Uint32(pkt[8:12]); got != bpsPerEye {
			t.Fatalf("bpsPerEye = %#x, want %#x", got, bpsPerEye)
		}
		if got := binary.LittleEndian.Uint16(pkt[12:14]); got != 0 {
			t.Fatalf("scale = %d, want 0", got)
		}
		if pkt[14] != 0 {
			t.Fatalf("autoMode byte14 = %d, want 0", pkt[14])
		}
	})

	t.Run("auto off", func(t *testing.T) {
		pkt := encodeControlPacket(42, 0, ctrlFlagAuto, 0, 0, AutoDRSOff)

		if len(pkt) != 24 {
			t.Fatalf("len = %d, want 24", len(pkt))
		}
		if pkt[0] != 0x05 || pkt[1] != 1 {
			t.Fatalf("header = %x %x, want 05 01", pkt[0], pkt[1])
		}
		if pkt[3] != ctrlFlagAuto {
			t.Fatalf("flags = %#x, want ctrlFlagAuto (%#x)", pkt[3], ctrlFlagAuto)
		}
		if pkt[3]&ctrlFlagAuto == 0 {
			t.Fatal("auto flag not set; byte14=0 alone is indistinguishable from a legacy packet")
		}
		if got := binary.LittleEndian.Uint32(pkt[4:8]); got != 42 {
			t.Fatalf("seq = %d, want 42", got)
		}
		if got := binary.LittleEndian.Uint32(pkt[8:12]); got != 0 {
			t.Fatalf("bpsPerEye = %d, want 0", got)
		}
		if got := binary.LittleEndian.Uint16(pkt[12:14]); got != 0 {
			t.Fatalf("scale = %d, want 0", got)
		}
		if pkt[14] != AutoDRSOff {
			t.Fatalf("byte14 = %d, want AutoDRSOff (0)", pkt[14])
		}
	})

	t.Run("mixed scale bitrate auto", func(t *testing.T) {
		const seq = uint32(0xA1B2C3D4)
		const bpsPerEye = uint32(0x0A0B0C0D)
		const scalePct = uint16(125)
		const flags uint8 = ctrlFlagScale | ctrlFlagBitrate | ctrlFlagAuto
		pkt := encodeControlPacket(seq, 0x02, flags, bpsPerEye, scalePct, AutoDRSPaused)

		if len(pkt) != 24 {
			t.Fatalf("len = %d, want 24", len(pkt))
		}
		if pkt[0] != 0x05 || pkt[1] != 1 {
			t.Fatalf("header = %x %x, want 05 01", pkt[0], pkt[1])
		}
		if pkt[2] != 0x02 {
			t.Fatalf("eyeMask = %#x, want 0x02", pkt[2])
		}
		if pkt[3] != flags {
			t.Fatalf("flags = %#x, want %#x (scale|bitrate|auto)", pkt[3], flags)
		}
		if pkt[4] != 0xD4 || pkt[5] != 0xC3 || pkt[6] != 0xB2 || pkt[7] != 0xA1 {
			t.Fatalf("seq bytes = % x, want d4 c3 b2 a1", pkt[4:8])
		}
		if got := binary.LittleEndian.Uint32(pkt[4:8]); got != seq {
			t.Fatalf("seq = %#x, want %#x", got, seq)
		}
		if pkt[8] != 0x0D || pkt[9] != 0x0C || pkt[10] != 0x0B || pkt[11] != 0x0A {
			t.Fatalf("bps bytes = % x, want 0d 0c 0b 0a", pkt[8:12])
		}
		if got := binary.LittleEndian.Uint32(pkt[8:12]); got != bpsPerEye {
			t.Fatalf("bpsPerEye = %#x, want %#x", got, bpsPerEye)
		}
		if pkt[12] != 0x7D || pkt[13] != 0x00 {
			t.Fatalf("scale bytes = % x, want 7d 00", pkt[12:14])
		}
		if got := binary.LittleEndian.Uint16(pkt[12:14]); got != scalePct {
			t.Fatalf("scale = %d, want %d", got, scalePct)
		}
		if pkt[14] != AutoDRSPaused {
			t.Fatalf("byte14 = %d, want AutoDRSPaused (%d)", pkt[14], AutoDRSPaused)
		}
		for i, b := range pkt[15:] {
			if b != 0 {
				t.Fatalf("reserved byte %d = %#x, want 0", 15+i, b)
			}
		}
	})
}

func TestOperatorBitrateState(t *testing.T) {
	b := &Bridge{}
	b.UpdateOperatorBitrate(22_000_000)
	if b.lastBitrateBps != 22_000_000 || !b.lastBitrateOperator {
		t.Fatal("operator intent lost")
	}
	pkt := encodeControlPacket(1, 0, ctrlFlagBitrate|ctrlFlagOperator, b.lastBitrateBps, 0, 0)
	if len(pkt) != 24 || pkt[3] != 9 {
		t.Fatal("operator packet")
	}
	b.UpdateBitrate(25_000_000)
	if b.lastBitrateOperator {
		t.Fatal("automatic update retained operator intent")
	}
}
