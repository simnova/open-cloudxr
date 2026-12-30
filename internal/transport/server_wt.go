package transport

import (
	"crypto/tls"
	"net/http"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"

	"github.com/simnova/open-cloudxr/internal/controller"
)

func (s *Server) buildWebTransportServer() {
	// HTTP/3 WebTransport server.
	wtMux := http.NewServeMux()
	wtMux.HandleFunc("/q72b", s.handleWebTransport)

	const win = 8 << 20
	s.wtSrv = &webtransport.Server{
		H3: &http3.Server{
			Handler: wtMux,
			TLSConfig: &tls.Config{
				GetCertificate: s.getCertificate,
				NextProtos:     []string{"h3"},
			},
			QUICConfig: &quic.Config{
				EnableDatagrams:                true,
				KeepAlivePeriod:                5 * time.Second,
				MaxIdleTimeout:                 30 * time.Second,
				InitialConnectionReceiveWindow: win,
				MaxConnectionReceiveWindow:     4 * win,
				InitialStreamReceiveWindow:     win,
				MaxStreamReceiveWindow:         2 * win,
			},
		},
		CheckOrigin: s.checkOrigin,
	}
}

// SendHaptic transmits a 20-byte Q72H controller haptic pulse datagram to the
// connected headset without heap allocations.
//
// The server is the sole authority for the Q72H sequence number: h.Seq is
// overwritten from one server-wide atomic counter (starting at 1) and any
// caller-supplied Seq is ignored. The viewer drops a pulse whose seq is not
// higher than the last one seen for that hand, so numbering pulses here —
// rather than in the page shim, the dashboard test-pulse handler, or any
// other caller, each of which restarts or derives its counter independently
// (e.g. a --url page reload restarting at 0) — guarantees every delivered
// pulse is strictly increasing for the lifetime of the server. The counter
// wraps past math.MaxUint32 to 1, skipping 0.
func (s *Server) SendHaptic(h HapticDatagram) bool {
	s.mu.RLock()
	sess := s.sess
	s.mu.RUnlock()
	if sess == nil {
		return false
	}
	for {
		h.Seq = s.hapticSeq.Add(1)
		if h.Seq != 0 {
			break
		}
	}
	pkt, err := EncodeQ72H(h)
	if err != nil {
		return false
	}
	if sendErr := sess.SendDatagram(pkt[:]); sendErr != nil {
		return false
	}
	s.hapticsSent.Add(1)
	return true
}

// SendAudioDownlink transmits one Q72A speaker audio datagram to the active
// WebTransport headset session without blocking or heap allocations.
func (s *Server) SendAudioDownlink(hdr AudioHeader, payload []byte) bool {
	s.mu.RLock()
	sess := s.sess
	s.mu.RUnlock()
	if sess == nil {
		return false
	}
	var pkt [1200]byte
	n, err := EncodeQ72A(&pkt, hdr, payload)
	if err != nil {
		return false
	}
	if sendErr := sess.SendDatagram(pkt[:n]); sendErr != nil {
		return false
	}
	s.audioDownPackets.Add(1)
	return true
}

// KickSession disconnects the active headset, if any, and returns the new
// session generation. The generation is bumped (and s.sess cleared) under
// s.mu BEFORE CloseWithError, so every in-flight Q72M/Q72P datagram from the
// kicked client is dropped by the existing sessGen guards and can never reach
// the mic sink or pose state. CloseWithError runs outside the lock because it
// may block on QUIC bookkeeping.
//
// Close code 1 is treated as fatal ("replaced"/takeover) by the viewer
// watchdog: the kicked headset does NOT auto-reconnect and cleanly shows the
// one-tap "Resume VR" affordance.
func (s *Server) KickSession() (uint64, bool) {
	s.mu.Lock()
	sess := s.sess
	if sess == nil {
		s.mu.Unlock()
		return 0, false
	}
	s.sess = nil
	s.sessGen++
	gen := s.sessGen
	s.sessStartedAt.Store(0)
	s.resetSessionLTRCounters()
	s.dropWindow.reset(s.sessGen)
	s.mu.Unlock()

	_ = sess.CloseWithError(1, "kicked by clinician")
	// Clear the live meter so no ghost level survives the disconnect. The mute
	// latch is intentionally kept: a clinician mute applies to the next headset.
	s.SetMicRMS(0)
	s.wifiHealth.reset()
	return gen, true
}

// remoteForLog formats a client address for connect/disconnect/takeover log
// lines. Under --no-trace clinical privacy mode (DisableTrace) the address is
// replaced with "[redacted]" so logs never identify a headset or site. This is
// only called on session setup/teardown, never on the 90 Hz hot path.
func (s *Server) remoteForLog(remote string) string {
	if s.cfg.DisableTrace {
		return "[redacted]"
	}
	return remote
}

