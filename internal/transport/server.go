package transport

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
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
	AuthSource      string
	DisableTrace    bool // clinical privacy: no flight-recorder ring, no /api/trace/save, no pose logging
	Logger          *slog.Logger
	OnIDRRequest    func()                              // invoked when a viewer requests an immediate paired keyframe
	OnEyeIDR        func(eye int)                       // optional single-eye IDR recovery hook (falls back to OnIDRRequest)
	OnBitrateUpdate func(bpsPerEye uint32)              // optional 10 Hz AIMD bitrate update hook
	OnMicAudio      func(AudioHeader, []byte)           // invoked on incoming Q72M Quest microphone datagrams
	OnSwitchURL     func(rawURL string) (string, error) // optional live --url hot-switch hook for /api/switch-url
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
}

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
	HapticsSent           uint64  `json:"hapticsSent"`
	TargetBitrateBps      uint32  `json:"targetBitrateBps"`
	ControllerState       string  `json:"controllerState"`
	FoveationTier         uint8   `json:"foveationTier"`
	FoveationK            float64 `json:"foveationK"`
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
	cfg     ServerConfig
	log     *slog.Logger
	cert    *EphemeralCert
	httpSrv *http.Server
	httpLn  net.Listener
	wtSrv   *webtransport.Server
	udpConn *net.UDPConn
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
	// cookie) and single-use 8-char headset pairing codes. A restart wipes
	// both maps. Touched only on HTTP/handshake auth paths, never the 90 Hz
	// media hot path.
	sessions    *sessionStore
	pairCodes   *pairingCodeStore
	pairLimiter *authFailureLimiter

	ctrl   *controller.Controller
	fovPol *controller.FovController
	trace  *TraceRecorder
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
	lastSoloIDR      [2]time.Time
	soloCount        [2]uint8
	soloIDRTotal     [2]atomic.Uint64
	sendCh           [2]chan encoder.EncodedFrame
	poseNotify       chan struct{}
	lastCtrlState    string
	lastFovTier      uint8
	initFovK         float64
	lastFovK         float64
	lastFb           controller.Feedback
	hasLastFb        bool
	posesReceived    atomic.Uint64
	inputsReceived   atomic.Uint64
	feedbackPackets  atomic.Uint64
	framesSent       [2]atomic.Uint64
	framesDropped    [2]atomic.Uint64
	dropsQueue       [2]atomic.Uint64 // sendCh / severe-backlog pressure
	dropsAwaitKey    [2]atomic.Uint64 // P-frame discarded while eye waits for IDR
	dropsAdmission   [2]atomic.Uint64 // stale seq / lapped pairMeta rejection
	dropsBadHeader   [2]atomic.Uint64 // FrameHeader.Encode validation failure
	dropsNet         [2]atomic.Uint64 // QUIC stream open / magic / write failure
	netDrops         [2]atomic.Uint64 // actual QUIC open/write/close drops (excludes IDR-wait P discards)
	audioDownPackets atomic.Uint64
	audioMicPackets  atomic.Uint64
	// Mic uplink telemetry (cheap atomics on the datagram receive path).
	audioMicLastCodec     atomic.Uint32
	audioMicVoicedPackets atomic.Uint64
	audioMicBytesWritten  atomic.Uint64
	hapticsSent           atomic.Uint64
	targetBitrateBps      atomic.Uint32
	renderScalePct        atomic.Uint32
	autoDRS               atomic.Uint32 // 0 off, 1 on, 2 paused
	hostFPSX10            atomic.Uint32
	hostP50X10            atomic.Uint32
	hostP90X10            atomic.Uint32
	autoDRSHold           time.Time // ignore stale 0x07 mode echo until this
	scaleHold             time.Time
	scaleWant             uint16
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

	var cert *EphemeralCert
	if (cfg.CertFile != "") != (cfg.KeyFile != "") {
		return nil, fmt.Errorf("transport: CertFile and KeyFile must be set together (--cert/--key)")
	}
	var err error
	if cfg.CertFile != "" {
		cert, err = LoadCertFile(cfg.CertFile, cfg.KeyFile)
	} else {
		endpoints := DiscoverLANEndpoints()
		ips := make([]net.IP, 0, len(endpoints))
		for _, ep := range endpoints {
			ips = append(ips, ep.IP)
		}
		cert, err = GenerateEphemeralCert(ips, 7)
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
		cfg:           cfg,
		log:           cfg.Logger,
		cert:          cert,
		ctrl:          ctrl,
		fovPol:        fovPol,
		trace:         traceRec,
		start:         time.Now(),
		lastCtrlState: ctrl.State().String(),
		lastFovTier:   initFovTier,
		initFovK:      initFovK,
		lastFovK:      initFovK,
		bridgeToken:   cfg.BridgeToken,
		authLimiter:   newAuthFailureLimiter(),
		sessions:      newSessionStore(),
		pairCodes:     newPairingCodeStore(),
		pairLimiter:   newPairingFailureLimiter(),
		micStreamHub:  newMicStreamHub(),
		wifiHealth:    newWiFiHealthTracker(),
		sendCh: [2]chan encoder.EncodedFrame{
			make(chan encoder.EncodedFrame, 16),
			make(chan encoder.EncodedFrame, 16),
		},
		poseNotify: make(chan struct{}, 1),
	}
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

