package transport

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/quic-go/webtransport-go"

	"github.com/simnova/open-cloudxr/internal/controller"
	"github.com/simnova/open-cloudxr/internal/encoder"
)

// ServerConfig configures the unified HTTP viewer + HTTP/3 WebTransport server.
type ServerConfig struct {
	HTTPAddr          string // TCP address for embedded WebXR viewer + /api/status (e.g. ":8080")
	WTAddr            string // UDP address for WebTransport /q72b stream (e.g. ":4433")
	Width             uint16 // encoded eye width (default 1792)
	Height            uint16 // encoded eye height (default 1792)
	BitrateMbpsPerEye int    // initial per-eye target bitrate (default 15)
	FoveationMode     string // "auto", "off", "fixed", "eye"
	BrowserScene      bool   // the pictures come from a web page (serve --url)
	AudioSource       string // "spatial", "system-tap", "url-bridge", "off"
	PreferredMicCodec string // "mulaw" (zero-CGO native host) or "opus" (--url bridge), advertised via /api/status
	SceneLabel        string // optional scene/URL label stamped into trace metadata
	RecordTracePath   string // optional continuous 90 Hz 6-DoF trace output (.jsonl or .jsonl.gz)
	TraceSnapshotDir  string // default directory for POST /api/trace/save snapshots
	CertFile          string // optional CA-signed cert PEM for HTTPS viewer + WebTransport (requires KeyFile)
	KeyFile           string // optional CA-signed key PEM for HTTPS viewer + WebTransport (requires CertFile)
	Token             string // optional shared-secret auth token; empty disables auth (backward compatible)
	// RedactTokenInBanner omits ?token= from Server.PairingURLs() (the stdout
	// banner / QR payload). Set it when the credential came from --token-file
	// or OPENCLOUDXR_TOKEN, or whenever --no-trace privacy mode is active.
	// /api/status never includes the token regardless of this field.
	RedactTokenInBanner bool
	MetricsToken        string // optional read-only token that alone authorizes /api/metrics; empty falls back to Token
	BridgeToken         string // optional loopback-only /api/url-bridge nonce; generated when empty (never the session Token)
	// AuthSource is the redacted origin of the session credential:
	// "none" | "token-file" | "env" | "flag". It is surfaced read-only as
	// /api/status authMode; the credential itself is never exposed.
	AuthSource              string
	DisableTrace            bool // clinical privacy: no flight-recorder ring, no /api/trace/save, no pose logging
	Logger                  *slog.Logger
	OnIDRRequest            func()                              // invoked when a viewer requests an immediate paired keyframe
	OnEyeIDR                func(eye int)                       // optional single-eye IDR recovery hook (falls back to OnIDRRequest)
	OnOperatorBitrateUpdate func(bpsPerEye uint32)              // optional operator override hook; falls back to OnBitrateUpdate
	OnBitrateUpdate         func(bpsPerEye uint32)              // optional 10 Hz AIMD bitrate update hook
	OnMicAudio              func(AudioHeader, []byte)           // invoked on incoming Q72M Quest microphone datagrams
	OnSwitchURL             func(rawURL string) (string, error) // optional live --url hot-switch hook for /api/switch-url
	// OnRenderScale pushes a --url DRS command. setScale applies scalePct
	// (50..125). autoMode < 0 leaves Auto-DRS unchanged; 0=off, 1=on,
	// 2=paused (manual latch). Nil unless --url mode is active.
	OnRenderScale    func(scalePct uint16, setScale bool, autoMode int) bool
	ActiveURL        func() string // optional active external URL reporter for /api/status
	URLBridgeHandler http.Handler  // optional /api/url-bridge WebSocket handler for --url mode
	// OnLTRAck receives viewer-acknowledged VideoToolbox LTR tokens (Q72L).
	OnLTRAck func(eye int, token uint64)
	// OnEyeLTRRecovery attempts single-eye LTR recovery. Return true when an
	// LTR refresh was requested (caller marks eyeNeedsIDR for that eye only,
	// no epoch bump / no IDR request). Nil or false falls back to normal IDR.
	OnEyeLTRRecovery func(eye int) bool

	// Test seams for certificate renewal; zero values select the defaults.
	certClock         func() time.Time
	certCheckInterval time.Duration
}

// FovK is the strength of the fixed centre-weighted warp: the centre of the picture
// gets 1+FovK encoded pixels for each one it would get from a flat picture.
const FovK = 0.40

