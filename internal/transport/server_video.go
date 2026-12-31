package transport

import (
	"context"
	"math"
	"time"

	"github.com/quic-go/webtransport-go"

	"github.com/simnova/open-cloudxr/internal/controller"
	"github.com/simnova/open-cloudxr/internal/encoder"
)

// operatorCeilingLocked returns the active operator per-eye ceiling.
// Callers must hold s.mu (read or write). The fallbacks keep zero-value
// servers (tests that never went through NewServer) usable.
func (s *Server) operatorCeilingLocked() uint32 {
	if s.bitrateCeilBps != 0 {
		return s.bitrateCeilBps
	}
	if v := s.targetBitrateBps.Load(); v != 0 {
		return v
	}
	return uint32(s.cfg.BitrateMbpsPerEye) * 1_000_000
}

// applyOperatorBitrateLocked installs bps as the operator ceiling and the
// current target in one critical section. Callers must hold s.mu. The
// generation bump lets an in-flight AIMD tick detect that its computed
// value was superseded before it notifies the encoder.
func (s *Server) applyOperatorBitrateLocked(bps uint32) {
	// Match SetTargetBitrate before publishing the operator ceiling.
	if bps < uint32(controller.BFloorCongested) {
		bps = uint32(controller.BFloorCongested)
	} else if bps > uint32(controller.BCeilOperatorMax) {
		bps = uint32(controller.BCeilOperatorMax)
	}
	s.bitrateCeilBps = bps
	s.bitrateGen++
	if s.ctrl != nil {
		s.ctrl.SetTargetBitrate(float64(bps))
	}
	s.targetBitrateBps.Store(bps)
}

// applyOperatorBitrate is the operator override entry point (POST
// /api/bitrate): ceiling, controller target, and the published current
// bitrate all move immediately, then the encoder is notified. The
// notify lock is taken BEFORE the state update under s.mu and held
// through the callback — the same lock order aimdTick uses for its
// notify section (bitrateNotifyMu before mu) — so concurrent overrides
// are serialized as whole update+callback units: a second POST cannot
// update state and deliver its callback in the window between a first
// POST's update and its own (now stale) callback.
func (s *Server) applyOperatorBitrate(bps uint32) {
	s.bitrateNotifyMu.Lock()
	defer s.bitrateNotifyMu.Unlock()
	s.mu.Lock()
	s.applyOperatorBitrateLocked(bps)
	// Notify the encoder with the sanitized ceiling that was stored, so a
	// direct out-of-range caller cannot publish a value the state rejected.
	bps = s.bitrateCeilBps
	s.mu.Unlock()
	if s.cfg.OnOperatorBitrateUpdate != nil {
		s.cfg.OnOperatorBitrateUpdate(bps)
	} else if s.cfg.OnBitrateUpdate != nil {
		s.cfg.OnBitrateUpdate(bps)
	}
}

// aimdLossFloorBps is the no-feedback loss floor for an active ceiling:
// the historic max(12 Mbps, ceiling/2) glide floor, capped at the ceiling
// itself so a 4/6/8 Mbps operator ceiling can never be raised by loss.
func aimdLossFloorBps(ceilBps uint32) uint32 {
	if ceilBps == 0 {
		return 0
	}
	floor := max(uint32(12_000_000), ceilBps/2)
	if floor > ceilBps {
		floor = ceilBps
	}
	return floor
}

// feedbackStaleMs is how old the newest viewer feedback may be before
// aimdTick stops acting on its RTT. The viewer sends at about 10 Hz from its
// own timer, so this rides out clock drift and two lost datagrams.
const feedbackStaleMs = 300.0

// delayGlideDropTicks is how many 10 Hz ticks (3 s) after a QUIC drop
// aimdTick keeps using the more sensitive RTT backoff threshold.
const delayGlideDropTicks = 30

// noteFeedbackLocked records one viewer feedback report. Loss flags
// accumulate until the next aimdTick consumes them, so a clean report cannot
// hide an earlier lossy one. Callers must hold s.mu.
func (s *Server) noteFeedbackLocked(fb controller.Feedback, nowMs float64) {
	s.lastFb = fb
	s.hasLastFb = true
	s.lastFbMs = nowMs
	s.pendingFbLoss |= fb.LossFlags
}

// resetFeedbackLocked forgets all viewer feedback, including unconsumed
// loss, for a new session. Callers must hold s.mu.
func (s *Server) resetFeedbackLocked() {
	s.lastFb = controller.Feedback{}
	s.hasLastFb = false
	s.lastFbMs = 0
	s.pendingFbLoss = 0
}

// aimdState is the persistent 10 Hz AIMD loop state. It is owned by the
// single goroutine calling aimdTick (the production aimdLoop, or a test's
// tick goroutine); all Server fields it touches go through s.mu/atomics.
type aimdState struct {
	curBps        uint32 // no-feedback current bitrate per eye
	lastSentBps   uint32 // last value delivered to OnBitrateUpdate
	synced        bool   // syncedGen/syncedCeilBps describe curBps's origin
	syncedGen     uint64
	syncedCeilBps uint32
	prevDrops     uint64
	cleanTicks    int
	minRttMs      float64
	lastSessGen   uint64
	pacedNoFb     bool // curBps has been published since the controller last ran
}