// requestTokenCandidates collects the accepted session credential carriers:
// X-OpenCloudXR-Token header, Authorization: Bearer, or ?token=.
func requestTokenCandidates(r *http.Request) []string {
	var candidates []string
	if h := r.Header.Get("X-OpenCloudXR-Token"); h != "" {
		candidates = append(candidates, h)
	}
	if auth := r.Header.Get("Authorization"); len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		if tok := strings.TrimSpace(auth[7:]); tok != "" {
			candidates = append(candidates, tok)
		}
	}
	if q := r.URL.Query().Get("token"); q != "" {
		candidates = append(candidates, q)
	}
	return candidates
}

// constantTimeTokenMatch hashes each candidate and compares it in constant
// time against the precomputed hash of the expected secret.
func constantTimeTokenMatch(candidates []string, want [32]byte) bool {
	for _, got := range candidates {
		sum := sha256.Sum256([]byte(got))
		if subtle.ConstantTimeCompare(sum[:], want[:]) == 1 {
			return true
		}
	}
	return false
}

// checkToken reports whether r carries the configured optional auth token.
// When no token is configured every request is allowed (backward compatible).
// Accepted carriers: X-OpenCloudXR-Token, Authorization: Bearer, ?token=, and
// (Phase 14) a live HttpOnly ocx_session cookie minted by /api/auth/unlock or
// /api/auth/pair. The cookie path authorizes /api/*, /dashboard, and the
// WebTransport /q72b upgrade exactly like the header/bearer/query token.
func (s *Server) checkToken(r *http.Request) bool {
	if !s.tokenSet {
		return true
	}
	if constantTimeTokenMatch(requestTokenCandidates(r), s.tokenHash) {
		return true
	}
	if c, err := r.Cookie(sessionCookieName); err == nil && s.sessions.Validate(c.Value) {
		return true
	}
	return false
}

// checkMetricsToken authorizes /api/metrics. A dedicated metrics token, when
// configured, is the ONLY accepted credential there (the session token is
// deliberately rejected). Otherwise it falls back to the session token, and
// to open access when neither is configured.
func (s *Server) checkMetricsToken(r *http.Request) bool {
	if s.metricsTokenSet {
		return constantTimeTokenMatch(requestTokenCandidates(r), s.metricsTokenHash)
	}
	return s.checkToken(r)
}

// checkBridgeToken authorizes /api/url-bridge with the loopback BridgeToken
// only. The session Token is never accepted on this endpoint.
func (s *Server) checkBridgeToken(r *http.Request) bool {
	candidates := requestTokenCandidates(r)
	if q := r.URL.Query().Get("bridge_token"); q != "" {
		candidates = append(candidates, q)
	}
	if h := r.Header.Get("X-OpenCloudXR-Bridge-Token"); h != "" {
		candidates = append(candidates, h)
	}
	return constantTimeTokenMatch(candidates, s.bridgeTokenHash)
}

// authorize validates one request against a token predicate, applying the
// per-IP failed-auth limiter. It writes 401/429 and returns false on failure.
func (s *Server) authorize(w http.ResponseWriter, r *http.Request, check func(*http.Request) bool) bool {
	ip := clientIP(r)
	if s.authLimiter.blocked(ip) {
		w.Header().Set("Retry-After", strconv.Itoa(int(authFailWindow.Seconds())))
		http.Error(w, "too many requests", http.StatusTooManyRequests)
		return false
	}
	if !check(r) {
		s.authLimiter.fail(ip)
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return false
	}
	s.authLimiter.success(ip)
	return true
}