// StatusSnapshot is served at GET /api/status for the WebXR viewer and tooling.
type StatusSnapshot struct {
	Version          string    `json:"version"`
	CertHash         string    `json:"certHash"` // empty in CA mode (no pin advertised); the token is never included here
	CertMode         string    `json:"certMode"` // "ca" (CA-signed --cert/--key) or "pin" (ephemeral pinning)
	CaTrusted        bool      `json:"caTrusted"`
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
	SessionUptimeSec int64     `json:"sessionUptimeSec"` // whole seconds; 0 when no headset is connected
	AuthMode         string    `json:"authMode"`         // none | token-file | env | flag
	WiFiHealth       string    `json:"wifiHealth"`       // healthy | congested (hysteresis, read-only)
	PosesReceived    uint64    `json:"posesReceived"`
	InputsReceived   uint64    `json:"inputsReceived"`
	FeedbackPackets  uint64    `json:"feedbackPackets"`
	FramesSent       [2]uint64 `json:"framesSent"`
	FramesDropped    [2]uint64 `json:"framesDropped"`
	SendQueueDepth   [2]int    `json:"sendQueueDepth"`
	EyeWaitingKey    [2]bool   `json:"eyeWaitingKey"`
	// FramesDropped by cause; the five causes sum to FramesDropped.
	FramesDroppedQueue     [2]uint64 `json:"framesDroppedQueue"`
	FramesDroppedAwaitKey  [2]uint64 `json:"framesDroppedAwaitKey"`
	FramesDroppedAdmission [2]uint64 `json:"framesDroppedAdmission"`
	FramesDroppedBadHeader [2]uint64 `json:"framesDroppedBadHeader"`
	FramesDroppedNet       [2]uint64 `json:"framesDroppedNet"`
	SoloIDRRetries         [2]uint64 `json:"soloIDRRetries"`
	AudioDownPackets       uint64    `json:"audioDownPackets"`
	AudioMicPackets        uint64    `json:"audioMicPackets"`
	AudioSource            string    `json:"audioSource,omitempty"`
	// Microphone uplink negotiation + rich telemetry.
	MicCodec              string  `json:"micCodec"`
	AudioMicLastCodec     uint8   `json:"audioMicLastCodec"`
	AudioMicVoicedPackets uint64  `json:"audioMicVoicedPackets"`
	AudioMicBytesWritten  uint64  `json:"audioMicBytesWritten"`
	AudioMicMuted         bool    `json:"audioMicMuted"`
	AudioMicRMS           float32 `json:"audioMicRms"`
	// Mic stream subscribers (GET /api/mic/stream) and chunks dropped for
	// slow subscribers, read from the mic stream hub's atomics in Status.
	MicStreamSubscribers   int     `json:"micStreamSubscribers"`
	MicStreamDroppedChunks uint64  `json:"micStreamDroppedChunks"`
	HapticsSent            uint64  `json:"hapticsSent"`
	TargetBitrateBps       uint32  `json:"targetBitrateBps"`
	ControllerState        string  `json:"controllerState"`
	FoveationTier          uint8   `json:"foveationTier"`
	FoveationK             float64 `json:"foveationK"`
	BrowserScene           bool    `json:"browserScene"` // the viewer sharpens these itself
	EncodeWidth            uint16  `json:"encodeWidth"`  // stream size per eye
	EncodeHeight           uint16  `json:"encodeHeight"`
	// LTREnabled reports whether single-eye LTR recovery is configured
	// (opt-in hooks installed); false renders as "Off", never Unknown.
	LTREnabled bool `json:"ltrEnabled"`
	// LTRUsable reports whether the controller's LTR arm is viable.
	LTRUsable bool `json:"ltrUsable"`
	// HealthSummary is the aggregated transport health tier computed in
	// Status() from this snapshot's live WiFiHealth, the recent-window
	// drop rate (drop_window.go, current session only), and the
	// per-session LTR counters via ComputeHealthSummary. The top-level
	// FramesSent/FramesDropped above stay lifetime totals.
	HealthSummary HealthSummary `json:"healthSummary"`
}

type pairSnapshot struct {
	pairID   uint64
	sessGen  uint64
	poseSeq  uint32
	sampleMs float64
	c2w      [2][16]float32
	proj     [2][16]float32
}