// newAimdState snapshots the server's current operator ceiling as the
// state's synced baseline.
func newAimdState(s *Server) *aimdState {
	initBps := uint32(s.cfg.BitrateMbpsPerEye) * 1_000_000
	if initBps == 0 {
		initBps = s.targetBitrateBps.Load()
	}
	st := &aimdState{curBps: initBps, lastSentBps: initBps, synced: true, syncedCeilBps: initBps}
	s.mu.RLock()
	if ceil := s.operatorCeilingLocked(); ceil > 0 {
		st.curBps = ceil
		st.lastSentBps = ceil
		st.syncedCeilBps = ceil
		st.syncedGen = s.bitrateGen
	}
	s.mu.RUnlock()
	return st
}

const (
	// backlogBackoffMs is how long the bitrate keeps falling after a backlog that
	// came back.
	backlogBackoffMs = 1000
	// backlogQuietMs without a dropped backlog ends a congested stretch.
	backlogQuietMs = 2000
	// backlogOneStallMs of drops can still be one Wi-Fi stall on a fast link.
	backlogOneStallMs = 500
)

// backlogTracker tells a link too slow for the encoder from one that stalled once.
type backlogTracker struct{ first, last int64 }

// again notes a dropped backlog and reports whether the link keeps producing them.
func (b *backlogTracker) again(nowMs int64) bool {
	if b.last == 0 || nowMs-b.last > backlogQuietMs {
		b.first = nowMs
	}
	b.last = nowMs
	return nowMs-b.first > backlogOneStallMs
}

// backlogHolds reports whether the link keeps dropping backlogs, so it carries less
// than the encoder makes. One 10 Hz step lowers the rate by only 1.5%, so the
// controller has to keep lowering it for a while.
func (s *Server) backlogHolds(nowMs float64) bool {
	at := s.backlogMs.Load()
	return at > 0 && nowMs-float64(at) < backlogBackoffMs
}

func (s *Server) aimdLoop() {
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	st := newAimdState(s)
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
		}
		nowMs := float64(time.Since(s.start).Microseconds()) / 1000.0
		s.aimdTick(st, nowMs)
	}
}