// requireToken wraps an HTTP handler with session-token auth, returning
// 401/429 before the wrapped handler (and any server state it touches) runs.
func (s *Server) requireToken(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.authorize(w, r, s.checkToken) {
			return
		}
		next.ServeHTTP(w, r)
	})
}

// requireMetricsToken gates /api/metrics on the metrics token (or fallback).
func (s *Server) requireMetricsToken(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.authorize(w, r, s.checkMetricsToken) {
			return
		}
		next.ServeHTTP(w, r)
	})
}

// requireBridgeToken gates /api/url-bridge on loopback RemoteAddr AND the
// BridgeToken nonce. Non-loopback callers get 403 even with a valid nonce.
func (s *Server) requireBridgeToken(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isLoopbackRemote(r.RemoteAddr) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if !s.authorize(w, r, s.checkBridgeToken) {
			return
		}
		next.ServeHTTP(w, r)
	})
}

// writeJSON writes v as a JSON body with an explicit status code.
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// sessionCookie builds the host-only browser session cookie. Domain is never
// set (host-only), it is always HttpOnly + SameSite=Strict + Path=/, and it is
// marked Secure whenever the request arrived over TLS. maxAge is in seconds;
// -1 asks the browser to delete it.
func sessionCookie(r *http.Request, id string, maxAge int) *http.Cookie {
	return &http.Cookie{
		Name:     sessionCookieName,
		Value:    id,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		Secure:   r.TLS != nil,
	}
}

// setSessionCookie mints nothing: it only attaches an already-created session
// ID to the response with the fixed 8 hour lifetime.
func (s *Server) setSessionCookie(w http.ResponseWriter, r *http.Request, id string) {
	http.SetCookie(w, sessionCookie(r, id, int(sessionTTL.Seconds())))
}

// clearSessionCookie expires the session cookie with Max-Age=-1.
func (s *Server) clearSessionCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, sessionCookie(r, "", -1))
}

// handleAuthStatus is the only always-open API: it reports whether a
// credential is required and whether this request already carries a valid one
// (header, bearer, ?token=, or a live ocx_session cookie). It exposes nothing
// else.
func (s *Server) handleAuthStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{
		"authRequired": s.tokenSet,
		"ok":           s.checkToken(r),
	})
}

