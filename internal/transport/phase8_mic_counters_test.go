package transport

import "testing"

// TestPhase8MutedDoesNotAdvanceVoicedOrBytesCounters pins the uplink counters
// across unmuted -> muted -> unmuted: every packet is counted as received, but
// muted packets never advance the voiced or bytes-written counters.
func TestPhase8MutedDoesNotAdvanceVoicedOrBytesCounters(t *testing.T) {
	srv, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srv.mu.Lock()
	srv.sessGen = 5
	srv.mu.Unlock()

	const payloadLen = 480
	var seq uint32
	for _, step := range []struct {
		name                       string
		muted                      bool
		wantPackets, wantDelivered uint64
	}{
		{"unmuted", false, 2, 2},
		{"muted", true, 4, 2},
		{"unmuted again", false, 6, 4},
	} {
		srv.SetMicMuted(step.muted)
		for i := 0; i < 2; i++ {
			seq++
			var buf [1200]byte
			n, err := EncodeQ72M(&buf, AudioHeader{
				Seq:          seq,
				Codec:        AudioCodecMuLaw,
				Flags:        AudioFlagVAD,
				SamplesPerCh: 480,
			}, make([]byte, payloadLen))
			if err != nil {
				t.Fatalf("EncodeQ72M: %v", err)
			}
			srv.onDatagram(nil, 5, buf[:n])
		}
		if got := srv.audioMicPackets.Load(); got != step.wantPackets {
			t.Fatalf("%s: audioMicPackets = %d, want %d", step.name, got, step.wantPackets)
		}
		if got := srv.audioMicVoicedPackets.Load(); got != step.wantDelivered {
			t.Fatalf("%s: audioMicVoicedPackets = %d, want %d", step.name, got, step.wantDelivered)
		}
		if got, want := srv.audioMicBytesWritten.Load(), step.wantDelivered*payloadLen; got != want {
			t.Fatalf("%s: audioMicBytesWritten = %d, want %d", step.name, got, want)
		}
	}
}