// aimdTick runs one deterministic 10 Hz AIMD step: it folds live QUIC
// drop counters, syncs the no-feedback current to the active operator
// ceiling when an override landed, ticks the feedback controller (or the
// no-feedback 0.85x/backoff + 1.005x recovery law), caps the result at
// the active ceiling, and publishes under s.mu so a concurrent POST
// either lands entirely before the tick computes or entirely after the
// tick stores — never in between.
//
// Each feedback loss report counts in exactly one tick (reports landing
// between the same two ticks share it). Once a session has sent feedback the
// controller keeps the rate even if feedback goes quiet: a stale tick applies
// no feedback loss and no RTT backoff, so only QUIC drops lower the rate, and
// otherwise the controller's usual hold and recovery slope apply. Not falling
// back to the no-feedback law means resumed feedback has no second bitrate to
// jump to.
//
// It returns the published bitrate, the backoff predicate, and whether a
// connected tick published at all.
func (s *Server) aimdTick(st *aimdState, nowMs float64) (uint32, bool, bool) {
	if s == nil || st == nil {
		return 0, false, false
	}
	// Sample the lifetime frame counters into the recent-drop window for
	// the health tier (10 Hz, off the 90 Hz path). Done on every tick --
	// including disconnected ones -- so the window ages out on its own
	// and a session-generation change is picked up immediately.
	s.sampleDropWindow()
	curDrops := s.netDrops[0].Load() + s.netDrops[1].Load()
	netDrop := curDrops > st.prevDrops
	st.prevDrops = curDrops
	if netDrop {
		st.cleanTicks = 0
	} else {
		st.cleanTicks++
	}

	aimdBackoff := false
	s.mu.Lock()
	if s.sess == nil {
		st.minRttMs = 0
		s.mu.Unlock()
		return 0, false, false
	}
	ceilBps := s.operatorCeilingLocked()
	if s.sessGen != st.lastSessGen {
		// New headset session: the previous client's Wi-Fi RTT floor
		// must not pin this session's congestion baseline.
		st.minRttMs = 0
		st.lastSessGen = s.sessGen
		// Drops counted since the last tick, and the recent-drop window,
		// belong to the previous link. (A drop on the new link before this
		// first tick is ignored too; later ones count.)
		netDrop = false
		s.backlogMs.Store(0)
		st.cleanTicks = delayGlideDropTicks
		// Nor may its congested bitrate. The no-feedback rate and the
		// controller both start at the operator ceiling (the controller's
		// BInit), so the first feedback does not change the rate.
		st.curBps = ceilBps
		st.pacedNoFb = false
		if s.ctrl != nil {
			s.ctrl.StartSession()
		}
	}
	gen := s.bitrateGen
	if !st.synced || st.syncedGen != gen || st.syncedCeilBps != ceilBps {
		// An operator override landed since the last tick (or this state
		// was never synced): snap the no-feedback current to the new
		// ceiling. POST already published/notified this exact value, so
		// lastSentBps moves with it and no stale value is re-sent.
		st.synced = true
		st.syncedGen = gen
		st.syncedCeilBps = ceilBps
		if ceilBps > 0 {
			st.curBps = ceilBps
			st.lastSentBps = ceilBps
		}
	}
	if ceilBps > 0 && st.curBps > ceilBps {
		st.curBps = ceilBps
	}

	var nextBps uint32
	if s.hasLastFb && s.ctrl != nil {
		fbLoss := s.pendingFbLoss
		s.pendingFbLoss = 0
		if st.pacedNoFb {
			// First feedback after no-feedback pacing: continue from the
			// published rate if QUIC drops had lowered it, instead of
			// jumping up to the controller's untouched target.
			st.pacedNoFb = false
			s.ctrl.LowerBitrate(float64(st.curBps), nowMs)
			st.curBps = ceilBps
		}
		// Separate baseline Wi-Fi RTT from real queuing inflation (Copa/BBR style):
		// track session minRttMs so healthy 40-75 ms Wi-Fi never pins AIMD at 8 Mbps,
		// and only glide bitrate down on actual loss or severe >65 ms queuing inflation.
		// A stale RTT says nothing about the link now, so it is ignored.
		congestionAgeMs := 0.0
		if nowMs-s.lastFbMs <= feedbackStaleMs {
			rttMs := s.lastFb.RttMs()
			if rttMs <= 0 {
				rttMs = 10.0
			}
			if st.minRttMs <= 0 || rttMs < st.minRttMs {
				st.minRttMs = rttMs
			} else {
				st.minRttMs += 0.005 // gentle 0.05 ms/s upward relaxation
			}
			if st.cleanTicks < delayGlideDropTicks {
				// Only apply delay-based glide when drops also occurred recently (<3 s).
				congestionAgeMs = math.Max(0, (rttMs-st.minRttMs)-55.0)
			} else if rttMs-st.minRttMs > 95.0 {
				congestionAgeMs = (rttMs - st.minRttMs) - 75.0
			}
		}
		loss := fbLoss&(controller.LossDecoderError|controller.LossIncompleteAU) != 0 ||
			netDrop || s.backlogHolds(nowMs)
		// Mirror the controller's own backoff predicate (loss or
		// queuing age > 16 ms) for the read-only Wi-Fi badge.
		aimdBackoff = loss || congestionAgeMs > 16
		gHat := math.Max(200e6, float64(s.cfg.BitrateMbpsPerEye)*3.5e6)
		s.ctrl.Tick10Hz(nowMs, gHat, congestionAgeMs, 0, loss)
		s.lastCtrlState = s.ctrl.State().String()
		nextBps = uint32(s.ctrl.BEye())
		if ceilBps > 0 && nextBps > ceilBps {
			// SetTargetBitrate sets BCeilMax when raising or lowering.
			// Keep the controller and published value at the operator ceiling.
			s.ctrl.SetTargetBitrate(float64(ceilBps))
			nextBps = ceilBps
		}
	} else {
		// Without 48B feedback datagrams, pace cleanly from live QUIC stream drops:
		// multiplicative 0.85x backoff on loss, gentle +5%/s recovery after 2s drop-free.
		// Recovery caps at the ACTIVE ceiling (not the startup bitrate),
		// and the loss floor is capped at that ceiling, so loss can never
		// raise a low operator-configured bitrate.
		if netDrop {
			aimdBackoff = true
			floorBps := aimdLossFloorBps(ceilBps)
			backed := uint32(float64(st.curBps) * 0.85)
			if backed < floorBps && st.curBps >= floorBps {
				backed = floorBps // floor stops a descent; it never lifts
			}
			if backed > st.curBps {
				backed = st.curBps
			}
			st.curBps = backed
			s.lastCtrlState = "RECOVERY"
		} else {
			if st.cleanTicks >= 20 && ceilBps > 0 && st.curBps < ceilBps {
				st.curBps = min(ceilBps, uint32(float64(st.curBps)*1.005))
			}
			s.lastCtrlState = "TRACK"
		}
		nextBps = st.curBps
		st.pacedNoFb = true
	}
	if nextBps == 0 {
		s.mu.Unlock()
		return 0, aimdBackoff, false
	}
	if ceilBps > 0 && nextBps > ceilBps {
		nextBps = ceilBps
	}
	// Publish while still holding s.mu: POST /api/bitrate needs the same
	// lock to bump the ceiling generation, so this store can never land
	// after (and overwrite) a newer operator override.
	s.targetBitrateBps.Store(nextBps)
	s.mu.Unlock()

	// Notify serialized against applyOperatorBitrate: if an override
	// landed after our store, skip the now-stale Wi-Fi/callback delivery
	// entirely (the override already published and notified its value).
	s.bitrateNotifyMu.Lock()
	s.mu.RLock()
	stale := s.bitrateGen != gen
	s.mu.RUnlock()
	if !stale {
		// Read-only clinical Wi-Fi badge: hysteresis over the same 10 Hz AIMD
		// signal. Runs on the rate-control goroutine, never the 90 Hz path.
		if s.wifiHealth != nil {
			s.wifiHealth.observe(time.Now(), nextBps, aimdBackoff, ceilBps)
		}
		if s.cfg.OnBitrateUpdate != nil {
			diff := int64(nextBps) - int64(st.lastSentBps)
			if diff < 0 {
				diff = -diff
			}
			thresh := max(int64(500_000), int64(st.lastSentBps)/25) // >= 4% or 500 kbps
			if diff >= thresh {
				st.lastSentBps = nextBps
				s.cfg.OnBitrateUpdate(nextBps)
			}
		}
	}
	s.bitrateNotifyMu.Unlock()
	return nextBps, aimdBackoff, true
}