// handleAuthUnlock exchanges the session token for an HttpOnly cookie. It is
// Origin-checked, per-IP rate limited, and compares the token in constant time.
func (s *Server) handleAuthUnlock(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	ip := clientIP(r)
	if s.authLimiter.blocked(ip) {
		w.Header().Set("Retry-After", strconv.Itoa(int(authFailWindow.Seconds())))
		http.Error(w, "too many requests", http.StatusTooManyRequests)
		return
	}
	var req struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil {
		s.authLimiter.fail(ip)
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if !s.tokenSet {
		// Open dev mode: nothing to unlock, and no cookie is needed.
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}
	if !constantTimeTokenMatch([]string{req.Token}, s.tokenHash) {
		s.authLimiter.fail(ip)
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	s.authLimiter.success(ip)
	id := s.sessions.Create()
	if id == "" {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	s.setSessionCookie(w, r, id)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handlePairMint mints one single-use 8-character headset pairing code. The
// route is wrapped in requireToken, so only an authenticated session (cookie or
// session token -- never the metrics token) reaches it.
func (s *Server) handlePairMint(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	code, err := s.pairCodes.Mint()
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"code":   code,
		"ttlSec": int(pairingCodeTTL.Seconds()),
	})
}

// handleAuthPair consumes a single-use pairing code and exchanges it for an
// HttpOnly cookie. It has its own tighter per-IP budget (5 failures / 60 s ->
// 429) so a 40-bit code can never be brute-forced.
func (s *Server) handleAuthPair(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	ip := clientIP(r)
	if s.pairLimiter.blocked(ip) {
		w.Header().Set("Retry-After", strconv.Itoa(int(pairFailWindow.Seconds())))
		http.Error(w, "too many requests", http.StatusTooManyRequests)
		return
	}
	var req struct {
		Code string `json:"code"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil {
		s.pairLimiter.fail(ip)
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	if !s.pairCodes.Consume(req.Code) {
		s.pairLimiter.fail(ip)
		http.Error(w, "invalid or expired pairing code", http.StatusUnauthorized)
		return
	}
	s.pairLimiter.success(ip)
	id := s.sessions.Create()
	if id == "" {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	s.setSessionCookie(w, r, id)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleAuthLogout deletes the browser session (if any) and clears the cookie.
func (s *Server) handleAuthLogout(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	if c, err := r.Cookie(sessionCookieName); err == nil {
		s.sessions.Delete(c.Value)
	}
	s.clearSessionCookie(w, r)
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// originAllowed is the viewer-origin allowlist for WebTransport. It is only
// enforced when token auth or CA TLS is active; otherwise (local dev and the
// existing tests) any origin is accepted for backward compatibility. An empty
// Origin is always allowed so non-browser tests/CLI clients keep working.
func (s *Server) originAllowed(origin string) bool {
	if !s.tokenSet && !s.cert.CATrusted {
		return true
	}
	origin = strings.TrimSpace(origin)
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return false
	}
	if !s.allowedViewerHost(strings.ToLower(u.Hostname())) {
		return false
	}
	port := u.Port()
	if port == "" {
		return false
	}
	if s.httpLn != nil && port != strconv.Itoa(portOf(s.httpLn.Addr())) {
		return false
	}
	return true
}

// allowedViewerHost accepts loopback names/IPs, discovered LAN IPs, and the
// certificate's DNS/IP SANs (the exact hosts a Quest Browser viewer can use).
func (s *Server) allowedViewerHost(host string) bool {
	switch host {
	case "localhost", "127.0.0.1", "::1":
		return true
	}
	for _, ep := range DiscoverLANEndpoints() {
		if strings.EqualFold(ep.IP.String(), host) {
			return true
		}
	}
	if s.cert != nil && s.cert.TLSCert.Leaf != nil {
		for _, dns := range s.cert.TLSCert.Leaf.DNSNames {
			if strings.EqualFold(dns, host) {
				return true
			}
		}
		for _, ip := range s.cert.TLSCert.Leaf.IPAddresses {
			if strings.EqualFold(ip.String(), host) {
				return true
			}
		}
	}
	return false
}

// checkViewerOrigin reports whether r's Origin header is acceptable for a
// state-changing viewer API. Requests without an Origin (CLI, native tests)
// are always allowed; browser requests must match the viewer allowlist.
func (s *Server) checkViewerOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if strings.TrimSpace(origin) == "" {
		return true
	}
	return s.originAllowed(origin)
}

// checkOrigin adapts originAllowed to webtransport.Server.CheckOrigin.
func (s *Server) checkOrigin(r *http.Request) bool {
	return s.checkViewerOrigin(r)
}

// withSecurityHeaders adds hardening headers to API/dashboard/HTML responses
// whenever token auth or CA TLS is active. HSTS is only meaningful (and only
// emitted) when the viewer is actually served over CA HTTPS.
func (s *Server) withSecurityHeaders(next http.Handler) http.Handler {
	if !s.tokenSet && !s.cert.CATrusted {
		return next
	}
	caHTTPS := s.cert.CATrusted
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Cache-Control", "no-store")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Content-Security-Policy", "frame-ancestors 'none'")
		if caHTTPS {
			h.Set("Strict-Transport-Security", "max-age=31536000")
		}
		next.ServeHTTP(w, r)
	})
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
func (s *Server) CertFingerprint() string { return s.cert.FingerprintHex }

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
func (s *Server) SetMicRMS(rms float32) {
	if rms < 0 || math.IsNaN(float64(rms)) { // NaN or negative
		rms = 0
	} else if rms > 1 {
		rms = 1
	}
	s.audioMicRmsBits.Store(math.Float32bits(rms))
}

// MicRMS returns the last published 0..1 microphone RMS level.
func (s *Server) MicRMS() float32 { return math.Float32frombits(s.audioMicRmsBits.Load()) }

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
	s.mu.Unlock()

	_ = sess.CloseWithError(1, "kicked by clinician")
	// Clear the live meter so no ghost level survives the disconnect. The mute
	// latch is intentionally kept: a clinician mute applies to the next headset.
	s.SetMicRMS(0)
	s.wifiHealth.reset()
	return gen, true
}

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
// /api/status always uses pairingURLs(false) so the raw token never appears in
// status JSON.
func (s *Server) PairingURLs() []string {
	return s.pairingURLs(s.tokenSet && !s.cfg.RedactTokenInBanner)
}

func (s *Server) pairingURLs(includeToken bool) []string {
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
		urls = append(urls, pairingURL(ep.IP.String(), httpPort, wtPort, s.cert.FingerprintHex, s.cert.CATrusted, token))
	}
	if len(urls) == 0 {
		urls = append(urls, pairingURL("127.0.0.1", httpPort, wtPort, s.cert.FingerprintHex, s.cert.CATrusted, token))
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

	// HTTP/1.1 viewer + status server. When a token is configured, every
	// /api/* route (except /api/auth/status, the loopback-only
	// /api/url-bridge with its own BridgeToken, and the unlock/pair/logout
	// ceremonies which carry their own limiters) is gated with checkToken
	// (401 on failure, checked before any handler/state runs).
	// /, /index.html, /dashboard(.html), static JS/CSS, and /healthz stay
	// open: they are static shells that contain no secrets and no server
	// state, and the browser needs them to render the unlock overlay. Every
	// piece of live data still comes from a gated /api/* route.
	httpMux := http.NewServeMux()
	httpMux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok\n"))
	})
	// Phase 14 auth ceremony. /api/auth/status is deliberately always
	// reachable and returns nothing but two booleans.
	httpMux.HandleFunc("/api/auth/status", s.handleAuthStatus)
	httpMux.HandleFunc("/api/auth/unlock", s.handleAuthUnlock)
	httpMux.HandleFunc("/api/auth/pair", s.handleAuthPair)
	httpMux.HandleFunc("/api/auth/logout", s.handleAuthLogout)
	// Minting requires an authenticated session (cookie or session token);
	// the metrics token is never accepted here.
	httpMux.Handle("/api/pair/mint", s.requireToken(http.HandlerFunc(s.handlePairMint)))
	httpMux.Handle("/api/status", s.requireToken(http.HandlerFunc(s.handleStatus)))
	// /api/metrics uses the dedicated read-only metrics token when set; the
	// session token is NOT accepted there in that case.
	httpMux.Handle("/api/metrics", s.requireMetricsToken(http.HandlerFunc(s.handleMetrics)))
	httpMux.Handle("/api/switch-url", s.requireToken(http.HandlerFunc(s.handleSwitchURL)))
	httpMux.Handle("/api/bitrate", s.requireToken(http.HandlerFunc(s.handleBitrate)))
	httpMux.Handle("/api/mic", s.requireToken(http.HandlerFunc(s.handleMic)))
	// Track 2 mic PCM stream. Deliberately NOT wrapped in requireToken:
	// that middleware writes an "unauthorized" body on 401, but this
	// endpoint must return a bare 401 (empty body) before any PCM byte.
	// handleMicStream gates itself with checkToken (session token /
	// Bearer / ocx_session cookie; metrics token rejected) instead.
	httpMux.HandleFunc("/api/mic/stream", s.handleMicStream)
	httpMux.Handle("/api/session/kick", s.requireToken(http.HandlerFunc(s.handleKick)))
	httpMux.Handle("/api/render-scale", s.requireToken(http.HandlerFunc(s.handleRenderScale)))
	httpMux.Handle("/api/test-haptic", s.requireToken(http.HandlerFunc(s.handleTestHaptic)))
	httpMux.Handle("/api/trace/status", s.requireToken(http.HandlerFunc(s.handleTraceStatus)))
	httpMux.Handle("/api/trace/save", s.requireToken(http.HandlerFunc(s.handleTraceSave)))
	// The dashboard shell is open so it can render its own unlock form; its
	// data (and the Pair Headset / Logout actions) still require auth.
	httpMux.HandleFunc("/dashboard", func(w http.ResponseWriter, r *http.Request) {
		target := "/dashboard.html"
		if tok := r.URL.Query().Get("token"); tok != "" {
			target += "?token=" + url.QueryEscape(tok)
		}
		http.Redirect(w, r, target, http.StatusFound)
	})
	if s.cfg.URLBridgeHandler != nil {
		// Loopback + BridgeToken only: the host Chromium shim never gets the
		// session Token, so an untrusted --url page cannot reach /q72b,
		// /api/switch-url, or /api/trace/save.
		httpMux.Handle("/api/url-bridge", s.requireBridgeToken(s.cfg.URLBridgeHandler))
	}
	// The dashboard HTML shell is static (no pairing URLs, cert hash, or
	// patient data are embedded); everything it displays is fetched from the
	// gated /api/* routes. Serving it openly lets an unauthenticated browser
	// render the unlock form instead of a bare 401.
	viewerH := viewer.Handler()
	httpMux.Handle("/dashboard.html", viewerH)
	httpMux.Handle("/", viewerH)

	var httpHandler http.Handler = httpMux
	httpHandler = s.withSecurityHeaders(httpHandler)
	if s.tokenSet {
		// Never leak ?token= to third parties via Referer on any HTTP response.
		secured := httpHandler
		httpHandler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Referrer-Policy", "no-referrer")
			secured.ServeHTTP(w, r)
		})
	}

	s.httpSrv = &http.Server{
		Handler:           httpHandler,
		ReadHeaderTimeout: 5 * time.Second,
	}
	if s.cert.CATrusted {
		s.httpSrv.TLSConfig = &tls.Config{
			Certificates: []tls.Certificate{s.cert.TLSCert},
			NextProtos:   []string{"http/1.1"},
		}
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
		CheckOrigin: s.checkOrigin,
	}

	s.wg.Add(4)
	go func() {
		defer s.wg.Done()
		s.aimdLoop()
	}()
	go func() {
		defer s.wg.Done()
		var err error
		if s.cert.CATrusted {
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

// Status returns a snapshot of current server + controller metrics.
func (s *Server) Status() StatusSnapshot {
	s.mu.RLock()
	connected := s.sess != nil
	startedAt := s.sessStartedAt.Load()
	ctrlState := s.lastCtrlState
	fovTier := s.lastFovTier
	fovK := s.lastFovK
	waitingKey := s.eyeNeedsIDR
	s.mu.RUnlock()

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

	var urls []string
	if s.httpLn != nil && s.udpConn != nil {
		// Status JSON must never contain the raw token: pairing URLs here
		// omit ?token= (Server.PairingURLs() used for the startup banner /
		// QR flow *does* include it, per spec).
		urls = s.pairingURLs(false)
	}

	activeURL := ""
	if s.cfg.ActiveURL != nil {
		activeURL = s.cfg.ActiveURL()
	}
	if s.cfg.DisableTrace && activeURL != "" {
		activeURL = stripURLQuery(activeURL)
	}

	certMode := "pin"
	if s.cert.CATrusted {
		certMode = "ca"
	}
	return StatusSnapshot{
		Version:                "0.1.0",
		CertHash:               s.cert.FingerprintHex,
		CertMode:               certMode,
		CaTrusted:              s.cert.CATrusted,
		WebTransportURL:        fmt.Sprintf("https://%s:%d/q72b", host, wtPort),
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
		WiFiHealth:             s.wifiHealth.get(),
		PosesReceived:          s.posesReceived.Load(),
		InputsReceived:         s.inputsReceived.Load(),
		FeedbackPackets:        s.feedbackPackets.Load(),
		FramesSent:             [2]uint64{s.framesSent[0].Load(), s.framesSent[1].Load()},
		FramesDropped:          [2]uint64{s.framesDropped[0].Load(), s.framesDropped[1].Load()},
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
		HapticsSent:            s.hapticsSent.Load(),
		TargetBitrateBps:       s.targetBitrateBps.Load(),
		ControllerState:        ctrlState,
		FoveationTier:          fovTier,
		FoveationK:             fovK,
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
		s.countDrop(f.Eye, dropCauseQueue, 1)
		s.netDrops[f.Eye].Add(1)
		s.markEyeNeedsIDR(f.Eye)
	}
}

func (s *Server) markEyeNeedsIDR(eye int) {
	s.markEyeNeedsIDRMode(eye, true)
}

func (s *Server) markEyeNeedsIDRMode(eye int, realLoss bool) {
	// Opt-in LTR recovery: single-eye refresh, no epoch bump, no IDR hook.
	// Falls through to the exact existing IDR path when nil or false.
	if s.cfg.OnEyeLTRRecovery != nil && s.cfg.OnEyeLTRRecovery(eye) {
		s.mu.Lock()
		s.eyeNeedsIDR[eye] = true
		if realLoss {
			s.lossGen[eye]++
		}
		s.mu.Unlock()
		return
	}

	now := time.Now()
	need := false
	solo := false
	pairedBump := false
	s.mu.Lock()
	wasNeeded := s.eyeNeedsIDR[eye]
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
	if req.Mbps < 4 || req.Mbps > 80 {
		http.Error(w, "mbps must be in 4..80", http.StatusBadRequest)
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

// handleMic applies the clinician host microphone mute latch for POST
// /api/mic {"muted":bool}. It only flips atomics: the Q72M receive path reads
// them lock-free and the 90 Hz video hot path never touches them.
func (s *Server) handleMic(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req struct {
		Muted bool `json:"muted"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024)).Decode(&req); err != nil {
		http.Error(w, "invalid json", http.StatusBadRequest)
		return
	}
	s.SetMicMuted(req.Muted)
	if req.Muted {
		s.SetMicRMS(0)
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "muted": req.Muted})
}