// Server hosts both the embedded WebXR viewer (HTTP/1.1) and the low-latency
// stereo HEVC WebTransport server (HTTP/3 over QUIC).
type Server struct {
	cfg  ServerConfig
	log  *slog.Logger
	cert atomic.Pointer[EphemeralCert] // current certificate; see cert_rotation.go
	// certExpiry* dedupe the one-time CA expiry warnings in cert_rotation.go,
	// keyed by the active certificate's identity; guarded by certExpiryMu.
	certExpiryMu            sync.Mutex
	certExpiryID            string
	certExpiryNearWarned    bool
	certExpiryExpiredWarned bool
	httpSrv                 *http.Server
	bridgeSrv               *http.Server
	bridgeLn                net.Listener
	httpLn                  net.Listener
	wtSrv                   *webtransport.Server
	udpConn                 *net.UDPConn
	// tokenHash is sha256(cfg.Token), precomputed once at startup so the
	// 90 Hz-adjacent auth checks never hash the configured secret again.
	// The raw token is never stored beyond cfg and never logged/emitted.
	tokenHash [32]byte
	tokenSet  bool

	// metricsTokenHash is the independent read-only /api/metrics credential.
	// When set, the session token is deliberately NOT accepted there.
	metricsTokenHash [32]byte
	metricsTokenSet  bool

	// bridgeToken is the random loopback-only nonce for /api/url-bridge. It is
	// completely separate from the session Token so an untrusted --url page
	// holding it can never reach /q72b, /api/switch-url, or /api/trace/save.
	bridgeToken     string
	bridgeTokenHash [32]byte

	authLimiter *authFailureLimiter

	// Phase 14: in-memory-only browser sessions (HttpOnly ocx_session
	// cookie), single-use 8-char headset pairing codes, and single-use
	// stream tickets. A restart wipes all three. Touched only on HTTP/handshake auth paths, never the 90 Hz
	// media hot path.
	sessions    *sessionStore
	pairCodes   *pairingCodeStore
	tickets     *streamTicketStore
	pairLimiter *authFailureLimiter

	ctrl   *controller.Controller
	fovPol *controller.FovController
	trace  *TraceRecorder
	hops   *hopLog
	start  time.Time

	mu               sync.RWMutex
	sess             *webtransport.Session
	sessGen          uint64
	sessStartedAt    atomic.Int64 // unix ms when the active headset connected; 0 = none
	latestPose       PoseDatagram
	hasPose          bool
	replayPoseActive atomic.Bool
	latestInput      InputDatagram
	hasInput         bool
	sessFirstPose    bool
	captureLaw       CaptureLaw
	lastPredShift    [3]float32
	lastOverscan     [2]float32
	lastIDRTime      time.Time
	nextPoseSeq      uint32
	pairMeta         [256]pairSnapshot
	prevSeq          [2]uint32
	eyeNeedsIDR      [2]bool
	lossGen          [2]uint64
	// lastSoloIDR/soloCount implement the bounded prompt solo retry for a
	// unilaterally stalled eye on the single-eye hook path (OnEyeIDR != nil,
	// see markEyeNeedsIDRMode). soloIDRTotal is the
	// lightweight evidence counter incremented on every solo re-request.
	lastSoloIDR        [2]time.Time
	soloCount          [2]uint8
	soloIDRTotal       [2]atomic.Uint64
	sendCh             [2]chan encoder.EncodedFrame
	poseNotify         chan struct{}
	lastCtrlState      string
	lastFovTier        uint8
	initFovK           float64
	lastFovK           float64
	lastFb             controller.Feedback
	hasLastFb          bool
	lastFbMs           float64 // arrival of lastFb, ms since start (aimdTick's clock)
	pendingFbLoss      uint8   // LossFlags ORed since the last aimdTick, which consumes them
	posesReceived      atomic.Uint64
	inputsReceived     atomic.Uint64
	feedbackPackets    atomic.Uint64
	framesSent         [2]atomic.Uint64
	framesDropped      [2]atomic.Uint64
	ltrRecovery        atomic.Uint64    // lifetime accepted single-eye LTR refreshes (Prometheus _total)
	ltrAck             atomic.Uint64    // lifetime Q72L acknowledgements (Prometheus _total)
	ltrFallback        atomic.Uint64    // lifetime declined LTR attempts falling back to IDR (Prometheus _total)
	ltrSessionRecovery atomic.Uint64    // current-session LTR recoveries (reset on sessGen++)
	ltrSessionAck      atomic.Uint64    // current-session Q72L acknowledgements (reset on sessGen++)
	ltrSessionFallback atomic.Uint64    // current-session LTR fallbacks (reset on sessGen++)
	ltrSessionGen      atomic.Uint64    // sessGen the per-session counters were last reset for
	dropsQueue         [2]atomic.Uint64 // sendCh / severe-backlog pressure
	dropsAwaitKey      [2]atomic.Uint64 // P-frame discarded while eye waits for IDR
	dropsAdmission     [2]atomic.Uint64 // stale seq / lapped pairMeta rejection
	dropsBadHeader     [2]atomic.Uint64 // FrameHeader.Encode validation failure
	dropsNet           [2]atomic.Uint64 // QUIC stream open / magic / write failure
	backlogMs          atomic.Int64     // when a send backlog last came back, in ms since start
	netDrops           [2]atomic.Uint64 // actual QUIC open/write/close drops (excludes IDR-wait P discards)
	audioDownPackets   atomic.Uint64
	audioMicPackets    atomic.Uint64
	// Mic uplink telemetry (cheap atomics on the datagram receive path).
	audioMicLastCodec     atomic.Uint32
	audioMicVoicedPackets atomic.Uint64
	audioMicBytesWritten  atomic.Uint64
	hapticsSent           atomic.Uint64
	// hapticSeq is the server-wide Q72H sequence authority: SendHaptic
	// overwrites every caller-supplied Seq with the next value from this
	// counter (starting at 1) so the viewer's per-hand monotonic check can
	// never be starved by a restarted page or unrelated caller counter.
	hapticSeq        atomic.Uint32
	targetBitrateBps atomic.Uint32
	// bitrateCeilBps is the operator-configured per-eye ceiling and
	// bitrateGen increments on every override. Both are guarded by mu so
	// the AIMD loop can never publish a value computed against a stale
	// ceiling after POST /api/bitrate has applied a new one.
	bitrateCeilBps uint32
	bitrateGen     uint64
	// bitrateNotifyMu serializes OnBitrateUpdate delivery between the
	// operator override path and the AIMD tick so a stale tick value can
	// never be delivered after the override that superseded it.
	bitrateNotifyMu sync.Mutex
	renderScalePct  atomic.Uint32
	autoDRS         atomic.Uint32 // 0 off, 1 on, 2 paused
	hostFPSX10      atomic.Uint32
	hostP50X10      atomic.Uint32
	hostP90X10      atomic.Uint32
	autoDRSHold     time.Time // ignore stale 0x07 mode echo until this
	scaleHold       time.Time
	scaleWant       uint16
	// Phase 8 clinician controls: mute latch + smoothed 0..1 RMS meter level
	// (math.Float32bits). Both are atomics so the Q72M path never locks and the
	// 90 Hz video hot path is untouched.
	audioMicMuted   atomic.Bool
	audioMicRmsBits atomic.Uint32
	// micStreamHub fans live 48 kHz PCM out to GET /api/mic/stream
	// subscribers (Track 2). Publish fast-paths with zero allocations when
	// it has no subscribers, so the Q72M path is untouched in that case.
	micStreamHub *micStreamHub
	// wifiHealth derives healthy/congested from the 10 Hz AIMD state with
	// hysteresis. It is updated off the 90 Hz media hot path only.
	wifiHealth *wifiHealthTracker
	// dropWindow holds the recent (~10 s) window of lifetime frame
	// counters sampled at the 10 Hz AIMD tick; the health drop rate is
	// derived from it so the tier describes the stream now, per session.
	dropWindow *dropWindow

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
	if cfg.AuthSource == "" {
		cfg.AuthSource = "none"
	}
	if cfg.certClock == nil {
		cfg.certClock = time.Now
	}
	if cfg.certCheckInterval <= 0 {
		cfg.certCheckInterval = defaultCertCheckInterval
	}

	var cert *EphemeralCert
	if (cfg.CertFile != "") != (cfg.KeyFile != "") {
		return nil, fmt.Errorf("transport: CertFile and KeyFile must be set together (--cert/--key)")
	}
	var err error
	if cfg.CertFile != "" {
		cert, err = LoadCertFile(cfg.CertFile, cfg.KeyFile)
	} else {
		cert, err = mintLANCert(cfg.certClock())
	}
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
		// Seed the controller LTR arm from the configured opt-in hooks so
		// Controller.LTRUsable() reflects this server's LTR configuration.
		LTR: cfg.OnEyeLTRRecovery != nil || cfg.OnLTRAck != nil,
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
		initFovK = FovK
	}

	// Clinical privacy (--no-trace): leave s.trace nil so no 6-DoF ring,
	// file stream, or /api/trace/save snapshot can ever be produced.
	var traceRec *TraceRecorder
	if !cfg.DisableTrace {
		traceRec, err = NewTraceRecorder(DefaultTraceRingCapacity, TraceMeta{
			Version: "0.1.0",
			Width:   cfg.Width,
			Height:  cfg.Height,
			Bitrate: cfg.BitrateMbpsPerEye,
			Scene:   cfg.SceneLabel,
		}, cfg.RecordTracePath)
		if err != nil {
			return nil, err
		}
	}

	// The /api/url-bridge nonce is generated fresh at startup and is never
	// derived from cfg.Token. 32 random bytes -> 64 hex chars.
	if cfg.BridgeToken == "" {
		var raw [32]byte
		if _, randErr := rand.Read(raw[:]); randErr != nil {
			return nil, fmt.Errorf("transport: generate bridge token: %w", randErr)
		}
		cfg.BridgeToken = hex.EncodeToString(raw[:])
	}

	srv := &Server{
		cfg:            cfg,
		log:            cfg.Logger,
		ctrl:           ctrl,
		fovPol:         fovPol,
		trace:          traceRec,
		start:          time.Now(),
		lastCtrlState:  ctrl.State().String(),
		lastFovTier:    initFovTier,
		initFovK:       initFovK,
		lastFovK:       initFovK,
		bridgeToken:    cfg.BridgeToken,
		authLimiter:    newAuthFailureLimiter(),
		sessions:       newSessionStore(),
		pairCodes:      newPairingCodeStore(),
		tickets:        newStreamTicketStore(),
		pairLimiter:    newPairingFailureLimiter(),
		micStreamHub:   newMicStreamHub(),
		wifiHealth:     newWiFiHealthTracker(),
		dropWindow:     newDropWindow(),
		bitrateCeilBps: uint32(cfg.BitrateMbpsPerEye) * 1_000_000,
		sendCh: [2]chan encoder.EncodedFrame{
			make(chan encoder.EncodedFrame, 16),
			make(chan encoder.EncodedFrame, 16),
		},
		poseNotify: make(chan struct{}, 1),
	}
	srv.hops = newHopLog(srv.start)
	srv.cert.Store(cert)
	srv.targetBitrateBps.Store(uint32(cfg.BitrateMbpsPerEye) * 1_000_000)
	srv.renderScalePct.Store(100)
	if cfg.Token != "" {
		srv.tokenHash = sha256.Sum256([]byte(cfg.Token))
		srv.tokenSet = true
	}
	if cfg.MetricsToken != "" {
		srv.metricsTokenHash = sha256.Sum256([]byte(cfg.MetricsToken))
		srv.metricsTokenSet = true
	}
	srv.bridgeTokenHash = sha256.Sum256([]byte(cfg.BridgeToken))
	return srv, nil
}