func (s *Server) handleWebTransport(w http.ResponseWriter, r *http.Request) {
	// Origin allowlist first: a foreign page must be rejected BEFORE Upgrade
	// and before touching s.sess (which a valid upgrade would replace).
	if !s.originAllowed(r.Header.Get("Origin")) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	// Auth before Upgrade and before touching s.sess: a bad-token attempt
	// must never kick (or replace) a live headset session.
	if !s.authorize(w, r, s.checkStreamAuth) {
		return
	}
	sess, err := s.wtSrv.Upgrade(w, r)
	if err != nil {
		s.log.Warn("webtransport upgrade failed", "remote", s.remoteForLog(r.RemoteAddr), "err", err)
		return
	}

	s.log.Info("viewer connected", "remote", s.remoteForLog(sess.RemoteAddr().String()))
	s.mu.Lock()
	old := s.sess
	s.sess = sess
	s.sessGen++
	sessGen := s.sessGen
	s.sessStartedAt.Store(time.Now().UnixMilli())
	s.resetSessionLTRCounters()
	s.dropWindow.reset(s.sessGen)
	s.sessFirstPose = false
	s.hasPose = false
	s.hasInput = false
	// Fresh session: no ghost mic level from the previous headset may
	// survive into this one. Cleared under s.mu, before any datagram
	// from the new session is read; the mute latch is kept.
	s.SetMicRMS(0)
	s.latestPose = PoseDatagram{}
	s.latestInput = InputDatagram{}
	s.captureLaw.Reset()
	s.lastPredShift = [3]float32{}
	s.lastOverscan = [2]float32{}
	s.resetFeedbackLocked()
	s.prevSeq = [2]uint32{}
	s.eyeNeedsIDR = [2]bool{true, true}
	s.soloCount = [2]uint8{}
	s.lastSoloIDR = [2]time.Time{}
	// Keep s.nextPoseSeq strictly monotonic across reconnects so no in-flight
	// encoder pair can ever jump prevSeq ahead of subsequent post-connect frames.
	s.lastIDRTime = time.Now()
	for eye := 0; eye < 2; eye++ {
		for {
			select {
			case <-s.sendCh[eye]:
			default:
				goto drained
			}
		}
	drained:
	}
	s.mu.Unlock()

	// Fresh headset session: the previous link's congestion verdict must not
	// color the new one.
	s.wifiHealth.reset()

	// Close the replaced session OUTSIDE s.mu: CloseWithError may block on
	// QUIC bookkeeping and must never stall the 90 Hz pose/input paths that
	// need s.mu. The new session is already installed above.
	if old != nil && old != sess {
		_ = old.CloseWithError(1, "replaced by newer client")
	}

	// Fire the connect-time IDR only if this session was not itself already
	// replaced by an even newer client during the swap/close above.
	s.mu.RLock()
	stillCurrent := s.sess == sess
	s.mu.RUnlock()
	if stillCurrent && s.cfg.OnIDRRequest != nil {
		s.cfg.OnIDRRequest()
	}
	select {
	case s.poseNotify <- struct{}{}:
	default:
	}

	defer func() {
		s.mu.Lock()
		current := s.sess == sess
		if current {
			s.sess = nil
			s.sessStartedAt.Store(0)
			// No link: drop the mic meter so no ghost level survives the
			// disconnect (the mute latch is kept). Done under s.mu with
			// the current check so a racing takeover's fresh level,
			// installed under the same lock, cannot be cleared here.
			s.SetMicRMS(0)
		}
		s.mu.Unlock()
		if current {
			// No link: clear the derived Wi-Fi badge so it cannot stay amber
			// after the headset is gone. A takeover keeps the new session's state.
			s.wifiHealth.reset()
			// Likewise drop the last session's recent-drop window so an
			// idle server never reports its final loss burst as current.
			s.dropWindow.reset(sessGen)
		}
		s.log.Info("viewer disconnected", "remote", s.remoteForLog(sess.RemoteAddr().String()))
	}()

	for {
		dg, err := sess.ReceiveDatagram(s.ctx)
		if err != nil {
			return
		}
		s.onDatagram(sess, sessGen, dg)
	}
}

// InjectPose feeds a recorded 90 Hz 6-DoF trace pose directly into CaptureLaw
// and live rendering (--replay-trace mode) so real human stress movements can be
// streamed live over Wi-Fi to Quest 3 across any scene.
func (s *Server) InjectPose(pose PoseDatagram) {
	s.replayPoseActive.Store(true)
	// Replay poses are locally generated in order, never reordered by the
	// network: skip the stale-seq drop applied to headset datagrams.
	s.handlePoseInternal(s.currentSessGen(), pose, false)
}