// handleKick disconnects the active headset for POST /api/session/kick. It is
// gated by the session token (never the read-only metrics token) and by the
// viewer Origin allowlist when a browser sends an Origin header. A kick with
// no active session is 409 Conflict, so a double-kick is idempotent-safe.
func (s *Server) handleKick(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.checkViewerOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}
	gen, kicked := s.KickSession()
	w.Header().Set("Content-Type", "application/json")
	if !kicked {
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]any{"kicked": false, "error": "no active session"})
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"kicked": true, "sessGen": gen})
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
	if s.cfg.DisableTrace {
		_ = json.NewEncoder(w).Encode(map[string]bool{"disabled": true})
		return
	}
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
			// Private per-snapshot temp dir (0700): never a predictable path in
			// the shared temp directory.
			tmpDir, err := os.MkdirTemp("", "opencloudxr-traces-*")
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			dir = tmpDir
		} else if err := os.MkdirAll(dir, 0o700); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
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
	if !s.authorize(w, r, s.checkToken) {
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
	s.sessFirstPose = false
	s.hasPose = false
	s.hasInput = false
	s.latestPose = PoseDatagram{}
	s.latestInput = InputDatagram{}
	s.captureLaw.Reset()
	s.lastPredShift = [3]float32{}
	s.lastOverscan = [2]float32{}
	s.hasLastFb = false
	s.lastFb = controller.Feedback{}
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
		}
		s.mu.Unlock()
		if current {
			// No link: clear the derived Wi-Fi badge so it cannot stay amber
			// after the headset is gone. A takeover keeps the new session's state.
			s.wifiHealth.reset()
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
	s.handlePose(s.currentSessGen(), pose)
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
		if hdr.Flags&AudioFlagVAD != 0 {
			s.audioMicVoicedPackets.Add(1)
		}
		s.audioMicBytesWritten.Add(uint64(len(payload)))
		micCb := s.cfg.OnMicAudio
		muted := s.audioMicMuted.Load()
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
		s.publishQ72MToMicStream(hdr, payload, muted)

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
		s.inputsReceived.Add(1)
		s.latestInput = in
		s.hasInput = true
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
		s.inputsReceived.Add(1)
		s.latestInput = in
		s.hasInput = true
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
		s.lastFb = fb
		s.hasLastFb = true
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

// poseIDRCooldown returns the pose-flag IDR cooldown for the current per-eye
// target bitrate: 600 ms at >= 8 Mbps/eye (healthy), 2000 ms below it.
func (s *Server) poseIDRCooldown() time.Duration {
	if s.targetBitrateBps.Load() < idrCongestedBelowBps {
		return idrCooldownCongested
	}
	return idrCooldownHealthy
}

func (s *Server) handlePose(sessGen uint64, pose PoseDatagram) {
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
		if s.cfg.OnIDRRequest != nil && now.Sub(s.lastIDRTime) >= 500*time.Millisecond {
			s.lastIDRTime = now
			s.eyeNeedsIDR = [2]bool{true, true}
			s.lossGen[0]++
			s.lossGen[1]++
			s.soloCount = [2]uint8{}
			s.lastSoloIDR = [2]time.Time{}
			s.drainSendChLocked(0)
			s.drainSendChLocked(1)
			needIDR = true
		}
	} else if pose.Flags&PoseFlagIDRRequest != 0 && s.cfg.OnIDRRequest != nil && now.Sub(s.lastIDRTime) >= s.poseIDRCooldown() {
		s.lastIDRTime = now
		s.eyeNeedsIDR = [2]bool{true, true}
		s.lossGen[0]++
		s.lossGen[1]++
		s.soloCount = [2]uint8{}
		s.lastSoloIDR = [2]time.Time{}
		s.drainSendChLocked(0)
		s.drainSendChLocked(1)
		needIDR = true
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
