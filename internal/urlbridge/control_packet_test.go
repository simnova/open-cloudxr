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