func (s *Server) handleClientIDRFlag(sessGen uint64, flags uint32) {
	if flags&PoseFlagIDRRequest == 0 || s.cfg.OnIDRRequest == nil {
		return
	}
	now := time.Now()
	need := false
	s.mu.Lock()
	if sessGen != s.sessGen {
		s.mu.Unlock()
		return
	}
	if now.Sub(s.lastIDRTime) >= 1500*time.Millisecond {
		s.lastIDRTime = now
		s.eyeNeedsIDR = [2]bool{true, true}
		s.lossGen[0]++
		s.lossGen[1]++
		s.soloCount = [2]uint8{}
		s.lastSoloIDR = [2]time.Time{}
		s.drainSendChLocked(0)
		s.drainSendChLocked(1)
		need = true
	}
	s.mu.Unlock()
	if need {
		s.cfg.OnIDRRequest()
	}
}

func (s *Server) onDatagram(sess *webtransport.Session, sessGen uint64, dg []byte) {
	// Every state-mutating branch below re-checks sessGen against
	// s.sessGen under the already-held s.mu (handlePose / latestInput /
	// feedback locks): a datagram already in flight when a newer client
	// replaced this session can never clobber the new session's
	// CaptureLaw, pose, input, or feedback state.
	switch {
	case IsLTRDatagram(dg):
		ltr, err := DecodeQ72L(dg)
		if err != nil {
			return
		}
		s.mu.RLock()
		current := sessGen == s.sessGen
		s.mu.RUnlock()
		if !current {
			return
		}
		s.incLTRAck()
		if s.cfg.OnLTRAck != nil {
			s.cfg.OnLTRAck(int(ltr.Eye), ltr.Token)
		}
		return

	case IsRTTPing(dg):
		_ = sess.SendDatagram(dg)

	case IsAudioUplink(dg):
		hdr, payload, err := DecodeQ72M(dg)
		if err != nil {
			return
		}
		// Hold s.mu across the sessGen check AND the decision to dispatch so
		// a replaced headset's in-flight Q72M datagram can never reach
		// OnMicAudio (--mic-out / bridge mic injection). The payload is
		// copied under the lock and the callback runs after unlocking.
		s.mu.Lock()
		if sessGen != s.sessGen {
			s.mu.Unlock()
			return
		}
		s.audioMicPackets.Add(1)
		s.audioMicLastCodec.Store(uint32(hdr.Codec))
		// Muted packets count as received (above) but never as voiced or
		// written: their samples are dropped before any sink.
		muted := s.audioMicMuted.Load()
		if !muted {
			if hdr.Flags&AudioFlagVAD != 0 {
				s.audioMicVoicedPackets.Add(1)
			}
			s.audioMicBytesWritten.Add(uint64(len(payload)))
		}
		micCb := s.cfg.OnMicAudio
		if muted {
			// Phase 8 clinician mute: drop the samples before the mic-out
			// sink, URL bridge, or spatial mixer can consume them, and zero
			// the live meter. One atomic load, no payload copy, no lock.
			s.audioMicRmsBits.Store(0)
			micCb = nil
		}
		var micPayload []byte
		if micCb != nil {
			micPayload = append([]byte(nil), payload...)
		}
		s.mu.Unlock()
		if micCb != nil {
			micCb(hdr, micPayload)
		}
		// Track 2: fan the frame out to /api/mic/stream subscribers. When
		// muted this publishes a correctly-sized silence chunk (micCb stays
		// nil above, so MicSink/bridge/spatial remain untouched) and skips
		// all work when nobody is subscribed. Runs after unlock, holds only
		// the hub lock briefly, and never does HTTP I/O.
		//
		// The mute decision is authoritative for fan-out: if mute was set
		// after the receive-path snapshot but before publish (e.g. the
		// OnMicAudio callback observed the mute and dropped the local sink),
		// re-read so live PCM never reaches /api/mic/stream on that race.
		s.publishQ72MToMicStream(hdr, payload, muted || s.audioMicMuted.Load())

	case len(dg) == CombinedLen:
		pose, in, err := DecodeCombined(dg)
		if err != nil {
			return
		}
		s.mu.Lock()
		if sessGen != s.sessGen {
			s.mu.Unlock()
			return
		}
		if !s.hasInput || !seqIsOlder(in.Seq, s.latestInput.Seq) {
			s.inputsReceived.Add(1)
			s.latestInput = in
			s.hasInput = true
		}
		s.mu.Unlock()
		if s.replayPoseActive.Load() {
			s.handleClientIDRFlag(sessGen, pose.Flags)
		} else {
			s.handlePose(sessGen, pose)
		}

	case len(dg) == PoseLen:
		pose, err := DecodePose(dg)
		if err != nil {
			return
		}
		if s.replayPoseActive.Load() {
			s.handleClientIDRFlag(sessGen, pose.Flags)
		} else {
			s.handlePose(sessGen, pose)
		}

	case len(dg) == InputLen:
		in, err := DecodeInput(dg)
		if err != nil {
			return
		}
		s.mu.Lock()
		if sessGen != s.sessGen {
			s.mu.Unlock()
			return
		}
		if !s.hasInput || !seqIsOlder(in.Seq, s.latestInput.Seq) {
			s.inputsReceived.Add(1)
			s.latestInput = in
			s.hasInput = true
		}
		s.mu.Unlock()

	case len(dg) == controller.FeedbackSize:
		fb, err := controller.UnmarshalFeedbackAlloc(dg)
		if err != nil {
			return
		}
		gaze, _ := controller.DecodeGazeTrailer(dg)

		nowMs := float64(time.Since(s.start).Microseconds()) / 1000.0
		s.mu.Lock()
		if sessGen != s.sessGen {
			s.mu.Unlock()
			return
		}
		s.feedbackPackets.Add(1)
		s.noteFeedbackLocked(fb, nowMs)
		s.captureLaw.ObserveRTT(fb.RttMs())
		s.captureLaw.ObservePhotonAge(fb.AgeAtDrawMs())
		s.ctrl.OnFeedback(fb, nowMs)
		fovDec := s.fovPol.Step(controller.FovInput{
			NowMs:        nowMs,
			HeadYawDps:   fb.YawRateDps(),
			BitrateMbps:  s.ctrl.BEye() / 1e6,
			ForceUniform: s.cfg.FoveationMode == "off",
			Gaze:         gaze,
		})
		s.lastCtrlState = s.ctrl.State().String()
		s.lastFovTier = fovDec.Tier
		// Keep encode k locked to the negotiated session constant (0.40 or 0.0) so
		// Quest's GLSL Möbius unwarp shader matches Metal encode with 0.000 px swim
		// across still, sway, and rapid head turns (Q72F v1 carries no per-frame k).
		s.lastFovK = s.initFovK
		s.mu.Unlock()
	}
}

