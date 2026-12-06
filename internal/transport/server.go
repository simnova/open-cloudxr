package transport

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"

	"github.com/simnova/open-cloudxr/internal/controller"
	"github.com/simnova/open-cloudxr/internal/encoder"
	"github.com/simnova/open-cloudxr/internal/viewer"
)

// ServerConfig configures the unified HTTP viewer + HTTP/3 WebTransport server.
type ServerConfig struct {
	HTTPAddr          string // TCP address for embedded WebXR viewer + /api/status (e.g. ":8080")
	WTAddr            string // UDP address for WebTransport /q72b stream (e.g. ":4433")
	Width             uint16 // encoded eye width (default 1792)
	Height            uint16 // encoded eye height (default 1792)
	BitrateMbpsPerEye int    // initial per-eye target bitrate (default 15)
	FoveationMode     string // "auto", "off", "fixed", "eye"
	AudioSource       string // "spatial", "system-tap", "url-bridge", "off"
	SceneLabel        string // optional scene/URL label stamped into trace metadata
	RecordTracePath   string // optional continuous 90 Hz 6-DoF trace output (.jsonl or .jsonl.gz)
	TraceSnapshotDir  string // default directory for POST /api/trace/save snapshots
	Logger            *slog.Logger
	OnIDRRequest      func()                              // invoked when a viewer requests an immediate paired keyframe
	OnEyeIDR          func(eye int)                       // optional single-eye IDR recovery hook (falls back to OnIDRRequest)
	OnBitrateUpdate   func(bpsPerEye uint32)              // optional 10 Hz AIMD bitrate update hook
	OnMicAudio        func(AudioHeader, []byte)           // invoked on incoming Q72M Quest microphone datagrams
	OnSwitchURL       func(rawURL string) (string, error) // optional live --url hot-switch hook for /api/switch-url
	// OnRenderScale pushes a --url DRS command. setScale applies scalePct
	// (50..125). autoMode < 0 leaves Auto-DRS unchanged; 0=off, 1=on,
	// 2=paused (manual latch). Nil unless --url mode is active.
	OnRenderScale    func(scalePct uint16, setScale bool, autoMode int) bool
	ActiveURL        func() string // optional active external URL reporter for /api/status
	URLBridgeHandler http.Handler  // optional /api/url-bridge WebSocket handler for --url mode
}

// StatusSnapshot is served at GET /api/status for the WebXR viewer and tooling.
type StatusSnapshot struct {
	Version          string    `json:"version"`
	CertHash         string    `json:"certHash"`
	WebTransportURL  string    `json:"webtransportURL"`
	PairingURLs      []string  `json:"pairingURLs"`
	ActiveURL        string    `json:"activeURL,omitempty"`
	CanSwitchURL     bool      `json:"canSwitchURL"`
	RenderScalePct   uint16    `json:"renderScalePct"`
	AutoDRS          string    `json:"autoDRS,omitempty"` // off | on | paused (--url only)
	HostFPS          float64   `json:"hostFPS,omitempty"` // shim 1s sliding window, not lifetime
	HostGpuMsP50     float64   `json:"hostGpuMsP50,omitempty"`
	HostGpuMsP90     float64   `json:"hostGpuMsP90,omitempty"`
	Connected        bool      `json:"connected"`
	PosesReceived    uint64    `json:"posesReceived"`
	InputsReceived   uint64    `json:"inputsReceived"`
	FeedbackPackets  uint64    `json:"feedbackPackets"`
	FramesSent       [2]uint64 `json:"framesSent"`
	FramesDropped    [2]uint64 `json:"framesDropped"`
	AudioDownPackets uint64    `json:"audioDownPackets"`
	AudioMicPackets  uint64    `json:"audioMicPackets"`
	AudioSource      string    `json:"audioSource,omitempty"`
	HapticsSent      uint64    `json:"hapticsSent"`
	TargetBitrateBps uint32    `json:"targetBitrateBps"`
	ControllerState  string    `json:"controllerState"`
	FoveationTier    uint8     `json:"foveationTier"`
	FoveationK       float64   `json:"foveationK"`
}

type pairSnapshot struct {
	pairID   uint64
	poseSeq  uint32
	sampleMs float64
	c2w      [2][16]float32
	proj     [2][16]float32
}