func (s *Server) drainSendChLocked(eye int) {
	for {
		select {
		case <-s.sendCh[eye]:
		default:
			return
		}
	}
}

// SendEyeFrame enqueues a completed encoded eye frame for asynchronous
// WebTransport delivery so VideoToolbox callback threads never block on QUIC.
// Keyframes drain stale queued deltas first so new-epoch IDRs hit the QUIC wire
// immediately with zero head-of-line queuing behind superseded frames.
// Any dropped delta frame immediately marks that eye dirty and requests a fresh
// IDR so VideoToolbox's DPB reference chain can never corrupt on the decoder.
func (s *Server) SendEyeFrame(f encoder.EncodedFrame) {
	if f.Status != 0 || f.Eye < 0 || f.Eye > 1 || len(f.AU) == 0 {
		return
	}
	s.hops.encoded(f)
	if f.IsKey {
		// Always prioritize keyframes ahead of any stale queued deltas.
		s.drainSendChLocked(f.Eye)
		select {
		case s.sendCh[f.Eye] <- f:
			return
		default:
		}
	}
	select {
	case s.sendCh[f.Eye] <- f:
	default:
		s.countDrop(f.Eye, dropCauseQueue, 1)
		s.netDrops[f.Eye].Add(1)
		s.markEyeNeedsIDR(f.Eye)
	}
}

// Solo IDR retry budget for a unilaterally stalled eye on the single-eye
// hook path (OnEyeIDR != nil). While one eye flows cleanly and the other
// still waits for its recovery keyframe, the lagging eye re-requests promptly
// every 250 ms (up to 3 per recovery episode) instead of starving for the full
// paired re-bump cooldown. Suppressed when <250 ms remains until that
// backstop so a solo key request never races generation invalidation. On the
// paired fallback path (OnEyeIDR == nil) solos never fire: unilateral
// discards wait for the paired backstop so a paired OnIDRRequest is never
// emitted without its epoch bump.
const (
	soloIDRCooldown      = 250 * time.Millisecond
	soloIDRMaxPerEpisode = 3
	pairedIDRCooldown    = 1500 * time.Millisecond
)

func (s *Server) markEyeNeedsIDR(eye int) {
	s.markEyeNeedsIDRMode(eye, true)
}

