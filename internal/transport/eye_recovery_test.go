// eye_recovery_test.go -- regression tests for the observed 1.5 s unilateral
// starvation after paired loss (left sent zero frames for 1504 ms while right
// recovered, dropping 103 more). Root cause: after a paired epoch bump, the
// lagging eye's expected pre-key P-frame discards (realLoss=false) were gated
// by the 1500 ms paired re-bump cooldown with no prompt solo retry, so the
// lagging eye starved until the next full paired bump.
//
// Solo retry is single-eye hook path only (OnEyeIDR != nil): a bounded prompt retry
// (250 ms spacing, max 3 per recovery episode) for the lagging eye that
// leaves the healthy eye, lossGen guards, and key-only admission untouched.
// Paired fallback path (OnEyeIDR == nil) must never solo: a unilateral discard
// waits for the 1500 ms paired backstop so a paired OnIDRRequest is never
// emitted without its epoch bump, drain, and sibling invalidation.
package transport

import (
	"testing"
	"time"

	"github.com/simnova/open-cloudxr/internal/encoder"
)

// TestPairedOnlyUnilateralStallNeverSolos is the paired-hook regression test:
// with OnEyeIDR == nil a lagging eye must NOT re-request promptly. The full
// paired bump fires once, the healthy eye recovers, and the still-dirty
// lagging eye waits for the 1500 ms paired backstop instead of emitting a
// paired OnIDRRequest without an epoch bump.
func TestPairedOnlyUnilateralStallNeverSolos(t *testing.T) {
	var idrCalls int
	srv, err := NewServer(ServerConfig{
		HTTPAddr:     "127.0.0.1:0",
		WTAddr:       "127.0.0.1:0",
		OnIDRRequest: func() { idrCalls++ },
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	// Paired loss on both eyes: exactly one paired bump, both eyes dirty.
	srv.markEyeNeedsIDR(0)
	if idrCalls != 1 {
		t.Fatalf("paired bump idrCalls = %d, want 1", idrCalls)
	}
	srv.mu.Lock()
	if !srv.eyeNeedsIDR[0] || !srv.eyeNeedsIDR[1] {
		t.Fatalf("paired eyeNeedsIDR = %v, want [true true]", srv.eyeNeedsIDR)
	}
	srv.mu.Unlock()

	// Right eye recovers: mimic the writePairPersistent key-admit clear path.
	srv.mu.Lock()
	srv.eyeNeedsIDR[1] = false
	srv.soloCount[1] = 0
	gen0 := srv.lossGen[0]
	gen1 := srv.lossGen[1]
	srv.mu.Unlock()

	// Park one healthy right-eye delta; a (non-)retry must not drain it.
	srv.PrepareStereoPair(7)
	srv.SendEyeFrame(encoder.EncodedFrame{Eye: 1, PairID: 7, IsKey: false, CodecEpoch: 1, AU: []byte{1}})

	// Left-eye dirty-P discards arrive ~300 ms after the paired bump. The
	// paired re-bump is cooldown-blocked (1500 ms) and the single-eye solo path
	// is disabled without OnEyeIDR, so nothing must fire.
	srv.mu.Lock()
	srv.lastIDRTime = time.Now().Add(-300 * time.Millisecond)
	srv.mu.Unlock()
	srv.markEyeNeedsIDRMode(0, false)
	if idrCalls != 1 {
		t.Fatalf("paired-only unilateral discard fired idrCalls = %d, want 1 (no solo without OnEyeIDR)", idrCalls)
	}

	srv.mu.Lock()
	// Generation guards preserved: no epoch bump happened.
	if srv.lossGen[0] != gen0 {
		t.Fatalf("unilateral discard bumped lagging lossGen %d -> %d; must stay unchanged", gen0, srv.lossGen[0])
	}
	if srv.lossGen[1] != gen1 {
		t.Fatalf("unilateral discard bumped healthy lossGen %d -> %d; sibling must be untouched", gen1, srv.lossGen[1])
	}
	if !srv.eyeNeedsIDR[0] {
		t.Fatalf("unilateral discard cleared eyeNeedsIDR[0]; lagging eye must stay dirty until its key arrives")
	}
	if srv.eyeNeedsIDR[1] {
		t.Fatalf("unilateral discard dirtied the healthy eye; paired path must stay quiet")
	}
	if n := len(srv.sendCh[1]); n != 1 {
		t.Fatalf("healthy sendCh[1] len = %d, want 1 (no paired drain)", n)
	}
	srv.mu.Unlock()
	if got := srv.SoloIDRRetries(); got != [2]uint64{0, 0} {
		t.Fatalf("SoloIDRRetries = %v, want [0 0] (paired-only never solos)", got)
	}
	if st := srv.Status(); st.SoloIDRRetries != [2]uint64{0, 0} {
		t.Fatalf("Status SoloIDRRetries = %v, want [0 0]", st.SoloIDRRetries)
	}

	// The full paired bump remains the backstop once its cooldown expires.
	srv.mu.Lock()
	srv.lastIDRTime = time.Now().Add(-1600 * time.Millisecond)
	srv.mu.Unlock()
	srv.markEyeNeedsIDRMode(0, false)
	if idrCalls != 2 {
		t.Fatalf("paired backstop did not fire after 1500 ms: idrCalls = %d, want 2", idrCalls)
	}
	srv.mu.Lock()
	defer srv.mu.Unlock()
	if !srv.eyeNeedsIDR[0] || !srv.eyeNeedsIDR[1] {
		t.Fatalf("paired backstop eyeNeedsIDR = %v, want [true true]", srv.eyeNeedsIDR)
	}
	if got := srv.SoloIDRRetries(); got != [2]uint64{0, 0} {
		t.Fatalf("backstop moved SoloIDRRetries to %v, want [0 0]", got)
	}
}

// TestPairedOnlyStormGuardPins the anti-storm bounds on the paired fallback path:
// unilateral floods and bilateral dirtiness never solo; the full paired bump
// remains the backstop and resets the episode state.
func TestPairedOnlyStormGuardNoSoloPairedBackstop(t *testing.T) {
	var idrCalls int
	srv, err := NewServer(ServerConfig{
		HTTPAddr:     "127.0.0.1:0",
		WTAddr:       "127.0.0.1:0",
		OnIDRRequest: func() { idrCalls++ },
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srv.markEyeNeedsIDR(0) // paired bump, idrCalls == 1
	srv.mu.Lock()
	srv.eyeNeedsIDR[1] = false // right recovers
	srv.soloCount[1] = 0
	// Freeze the paired clock 300 ms after the bump: paired re-bumps stay
	// blocked (1500 ms) and solos are disabled without OnEyeIDR.
	srv.lastIDRTime = time.Now().Add(-300 * time.Millisecond)
	srv.mu.Unlock()

	// Flood with lagging-eye discards: none may fire.
	for i := 0; i < 10; i++ {
		srv.mu.Lock()
		srv.lastSoloIDR[0] = time.Now().Add(-300 * time.Millisecond)
		srv.mu.Unlock()
		srv.markEyeNeedsIDRMode(0, false)
	}
	if idrCalls != 1 {
		t.Fatalf("idrCalls = %d after 10 unilateral discards, want 1 (paired-only never solos)", idrCalls)
	}
	if got := srv.SoloIDRRetries(); got != [2]uint64{0, 0} {
		t.Fatalf("SoloIDRRetries = %v, want [0 0]", got)
	}

	// Bilateral dirtiness never solos either.
	srv.mu.Lock()
	srv.eyeNeedsIDR = [2]bool{true, true}
	srv.soloCount = [2]uint8{}
	srv.lastSoloIDR[0] = time.Time{}
	srv.lastIDRTime = time.Now().Add(-300 * time.Millisecond)
	srv.mu.Unlock()
	srv.markEyeNeedsIDRMode(0, false)
	if idrCalls != 1 {
		t.Fatalf("bilateral stall fired: idrCalls = %d, want 1", idrCalls)
	}
	if got := srv.SoloIDRRetries(); got != [2]uint64{0, 0} {
		t.Fatalf("bilateral stall moved SoloIDRRetries to %v, want [0 0]", got)
	}

	// Once the 1500 ms paired cooldown expires, the full paired bump remains
	// the backstop and resets the episode state.
	srv.mu.Lock()
	srv.lastIDRTime = time.Now().Add(-1600 * time.Millisecond)
	srv.mu.Unlock()
	srv.markEyeNeedsIDRMode(0, false)
	if idrCalls != 2 {
		t.Fatalf("paired backstop did not fire after 1500 ms: idrCalls = %d, want 2", idrCalls)
	}
	srv.mu.Lock()
	if !srv.eyeNeedsIDR[0] || !srv.eyeNeedsIDR[1] {
		got := srv.eyeNeedsIDR
		srv.mu.Unlock()
		t.Fatalf("paired backstop eyeNeedsIDR = %v, want [true true]", got)
	}
	if srv.soloCount != [2]uint8{} {
		got := srv.soloCount
		srv.mu.Unlock()
		t.Fatalf("paired backstop soloCount = %v, want [0 0]", got)
	}
	if srv.lastSoloIDR != [2]time.Time{} {
		srv.mu.Unlock()
		t.Fatal("paired backstop must reset lastSoloIDR for the next episode")
	}
	srv.mu.Unlock()

	// New episode: right recovers again, lagging left still waits quietly.
	srv.mu.Lock()
	srv.eyeNeedsIDR[1] = false
	srv.soloCount[1] = 0
	srv.lastIDRTime = time.Now().Add(-300 * time.Millisecond)
	srv.mu.Unlock()
	srv.markEyeNeedsIDRMode(0, false)
	if idrCalls != 2 {
		t.Fatalf("new-episode unilateral discard fired: idrCalls = %d, want 2 (paired-only never solos)", idrCalls)
	}
	if got := srv.SoloIDRRetries(); got != [2]uint64{0, 0} {
		t.Fatalf("SoloIDRRetries = %v, want [0 0]", got)
	}
}

// TestSoloIDRSingleEyeHookLeavesSiblingAlone covers single-eye hook path (OnEyeIDR !=
// nil): the prompt retry calls the single-eye hook for the lagging eye only,
// with no paired invalidation and no lossGen movement.
func TestSoloIDRSingleEyeHookLeavesSiblingAlone(t *testing.T) {
	var eyeCalls []int
	srv, err := NewServer(ServerConfig{
		HTTPAddr: "127.0.0.1:0",
		WTAddr:   "127.0.0.1:0",
		OnEyeIDR: func(eye int) { eyeCalls = append(eyeCalls, eye) },
	})
	if err != nil {
		t.Fatalf("NewServer(OnEyeIDR): %v", err)
	}
	srv.markEyeNeedsIDR(0)
	if len(eyeCalls) != 1 || eyeCalls[0] != 0 {
		t.Fatalf("eyeCalls = %v, want [0]", eyeCalls)
	}
	srv.mu.Lock()
	gen0 := srv.lossGen[0]
	gen1 := srv.lossGen[1]
	// Block the full path (1500 ms) while leaving the solo window (250 ms) open.
	srv.lastIDRTime = time.Now().Add(-300 * time.Millisecond)
	srv.lastSoloIDR[0] = time.Time{}
	srv.mu.Unlock()
	srv.markEyeNeedsIDRMode(0, false)
	if len(eyeCalls) != 2 || eyeCalls[1] != 0 {
		t.Fatalf("solo single-eye retry eyeCalls = %v, want [0 0]", eyeCalls)
	}
	srv.mu.Lock()
	if srv.lossGen[0] != gen0 || srv.lossGen[1] != gen1 {
		srv.mu.Unlock()
		t.Fatalf("solo moved lossGen [%d %d] -> [%d %d]; must be unchanged",
			gen0, gen1, srv.lossGen[0], srv.lossGen[1])
	}
	if !srv.eyeNeedsIDR[0] || srv.eyeNeedsIDR[1] {
		srv.mu.Unlock()
		t.Fatalf("solo touched admission state: eyeNeedsIDR = %v, want [true false]", srv.eyeNeedsIDR)
	}
	srv.mu.Unlock()
	if got := srv.SoloIDRRetries(); got != [2]uint64{1, 0} {
		t.Fatalf("SoloIDRRetries = %v, want [1 0]", got)
	}

	// Storm cap applies on the single-eye hook path too: 10 rapid discards -> 3 total solos.
	// (2 already used: 1 full + 1 solo above, so only 2 more may fire.)
	for i := 0; i < 10; i++ {
		srv.mu.Lock()
		srv.lastSoloIDR[0] = time.Now().Add(-300 * time.Millisecond)
		srv.mu.Unlock()
		srv.markEyeNeedsIDRMode(0, false)
	}
	if len(eyeCalls) != 4 {
		t.Fatalf("per-eye storm: eyeCalls len = %d, want 4 (1 full + 3 bounded solos)", len(eyeCalls))
	}
	if got := srv.SoloIDRRetries(); got != [2]uint64{3, 0} {
		t.Fatalf("per-eye SoloIDRRetries = %v, want [3 0]", got)
	}
}

// TestSoloBudgetResetOnNewEpisode verifies reset/spacing semantics: a full
// single-eye request clears the solo budget and spacing clock so the next
// episode solos promptly without manual lastSoloIDR clearing, while back-to-back
// discards within 250 ms stay spaced.
func TestSoloBudgetResetOnNewEpisode(t *testing.T) {
	var eyeCalls []int
	srv, err := NewServer(ServerConfig{
		HTTPAddr: "127.0.0.1:0",
		WTAddr:   "127.0.0.1:0",
		OnEyeIDR: func(eye int) { eyeCalls = append(eyeCalls, eye) },
	})
	if err != nil {
		t.Fatalf("NewServer(OnEyeIDR): %v", err)
	}
	srv.markEyeNeedsIDR(0) // full per-eye request, eyeCalls == 1
	srv.mu.Lock()
	srv.eyeNeedsIDR[1] = false // right recovers, left lags
	srv.soloCount[1] = 0
	srv.lastIDRTime = time.Now().Add(-300 * time.Millisecond)
	srv.mu.Unlock()

	// Exhaust the episode budget: 10 rapid discards -> 3 bounded solos.
	for i := 0; i < 10; i++ {
		srv.mu.Lock()
		srv.lastSoloIDR[0] = time.Now().Add(-300 * time.Millisecond)
		srv.mu.Unlock()
		srv.markEyeNeedsIDRMode(0, false)
	}
	if len(eyeCalls) != 4 {
		t.Fatalf("exhaust: eyeCalls len = %d, want 4 (1 full + 3 solos)", len(eyeCalls))
	}
	srv.mu.Lock()
	if srv.soloCount[0] != 3 {
		got := srv.soloCount[0]
		srv.mu.Unlock()
		t.Fatalf("exhausted soloCount[0] = %d, want 3", got)
	}
	srv.mu.Unlock()

	// Further discards stay capped even with spacing satisfied.
	srv.mu.Lock()
	srv.lastSoloIDR[0] = time.Now().Add(-300 * time.Millisecond)
	srv.mu.Unlock()
	srv.markEyeNeedsIDRMode(0, false)
	if len(eyeCalls) != 4 {
		t.Fatalf("capped episode fired: eyeCalls len = %d, want 4", len(eyeCalls))
	}

	// Paired-cooldown expiry triggers the full backstop, which must reset
	// both the budget and the spacing clock for the next episode.
	srv.mu.Lock()
	srv.lastIDRTime = time.Now().Add(-1600 * time.Millisecond)
	srv.mu.Unlock()
	srv.markEyeNeedsIDRMode(0, false)
	if len(eyeCalls) != 5 {
		t.Fatalf("backstop did not fire: eyeCalls len = %d, want 5", len(eyeCalls))
	}
	srv.mu.Lock()
	if srv.soloCount != [2]uint8{} {
		got := srv.soloCount
		srv.mu.Unlock()
		t.Fatalf("backstop soloCount = %v, want [0 0]", got)
	}
	if srv.lastSoloIDR != [2]time.Time{} {
		srv.mu.Unlock()
		t.Fatal("backstop must reset lastSoloIDR for the next episode")
	}
	// New episode: right recovers; lagging left solos promptly after 300 ms
	// with no manual lastSoloIDR clearing (the reset above provides it).
	srv.eyeNeedsIDR[1] = false
	srv.soloCount[1] = 0
	srv.lastIDRTime = time.Now().Add(-300 * time.Millisecond)
	srv.mu.Unlock()
	srv.markEyeNeedsIDRMode(0, false)
	if len(eyeCalls) != 6 {
		t.Fatalf("new-episode solo did not fire after reset: eyeCalls len = %d, want 6", len(eyeCalls))
	}
	if got := srv.SoloIDRRetries(); got != [2]uint64{4, 0} {
		t.Fatalf("SoloIDRRetries = %v, want [4 0]", got)
	}

	// Spacing: an immediate back-to-back discard (< 250 ms) must not fire.
	srv.markEyeNeedsIDRMode(0, false)
	if len(eyeCalls) != 6 {
		t.Fatalf("unspaced retry fired: eyeCalls len = %d, want 6", len(eyeCalls))
	}
}

// TestSoloBackstopGuardSpacingAndRealLoss covers the Grok follow-up: no new
// solo fires when <250 ms remains until the 1500 ms backstop, burst discards
// respect spacing without rewinding the clock every iteration, and a solo
// retry carrying real loss bumps the eye generation.
func TestSoloBackstopGuardSpacingAndRealLoss(t *testing.T) {
	var eyeCalls []int
	srv, err := NewServer(ServerConfig{
		HTTPAddr: "127.0.0.1:0",
		WTAddr:   "127.0.0.1:0",
		OnEyeIDR: func(eye int) { eyeCalls = append(eyeCalls, eye) },
	})
	if err != nil {
		t.Fatalf("NewServer(OnEyeIDR): %v", err)
	}
	srv.markEyeNeedsIDR(0) // full single-eye request, eyeCalls == 1
	srv.mu.Lock()
	srv.eyeNeedsIDR[1] = false // sibling recovers, left lags
	srv.soloCount[1] = 0
	srv.lastIDRTime = time.Now().Add(-300 * time.Millisecond)
	gen0 := srv.lossGen[0]
	gen1 := srv.lossGen[1]
	srv.mu.Unlock()

	// Real-loss solo: spacing open and far from the backstop, so it fires and
	// bumps only the lagging eye generation via the realLoss increment.
	srv.markEyeNeedsIDRMode(0, true)
	if len(eyeCalls) != 2 {
		t.Fatalf("real-loss solo did not fire: eyeCalls len = %d, want 2", len(eyeCalls))
	}
	srv.mu.Lock()
	if srv.lossGen[0] != gen0+1 {
		got := srv.lossGen[0]
		srv.mu.Unlock()
		t.Fatalf("real-loss solo lossGen[0] = %d, want %d", got, gen0+1)
	}
	if srv.lossGen[1] != gen1 {
		got := srv.lossGen[1]
		srv.mu.Unlock()
		t.Fatalf("real-loss solo touched sibling lossGen[1] = %d, want %d", got, gen1)
	}
	srv.mu.Unlock()

	// Burst spacing with no clock rewinding: rapid back-to-back discards stay
	// spaced and must not fire.
	for i := 0; i < 5; i++ {
		srv.markEyeNeedsIDRMode(0, false)
	}
	if len(eyeCalls) != 2 {
		t.Fatalf("burst without spacing fired: eyeCalls len = %d, want 2", len(eyeCalls))
	}

	// One spacing window later a single discard fires again.
	srv.mu.Lock()
	srv.lastSoloIDR[0] = time.Now().Add(-300 * time.Millisecond)
	srv.mu.Unlock()
	srv.markEyeNeedsIDRMode(0, false)
	if len(eyeCalls) != 3 {
		t.Fatalf("spaced retry did not fire: eyeCalls len = %d, want 3", len(eyeCalls))
	}

	// Just before the backstop (150 ms left) spacing is satisfied but the solo
	// must be suppressed so it cannot race generation invalidation.
	srv.mu.Lock()
	srv.lastIDRTime = time.Now().Add(-1350 * time.Millisecond)
	srv.lastSoloIDR[0] = time.Now().Add(-300 * time.Millisecond)
	srv.mu.Unlock()
	srv.markEyeNeedsIDRMode(0, false)
	if len(eyeCalls) != 3 {
		t.Fatalf("pre-backstop solo fired with 150 ms left: eyeCalls len = %d, want 3", len(eyeCalls))
	}

	// Past the 1500 ms cooldown the full request remains the backstop.
	srv.mu.Lock()
	srv.lastIDRTime = time.Now().Add(-1600 * time.Millisecond)
	srv.mu.Unlock()
	srv.markEyeNeedsIDRMode(0, false)
	if len(eyeCalls) != 4 {
		t.Fatalf("backstop did not fire after 1500 ms: eyeCalls len = %d, want 4", len(eyeCalls))
	}
}