// Server hosts both the embedded WebXR viewer (HTTP/1.1) and the low-latency
// stereo HEVC WebTransport server (HTTP/3 over QUIC).
type Server struct {
	cfg     ServerConfig
	log     *slog.Logger
	cert    *EphemeralCert
	httpSrv *http.Server
	httpLn  net.Listener
	wtSrv   *webtransport.Server
	udpConn *net.UDPConn

	ctrl   *controller.Controller
	fovPol *controller.FovController
	trace  *TraceRecorder
	start  time.Time

	mu               sync.RWMutex
	sess             *webtransport.Session
	latestPose       PoseDatagram
	hasPose          bool
	latestInput      InputDatagram
	hasInput         bool
	sessFirstPose    bool
	prevPoseTime     time.Time
	prevSampleMs     float64
	prevFwd          [3]float64
	prevPos          [3]float64
	smoothedRateDps  float64
	smoothedYawDps   float64 // signed head yaw rate (+right, deg/s)
	smoothedPitchDps float64 // signed head pitch rate (+up, deg/s)
	smoothedYawAcc   float64 // smoothed yaw acceleration magnitude (deg/s^2)
	smoothedPitchAcc float64 // smoothed pitch acceleration magnitude (deg/s^2)
	smoothedVel      [3]float64
	smoothedLatMps   float64
	rttEmaS          float64 // smoothed measured RTT in seconds for adaptive lead & overscan
	heldOx           float64 // instant-rise / smooth-decay overscan X to prevent whip-pan tail clips
	heldOy           float64 // instant-rise / smooth-decay overscan Y
	lastPredShift    [3]float32
	lastOverscan     [2]float32
	lastIDRTime      time.Time
	nextPoseSeq      uint32
	pairMeta         [256]pairSnapshot
	prevSeq          [2]uint32
	eyeNeedsIDR      [2]bool
	sendCh           [2]chan encoder.EncodedFrame
	lastCtrlState    string
	lastFovTier      uint8
	lastFovK         float64
	lastFb           controller.Feedback
	hasLastFb        bool
	posesReceived    atomic.Uint64
	inputsReceived   atomic.Uint64
	feedbackPackets  atomic.Uint64
	framesSent       [2]atomic.Uint64
	framesDropped    [2]atomic.Uint64
	netDrops         [2]atomic.Uint64 // actual QUIC open/write/close drops (excludes IDR-wait P discards)
	audioDownPackets atomic.Uint64
	audioMicPackets  atomic.Uint64
	hapticsSent      atomic.Uint64
	targetBitrateBps atomic.Uint32
	renderScalePct   atomic.Uint32
	autoDRS          atomic.Uint32 // 0 off, 1 on, 2 paused
	hostFPSX10       atomic.Uint32
	hostP50X10       atomic.Uint32
	hostP90X10       atomic.Uint32
	autoDRSHold      time.Time // ignore stale 0x07 mode echo until this
	scaleHold        time.Time
	scaleWant        uint16

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

// NewServer prepares the ephemeral TLS certificate, controller, and servers.
// Call Start(ctx) to bind ports and begin serving.
func NewServer(cfg ServerConfig) (*Server, error) {
	if cfg.HTTPAddr == "" {
		cfg.HTTPAddr = ":8080"
	}
	if cfg.WTAddr == "" {
		cfg.WTAddr = ":4433"
	}
	if cfg.Width == 0 {
		cfg.Width = 1792
	}
	if cfg.Height == 0 {
		cfg.Height = 1792
	}
	if cfg.BitrateMbpsPerEye == 0 {
		cfg.BitrateMbpsPerEye = 15
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}

	endpoints := DiscoverLANEndpoints()
	ips := make([]net.IP, 0, len(endpoints))
	for _, ep := range endpoints {
		ips = append(ips, ep.IP)
	}
	cert, err := GenerateEphemeralCert(ips, 7)
	if err != nil {
		return nil, err
	}

	ctrlCfg := controller.CtrlConfig{
		BInit:    float64(cfg.BitrateMbpsPerEye) * 1e6,
		BCeilMax: float64(cfg.BitrateMbpsPerEye) * 1e6,
	}
	ctrl := controller.NewController(controller.Capability{
		DualEngineParallel: true,
		BaseFrameQP:        true,
		StillMaxQP:         true,
	}, ctrlCfg)
	ctrl.ProbeComplete(0)

	fovCfg := controller.DefaultFovConfig()
	switch cfg.FoveationMode {
	case "off":
		fovCfg.AllowFixed = false
		fovCfg.AllowEyeTracked = false
	case "fixed":
		fovCfg.AllowFixed = true
		fovCfg.AllowEyeTracked = false
	case "eye", "auto", "":
		fovCfg.AllowFixed = true
		fovCfg.AllowEyeTracked = true
	}
	fovPol := controller.NewFovController(fovCfg)
	initFovTier := uint8(0)
	initFovK := 0.0
	if cfg.FoveationMode != "off" {
		// Analytical Möbius ray-gen (Tier 1 fixed k=0.40): 1.40x linear / 1.96x foveal
		// pixel area with zero extra GPU pass and exact fp32 WebGL2 unwarp on Quest 3.
		initFovTier = controller.FovTierAdaptiveFixed
		initFovK = 0.40
	}

	traceRec, err := NewTraceRecorder(DefaultTraceRingCapacity, TraceMeta{
		Version: "0.1.0",
		Width:   cfg.Width,
		Height:  cfg.Height,
		Bitrate: cfg.BitrateMbpsPerEye,
		Scene:   cfg.SceneLabel,
	}, cfg.RecordTracePath)
	if err != nil {
		return nil, err
	}

	srv := &Server{
		cfg:           cfg,
		log:           cfg.Logger,
		cert:          cert,
		ctrl:          ctrl,
		fovPol:        fovPol,
		trace:         traceRec,
		start:         time.Now(),
		lastCtrlState: ctrl.State().String(),
		lastFovTier:   initFovTier,
		lastFovK:      initFovK,
		sendCh: [2]chan encoder.EncodedFrame{
			make(chan encoder.EncodedFrame, 8),
			make(chan encoder.EncodedFrame, 8),
		},
	}
	srv.targetBitrateBps.Store(uint32(cfg.BitrateMbpsPerEye) * 1_000_000)
	srv.renderScalePct.Store(100)
	return srv, nil
}

// CertFingerprint returns the 64-char hex SHA-256 hash pinned by WebTransport clients.
func (s *Server) CertFingerprint() string { return s.cert.FingerprintHex }

// HTTPAddr returns the concrete bound TCP address once Start has succeeded.
func (s *Server) HTTPAddr() string {
	if s.httpLn == nil {
		return ""
	}
	return s.httpLn.Addr().String()
}

// WTAddr returns the concrete bound UDP address once Start has succeeded.
func (s *Server) WTAddr() string {
	if s.udpConn == nil {
		return ""
	}
	return s.udpConn.LocalAddr().String()
}

// PairingURLs returns clickable Quest Browser URLs for every active LAN interface
// (falling back to 127.0.0.1 if no LAN interface is up).
func (s *Server) PairingURLs() []string {
	httpPort := portOf(s.httpLn.Addr())
	wtPort := portOf(s.udpConn.LocalAddr())
	eps := DiscoverLANEndpoints()
	urls := make([]string, 0, len(eps)+1)
	for _, ep := range eps {
		urls = append(urls, PairingURL(ep.IP.String(), httpPort, wtPort, s.cert.FingerprintHex))
	}
	if len(urls) == 0 {
		urls = append(urls, PairingURL("127.0.0.1", httpPort, wtPort, s.cert.FingerprintHex))
	}
	return urls
}

// Start binds both TCP (HTTP viewer) and UDP (HTTP/3 WebTransport) sockets and
// begins serving in background goroutines until Shutdown is called.
func (s *Server) Start(parent context.Context) error {
	httpLn, err := net.Listen("tcp", s.cfg.HTTPAddr)
	if err != nil {
		return fmt.Errorf("transport: listen http %s: %w", s.cfg.HTTPAddr, err)
	}

	udpAddr, err := net.ResolveUDPAddr("udp", s.cfg.WTAddr)
	if err != nil {
		_ = httpLn.Close()
		return fmt.Errorf("transport: resolve udp %s: %w", s.cfg.WTAddr, err)
	}
	udpConn, err := net.ListenUDP("udp", udpAddr)
	if err != nil {
		_ = httpLn.Close()
		return fmt.Errorf("transport: listen udp %s: %w", s.cfg.WTAddr, err)
	}

	s.httpLn = httpLn
	s.udpConn = udpConn
	s.ctx, s.cancel = context.WithCancel(parent)

	// HTTP/1.1 viewer + status server.
	httpMux := http.NewServeMux()
	httpMux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok\n"))
	})
	httpMux.HandleFunc("/api/status", s.handleStatus)
	httpMux.HandleFunc("/api/metrics", s.handleMetrics)
	httpMux.HandleFunc("/api/switch-url", s.handleSwitchURL)
	httpMux.HandleFunc("/api/bitrate", s.handleBitrate)
	httpMux.HandleFunc("/api/render-scale", s.handleRenderScale)
	httpMux.HandleFunc("/api/test-haptic", s.handleTestHaptic)
	httpMux.HandleFunc("/api/trace/status", s.handleTraceStatus)
	httpMux.HandleFunc("/api/trace/save", s.handleTraceSave)
	httpMux.HandleFunc("/dashboard", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/dashboard.html", http.StatusFound)
	})
	if s.cfg.URLBridgeHandler != nil {
		httpMux.Handle("/api/url-bridge", s.cfg.URLBridgeHandler)
	}
	httpMux.Handle("/", viewer.Handler())

	s.httpSrv = &http.Server{
		Handler:           httpMux,
		ReadHeaderTimeout: 5 * time.Second,
	}

	// HTTP/3 WebTransport server.
	wtMux := http.NewServeMux()
	wtMux.HandleFunc("/q72b", s.handleWebTransport)

	const win = 8 << 20
	s.wtSrv = &webtransport.Server{
		H3: &http3.Server{
			Handler: wtMux,
			TLSConfig: &tls.Config{
				Certificates: []tls.Certificate{s.cert.TLSCert},
				NextProtos:   []string{"h3"},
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
		CheckOrigin: func(*http.Request) bool { return true },
	}

	s.wg.Add(5)
	go func() {
		defer s.wg.Done()
		s.aimdLoop()
	}()
	go func() {
		defer s.wg.Done()
		if err := s.httpSrv.Serve(httpLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
			s.log.Error("http server error", "err", err)
		}
	}()
	go func() {
		defer s.wg.Done()
		if err := s.wtSrv.Serve(udpConn); err != nil && s.ctx.Err() == nil {
			s.log.Error("webtransport server error", "err", err)
		}
	}()
	for eye := 0; eye < 2; eye++ {
		e := eye
		go func() {
			defer s.wg.Done()
			s.sendLoop(e)
		}()
	}

	return nil
}

// Status returns a snapshot of current server + controller metrics.
func (s *Server) Status() StatusSnapshot {
	s.mu.RLock()
	connected := s.sess != nil
	ctrlState := s.lastCtrlState
	fovTier := s.lastFovTier
	fovK := s.lastFovK
	s.mu.RUnlock()

	wtPort := 0
	if s.udpConn != nil {
		wtPort = portOf(s.udpConn.LocalAddr())
	}
	host := "127.0.0.1"
	if eps := DiscoverLANEndpoints(); len(eps) > 0 {
		host = eps[0].IP.String()
	}

	var urls []string
	if s.httpLn != nil && s.udpConn != nil {
		urls = s.PairingURLs()
	}

	activeURL := ""
	if s.cfg.ActiveURL != nil {
		activeURL = s.cfg.ActiveURL()
	}

	return StatusSnapshot{
		Version:          "0.1.0",
		CertHash:         s.cert.FingerprintHex,
		WebTransportURL:  fmt.Sprintf("https://%s:%d/q72b", host, wtPort),
		PairingURLs:      urls,
		ActiveURL:        activeURL,
		CanSwitchURL:     s.cfg.OnSwitchURL != nil,
		RenderScalePct:   uint16(s.renderScalePct.Load()),
		AutoDRS:          s.autoDRSStatus(),
		HostFPS:          float64(s.hostFPSX10.Load()) / 10,
		HostGpuMsP50:     float64(s.hostP50X10.Load()) / 10,
		HostGpuMsP90:     float64(s.hostP90X10.Load()) / 10,
		Connected:        connected,
		PosesReceived:    s.posesReceived.Load(),
		InputsReceived:   s.inputsReceived.Load(),
		FeedbackPackets:  s.feedbackPackets.Load(),
		FramesSent:       [2]uint64{s.framesSent[0].Load(), s.framesSent[1].Load()},
		FramesDropped:    [2]uint64{s.framesDropped[0].Load(), s.framesDropped[1].Load()},
		AudioDownPackets: s.audioDownPackets.Load(),
		AudioMicPackets:  s.audioMicPackets.Load(),
		AudioSource:      s.cfg.AudioSource,
		HapticsSent:      s.hapticsSent.Load(),
		TargetBitrateBps: s.targetBitrateBps.Load(),
		ControllerState:  ctrlState,
		FoveationTier:    fovTier,
		FoveationK:       fovK,
	}
}

// defaultEyeMatrices builds a clean standing 64 mm IPD stereo camera at y=1.6 m
// used before the first headset pose arrives (or in noxr desktop preview).
func defaultEyeMatrices(eye int) (c2w, proj [16]float32) {
	c2w = IdentityMat4()
	if eye == 0 {
		c2w[12] = -0.032
	} else {
		c2w[12] = 0.032
	}
	c2w[13] = 1.60
	// Standard 90-deg vertical/horizontal OpenGL/WebXR perspective (near=0.05, far=100).
	proj = [16]float32{
		1.0, 0, 0, 0,
		0, 1.0, 0, 0,
		0, 0, -1.001, -1.0,
		0, 0, -0.10005, 0,
	}
	return c2w, proj
}

// applyOverscan scales capture projection tangents by (osX, osY) and applies a
// bounded directional frustum shift toward ongoing head rotation so rapid
// whip-pans gain extra coverage in the turn direction without wasting pixels.
// Quest 3's homography uses the stamped capture proj directly, so asymmetric
// P[8]/P[9] shifts unwarp with zero geometric distortion.
func applyOverscan(p [16]float32, osX, osY, shiftX, shiftY float32) [16]float32 {
	if osX > 1.0 {
		p[0] /= osX
		mx := (osX - 1.0) / osX
		maxShiftX := 0.28 * mx
		if shiftX > maxShiftX {
			shiftX = maxShiftX
		} else if shiftX < -maxShiftX {
			shiftX = -maxShiftX
		}
		p[8] += shiftX
	}
	if osY > 1.0 {
		p[5] /= osY
		my := (osY - 1.0) / osY
		maxShiftY := 0.28 * my
		if shiftY > maxShiftY {
			shiftY = maxShiftY
		} else if shiftY < -maxShiftY {
			shiftY = -maxShiftY
		}
		p[9] += shiftY
	}
	return p
}

// PrepareStereoPair snapshots one consistent pose + dynamic angular-velocity
// overscanned capture projection for both eyes and assigns a strictly monotonic
// poseSeq shared identically by Left and Right when VideoToolbox completes.
func (s *Server) PrepareStereoPair(pairID uint64) (leftC2W, leftProj, rightC2W, rightProj [16]float32) {
	s.mu.Lock()
	s.nextPoseSeq++
	seq := s.nextPoseSeq
	sampleMs := float64(time.Since(s.start).Microseconds()) / 1000.0
	osX := float32(controller.OXFloor)
	osY := float32(controller.OYFloor)
	var shiftX, shiftY float32
	if s.hasPose {
		if s.latestPose.Seq > seq {
			seq = s.latestPose.Seq
			s.nextPoseSeq = seq
		}
		sampleMs = s.latestPose.SampleMs
		copy(leftC2W[:], s.latestPose.Mats[0:16])
		copy(leftProj[:], s.latestPose.Mats[16:32])
		copy(rightC2W[:], s.latestPose.Mats[32:48])
		copy(rightProj[:], s.latestPose.Mats[48:64])

		// RTT-aware damped 6-DoF translational prediction: scales smoothly from ~27 ms
		// on healthy 18 ms Wi-Fi up to 48 ms during a Wi-Fi burst (capped at 6-8.5 cm,
		// faded to 0 if pose stream ages past 25-50 ms). Because the predicted c2w is
		// stamped into pairMeta/Q72F headers, Quest 3's 90 Hz planar-parallax homography
		// absorbs only the tiny residual without double-warping.
		rttS := s.rttEmaS
		if rttS <= 0 {
			rttS = 0.018
		}
		baseLead := math.Max(0.016, math.Min(0.048, 0.5*rttS+0.018))
		predMaxShiftM := 0.06
		if baseLead > 0.036 {
			predMaxShiftM = 0.085
		}
		var predShift [3]float32
		if !s.prevPoseTime.IsZero() {
			ageSec := time.Since(s.prevPoseTime).Seconds()
			if ageSec >= 0 && ageSec < 0.050 {
				fade := 1.0
				if ageSec > 0.025 {
					fade = (0.050 - ageSec) / 0.025
				}
				lead := baseLead * fade
				px := s.smoothedVel[0] * lead
				py := s.smoothedVel[1] * lead
				pz := s.smoothedVel[2] * lead
				pLen := math.Sqrt(px*px + py*py + pz*pz)
				if pLen > predMaxShiftM {
					sc := predMaxShiftM / pLen
					px *= sc
					py *= sc
					pz *= sc
				}
				if pLen > 1e-5 {
					predShift = [3]float32{float32(px), float32(py), float32(pz)}
					leftC2W[12] += predShift[0]
					leftC2W[13] += predShift[1]
					leftC2W[14] += predShift[2]
					rightC2W[12] += predShift[0]
					rightC2W[13] += predShift[1]
					rightC2W[14] += predShift[2]
				}
			}
		}
		s.lastPredShift = predShift

		// Adaptive per-axis projective overscan driven by live RTT horizon, signed
		// yaw/pitch angular rates + acceleration, and lateral sway speed, with a
		// bounded directional frustum shift toward ongoing head turns.
		projBaseX := math.Abs(float64(leftProj[0]))
		if projBaseX < 0.2 {
			projBaseX = controller.ProjBase0Default
		}
		projBaseY := math.Abs(float64(leftProj[5]))
		if projBaseY < 0.2 {
			projBaseY = controller.ProjBase5Default
		}
		latS := math.Max(0.060, math.Min(0.095, 0.055+0.5*rttS))
		yawAbs := math.Abs(s.smoothedYawDps)
		if s.smoothedRateDps > yawAbs {
			yawAbs = s.smoothedRateDps
		}
		// Explicit 2.2 m planar-parallax tangent reserve (matches Quest's 0.18 m homography cap)
		// plus per-axis yaw/pitch rate + acceleration so rapid combined sway+turns stay border-free.
		vHoriz := math.Hypot(s.smoothedVel[0], s.smoothedVel[2])
		vVert := math.Abs(s.smoothedVel[1])
		parallaxX := math.Atan2(math.Min(0.18, math.Max(vHoriz, s.smoothedLatMps)*latS+0.015), 2.2)
		parallaxY := math.Atan2(math.Min(0.18, vVert*latS+0.015), 2.2)
		needX := controller.OverscanNeedXRad(yawAbs, s.smoothedYawAcc*0.30, s.smoothedLatMps*0.55, latS) + parallaxX
		needX += 0.30 * math.Atan2(s.smoothedLatMps*latS, 0.85) * math.Min(1.0, yawAbs/120.0)
		ffOx := controller.OverscanFeedforward(projBaseX, needX, controller.OXFloor, 1.55)

		pitchAbs := math.Abs(s.smoothedPitchDps)
		needY := controller.OverscanNeedYRad(pitchAbs, s.smoothedPitchAcc*0.30, latS) + parallaxY
		oyPitch := controller.OverscanFeedforward(projBaseY, needY, controller.OYFloor, 1.52)
		oyCoupled := math.Max(controller.OYFloor, math.Min(1.52, 1.0+0.65*(ffOx-1.0)))
		ffOy := math.Max(oyPitch, oyCoupled)

		// Instant rise, smooth 0.25/s fall so overscan never drops prematurely during whip-pan tails.
		if ffOx >= s.heldOx || s.heldOx < controller.OXFloor {
			s.heldOx = ffOx
		} else {
			s.heldOx = math.Max(ffOx, s.heldOx-0.003)
		}
		if ffOy >= s.heldOy || s.heldOy < controller.OYFloor {
			s.heldOy = ffOy
		} else {
			s.heldOy = math.Max(ffOy, s.heldOy-0.003)
		}
		ox := s.heldOx
		oy := s.heldOy

		osX = float32(ox)
		osY = float32(oy)
		shiftX = float32(math.Tan(s.smoothedYawDps*(math.Pi/180.0)*latS*0.45) * projBaseX / ox)
		shiftY = float32(math.Tan(s.smoothedPitchDps*(math.Pi/180.0)*latS*0.45) * projBaseY / oy)
		s.lastOverscan = [2]float32{osX, osY}
	} else {
		leftC2W, leftProj = defaultEyeMatrices(0)
		rightC2W, rightProj = defaultEyeMatrices(1)
	}
	leftProj = applyOverscan(leftProj, osX, osY, shiftX, shiftY)
	rightProj = applyOverscan(rightProj, osX, osY, shiftX, shiftY)

	s.pairMeta[pairID%256] = pairSnapshot{
		pairID:   pairID,
		poseSeq:  seq,
		sampleMs: sampleMs,
		c2w:      [2][16]float32{leftC2W, rightC2W},
		proj:     [2][16]float32{leftProj, rightProj},
	}
	s.mu.Unlock()
	return leftC2W, leftProj, rightC2W, rightProj
}

// DemoSceneParams snapshots the current analytical foveation factor and live
// 6-DoF hands/controllers + teleport ring state for the Metal 3D demo shader.
func (s *Server) DemoSceneParams(timeSec float32) encoder.DemoSceneParams {
	s.mu.RLock()
	fovK := float32(s.lastFovK)
	in := s.latestInput
	hasIn := s.hasInput
	s.mu.RUnlock()

	p := encoder.DemoSceneParams{
		TimeSec: timeSec,
		FovK:    fovK,
		FovCx:   0.5,
		FovCy:   0.5,
	}
	if hasIn {
		p.TeleX = in.TeleX
		p.TeleZ = in.TeleZ
		p.TeleActive = in.TeleActive
		for i := 0; i < 2; i++ {
			p.Hands[i] = encoder.HandState{
				Mode:    int(in.Hands[i].Mode),
				Grip:    in.Hands[i].Grip,
				Aim:     in.Hands[i].Aim,
				Trigger: in.Hands[i].Trigger,
				Squeeze: in.Hands[i].Squeeze,
				Stick:   in.Hands[i].Stick,
				Buttons: in.Hands[i].Buttons,
				Tips:    in.Hands[i].Tips,
			}
		}
	}
	return p
}

// LatestHeadC2W returns the latest headset left-eye camera-to-world matrix for
// 3D spatial audio listener positioning.
func (s *Server) LatestHeadC2W() ([16]float32, bool) {
	s.mu.RLock()
	has := s.hasPose
	var c2w [16]float32
	if has {
		copy(c2w[:], s.latestPose.Mats[0:16])
	}
	s.mu.RUnlock()
	return c2w, has
}

// SendHaptic transmits a 20-byte Q72H controller haptic pulse datagram to the
// connected headset without heap allocations.
func (s *Server) SendHaptic(h HapticDatagram) bool {
	s.mu.RLock()
	sess := s.sess
	s.mu.RUnlock()
	if sess == nil {
		return false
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

func (s *Server) aimdLoop() {
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	initBps := uint32(s.cfg.BitrateMbpsPerEye) * 1_000_000
	curBps := initBps
	lastSentBps := initBps
	floorBps := max(uint32(12_000_000), initBps/2)
	var prevDrops uint64
	var cleanTicks int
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

		s.mu.Lock()
		connected := s.sess != nil
		hasFeedback := s.hasLastFb
		fb := s.lastFb
		var nextBps uint32
		if connected {
			if hasFeedback {
				// Separate transient Wi-Fi latency spikes from real packet/decoder loss:
				// only flag loss on actual QUIC write drops, decoder errors, or incomplete AUs,
				// and only glide bitrate down on sustained extreme delay (>60 ms excess).
				rttMs := fb.RttMs()
				if rttMs <= 0 {
					rttMs = 10.0
				}
				congestionAgeMs := math.Max(0, rttMs-45.0)
				loss := fb.LossFlags&(controller.LossDecoderError|controller.LossIncompleteAU) != 0 ||
					netDrop
				s.ctrl.Tick10Hz(nowMs, gHat, congestionAgeMs, 0, loss)
				s.lastCtrlState = s.ctrl.State().String()
				nextBps = uint32(s.ctrl.BEye())
			} else {
				// Without 48B feedback datagrams, pace cleanly from live QUIC stream drops:
				// multiplicative 0.85x backoff on loss, gentle +5%/s recovery after 2s drop-free.
				if netDrop {
					cleanTicks = 0
					curBps = max(floorBps, uint32(float64(curBps)*0.85))
					s.lastCtrlState = "RECOVERY"
				} else {
					cleanTicks++
					if cleanTicks >= 20 && curBps < initBps {
						curBps = min(initBps, uint32(float64(curBps)*1.005))
					}
					s.lastCtrlState = "TRACK"
				}
				nextBps = curBps
			}
		}
		s.mu.Unlock()
		if !connected || nextBps == 0 {
			continue
		}
		s.targetBitrateBps.Store(nextBps)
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
		s.framesDropped[f.Eye].Add(1)
		s.netDrops[f.Eye].Add(1)
		s.markEyeNeedsIDR(f.Eye)
	}
}

func (s *Server) markEyeNeedsIDR(eye int) {
	now := time.Now()
	need := false
	pairedBump := false
	s.mu.Lock()
	wasNeeded := s.eyeNeedsIDR[eye]
	s.eyeNeedsIDR[eye] = true
	cooldown := 350 * time.Millisecond
	if wasNeeded {
		// Already waiting for an IDR on this eye: wait >= 1500 ms before re-bumping
		// CodecEpoch so both eyes' keyframes cleanly cross high-jitter Wi-Fi bursts
		// without being invalidated mid-flight by a newer epoch.
		cooldown = 1500 * time.Millisecond
	}
	if (s.cfg.OnEyeIDR != nil || s.cfg.OnIDRRequest != nil) && now.Sub(s.lastIDRTime) >= cooldown {
		s.lastIDRTime = now
		need = true
		pairedBump = s.cfg.OnEyeIDR == nil
		if pairedBump {
			// Paired epoch bump invalidates queued old-epoch frames on both eyes.
			s.drainSendChLocked(0)
			s.drainSendChLocked(1)
		}
	}
	s.mu.Unlock()
	if need {
		if s.cfg.OnEyeIDR != nil {
			s.cfg.OnEyeIDR(eye)
		} else if s.cfg.OnIDRRequest != nil {
			s.cfg.OnIDRRequest()
		}
	}
}

func (s *Server) sendLoop(eye int) {
	for {
		select {
		case <-s.ctx.Done():
			return
		case f := <-s.sendCh[eye]:
			s.writeEyeFrame(f)
		}
	}
}

func (s *Server) writeEyeFrame(f encoder.EncodedFrame) {
	s.mu.Lock()
	sess := s.sess
	if sess == nil {
		s.mu.Unlock()
		return
	}
	// Never transmit a P-frame after any drop on this eye: wait for a clean IDR
	// so Quest 3's hardware HEVC decoder never reconstructs against a missing ref.
	if !f.IsKey && s.eyeNeedsIDR[f.Eye] {
		s.mu.Unlock()
		s.framesDropped[f.Eye].Add(1)
		s.markEyeNeedsIDR(f.Eye)
		return
	}
	snap := s.pairMeta[f.PairID%256]
	var poseSeq uint32
	var sampleMs float64
	var c2w, proj [16]float32
	if snap.pairID == f.PairID && snap.poseSeq > 0 {
		poseSeq = snap.poseSeq
		sampleMs = snap.sampleMs
		c2w = snap.c2w[f.Eye]
		proj = snap.proj[f.Eye]
	} else {
		s.nextPoseSeq++
		poseSeq = s.nextPoseSeq
		sampleMs = float64(f.PTSMicros) / 1000.0
		c2w, proj = defaultEyeMatrices(f.Eye)
	}
	prev := s.prevSeq[f.Eye]
	if f.IsKey {
		prev = 0
	} else if poseSeq <= prev {
		s.mu.Unlock()
		s.framesDropped[f.Eye].Add(1)
		s.markEyeNeedsIDR(f.Eye)
		return
	}
	s.mu.Unlock()

	hdr := FrameHeader{
		PoseSeq:     poseSeq,
		PrevEncoded: prev,
		Eye:         uint8(f.Eye),
		IsKey:       f.IsKey,
		TopDown:     f.TopDown,
		SampleMs:    sampleMs,
		Width:       s.cfg.Width,
		Height:      s.cfg.Height,
		HVCCLen:     uint32(len(f.HVCC)),
		AULen:       uint32(len(f.AU)),
		Epoch:       max(f.CodecEpoch, 1),
		CamToWorld:  c2w,
		Proj:        proj,
	}
	rawHdr, err := hdr.Encode()
	if err != nil {
		s.framesDropped[f.Eye].Add(1)
		s.markEyeNeedsIDR(f.Eye)
		return
	}

	timeout := 350 * time.Millisecond
	if f.IsKey {
		// Large PBR scenes (e.g. 4.76M-tri Sponza) emit 60-300 KB IDRs that can take
		// several RTTs during a 90+ ms Wi-Fi burst; never cancel keyframes prematurely
		// into a RESET_STREAM / epoch-churn death spiral.
		timeout = 1200 * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(s.ctx, timeout)
	defer cancel()

	str, err := sess.OpenUniStreamSync(ctx)
	if err != nil {
		s.framesDropped[f.Eye].Add(1)
		s.netDrops[f.Eye].Add(1)
		s.markEyeNeedsIDR(f.Eye)
		return
	}
	_ = str.SetWriteDeadline(time.Now().Add(timeout))

	if _, err := str.Write(rawHdr[:]); err != nil {
		str.CancelWrite(1)
		s.framesDropped[f.Eye].Add(1)
		s.netDrops[f.Eye].Add(1)
		s.markEyeNeedsIDR(f.Eye)
		return
	}
	if len(f.HVCC) > 0 {
		if _, err := str.Write(f.HVCC); err != nil {
			str.CancelWrite(1)
			s.framesDropped[f.Eye].Add(1)
			s.netDrops[f.Eye].Add(1)
			s.markEyeNeedsIDR(f.Eye)
			return
		}
	}
	if _, err := str.Write(f.AU); err != nil {
		str.CancelWrite(1)
		s.framesDropped[f.Eye].Add(1)
		s.netDrops[f.Eye].Add(1)
		s.markEyeNeedsIDR(f.Eye)
		return
	}
	if err := str.Close(); err != nil {
		s.framesDropped[f.Eye].Add(1)
		s.netDrops[f.Eye].Add(1)
		s.markEyeNeedsIDR(f.Eye)
		return
	}

	// Advance prevSeq ONLY after the entire stream + FIN was cleanly committed.
	s.mu.Lock()
	if s.sess == sess {
		s.prevSeq[f.Eye] = poseSeq
		if f.IsKey {
			s.eyeNeedsIDR[f.Eye] = false
		}
	}
	s.mu.Unlock()
	s.framesSent[f.Eye].Add(1)
}

// Shutdown gracefully closes HTTP, WebTransport, and active sessions.
func (s *Server) Shutdown(ctx context.Context) error {
	if s.cancel != nil {
		s.cancel()
	}
	s.mu.Lock()
	if s.sess != nil {
		_ = s.sess.CloseWithError(0, "server shutdown")
		s.sess = nil
	}
	s.mu.Unlock()

	if s.httpSrv != nil {
		_ = s.httpSrv.Shutdown(ctx)
	}
	if s.wtSrv != nil {
		_ = s.wtSrv.Close()
	}
	if s.udpConn != nil {
		_ = s.udpConn.Close()
	}
	s.wg.Wait()
	if s.trace != nil {
		s.trace.Close()
	}
	return nil
}

func (s *Server) handleStatus(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(s.Status())
}

// handleMetrics exposes live server, controller, audio, and DRS telemetry in
// standard Prometheus text exposition format (zero external dependencies).
func (s *Server) handleMetrics(w http.ResponseWriter, _ *http.Request) {
	st := s.Status()
	conn := 0
	if st.Connected {
		conn = 1
	}
	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	_, _ = fmt.Fprintf(w,
		"# HELP opencloudxr_connected Whether a WebXR headset is currently connected (0 or 1).\n"+
			"# TYPE opencloudxr_connected gauge\nopencloudxr_connected %d\n"+
			"# HELP opencloudxr_poses_received_total Total 90 Hz headset pose datagrams received.\n"+
			"# TYPE opencloudxr_poses_received_total counter\nopencloudxr_poses_received_total %d\n"+
			"# HELP opencloudxr_inputs_received_total Total 90 Hz Touch v3 / hand input datagrams received.\n"+
			"# TYPE opencloudxr_inputs_received_total counter\nopencloudxr_inputs_received_total %d\n"+
			"# HELP opencloudxr_feedback_packets_total Total 10 Hz OPENCLOUDXR-v1 feedback packets received.\n"+
			"# TYPE opencloudxr_feedback_packets_total counter\nopencloudxr_feedback_packets_total %d\n"+
			"# HELP opencloudxr_frames_sent_total Total HEVC eye frames transmitted over WebTransport.\n"+
			"# TYPE opencloudxr_frames_sent_total counter\nopencloudxr_frames_sent_total{eye=\"0\"} %d\nopencloudxr_frames_sent_total{eye=\"1\"} %d\n"+
			"# HELP opencloudxr_frames_dropped_total Total HEVC eye frames dropped.\n"+
			"# TYPE opencloudxr_frames_dropped_total counter\nopencloudxr_frames_dropped_total{eye=\"0\"} %d\nopencloudxr_frames_dropped_total{eye=\"1\"} %d\n"+
			"# HELP opencloudxr_audio_downlink_packets_total Total 48 kHz Q72A speaker datagrams sent.\n"+
			"# TYPE opencloudxr_audio_downlink_packets_total counter\nopencloudxr_audio_downlink_packets_total %d\n"+
			"# HELP opencloudxr_audio_mic_packets_total Total 48 kHz Q72M microphone datagrams received.\n"+
			"# TYPE opencloudxr_audio_mic_packets_total counter\nopencloudxr_audio_mic_packets_total %d\n"+
			"# HELP opencloudxr_haptics_sent_total Total Q72H controller haptic pulses sent.\n"+
			"# TYPE opencloudxr_haptics_sent_total counter\nopencloudxr_haptics_sent_total %d\n"+
			"# HELP opencloudxr_target_bitrate_bps Current AIMD target bitrate per eye in bits/sec.\n"+
			"# TYPE opencloudxr_target_bitrate_bps gauge\nopencloudxr_target_bitrate_bps %d\n"+
			"# HELP opencloudxr_render_scale_pct Current --url dynamic resolution scale percentage (50..125).\n"+
			"# TYPE opencloudxr_render_scale_pct gauge\nopencloudxr_render_scale_pct %d\n"+
			"# HELP opencloudxr_host_fps Sliding 1s host GPU render FPS in --url mode.\n"+
			"# TYPE opencloudxr_host_fps gauge\nopencloudxr_host_fps %.2f\n"+
			"# HELP opencloudxr_foveation_k Active analytical Mobius foveation strength k.\n"+
			"# TYPE opencloudxr_foveation_k gauge\nopencloudxr_foveation_k %.3f\n",
		conn, st.PosesReceived, st.InputsReceived, st.FeedbackPackets,
		st.FramesSent[0], st.FramesSent[1], st.FramesDropped[0], st.FramesDropped[1],
		st.AudioDownPackets, st.AudioMicPackets, st.HapticsSent,
		st.TargetBitrateBps, st.RenderScalePct, st.HostFPS, st.FoveationK,
	)
}

func (s *Server) handleSwitchURL(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.cfg.OnSwitchURL == nil {
		http.Error(w, "server not running in --url mode", http.StatusBadRequest)
		return
	}
	var req struct {
		URL string `json:"url"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	switched, err := s.cfg.OnSwitchURL(req.URL)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "url": switched})
}

func (s *Server) handleBitrate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Mbps int `json:"mbps"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if req.Mbps < 8 || req.Mbps > 80 {
		http.Error(w, "mbps must be in 8..80", http.StatusBadRequest)
		return
	}
	bps := uint32(req.Mbps) * 1_000_000
	s.mu.Lock()
	s.ctrl.SetTargetBitrate(float64(bps))
	s.mu.Unlock()
	s.targetBitrateBps.Store(bps)
	if s.cfg.OnBitrateUpdate != nil {
		s.cfg.OnBitrateUpdate(bps)
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "bitrateBps": bps})
}

func (s *Server) handleTestHaptic(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Hand       uint8  `json:"hand"`
		Intensity  uint8  `json:"intensity"`
		DurationMs uint32 `json:"durationMs"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if req.Hand > 1 {
		http.Error(w, "hand must be 0 or 1", http.StatusBadRequest)
		return
	}
	if req.Intensity == 0 {
		req.Intensity = 180
	}
	if req.DurationMs == 0 || req.DurationMs > 2000 {
		req.DurationMs = 60
	}
	seq := uint32(s.hapticsSent.Load() + 1)
	sent := s.SendHaptic(HapticDatagram{
		Hand:       req.Hand,
		Intensity:  req.Intensity,
		Flags:      1,
		DurationMs: req.DurationMs,
		Seq:        seq,
	})
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "sent": sent, "hand": req.Hand})
}

func (s *Server) handleTraceStatus(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if s.trace == nil {
		_ = json.NewEncoder(w).Encode(TraceStatus{})
		return
	}
	_ = json.NewEncoder(w).Encode(s.trace.Status())
}

func (s *Server) handleTraceSave(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.trace == nil {
		http.Error(w, "trace recorder unavailable", http.StatusServiceUnavailable)
		return
	}
	var req struct {
		Path string `json:"path"`
	}
	if r.Body != nil {
		_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req)
	}
	outPath := req.Path
	if outPath == "" {
		dir := s.cfg.TraceSnapshotDir
		if dir == "" {
			dir = filepath.Join(os.TempDir(), "opencloudxr-traces")
		}
		outPath = filepath.Join(dir, fmt.Sprintf("motion-trace-%s.jsonl.gz", time.Now().Format("20060102-150405")))
	}
	n, dur, err := s.trace.SaveSnapshot(outPath)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":          true,
		"path":        outPath,
		"samples":     n,
		"durationSec": dur,
	})
}

func autoDRSName(mode uint32) string {
	switch mode {
	case 1:
		return "on"
	case 2:
		return "paused"
	default:
		return "off"
	}
}

func (s *Server) autoDRSStatus() string {
	if s.cfg.OnRenderScale == nil {
		return ""
	}
	return autoDRSName(s.autoDRS.Load())
}

// NoteHostDRS records the shim's 0x07 echo. The shim is authoritative for the
// applied scale; a command in flight (1.5s) is not clobbered by a stale echo.
func (s *Server) NoteHostDRS(scalePct, autoMode uint8, fpsX10, p50X10, p90X10 uint16) {
	s.hostFPSX10.Store(uint32(fpsX10))
	s.hostP50X10.Store(uint32(p50X10))
	s.hostP90X10.Store(uint32(p90X10))
	now := time.Now()
	s.mu.Lock()
	holdScale := scalePct >= 50 && now.Before(s.scaleHold) && uint16(scalePct) != s.scaleWant
	if uint16(scalePct) == s.scaleWant {
		s.scaleHold = time.Time{}
	}
	holdAuto := now.Before(s.autoDRSHold)
	s.mu.Unlock()
	if !holdScale && scalePct >= 50 && scalePct <= 125 {
		s.renderScalePct.Store(uint32(scalePct))
	}
	if !holdAuto && autoMode <= 2 {
		s.autoDRS.Store(uint32(autoMode))
	}
}

func (s *Server) handleRenderScale(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.cfg.OnRenderScale == nil {
		http.Error(w, "render scale DRS is only available in --url mode", http.StatusBadRequest)
		return
	}
	var req struct {
		ScalePct *int  `json:"scalePct"`
		Auto     *bool `json:"auto"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	setScale := req.ScalePct != nil
	var scale uint16
	if setScale {
		if *req.ScalePct < 50 || *req.ScalePct > 125 {
			http.Error(w, "scalePct must be in 50..125", http.StatusBadRequest)
			return
		}
		scale = uint16(*req.ScalePct)
	}
	if !setScale && req.Auto == nil {
		http.Error(w, "scalePct or auto is required", http.StatusBadRequest)
		return
	}
	// Scale with no auto field is an operator grab: pause a running loop.
	// {auto:false} disables cleanly. {auto:true} resumes. Off stays off.
	autoMode := -1
	switch {
	case req.Auto != nil && *req.Auto:
		autoMode = 1
	case req.Auto != nil && !*req.Auto:
		autoMode = 0
	case setScale && s.autoDRS.Load() == 1:
		autoMode = 2
	}
	if !s.cfg.OnRenderScale(scale, setScale, autoMode) {
		http.Error(w, "render scale update failed", http.StatusBadGateway)
		return
	}
	now := time.Now()
	s.mu.Lock()
	if setScale {
		s.scaleWant = scale
		s.scaleHold = now.Add(1500 * time.Millisecond)
	}
	if autoMode >= 0 {
		s.autoDRSHold = now.Add(1500 * time.Millisecond)
	}
	if autoMode == 1 {
		s.scaleHold = time.Time{} // shim owns the rung; don't freeze the slider
	}
	s.mu.Unlock()
	if setScale {
		s.renderScalePct.Store(uint32(scale))
	}
	if autoMode >= 0 {
		s.autoDRS.Store(uint32(autoMode))
	}
	name := autoDRSName(s.autoDRS.Load())
	w.Header().Set("Content-Type", "application/json")
	resp := map[string]any{
		"ok":       true,
		"auto":     name == "on",
		"autoDRS":  name,
		"scalePct": uint16(s.renderScalePct.Load()),
	}
	_ = json.NewEncoder(w).Encode(resp)
}

func (s *Server) handleWebTransport(w http.ResponseWriter, r *http.Request) {
	sess, err := s.wtSrv.Upgrade(w, r)
	if err != nil {
		s.log.Warn("webtransport upgrade failed", "remote", r.RemoteAddr, "err", err)
		return
	}

	s.log.Info("viewer connected", "remote", sess.RemoteAddr().String())
	s.mu.Lock()
	if s.sess != nil {
		_ = s.sess.CloseWithError(1, "replaced by newer client")
	}
	s.sess = sess
	s.sessFirstPose = false
	s.hasPose = false
	s.hasInput = false
	s.latestPose = PoseDatagram{}
	s.latestInput = InputDatagram{}
	s.smoothedRateDps = 0
	s.smoothedYawDps = 0
	s.smoothedPitchDps = 0
	s.smoothedYawAcc = 0
	s.smoothedPitchAcc = 0
	s.smoothedVel = [3]float64{}
	s.smoothedLatMps = 0
	s.rttEmaS = 0
	s.heldOx = 0
	s.heldOy = 0
	s.prevPos = [3]float64{}
	s.prevSampleMs = 0
	s.prevPoseTime = time.Time{}
	s.prevSeq = [2]uint32{}
	s.eyeNeedsIDR = [2]bool{true, true}
	s.nextPoseSeq = 0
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

	if s.cfg.OnIDRRequest != nil {
		s.cfg.OnIDRRequest()
	}

	defer func() {
		s.mu.Lock()
		if s.sess == sess {
			s.sess = nil
		}
		s.mu.Unlock()
		s.log.Info("viewer disconnected", "remote", sess.RemoteAddr().String())
	}()

	for {
		dg, err := sess.ReceiveDatagram(s.ctx)
		if err != nil {
			return
		}
		s.onDatagram(sess, dg)
	}
}

func (s *Server) onDatagram(sess *webtransport.Session, dg []byte) {
	switch {
	case IsRTTPing(dg):
		_ = sess.SendDatagram(dg)

	case IsAudioUplink(dg):
		hdr, payload, err := DecodeQ72M(dg)
		if err != nil {
			return
		}
		s.audioMicPackets.Add(1)
		if s.cfg.OnMicAudio != nil {
			s.cfg.OnMicAudio(hdr, payload)
		}

	case len(dg) == CombinedLen:
		pose, in, err := DecodeCombined(dg)
		if err != nil {
			return
		}
		s.inputsReceived.Add(1)
		s.mu.Lock()
		s.latestInput = in
		s.hasInput = true
		s.mu.Unlock()
		s.handlePose(pose)

	case len(dg) == PoseLen:
		pose, err := DecodePose(dg)
		if err != nil {
			return
		}
		s.handlePose(pose)

	case len(dg) == InputLen:
		in, err := DecodeInput(dg)
		if err != nil {
			return
		}
		s.inputsReceived.Add(1)
		s.mu.Lock()
		s.latestInput = in
		s.hasInput = true
		s.mu.Unlock()

	case len(dg) == controller.FeedbackSize:
		fb, err := controller.UnmarshalFeedbackAlloc(dg)
		if err != nil {
			return
		}
		s.feedbackPackets.Add(1)
		gaze, _ := controller.DecodeGazeTrailer(dg)

		nowMs := float64(time.Since(s.start).Microseconds()) / 1000.0
		s.mu.Lock()
		s.lastFb = fb
		s.hasLastFb = true
		if rttMs := fb.RttMs(); rttMs > 0 && rttMs < 500 {
			rttS := rttMs / 1000.0
			if s.rttEmaS <= 0 {
				s.rttEmaS = rttS
			} else {
				s.rttEmaS += 0.15 * (rttS - s.rttEmaS)
			}
		}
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
		s.lastFovK = fovDec.K
		s.mu.Unlock()
	}
}

func (s *Server) handlePose(pose PoseDatagram) {
	n := s.posesReceived.Add(1)
	if n == 1 {
		s.log.Info("first headset pose received",
			"seq", pose.Seq,
			"c2wL0", pose.Mats[0], "c2wL5", pose.Mats[5], "c2wL10", pose.Mats[10],
			"projL0", pose.Mats[16], "projL5", pose.Mats[21], "projL8", pose.Mats[24], "projL9", pose.Mats[25], "projL10", pose.Mats[26], "projL11", pose.Mats[27], "projL14", pose.Mats[30], "projL15", pose.Mats[31])
	}
	now := time.Now()
	fwd := [3]float64{-float64(pose.Mats[8]), -float64(pose.Mats[9]), -float64(pose.Mats[10])}
	fLen := math.Sqrt(fwd[0]*fwd[0] + fwd[1]*fwd[1] + fwd[2]*fwd[2])
	if fLen > 1e-6 {
		fwd[0] /= fLen
		fwd[1] /= fLen
		fwd[2] /= fLen
	}

	pos := [3]float64{float64(pose.Mats[12]), float64(pose.Mats[13]), float64(pose.Mats[14])}
	right := [3]float64{float64(pose.Mats[0]), float64(pose.Mats[1]), float64(pose.Mats[2])}
	if rLen := math.Sqrt(right[0]*right[0] + right[1]*right[1] + right[2]*right[2]); rLen > 1e-6 {
		right[0] /= rLen
		right[1] /= rLen
		right[2] /= rLen
	}
	up := [3]float64{float64(pose.Mats[4]), float64(pose.Mats[5]), float64(pose.Mats[6])}
	if uLen := math.Sqrt(up[0]*up[0] + up[1]*up[1] + up[2]*up[2]); uLen > 1e-6 {
		up[0] /= uLen
		up[1] /= uLen
		up[2] /= uLen
	}

	needIDR := false
	s.mu.Lock()
	if s.hasPose && !s.prevPoseTime.IsZero() {
		// Prefer Quest's monotonic sensor SampleMs delta to reject Wi-Fi arrival jitter
		// from linear & angular velocity estimation; fall back to host wall clock if absent.
		dt := now.Sub(s.prevPoseTime).Seconds()
		if pose.SampleMs > s.prevSampleMs && s.prevSampleMs > 0 {
			sDt := (pose.SampleMs - s.prevSampleMs) / 1000.0
			if sDt > 0.002 && sDt < 0.25 {
				dt = sDt
			}
		}
		if dt > 0.002 && dt < 0.25 {
			dot := fwd[0]*s.prevFwd[0] + fwd[1]*s.prevFwd[1] + fwd[2]*s.prevFwd[2]
			dot = math.Max(-1, math.Min(1, dot))
			angDeg := math.Acos(dot) * (180.0 / math.Pi)
			angDps := angDeg / dt

			// Signed per-axis yaw (+right) and pitch (+up) rates & acceleration.
			dfx, dfy, dfz := fwd[0]-s.prevFwd[0], fwd[1]-s.prevFwd[1], fwd[2]-s.prevFwd[2]
			yawRad := math.Asin(math.Max(-1, math.Min(1, dfx*right[0]+dfy*right[1]+dfz*right[2])))
			pitchRad := math.Asin(math.Max(-1, math.Min(1, dfx*up[0]+dfy*up[1]+dfz*up[2])))
			yawDps := yawRad * (180.0 / math.Pi) / dt
			pitchDps := pitchRad * (180.0 / math.Pi) / dt

			// Instant whip-pan attack, smooth decay so sudden turns widen overscan immediately.
			if angDps > s.smoothedRateDps {
				s.smoothedRateDps = 0.85*angDps + 0.15*s.smoothedRateDps
			} else {
				s.smoothedRateDps = 0.06*angDps + 0.94*s.smoothedRateDps
			}

			// Damped 3D head linear velocity with hard reversal braking and snap-turn/teleport guard.
			dx := pos[0] - s.prevPos[0]
			dy := pos[1] - s.prevPos[1]
			dz := pos[2] - s.prevPos[2]
			stepDist := math.Sqrt(dx*dx + dy*dy + dz*dz)
			if stepDist > 0.12 || angDeg > 12.0 {
				// Discrete snap-turn, teleport, or sitting<->standing jump: zero velocity immediately.
				s.smoothedVel = [3]float64{}
				s.smoothedLatMps = 0
				s.smoothedYawDps = 0
				s.smoothedPitchDps = 0
				s.smoothedYawAcc = 0
				s.smoothedPitchAcc = 0
			} else {
				prevYaw, prevPitch := s.smoothedYawDps, s.smoothedPitchDps
				if math.Abs(yawDps) > math.Abs(s.smoothedYawDps) {
					s.smoothedYawDps = 0.80*yawDps + 0.20*s.smoothedYawDps
				} else {
					s.smoothedYawDps = 0.12*yawDps + 0.88*s.smoothedYawDps
				}
				if math.Abs(pitchDps) > math.Abs(s.smoothedPitchDps) {
					s.smoothedPitchDps = 0.80*pitchDps + 0.20*s.smoothedPitchDps
				} else {
					s.smoothedPitchDps = 0.12*pitchDps + 0.88*s.smoothedPitchDps
				}
				yAcc := math.Min(1200.0, math.Abs(s.smoothedYawDps-prevYaw)/dt)
				pAcc := math.Min(1200.0, math.Abs(s.smoothedPitchDps-prevPitch)/dt)
				s.smoothedYawAcc = 0.35*yAcc + 0.65*s.smoothedYawAcc
				s.smoothedPitchAcc = 0.35*pAcc + 0.65*s.smoothedPitchAcc

				vx, vy, vz := dx/dt, dy/dt, dz/dt
				spd := math.Sqrt(vx*vx + vy*vy + vz*vz)
				const maxVelMps = 2.5
				if spd > maxVelMps {
					sc := maxVelMps / spd
					vx *= sc
					vy *= sc
					vz *= sc
					spd = maxVelMps
				}
				prevSpd := math.Sqrt(s.smoothedVel[0]*s.smoothedVel[0] + s.smoothedVel[1]*s.smoothedVel[1] + s.smoothedVel[2]*s.smoothedVel[2])
				dotV := vx*s.smoothedVel[0] + vy*s.smoothedVel[1] + vz*s.smoothedVel[2]
				if dotV < 0 && spd > 0.15 && prevSpd > 0.15 {
					// Hard sway reversal brake: kill stale velocity immediately so sudden
					// direction reversals never overshoot past the turnaround peak.
					s.smoothedVel[0] = 0.45 * vx
					s.smoothedVel[1] = 0.45 * vy
					s.smoothedVel[2] = 0.45 * vz
				} else {
					alpha := 0.35
					if dotV < 0 {
						alpha = 0.65
					} else if spd < prevSpd {
						alpha = 0.55
					}
					s.smoothedVel[0] = alpha*vx + (1-alpha)*s.smoothedVel[0]
					s.smoothedVel[1] = alpha*vy + (1-alpha)*s.smoothedVel[1]
					s.smoothedVel[2] = alpha*vz + (1-alpha)*s.smoothedVel[2]
				}
				newSpd := math.Sqrt(s.smoothedVel[0]*s.smoothedVel[0] + s.smoothedVel[1]*s.smoothedVel[1] + s.smoothedVel[2]*s.smoothedVel[2])
				if newSpd < 0.015 {
					s.smoothedVel[0] *= 0.5
					s.smoothedVel[1] *= 0.5
					s.smoothedVel[2] *= 0.5
				}
				if spd > s.smoothedLatMps {
					s.smoothedLatMps = 0.70*spd + 0.30*s.smoothedLatMps
				} else {
					s.smoothedLatMps = 0.08*spd + 0.92*s.smoothedLatMps
				}
			}
		} else if dt >= 0.25 {
			s.smoothedVel = [3]float64{}
			s.smoothedLatMps = 0
			s.smoothedYawDps = 0
			s.smoothedPitchDps = 0
			s.smoothedYawAcc = 0
			s.smoothedPitchAcc = 0
		}
	}
	s.prevFwd = fwd
	s.prevPos = pos
	s.prevSampleMs = pose.SampleMs
	s.prevPoseTime = now
	s.latestPose = pose
	s.hasPose = true
	s.ctrl.NoteAlive(float64(now.Sub(s.start).Microseconds()) / 1000.0)
	// Trigger an immediate IDR on the first live XR pose of a new session so
	// Quest 3 gets a pose-locked stereo keyframe in < 40 ms instead of waiting.
	if !s.sessFirstPose && s.cfg.OnIDRRequest != nil {
		s.sessFirstPose = true
		s.lastIDRTime = now
		s.drainSendChLocked(0)
		s.drainSendChLocked(1)
		needIDR = true
	} else if pose.Flags&PoseFlagIDRRequest != 0 && s.cfg.OnIDRRequest != nil && now.Sub(s.lastIDRTime) >= 1500*time.Millisecond {
		s.lastIDRTime = now
		s.drainSendChLocked(0)
		s.drainSendChLocked(1)
		needIDR = true
	}
	var traceSample TraceSample
	recordTrace := s.trace != nil
	if recordTrace {
		traceSample = TraceSample{
			TMs:        float64(now.Sub(s.start).Microseconds()) / 1000.0,
			Seq:        pose.Seq,
			SampleMs:   pose.SampleMs,
			Flags:      pose.Flags,
			Vel:        [3]float32{float32(s.smoothedVel[0]), float32(s.smoothedVel[1]), float32(s.smoothedVel[2])},
			AngDps:     float32(s.smoothedRateDps),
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
	if recordTrace {
		s.trace.Record(traceSample)
	}
	if needIDR {
		s.cfg.OnIDRRequest()
	}
}

func portOf(addr net.Addr) int {
	switch a := addr.(type) {
	case *net.TCPAddr:
		return a.Port
	case *net.UDPAddr:
		return a.Port
	default:
		return 0
	}
}
