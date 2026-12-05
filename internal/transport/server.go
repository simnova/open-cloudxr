package transport

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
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
	Logger            *slog.Logger
	OnIDRRequest      func() // invoked when a viewer requests an immediate keyframe
}

// StatusSnapshot is served at GET /api/status for the WebXR viewer and tooling.
type StatusSnapshot struct {
	Version         string    `json:"version"`
	CertHash        string    `json:"certHash"`
	WebTransportURL string    `json:"webtransportURL"`
	PairingURLs     []string  `json:"pairingURLs"`
	Connected       bool      `json:"connected"`
	PosesReceived   uint64    `json:"posesReceived"`
	FeedbackPackets uint64    `json:"feedbackPackets"`
	FramesSent      [2]uint64 `json:"framesSent"`
	FramesDropped   [2]uint64 `json:"framesDropped"`
	ControllerState string    `json:"controllerState"`
	FoveationTier   uint8     `json:"foveationTier"`
	FoveationK      float64   `json:"foveationK"`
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
	start  time.Time

	mu              sync.RWMutex
	sess            *webtransport.Session
	latestPose      PoseDatagram
	hasPose         bool
	prevSeq         [2]uint32
	lastCtrlState   string
	lastFovTier     uint8
	lastFovK        float64
	posesReceived   atomic.Uint64
	feedbackPackets atomic.Uint64
	framesSent      [2]atomic.Uint64
	framesDropped   [2]atomic.Uint64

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

	ctrl := controller.NewController(controller.Capability{
		DualEngineParallel: true,
		BaseFrameQP:        true,
		StillMaxQP:         true,
	}, controller.CtrlConfig{})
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

	return &Server{
		cfg:           cfg,
		log:           cfg.Logger,
		cert:          cert,
		ctrl:          ctrl,
		fovPol:        fovPol,
		start:         time.Now(),
		lastCtrlState: ctrl.State().String(),
	}, nil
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
				InitialConnectionReceiveWindow: win,
				MaxConnectionReceiveWindow:     4 * win,
				InitialStreamReceiveWindow:     win,
				MaxStreamReceiveWindow:         2 * win,
			},
		},
		CheckOrigin: func(*http.Request) bool { return true },
	}

	s.wg.Add(2)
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

	return StatusSnapshot{
		Version:         "0.1.0",
		CertHash:        s.cert.FingerprintHex,
		WebTransportURL: fmt.Sprintf("https://%s:%d/q72b", host, wtPort),
		PairingURLs:     urls,
		Connected:       connected,
		PosesReceived:   s.posesReceived.Load(),
		FeedbackPackets: s.feedbackPackets.Load(),
		FramesSent:      [2]uint64{s.framesSent[0].Load(), s.framesSent[1].Load()},
		FramesDropped:   [2]uint64{s.framesDropped[0].Load(), s.framesDropped[1].Load()},
		ControllerState: ctrlState,
		FoveationTier:   fovTier,
		FoveationK:      fovK,
	}
}

// SendEyeFrame transmits a completed encoded eye frame to the currently
// connected WebTransport viewer on a dedicated unidirectional stream.
func (s *Server) SendEyeFrame(f encoder.EncodedFrame) {
	if f.Status != 0 || f.Eye < 0 || f.Eye > 1 || len(f.AU) == 0 {
		return
	}

	s.mu.Lock()
	sess := s.sess
	if sess == nil {
		s.mu.Unlock()
		return
	}
	poseSeq := uint32(f.PairID)
	if poseSeq == 0 {
		poseSeq = 1
	}
	sampleMs := float64(f.PTSMicros) / 1000.0
	c2w := IdentityMat4()
	proj := IdentityMat4()
	if s.hasPose {
		if s.latestPose.Seq > 0 {
			poseSeq = s.latestPose.Seq
		}
		sampleMs = s.latestPose.SampleMs
		off := f.Eye * 32
		copy(c2w[:], s.latestPose.Mats[off:off+16])
		copy(proj[:], s.latestPose.Mats[off+16:off+32])
	}
	prev := s.prevSeq[f.Eye]
	if f.IsKey {
		prev = 0
	}
	s.prevSeq[f.Eye] = poseSeq
	s.mu.Unlock()

	hdr := FrameHeader{
		PoseSeq:     poseSeq,
		PrevEncoded: prev,
		Eye:         uint8(f.Eye),
		IsKey:       f.IsKey,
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
		return
	}

	ctx, cancel := context.WithTimeout(s.ctx, 18*time.Millisecond)
	defer cancel()

	str, err := sess.OpenUniStreamSync(ctx)
	if err != nil {
		s.framesDropped[f.Eye].Add(1)
		return
	}
	_ = str.SetWriteDeadline(time.Now().Add(18 * time.Millisecond))

	if _, err := str.Write(rawHdr[:]); err != nil {
		str.CancelWrite(1)
		s.framesDropped[f.Eye].Add(1)
		return
	}
	if len(f.HVCC) > 0 {
		if _, err := str.Write(f.HVCC); err != nil {
			str.CancelWrite(1)
			s.framesDropped[f.Eye].Add(1)
			return
		}
	}
	if _, err := str.Write(f.AU); err != nil {
		str.CancelWrite(1)
		s.framesDropped[f.Eye].Add(1)
		return
	}
	if err := str.Close(); err != nil {
		s.framesDropped[f.Eye].Add(1)
		return
	}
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
	return nil
}

func (s *Server) handleStatus(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(s.Status())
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
	s.prevSeq = [2]uint32{}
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

	case len(dg) == PoseLen:
		pose, err := DecodePose(dg)
		if err != nil {
			return
		}
		s.posesReceived.Add(1)
		s.mu.Lock()
		s.latestPose = pose
		s.hasPose = true
		s.mu.Unlock()
		if pose.Flags&PoseFlagIDRRequest != 0 && s.cfg.OnIDRRequest != nil {
			s.cfg.OnIDRRequest()
		}

	case len(dg) == controller.FeedbackSize:
		fb, err := controller.UnmarshalFeedbackAlloc(dg)
		if err != nil {
			return
		}
		s.feedbackPackets.Add(1)
		gaze, _ := controller.DecodeGazeTrailer(dg)

		nowMs := float64(time.Since(s.start).Microseconds()) / 1000.0
		s.mu.Lock()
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