// BridgeToken returns the random loopback-only nonce required by
// /api/url-bridge. It is intentionally independent from the session Token.
func (s *Server) BridgeToken() string { return s.bridgeToken }

// ltrEnabled reports whether LTR recovery/ack hooks are configured. The
// --ltr-recovery opt-in in cmd_serve installs both hooks; either hook alone
// (tests, embeddings) also counts as configured.
func (s *Server) ltrEnabled() bool {
	return s.cfg.OnEyeLTRRecovery != nil || s.cfg.OnLTRAck != nil
}

// ltrUsable reports whether the controller's LTR arm is still viable.
// NewServer seeds the controller capability from the configured hooks, so
// a configured opt-in is usable at startup and any later controller
// revocation is reflected here.
func (s *Server) ltrUsable() bool {
	return s.ctrl != nil && s.ctrl.LTRUsable()
}

// incLTRRecovery records one LTR recovery episode in both the lifetime
// (Prometheus) and current-session (HealthSummary) counters.
func (s *Server) incLTRRecovery() {
	s.ltrRecovery.Add(1)
	s.ltrSessionRecovery.Add(1)
}

// incLTRAck records one Q72L acknowledgement in both counter pairs.
func (s *Server) incLTRAck() {
	s.ltrAck.Add(1)
	s.ltrSessionAck.Add(1)
}

