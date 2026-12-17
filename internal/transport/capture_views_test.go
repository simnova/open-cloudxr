package transport

import (
	"math"
	"testing"
)

func captureViewsFixture() [64]float32 {
	lC2W, lProj := defaultEyeMatrices(0)
	rC2W, rProj := defaultEyeMatrices(1)
	lC2W[12], lC2W[13] = 0.25, 1.70
	rC2W[12], rC2W[13] = 0.32, 1.70
	lProj[0], rProj[0] = 0.9, 0.85
	var views [64]float32
	copy(views[0:16], lC2W[:])
	copy(views[16:32], lProj[:])
	copy(views[32:48], rC2W[:])
	copy(views[48:64], rProj[:])
	return views
}

func TestSetCaptureViewsStampsPairMetaOnly(t *testing.T) {
	srv, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srv.PrepareStereoPair(7)
	srv.mu.RLock()
	before := srv.pairMeta[7%256]
	srv.mu.RUnlock()

	views := captureViewsFixture()
	if !srv.SetCaptureViews(7, views) {
		t.Fatal("SetCaptureViews(7, valid) = false, want true")
	}
	srv.mu.RLock()
	snap := srv.pairMeta[7%256]
	latest, hasPose := srv.latestPose, srv.hasPose
	vel := srv.captureLaw.SmoothedVel()
	srv.mu.RUnlock()

	if snap.c2w[0] != ([16]float32(views[0:16])) || snap.proj[0] != ([16]float32(views[16:32])) ||
		snap.c2w[1] != ([16]float32(views[32:48])) || snap.proj[1] != ([16]float32(views[48:64])) {
		t.Fatalf("pairMeta matrices not stamped from views: %+v", snap)
	}
	if snap.pairID != before.pairID || snap.sessGen != before.sessGen ||
		snap.poseSeq != before.poseSeq || snap.sampleMs != before.sampleMs {
		t.Fatalf("non-matrix pairMeta fields mutated: before %+v after %+v", before, snap)
	}
	if hasPose || latest.Seq != 0 || latest.Mats != ([64]float32{}) {
		t.Fatalf("latestPose mutated: hasPose=%v pose=%+v", hasPose, latest)
	}
	if vel != [3]float64{} {
		t.Fatalf("captureLaw velocity mutated: %v", vel)
	}
}

func TestSetCaptureViewsRejects(t *testing.T) {
	srv, err := NewServer(ServerConfig{HTTPAddr: "127.0.0.1:0", WTAddr: "127.0.0.1:0"})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srv.PrepareStereoPair(7)
	srv.mu.RLock()
	before := srv.pairMeta[7%256]
	srv.mu.RUnlock()

	unchanged := func(label string) {
		t.Helper()
		srv.mu.RLock()
		got := srv.pairMeta[7%256]
		srv.mu.RUnlock()
		if got != before {
			t.Fatalf("%s mutated pairMeta: before %+v after %+v", label, before, got)
		}
	}
	valid := captureViewsFixture()
	if srv.SetCaptureViews(0, valid) {
		t.Fatal("zero pairID accepted")
	}
	if srv.SetCaptureViews(8, valid) {
		t.Fatal("unknown pairID accepted")
	}
	unchanged("zero/unknown pairID")

	bads := map[string][64]float32{}
	v := valid
	v[20] = float32(math.NaN())
	bads["NaN"] = v
	v = valid
	v[40] = float32(math.Inf(1))
	bads["Inf"] = v
	v = valid
	v[12] = 1e6 // absurd head translation, still finite and rigid
	bads["absurd translation"] = v
	v = valid
	v[0] *= 2 // non-rigid: first rotation column no longer unit
	bads["nonrigid c2w"] = v
	v = valid
	v[16] = 0 // degenerate projection: zero focal
	bads["zero focal"] = v
	v = valid
	for i := 48; i < 64; i++ {
		v[i] = 0
	}
	bads["zeroed right proj"] = v
	for label, bad := range bads {
		if srv.SetCaptureViews(7, bad) {
			t.Fatalf("%s accepted", label)
		}
		unchanged(label)
	}

	// A sessGen rollover (takeover/kick) invalidates the prepared pair.
	srv.mu.Lock()
	srv.sessGen++
	srv.mu.Unlock()
	if srv.SetCaptureViews(7, valid) {
		t.Fatal("stale sessGen accepted")
	}
	unchanged("stale sessGen")
}