// Pose-flag IDR cooldown (Phase 7). On a healthy link the original 600 ms
// cooldown is untouched; below 8 Mbps/eye (congested hospital Wi-Fi) pose-flag
// IDR requests are throttled to one per 2 s so keyframe bursts cannot
// re-trigger a loss storm.
const (
	idrCooldownHealthy   = 600 * time.Millisecond
	idrCooldownCongested = 2000 * time.Millisecond
	idrCongestedBelowBps = 8_000_000
)

// poseIDRCooldown returns the pose-flag IDR cooldown for the current per-eye
// target bitrate: 600 ms at >= 8 Mbps/eye (healthy), 2000 ms below it.
func (s *Server) poseIDRCooldown() time.Duration {
	if s.targetBitrateBps.Load() < idrCongestedBelowBps {
		return idrCooldownCongested
	}
	return idrCooldownHealthy
}

// seqIsOlder reports whether newSeq predates lastSeq in uint32 wrap
// arithmetic. The viewer increments pose seq by 1 per sample, wrapping from
// 0xffffffff to 1 (never 0), and input seq follows the same rule, so the
// signed difference is negative exactly for older sequences — including
// across the wrap, where seq 1 correctly follows 0xffffffff. Allocation-free.
func seqIsOlder(newSeq, lastSeq uint32) bool {
	return int32(newSeq-lastSeq) < 0
}

// requestIDRLocked records a paired-eye IDR request when the cooldown has
// elapsed and reports whether OnIDRRequest must be called (after unlocking).
// The caller must hold s.mu.
func (s *Server) requestIDRLocked(now time.Time, cooldown time.Duration) bool {
	if s.cfg.OnIDRRequest == nil || now.Sub(s.lastIDRTime) < cooldown {
		return false
	}
	s.lastIDRTime = now
	s.eyeNeedsIDR = [2]bool{true, true}
	s.lossGen[0]++
	s.lossGen[1]++
	s.soloCount = [2]uint8{}
	s.lastSoloIDR = [2]time.Time{}
	s.drainSendChLocked(0)
	s.drainSendChLocked(1)
	return true
}