func (s *Server) markEyeNeedsIDRMode(eye int, realLoss bool) {
	// Opt-in LTR recovery: single-eye refresh, no epoch bump, no IDR hook.
	// Falls through to the exact existing IDR path when nil or false.
	// Recovery/fallback counters count once per episode: this function is
	// called per discarded frame, so only the transition into needs-IDR
	// state (!eyeNeedsIDR[eye], checked under s.mu) increments them.
	pendingFallback := false
	if s.cfg.OnEyeLTRRecovery != nil {
		if s.cfg.OnEyeLTRRecovery(eye) {
			s.mu.Lock()
			first := !s.eyeNeedsIDR[eye]
			s.eyeNeedsIDR[eye] = true
			if realLoss {
				s.lossGen[eye]++
			}
			s.mu.Unlock()
			if first {
				s.incLTRRecovery()
			}
			return
		}
		// An LTR attempt that declined is a fallback to the full IDR path
		// below; a nil hook is not an attempt and never counts here. The
		// increment itself is deferred to the locked transition below.
		pendingFallback = true
	}

	now := time.Now()
	need := false
	solo := false
	pairedBump := false
	s.mu.Lock()
	wasNeeded := s.eyeNeedsIDR[eye]
	if pendingFallback && !wasNeeded {
		s.incLTRFallback()
	}
	s.eyeNeedsIDR[eye] = true
	if realLoss {
		s.lossGen[eye]++
	}
	cooldown := 350 * time.Millisecond
	if wasNeeded {
		// Already waiting for an IDR on this eye: wait >= 1500 ms before re-bumping
		// CodecEpoch so both eyes' keyframes cleanly cross high-jitter Wi-Fi bursts
		// without being invalidated mid-flight by a newer epoch.
		cooldown = pairedIDRCooldown
	}
	hasHook := s.cfg.OnEyeIDR != nil || s.cfg.OnIDRRequest != nil
	if hasHook && now.Sub(s.lastIDRTime) >= cooldown {
		s.lastIDRTime = now
		need = true
		pairedBump = s.cfg.OnEyeIDR == nil
		if pairedBump {
			// Paired epoch bump invalidates queued old-epoch frames on BOTH eyes so
			// neither eye can leak a stale-epoch P-frame while the paired IDR encodes.
			s.eyeNeedsIDR[0] = true
			s.eyeNeedsIDR[1] = true
			s.lossGen[0]++
			s.lossGen[1]++
			s.drainSendChLocked(0)
			s.drainSendChLocked(1)
			s.soloCount = [2]uint8{}
			s.lastSoloIDR = [2]time.Time{}
		} else if !realLoss {
			s.lossGen[eye]++
		}
		// A fresh full request starts a new recovery episode for this eye.
		s.soloCount[eye] = 0
		s.lastSoloIDR[eye] = time.Time{}
	} else if s.cfg.OnEyeIDR != nil && wasNeeded && !s.eyeNeedsIDR[1-eye] &&
		s.soloCount[eye] < soloIDRMaxPerEpisode &&
		now.Sub(s.lastIDRTime) >= soloIDRCooldown &&
		now.Sub(s.lastSoloIDR[eye]) >= soloIDRCooldown &&
		(s.lastIDRTime.IsZero() || now.Sub(s.lastIDRTime) < pairedIDRCooldown-soloIDRCooldown) {
		// Unilateral stall on the single-eye hook path (OnEyeIDR != nil): this
		// eye is still waiting for its recovery keyframe while the sibling
		// flows cleanly. Fire a bounded prompt solo re-request for the lagging
		// eye only: no paired epoch bump, no sibling invalidation or drain.
		// lossGen only moves when this discard reports real loss (realLoss=true
		// bumps lossGen[eye] above); expected pre-key discards (realLoss=false)
		// leave it unchanged. Strictly gated on OnEyeIDR so the paired
		// fallback path can never emit OnIDRRequest without an epoch bump
		// (that would re-request paired keys without invalidating either
		// eye). Spaced >= 250 ms and capped per episode so a persistently deaf
		// eye can never storm the encoder, and suppressed when <250 ms remains
		// until the paired backstop so a solo key request never races
		// generation invalidation; the full request above remains the backstop
		// once its 1500 ms cooldown expires.
		s.lastSoloIDR[eye] = now
		s.soloCount[eye]++
		solo = true
	}
	s.mu.Unlock()
	if need || solo {
		if s.cfg.OnEyeIDR != nil {
			s.cfg.OnEyeIDR(eye)
		} else if s.cfg.OnIDRRequest != nil {
			s.cfg.OnIDRRequest()
		}
		if solo {
			s.soloIDRTotal[eye].Add(1)
		}
	}
}

// SoloIDRRetries reports the per-eye evidence counters for bounded prompt solo
// IDR re-requests fired while the sibling eye stayed healthy.
func (s *Server) SoloIDRRetries() [2]uint64 {
	return [2]uint64{s.soloIDRTotal[0].Load(), s.soloIDRTotal[1].Load()}
}

// dropCause identifies one FramesDropped accounting bucket. Every
// framesDropped increment goes through countDrop with exactly one cause so the
// five cause counters always sum to FramesDropped.
type dropCause uint8

const (
	dropCauseQueue dropCause = iota
	dropCauseAwaitKey
	dropCauseAdmission
	dropCauseBadHeader
	dropCauseNet
)

// countDrop records one drop site consistently: FramesDropped plus exactly one
// cause bucket. It never touches netDrops or IDR state; call sites keep their
// existing netDrops/IDR behavior unchanged. Lock-free via atomics.
func (s *Server) countDrop(eye int, cause dropCause, n uint64) {
	s.framesDropped[eye].Add(n)
	switch cause {
	case dropCauseQueue:
		s.dropsQueue[eye].Add(n)
	case dropCauseAwaitKey:
		s.dropsAwaitKey[eye].Add(n)
	case dropCauseAdmission:
		s.dropsAdmission[eye].Add(n)
	case dropCauseBadHeader:
		s.dropsBadHeader[eye].Add(n)
	case dropCauseNet:
		s.dropsNet[eye].Add(n)
	}
}

var magicStream = [4]byte{'Q', '7', '2', 'S'}