// incLTRFallback records one LTR-to-IDR fallback in both counter pairs.
func (s *Server) incLTRFallback() {
	s.ltrFallback.Add(1)
	s.ltrSessionFallback.Add(1)
}

// resetSessionLTRCounters zeroes the per-session counters at a sessGen++
// boundary. Callers hold s.mu (the sessGen++ sites in server_wt.go do), so
// reading s.sessGen here is synchronized. The lifetime counters behind
// Prometheus _total are untouched and stay monotonic.
func (s *Server) resetSessionLTRCounters() {
	s.resetSessionLTRCountersForGen(s.sessGen)
}

func (s *Server) resetSessionLTRCountersForGen(gen uint64) {
	s.ltrSessionRecovery.Store(0)
	s.ltrSessionAck.Store(0)
	s.ltrSessionFallback.Store(0)
	s.ltrSessionGen.Store(gen)
}

// sampleDropWindow records the current lifetime frame counters in the
// recent-drop window. Called once per 10 Hz AIMD tick (aimdTick), never on
// the 90 Hz send path. The window itself clears on session generation
// change, so the sample that first sees a new sessGen only establishes the
// new session's baseline.
func (s *Server) sampleDropWindow() {
	if s == nil || s.dropWindow == nil {
		return
	}
	sent := saturatingAdd(s.framesSent[0].Load(), s.framesSent[1].Load())
	dropped := saturatingAdd(s.framesDropped[0].Load(), s.framesDropped[1].Load())
	s.dropWindow.sample(s.currentSessGen(), sent, dropped)
}

// recentFrameDropRate returns the windowed drop rate for session gen
// (0 for an idle, just-connected, or windowless server).
func (s *Server) recentFrameDropRate(gen uint64) float64 {
	if s == nil || s.dropWindow == nil {
		return 0
	}
	return s.dropWindow.rate(gen)
}

// currentSessGen snapshots the active session generation under the lock.
func (s *Server) currentSessGen() uint64 {
	s.mu.RLock()
	gen := s.sessGen
	s.mu.RUnlock()
	return gen
}

// sessGenStale reports whether gen belongs to a replaced session. Used only
// on (rare) write-error paths so the 90 Hz hot path pays no extra locking.
func (s *Server) sessGenStale(gen uint64) bool {
	s.mu.RLock()
	stale := gen != s.sessGen
	s.mu.RUnlock()
	return stale
}

// CertFingerprint returns the 64-char hex SHA-256 hash pinned by WebTransport clients.
func (s *Server) CertFingerprint() string { return s.cert.Load().FingerprintHex }

// PoseNotify returns a non-blocking signal channel woken on each incoming headset pose
// (and on initial viewer connect) so the host render loop can phase-lock to VSYNC.
func (s *Server) PoseNotify() <-chan struct{} { return s.poseNotify }

// Connected reports whether an active WebTransport headset session is connected.
func (s *Server) Connected() bool {
	s.mu.RLock()
	ok := s.sess != nil
	s.mu.RUnlock()
	return ok
}

// PosesReceived returns the total number of live headset pose datagrams received.
func (s *Server) PosesReceived() uint64 { return s.posesReceived.Load() }

// MicMuted reports the clinician microphone mute latch.
func (s *Server) MicMuted() bool { return s.audioMicMuted.Load() }

// SetMicMuted sets the clinician microphone mute latch. Muted Q72M audio is
// dropped before any host consumer (mic-out sink, URL bridge, spatial mixer).
func (s *Server) SetMicMuted(muted bool) { s.audioMicMuted.Store(muted) }