// handlePose applies a headset-received pose, dropping sequences older than
// the newest accepted one in this session (QUIC datagrams can reorder).
func (s *Server) handlePose(sessGen uint64, pose PoseDatagram) {
	s.handlePoseInternal(sessGen, pose, true)
}

func (s *Server) handlePoseInternal(sessGen uint64, pose PoseDatagram, dropStaleSeq bool) {
	// Drop non-finite poses before any state change: a NaN/Inf in any matrix
	// float or SampleMs would otherwise poison CaptureLaw permanently and
	// be recorded in latestPose/the trace. Allocation-free scan.
	if !finiteFloat64(pose.SampleMs) {
		return
	}
	for i := range pose.Mats {
		if !finiteFloat32(pose.Mats[i]) {
			return
		}
	}
	now := time.Now()
	var c2wL [16]float32
	copy(c2wL[:], pose.Mats[0:16])

	needIDR := false
	s.mu.Lock()
	if sessGen != s.sessGen {
		// Stale pre-swap datagram from the replaced session: drop it
		// before it can touch CaptureLaw, latestPose, or counters.
		s.mu.Unlock()
		return
	}
	if dropStaleSeq && s.hasPose && seqIsOlder(pose.Seq, s.latestPose.Seq) {
		// Late/out-of-order datagram: leave latestPose, CaptureLaw, trace
		// and counters untouched so the next picture is not drawn from an
		// old head position (or a reversed velocity) for a frame. An IDR
		// flag on the dropped pose is still honoured, with the existing
		// cooldown, so a keyframe request is never lost to reordering.
		if pose.Flags&PoseFlagIDRRequest != 0 {
			needIDR = s.requestIDRLocked(now, s.poseIDRCooldown())
		}
		s.mu.Unlock()
		if needIDR {
			s.cfg.OnIDRRequest()
		}
		return
	}
	n := s.posesReceived.Add(1)
	s.captureLaw.ObservePose(c2wL, pose.SampleMs, now)
	s.latestPose = pose
	s.hasPose = true
	s.ctrl.NoteAlive(float64(now.Sub(s.start).Microseconds()) / 1000.0)
	// Trigger an immediate IDR on the first live XR pose only if the connect-time
	// IDR was > 500 ms ago (avoids double-bumping CodecEpoch 37 ms after connect
	// while the initial IDR pair is still in flight across Wi-Fi).
	if !s.sessFirstPose {
		s.sessFirstPose = true
		needIDR = s.requestIDRLocked(now, 500*time.Millisecond)
	} else if pose.Flags&PoseFlagIDRRequest != 0 {
		needIDR = s.requestIDRLocked(now, s.poseIDRCooldown())
	}
	var traceSample TraceSample
	recordTrace := s.trace != nil
	if recordTrace {
		vel := s.captureLaw.SmoothedVel()
		traceSample = TraceSample{
			TMs:        float64(now.Sub(s.start).Microseconds()) / 1000.0,
			Seq:        pose.Seq,
			SampleMs:   pose.SampleMs,
			Flags:      pose.Flags,
			Vel:        [3]float32{float32(vel[0]), float32(vel[1]), float32(vel[2])},
			AngDps:     float32(s.captureLaw.SmoothedRateDps()),
			PredShift:  s.lastPredShift,
			Overscan:   s.lastOverscan,
			BitrateBps: s.targetBitrateBps.Load(),
			FovK:       float32(s.lastFovK),
		}
		if s.hasLastFb {
			traceSample.RttMs = float32(s.lastFb.RttMs())
		}
		copy(traceSample.C2WL[:], pose.Mats[0:16])
		copy(traceSample.ProjL[:], pose.Mats[16:32])
		copy(traceSample.C2WR[:], pose.Mats[32:48])
		copy(traceSample.ProjR[:], pose.Mats[48:64])
	}
	s.mu.Unlock()
	if n == 1 && !s.cfg.DisableTrace {
		// Clinical privacy (--no-trace): never log headset c2w/projection.
		s.log.Info("first headset pose received",
			"seq", pose.Seq,
			"c2wL0", pose.Mats[0], "c2wL5", pose.Mats[5], "c2wL10", pose.Mats[10],
			"projL0", pose.Mats[16], "projL5", pose.Mats[21], "projL8", pose.Mats[24], "projL9", pose.Mats[25], "projL10", pose.Mats[26], "projL11", pose.Mats[27], "projL14", pose.Mats[30], "projL15", pose.Mats[31])
	}
	select {
	case s.poseNotify <- struct{}{}:
	default:
	}
	if recordTrace {
		s.trace.Record(traceSample)
	}
	if needIDR {
		s.cfg.OnIDRRequest()
	}
}