func (s *Server) pairSendLoop() {
	var curSess *webtransport.Session
	var curStream *webtransport.SendStream
	var pktBuf []byte
	closeStream := func(cancel bool) {
		if curStream != nil {
			if cancel {
				curStream.CancelWrite(1)
			} else {
				_ = curStream.Close()
			}
			curStream = nil
		}
	}
	defer closeStream(false)

	// Severe-congestion backlog guard (same >=14 threshold as before): if the
	// channel for this eye is nearly full (>= 14 frames = >155 ms stale),
	// fast-forward to the newest frame. Normal 30-105 ms Wi-Fi TXOP/DTIM
	// bursts queue 3-10 frames and drain smoothly without breaking HEVC DPB.
	var backlogs backlogTracker
	drainSevere := func(eye int, f encoder.EncodedFrame) (encoder.EncodedFrame, bool) {
		if len(s.sendCh[eye]) < 14 {
			return f, false
		}
		skipped := 0
		for {
			select {
			case newer := <-s.sendCh[eye]:
				f = newer
				skipped++
			default:
				goto drained
			}
		}
	drained:
		if skipped > 0 && !f.IsKey {
			s.countDrop(eye, dropCauseQueue, uint64(skipped+1))
			s.netDrops[eye].Add(uint64(skipped + 1))
			if now := time.Since(s.start).Milliseconds(); backlogs.again(now) {
				s.backlogMs.Store(now)
			}
			s.markEyeNeedsIDR(eye)
			return f, true
		}
		return f, false
	}

	var pending *encoder.EncodedFrame
	var timer *time.Timer
	var timerC <-chan time.Time

	armTimer := func() {
		if timer == nil {
			timer = time.NewTimer(4 * time.Millisecond)
		} else {
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer.Reset(4 * time.Millisecond)
		}
		timerC = timer.C
	}
	disarmTimer := func() {
		if timer != nil {
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timerC = nil
		}
	}

	// Eye 0 written immediately (not as half of a still-open pair). When Eye 1
	// of that same PairID arrives later, the 4 ms park cannot coalesce anything.
	var lastSentEye0PairID uint64
	var haveSentEye0 bool
	var boundSess *webtransport.Session
	noteSess := func(sess *webtransport.Session) {
		if sess == boundSess {
			return
		}
		boundSess = sess
		lastSentEye0PairID = 0
		haveSentEye0 = false
	}
	markEye0Immediate := func(pairID uint64) {
		lastSentEye0PairID = pairID
		haveSentEye0 = true
	}

	// handleNew parks or pairs a freshly arrived frame against pending.
	// Eye-0-first frames send immediately with ZERO park on the SAME single
	// persistent Q72S uni-stream. Eye 1 sends immediately only when Eye 0 of
	// this PairID was already written; a true Eye-1-first arrival still parks
	// 4 ms so the mate can coalesce into one write.
	handleNew := func(nf encoder.EncodedFrame) {
		if pending == nil {
			if nf.Eye == 0 {
				s.writePairPersistent([]encoder.EncodedFrame{nf}, &curSess, &curStream, &pktBuf, noteSess)
				markEye0Immediate(nf.PairID)
				return
			}
			if haveSentEye0 && nf.PairID == lastSentEye0PairID {
				s.writePairPersistent([]encoder.EncodedFrame{nf}, &curSess, &curStream, &pktBuf, noteSess)
				return
			}
			cp := nf
			pending = &cp
			armTimer()
			return
		}
		if nf.Eye != pending.Eye && nf.PairID == pending.PairID {
			// Matched stereo pair: L then R in ONE contiguous write.
			var batch []encoder.EncodedFrame
			if pending.Eye == 0 {
				batch = []encoder.EncodedFrame{*pending, nf}
			} else {
				batch = []encoder.EncodedFrame{nf, *pending}
			}
			s.writePairPersistent(batch, &curSess, &curStream, &pktBuf, noteSess)
			pending = nil
			disarmTimer()
			return
		}
		// Mismatch (same-eye advance or different PairID): flush old pending
		// solo to preserve order, then handle nf cleanly as a fresh arrival.
		old := *pending
		s.writePairPersistent([]encoder.EncodedFrame{old}, &curSess, &curStream, &pktBuf, noteSess)
		pending = nil
		disarmTimer()
		if nf.Eye == 0 {
			s.writePairPersistent([]encoder.EncodedFrame{nf}, &curSess, &curStream, &pktBuf, noteSess)
			markEye0Immediate(nf.PairID)
			return
		}
		if haveSentEye0 && nf.PairID == lastSentEye0PairID {
			s.writePairPersistent([]encoder.EncodedFrame{nf}, &curSess, &curStream, &pktBuf, noteSess)
			return
		}
		cp := nf
		pending = &cp
		armTimer()
	}

	for {
		if pending == nil {
			select {
			case <-s.ctx.Done():
				disarmTimer()
				return
			case f := <-s.sendCh[0]:
				nf, drop := drainSevere(0, f)
				if drop {
					continue
				}
				handleNew(nf)
			case f := <-s.sendCh[1]:
				nf, drop := drainSevere(1, f)
				if drop {
					continue
				}
				handleNew(nf)
			}
			continue
		}
		select {
		case <-s.ctx.Done():
			disarmTimer()
			return
		case f := <-s.sendCh[0]:
			nf, drop := drainSevere(0, f)
			if drop {
				continue
			}
			handleNew(nf)
		case f := <-s.sendCh[1]:
			nf, drop := drainSevere(1, f)
			if drop {
				continue
			}
			handleNew(nf)
		case <-timerC:
			old := *pending
			pending = nil
			timerC = nil
			s.writePairPersistent([]encoder.EncodedFrame{old}, &curSess, &curStream, &pktBuf, noteSess)
		}
	}
}

