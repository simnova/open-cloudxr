package transport

import (
	"context"
	"math"
	"time"

	"github.com/quic-go/webtransport-go"

	"github.com/simnova/open-cloudxr/internal/controller"
	"github.com/simnova/open-cloudxr/internal/encoder"
)

func (s *Server) aimdLoop() {
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	initBps := uint32(s.cfg.BitrateMbpsPerEye) * 1_000_000
	curBps := initBps
	lastSentBps := initBps
	floorBps := max(uint32(12_000_000), initBps/2)
	var prevDrops uint64
	var cleanTicks int
	var minRttMs float64
	var lastSessGen uint64
	gHat := math.Max(200e6, float64(s.cfg.BitrateMbpsPerEye)*3.5e6)
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
		}
		nowMs := float64(time.Since(s.start).Microseconds()) / 1000.0
		curDrops := s.netDrops[0].Load() + s.netDrops[1].Load()
		netDrop := curDrops > prevDrops
		prevDrops = curDrops
		if netDrop {
			cleanTicks = 0
		} else {
			cleanTicks++
		}

		aimdBackoff := false
		s.mu.Lock()
		connected := s.sess != nil
		if s.sessGen != lastSessGen {
			// New headset session: the previous client's Wi-Fi RTT floor
			// must not pin this session's congestion baseline.
			minRttMs = 0
			lastSessGen = s.sessGen
		}
		hasFeedback := s.hasLastFb
		fb := s.lastFb
		var nextBps uint32
		if connected {
			if hasFeedback {
				// Separate baseline Wi-Fi RTT from real queuing inflation (Copa/BBR style):
				// track session minRttMs so healthy 40-75 ms Wi-Fi never pins AIMD at 8 Mbps,
				// and only glide bitrate down on actual loss or severe >65 ms queuing inflation.
				rttMs := fb.RttMs()
				if rttMs <= 0 {
					rttMs = 10.0
				}
				if minRttMs <= 0 || rttMs < minRttMs {
					minRttMs = rttMs
				} else {
					minRttMs += 0.005 // gentle 0.05 ms/s upward relaxation
				}
				congestionAgeMs := 0.0
				if cleanTicks < 30 {
					// Only apply delay-based glide when drops also occurred recently (<3 s).
					congestionAgeMs = math.Max(0, (rttMs-minRttMs)-55.0)
				} else if rttMs-minRttMs > 95.0 {
					congestionAgeMs = (rttMs - minRttMs) - 75.0
				}
				loss := fb.LossFlags&(controller.LossDecoderError|controller.LossIncompleteAU) != 0 ||
					netDrop
				// Mirror the controller's own backoff predicate (loss or
				// queuing age > 16 ms) for the read-only Wi-Fi badge.
				aimdBackoff = loss || congestionAgeMs > 16
				s.ctrl.Tick10Hz(nowMs, gHat, congestionAgeMs, 0, loss)
				s.lastCtrlState = s.ctrl.State().String()
				nextBps = uint32(s.ctrl.BEye())
			} else {
				// Without 48B feedback datagrams, pace cleanly from live QUIC stream drops:
				// multiplicative 0.85x backoff on loss, gentle +5%/s recovery after 2s drop-free.
				if netDrop {
					aimdBackoff = true
					curBps = max(floorBps, uint32(float64(curBps)*0.85))
					s.lastCtrlState = "RECOVERY"
				} else {
					if cleanTicks >= 20 && curBps < initBps {
						curBps = min(initBps, uint32(float64(curBps)*1.005))
					}
					s.lastCtrlState = "TRACK"
				}
				nextBps = curBps
			}
		} else {
			minRttMs = 0
		}
		s.mu.Unlock()
		if !connected || nextBps == 0 {
			continue
		}
		s.targetBitrateBps.Store(nextBps)
		// Read-only clinical Wi-Fi badge: hysteresis over the same 10 Hz AIMD
		// signal. Runs on the rate-control goroutine, never the 90 Hz path.
		s.wifiHealth.observe(time.Now(), nextBps, aimdBackoff)
		if s.cfg.OnBitrateUpdate != nil {
			diff := int64(nextBps) - int64(lastSentBps)
			if diff < 0 {
				diff = -diff
			}
			thresh := max(int64(500_000), int64(lastSentBps)/25) // >= 4% or 500 kbps
			if diff >= thresh {
				lastSentBps = nextBps
				s.cfg.OnBitrateUpdate(nextBps)
			}
		}
	}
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
	_ = str.SetWriteDeadline(time.Now().Add(timeout))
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