// SetMicRMS publishes the smoothed microphone RMS level, clamped to 0..1.
// Stores math.Float32bits in one atomic word so readers never tear.
// A non-zero level is never published while clinician-muted: a mic callback
// may compute RMS before observing mute and then attempt to store it after
// handleMic/receive-path zeroed the meter.
func (s *Server) SetMicRMS(rms float32) {
	if rms < 0 || math.IsNaN(float64(rms)) { // NaN or negative
		rms = 0
	} else if rms > 1 {
		rms = 1
	}
	if rms != 0 && s.audioMicMuted.Load() {
		s.audioMicRmsBits.Store(0)
		return
	}
	s.audioMicRmsBits.Store(math.Float32bits(rms))
	// Close the window where mute landed between the check and the store.
	if rms != 0 && s.audioMicMuted.Load() {
		s.audioMicRmsBits.Store(0)
	}
}

// MicRMS returns the last published 0..1 microphone RMS level.
func (s *Server) MicRMS() float32 { return math.Float32frombits(s.audioMicRmsBits.Load()) }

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
// (falling back to 127.0.0.1 if no LAN interface is up). When a token is
// configured each URL carries ?token= so scanning/printing the pairing URL
// (startup banner, QR code) authenticates seamlessly -- unless
// ServerConfig.RedactTokenInBanner is set (token-file/env credential or
// --no-trace), in which case the URLs keep wt=/hash= but omit ?token=.
// /api/status always passes includeToken=false so the raw token never appears in
// status JSON.
func (s *Server) PairingURLs() []string {
	return s.pairingURLs(s.cert.Load(), s.tokenSet && !s.cfg.RedactTokenInBanner)
}

func (s *Server) pairingURLs(cert *EphemeralCert, includeToken bool) []string {
	var httpPort, wtPort int
	if s.httpLn != nil {
		httpPort = portOf(s.httpLn.Addr())
	}
	if s.udpConn != nil {
		wtPort = portOf(s.udpConn.LocalAddr())
	}
	token := ""
	if includeToken {
		token = s.cfg.Token
	}
	eps := DiscoverLANEndpoints()
	urls := make([]string, 0, len(eps)+1)
	for _, ep := range eps {
		urls = append(urls, pairingURL(ep.IP.String(), httpPort, wtPort, cert.FingerprintHex, cert.CATrusted, token))
	}
	if len(urls) == 0 {
		urls = append(urls, pairingURL("127.0.0.1", httpPort, wtPort, cert.FingerprintHex, cert.CATrusted, token))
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

	if s.cert.Load().CATrusted && s.cfg.URLBridgeHandler != nil {
		bridgeLn, listenErr := net.Listen("tcp", "127.0.0.1:0")
		if listenErr != nil {
			_ = httpLn.Close()
			_ = udpConn.Close()
			return fmt.Errorf("transport: listen loopback bridge: %w", listenErr)
		}
		s.bridgeLn = bridgeLn
		mux := http.NewServeMux()
		mux.Handle("/api/url-bridge", s.requireBridgeToken(s.cfg.URLBridgeHandler))
		s.bridgeSrv = &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			if err := s.bridgeSrv.Serve(bridgeLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
				s.log.Error("loopback bridge server error", "err", err)
			}
		}()
	}

	s.httpLn = httpLn
	s.udpConn = udpConn
	s.ctx, s.cancel = context.WithCancel(parent)
	s.buildHTTPServer()
	s.buildWebTransportServer()

	s.wg.Add(5)
	go func() {
		defer s.wg.Done()
		s.certRenewalLoop()
	}()
	go func() {
		defer s.wg.Done()
		s.aimdLoop()
	}()
	go func() {
		defer s.wg.Done()
		var err error
		if s.cert.Load().CATrusted {
			// CA mode: HTTPS on the TCP viewer port with the same
			// tls.Certificate also used for WebTransport (:4433).
			err = s.httpSrv.ServeTLS(httpLn, "", "")
		} else {
			err = s.httpSrv.Serve(httpLn)
		}
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			s.log.Error("http server error", "err", err)
		}
	}()
	go func() {
		defer s.wg.Done()
		if err := s.wtSrv.Serve(udpConn); err != nil && s.ctx.Err() == nil {
			s.log.Error("webtransport server error", "err", err)
		}
	}()
	go func() {
		defer s.wg.Done()
		s.pairSendLoop()
	}()

	return nil
}

// Shutdown gracefully closes HTTP, WebTransport, and active sessions.
func (s *Server) Shutdown(ctx context.Context) error {
	if s.cancel != nil {
		s.cancel()
	}
	// Wake every /api/mic/stream handler (their channels close) so the
	// HTTP shutdown below never waits on a still-open PCM stream.
	if s.micStreamHub != nil {
		s.micStreamHub.Close()
	}
	s.mu.Lock()
	if s.sess != nil {
		_ = s.sess.CloseWithError(0, "server shutdown")
		s.sess = nil
	}
	s.mu.Unlock()

	if s.bridgeSrv != nil {
		_ = s.bridgeSrv.Close()
	}
	if s.httpSrv != nil {
		_ = s.httpSrv.Shutdown(ctx)
	}
	// Stop the WebTransport serve loop BEFORE closing the server: closing the
	// packet conn makes Serve return, so wtSrv.Close can never race Serve's
	// startup reference-count bookkeeping (a shutdown that wins the race
	// otherwise trips -race). The active session was already closed above.
	if s.udpConn != nil {
		_ = s.udpConn.Close()
	}
	s.wg.Wait()
	if s.wtSrv != nil {
		_ = s.wtSrv.Close()
	}
	if s.trace != nil {
		s.trace.Close()
	}
	return nil
}