func (s *Server) writePairPersistent(frames []encoder.EncodedFrame, curSess **webtransport.Session, curStream **webtransport.SendStream, pktBuf *[]byte, noteSess func(*webtransport.Session)) {
	if len(frames) == 0 {
		return
	}
	// Canonical L-then-R order when both eyes are present.
	if len(frames) == 2 && frames[0].Eye > frames[1].Eye {
		frames[0], frames[1] = frames[1], frames[0]
	}

	type admittedFrame struct {
		f         encoder.EncodedFrame
		poseSeq   uint32
		sampleMs  float64
		c2w, proj [16]float32
		prev      uint32
		wasDirty  bool
		genBefore uint64
		rawHdr    [FrameHdrLen]byte
	}
	type rejectedFrame struct {
		f        encoder.EncodedFrame
		silent   bool // sessGen lap: drop without counters/IDR
		dirtyPre bool // dirty P-frame discard: realLoss=false
	}

	s.mu.Lock()
	sess := s.sess
	capturedGen := s.sessGen
	if noteSess != nil {
		noteSess(sess)
	}
	if sess == nil {
		s.mu.Unlock()
		if *curStream != nil {
			_ = (*curStream).Close()
			*curStream = nil
		}
		*curSess = nil
		return
	}
	if sess != *curSess {
		if *curStream != nil {
			_ = (*curStream).Close()
			*curStream = nil
		}
		*curSess = sess
	}
	var admitted []admittedFrame
	var rejected []rejectedFrame
	// r07 split-key guard: paired recovery must reset the persistent Q72S
	// stream ONCE (on the first half, when both eyes are still dirty), so an
	// eye-0-immediate L key followed by its parked R mate stays on ONE stream.
	bothDirty := s.eyeNeedsIDR[0] && s.eyeNeedsIDR[1]
	for _, f := range frames {
		wasDirty := s.eyeNeedsIDR[f.Eye]
		genBefore := s.lossGen[f.Eye]
		// Never transmit a P-frame after any drop on this eye: wait for a clean IDR
		// so Quest 3's hardware HEVC decoder never reconstructs against a missing ref.
		// An opt-in LTR refresh is allowed through like a keyframe (no HVCC/epoch bump).
		// Use realLoss=false here so discarding expected pre-IDR P-frames never bumps
		// lossGen while a recovery IDR is in flight.
		if !f.IsKey && !f.IsLTRRefresh && wasDirty {
			rejected = append(rejected, rejectedFrame{f: f, dirtyPre: true})
			continue
		}
		snap := s.pairMeta[f.PairID%256]
		if snap.pairID == f.PairID && snap.sessGen != s.sessGen {
			// Discard pre-connect in-flight frame from an older session generation so
			// it can never poison prevSeq or send stale coordinates to the new client.
			rejected = append(rejected, rejectedFrame{f: f, silent: true})
			continue
		}
		var poseSeq uint32
		var sampleMs float64
		var c2w, proj [16]float32
		switch {
		case snap.pairID == f.PairID && snap.poseSeq > 0:
			poseSeq = snap.poseSeq
			sampleMs = snap.sampleMs
			c2w = snap.c2w[f.Eye]
			proj = snap.proj[f.Eye]
		case s.hasPose:
			// Never stamp synthetic standing matrices onto a real headset frame if pairMeta lapped.
			rejected = append(rejected, rejectedFrame{f: f})
			continue
		default:
			s.nextPoseSeq++
			poseSeq = s.nextPoseSeq
			sampleMs = float64(f.PTSMicros) / 1000.0
			c2w, proj = defaultEyeMatrices(f.Eye)
		}
		prev := s.prevSeq[f.Eye]
		if f.IsKey {
			prev = 0
		} else if poseSeq <= prev {
			rejected = append(rejected, rejectedFrame{f: f})
			continue
		}
		admitted = append(admitted, admittedFrame{
			f: f, poseSeq: poseSeq, sampleMs: sampleMs,
			c2w: c2w, proj: proj, prev: prev,
			wasDirty: wasDirty, genBefore: genBefore,
		})
	}
	s.mu.Unlock()

	// If a takeover landed while admission was unlocked, these frames belong
	// to the replaced session: never bump the new session's lossGen/IDR state.
	rejectedStale := len(rejected) > 0 && s.sessGenStale(capturedGen)
	for _, r := range rejected {
		if r.silent || rejectedStale {
			continue
		}
		if r.dirtyPre {
			s.countDrop(r.f.Eye, dropCauseAwaitKey, 1)
			s.markEyeNeedsIDRMode(r.f.Eye, false)
		} else {
			s.countDrop(r.f.Eye, dropCauseAdmission, 1)
			s.markEyeNeedsIDR(r.f.Eye)
		}
	}
	if len(admitted) == 0 {
		return
	}

	// Encode headers; drop any frame that fails validation.
	kept := admitted[:0]
	for _, a := range admitted {
		hdr := FrameHeader{
			PoseSeq:      a.poseSeq,
			PrevEncoded:  a.prev,
			Eye:          uint8(a.f.Eye),
			IsKey:        a.f.IsKey,
			TopDown:      a.f.TopDown,
			IsLTRRefresh: a.f.IsLTRRefresh,
			HasLTRToken:  a.f.HasLTRToken,
			LTRToken:     uint32(a.f.LTRToken),
			SampleMs:     a.sampleMs,
			Width:        s.cfg.Width,
			Height:       s.cfg.Height,
			HVCCLen:      uint32(len(a.f.HVCC)),
			AULen:        uint32(len(a.f.AU)),
			Epoch:        max(a.f.CodecEpoch, 1),
			CamToWorld:   a.c2w,
			Proj:         a.proj,
		}
		rawHdr, err := hdr.Encode()
		if err != nil {
			if !s.sessGenStale(capturedGen) {
				s.countDrop(a.f.Eye, dropCauseBadHeader, 1)
				s.markEyeNeedsIDR(a.f.Eye)
			}
			continue
		}
		a.rawHdr = rawHdr
		kept = append(kept, a)
	}
	admitted = kept
	if len(admitted) == 0 {
		return
	}

	timeout := 350 * time.Millisecond
	for _, a := range admitted {
		if a.f.IsKey {
			timeout = 800 * time.Millisecond
			break
		}
	}

	// On paired recovery IDR after a drop/stall, gracefully close the old stream
	// ONCE at the record boundary (clean EOF in consumeEyeStream, zero false
	// needKey storm!) and open a single fresh Q72S stream so the new IDRs bypass
	// any stale retransmits. Gated on bothDirty so r07 split L/R key solos
	// (eye-0 immediate + parked eye-1) reset only on the first half.
	needReset := false
	if bothDirty {
		for _, a := range admitted {
			if a.f.IsKey && a.wasDirty {
				needReset = true
				break
			}
		}
	}
	if needReset && *curStream != nil {
		_ = (*curStream).Close()
		*curStream = nil
	}

	// Open ONE unified persistent Q72S uni-stream per session (eliminates
	// per-eye OpenUniStreamSync/s + MAX_STREAMS flow-control stalls over Wi-Fi!).
	if *curStream == nil {
		ctx, cancel := context.WithTimeout(s.ctx, timeout)
		str, openErr := sess.OpenUniStreamSync(ctx)
		cancel()
		if openErr != nil {
			if !s.sessGenStale(capturedGen) {
				for _, a := range admitted {
					s.countDrop(a.f.Eye, dropCauseNet, 1)
					s.netDrops[a.f.Eye].Add(1)
					s.markEyeNeedsIDR(a.f.Eye)
				}
			}
			return
		}
		_ = str.SetWriteDeadline(time.Now().Add(timeout))
		if _, wErr := str.Write(magicStream[:]); wErr != nil {
			str.CancelWrite(1)
			if !s.sessGenStale(capturedGen) {
				for _, a := range admitted {
					s.countDrop(a.f.Eye, dropCauseNet, 1)
					s.netDrops[a.f.Eye].Add(1)
					s.markEyeNeedsIDR(a.f.Eye)
				}
			}
			return
		}
		*curStream = str
	}

	// Assemble all admitted Q72F records into ONE contiguous buffer so L+R enter
	// QUIC in a single Write over the single persistent stream.
	needLen := 0
	for _, a := range admitted {
		needLen += len(a.rawHdr) + len(a.f.HVCC) + len(a.f.AU)
	}
	if cap(*pktBuf) < needLen {
		*pktBuf = make([]byte, needLen)
	}
	buf := (*pktBuf)[:needLen]
	off := 0
	for _, a := range admitted {
		off += copy(buf[off:], a.rawHdr[:])
		if len(a.f.HVCC) > 0 {
			off += copy(buf[off:], a.f.HVCC)
		}
		off += copy(buf[off:], a.f.AU)
	}

	str := *curStream
	writeStart := time.Now()
	_ = str.SetWriteDeadline(writeStart.Add(timeout))
	if _, err := str.Write(buf); err != nil {
		str.CancelWrite(1)
		*curStream = nil
		if !s.sessGenStale(capturedGen) {
			for _, a := range admitted {
				s.countDrop(a.f.Eye, dropCauseNet, 1)
				s.netDrops[a.f.Eye].Add(1)
				s.markEyeNeedsIDR(a.f.Eye)
			}
		}
		return
	}

	for _, a := range admitted {
		s.hops.sent(a.f, writeStart)
	}

	// Advance prevSeq ONLY after the Q72F records were committed to the persistent
	// stream, and clear eyeNeedsIDR ONLY if no newer lossGen fired while Write
	// was in flight.
	s.mu.Lock()
	if s.sess == sess && s.sessGen == capturedGen {
		for _, a := range admitted {
			s.prevSeq[a.f.Eye] = a.poseSeq
			if (a.f.IsKey || a.f.IsLTRRefresh) && s.lossGen[a.f.Eye] == a.genBefore {
				s.eyeNeedsIDR[a.f.Eye] = false
				// Recovery episode over for this eye: restore its solo budget.
				s.soloCount[a.f.Eye] = 0
				s.lastSoloIDR[a.f.Eye] = time.Time{}
			}
		}
	}
	s.mu.Unlock()
	for _, a := range admitted {
		s.framesSent[a.f.Eye].Add(1)
	}
}