// Status returns a snapshot of current server + controller metrics.
func (s *Server) Status() StatusSnapshot {
	s.mu.RLock()
	connected := s.sess != nil
	startedAt := s.sessStartedAt.Load()
	ctrlState := s.lastCtrlState
	fovTier := s.lastFovTier
	fovK := s.lastFovK
	waitingKey := s.eyeNeedsIDR
	sessGen := s.sessGen
	s.mu.RUnlock()

	// Align per-session LTR counters with the captured generation. The
	// sessGen++ sites reset them explicitly; this guards any other bump.
	if sessGen != s.ltrSessionGen.Load() {
		s.resetSessionLTRCountersForGen(sessGen)
	}

	// Uptime is derived read-only from the connect timestamp; a disconnected
	// server always reports 0 (the timestamp is cleared on kick/takeover/exit).
	var uptimeSec int64
	if connected && startedAt > 0 {
		if ms := time.Now().UnixMilli() - startedAt; ms > 0 {
			uptimeSec = ms / 1000
		}
	}

	wtPort := 0
	if s.udpConn != nil {
		wtPort = portOf(s.udpConn.LocalAddr())
	}
	host := "127.0.0.1"
	if eps := DiscoverLANEndpoints(); len(eps) > 0 {
		host = eps[0].IP.String()
	}

	// One snapshot, so certHash and the pairing URLs agree across a renewal.
	cert := s.cert.Load()
	var urls []string
	if s.httpLn != nil && s.udpConn != nil {
		// Status JSON must never contain the raw token: pairing URLs here
		// omit ?token= (Server.PairingURLs() used for the startup banner /
		// QR flow *does* include it, per spec).
		urls = s.pairingURLs(cert, false)
	}

	activeURL := ""
	if s.cfg.ActiveURL != nil {
		activeURL = s.cfg.ActiveURL()
	}
	if s.cfg.DisableTrace && activeURL != "" {
		activeURL = stripURLQuery(activeURL)
	}

	certMode := "pin"
	if cert.CATrusted {
		certMode = "ca"
	}

	// Snapshot the health inputs once so the nested HealthSummary always
	// agrees with the top-level WiFiHealth/FramesSent/FramesDropped fields
	// in this same snapshot, even if the live counters move right after.
	// The drop rate graded is the recent-window rate for this session
	// (drop_window.go), not the lifetime ratio of the counters snapshotted
	// here; those lifetime totals are still echoed verbatim at top level
	// and inside the summary.
	wifiHealth := s.wifiHealth.get()
	framesSent := [2]uint64{s.framesSent[0].Load(), s.framesSent[1].Load()}
	framesDropped := [2]uint64{s.framesDropped[0].Load(), s.framesDropped[1].Load()}
	windowedRate := s.recentFrameDropRate(sessGen)
	healthSummary := ComputeHealthSummary(HealthSummaryInput{
		WiFiHealth:    wifiHealth,
		FramesSent:    saturatingAdd(framesSent[0], framesSent[1]),
		FramesDropped: saturatingAdd(framesDropped[0], framesDropped[1]),
		FrameDropRate: &windowedRate,
		// HealthSummary is current-session: the per-session counters are
		// reset on every sessGen++ so unacknowledged-recovery and
		// fallback-rate signals describe this session, not process
		// lifetime. Prometheus _total uses the lifetime counters instead.
		LTRRecovery: s.ltrSessionRecovery.Load(),
		LTRAck:      s.ltrSessionAck.Load(),
		LTRFallback: s.ltrSessionFallback.Load(),
	})

	return StatusSnapshot{
		Version:                "0.1.0",
		CertHash:               cert.FingerprintHex,
		CertMode:               certMode,
		CaTrusted:              cert.CATrusted,
		WebTransportURL:        WebTransportURL(host, wtPort),
		PairingURLs:            urls,
		ActiveURL:              activeURL,
		CanSwitchURL:           s.cfg.OnSwitchURL != nil,
		RenderScalePct:         uint16(s.renderScalePct.Load()),
		AutoDRS:                s.autoDRSStatus(),
		HostFPS:                float64(s.hostFPSX10.Load()) / 10,
		HostGpuMsP50:           float64(s.hostP50X10.Load()) / 10,
		HostGpuMsP90:           float64(s.hostP90X10.Load()) / 10,
		Connected:              connected,
		SessionUptimeSec:       uptimeSec,
		AuthMode:               s.cfg.AuthSource,
		WiFiHealth:             wifiHealth,
		PosesReceived:          s.posesReceived.Load(),
		InputsReceived:         s.inputsReceived.Load(),
		FeedbackPackets:        s.feedbackPackets.Load(),
		FramesSent:             framesSent,
		FramesDropped:          framesDropped,
		SendQueueDepth:         [2]int{len(s.sendCh[0]), len(s.sendCh[1])},
		EyeWaitingKey:          waitingKey,
		FramesDroppedQueue:     [2]uint64{s.dropsQueue[0].Load(), s.dropsQueue[1].Load()},
		FramesDroppedAwaitKey:  [2]uint64{s.dropsAwaitKey[0].Load(), s.dropsAwaitKey[1].Load()},
		FramesDroppedAdmission: [2]uint64{s.dropsAdmission[0].Load(), s.dropsAdmission[1].Load()},
		FramesDroppedBadHeader: [2]uint64{s.dropsBadHeader[0].Load(), s.dropsBadHeader[1].Load()},
		FramesDroppedNet:       [2]uint64{s.dropsNet[0].Load(), s.dropsNet[1].Load()},
		SoloIDRRetries:         [2]uint64{s.soloIDRTotal[0].Load(), s.soloIDRTotal[1].Load()},
		AudioDownPackets:       s.audioDownPackets.Load(),
		AudioMicPackets:        s.audioMicPackets.Load(),
		AudioSource:            s.cfg.AudioSource,
		MicCodec:               s.cfg.PreferredMicCodec,
		AudioMicLastCodec:      uint8(s.audioMicLastCodec.Load()),
		AudioMicVoicedPackets:  s.audioMicVoicedPackets.Load(),
		AudioMicBytesWritten:   s.audioMicBytesWritten.Load(),
		AudioMicMuted:          s.MicMuted(),
		AudioMicRMS:            s.MicRMS(),
		MicStreamSubscribers:   s.MicStreamSubscribers(),
		MicStreamDroppedChunks: s.MicStreamDroppedChunks(),
		HapticsSent:            s.hapticsSent.Load(),
		TargetBitrateBps:       s.targetBitrateBps.Load(),
		ControllerState:        ctrlState,
		FoveationTier:          fovTier,
		FoveationK:             fovK,
		BrowserScene:           s.cfg.BrowserScene,
		EncodeWidth:            s.cfg.Width,
		EncodeHeight:           s.cfg.Height,
		LTREnabled:             s.ltrEnabled(),
		LTRUsable:              s.ltrUsable(),
		HealthSummary:          healthSummary,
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
// PrepareStereoPair snapshots one consistent pose + adaptive 6-DoF prediction
// and per-axis directional overscan via the canonical CaptureLaw, assigning a
// strictly monotonic poseSeq shared identically by Left and Right eyes.
func (s *Server) PrepareStereoPair(pairID uint64) (leftC2W, leftProj, rightC2W, rightProj [16]float32) {
	s.mu.Lock()
	s.nextPoseSeq++
	seq := s.nextPoseSeq
	sampleMs := float64(time.Since(s.start).Microseconds()) / 1000.0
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

		ageSec := 0.0
		if pt := s.captureLaw.PrevPoseTime(); !pt.IsZero() {
			ageSec = time.Since(pt).Seconds()
		}
		dec := s.captureLaw.Apply(leftC2W, leftProj, rightC2W, rightProj, ageSec)
		leftC2W = dec.LeftC2W
		leftProj = dec.LeftProj
		rightC2W = dec.RightC2W
		rightProj = dec.RightProj
		s.lastPredShift = dec.PredShift
		s.lastOverscan = dec.Overscan
	} else {
		leftC2W, leftProj = defaultEyeMatrices(0)
		rightC2W, rightProj = defaultEyeMatrices(1)
		leftProj = ApplyOverscanShifted(leftProj, float32(controller.OXFloor), float32(controller.OYFloor), 0, 0)
		rightProj = ApplyOverscanShifted(rightProj, float32(controller.OXFloor), float32(controller.OYFloor), 0, 0)
	}

	s.pairMeta[pairID%256] = pairSnapshot{
		pairID:   pairID,
		sessGen:  s.sessGen,
		poseSeq:  seq,
		sampleMs: sampleMs,
		c2w:      [2][16]float32{leftC2W, rightC2W},
		proj:     [2][16]float32{leftProj, rightProj},
	}
	var poseRx time.Time
	if s.hasPose {
		poseRx = s.captureLaw.PrevPoseTime()
	}
	s.hops.begin(pairID, seq, sampleMs, poseRx, time.Now())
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

// stripURLQuery removes the query string (and any fragment) from raw,
// used for activeURL in /api/status under --no-trace clinical privacy so
// credential-bearing query parameters are never advertised.
func stripURLQuery(raw string) string {
	if u, err := url.Parse(raw); err == nil && u.Scheme != "" {
		u.RawQuery = ""
		u.ForceQuery = false
		u.Fragment = ""
		u.RawFragment = ""
		return u.String()
	}
	if i := strings.IndexByte(raw, '?'); i >= 0 {
		return raw[:i]
	}
	return raw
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

// BridgeAddr returns the private plain-HTTP bridge address, or empty when unused.
func (s *Server) BridgeAddr() string {
	if s.bridgeLn == nil {
		return ""
	}
	return s.bridgeLn.Addr().String()
}
