package urlbridge

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simnova/open-cloudxr/internal/assetcache"
	"github.com/simnova/open-cloudxr/internal/encoder"
)

// FoveatedEncodeSize is the encoded size of a page drawn at render pixels when it is
// warped with FovK 0.40: the centre keeps the page's detail and the encoder has about
// a third less to do. A multiple of 64, as the encoder prefers.
func FoveatedEncodeSize(render int) int { return render * 84 / 100 / 64 * 64 }

//go:embed webxr_shim.js
var webxrShimJS string

// Config configures the external WebXR URL host renderer bridge.
type Config struct {
	TargetURL         string
	BridgeWSURL       string // e.g. ws://127.0.0.1:8080/api/url-bridge
	ChromeBin         string // optional explicit browser binary
	EyeWidth          int
	EyeHeight         int
	EncodeWidth       int     // per eye; 0 means EyeWidth
	EncodeHeight      int     // per eye; 0 means EyeHeight
	FovK              float64 // centre-weighted warp strength; 0 encodes the page as drawn
	BitrateMbpsPerEye int
	Visible           bool // show host Chrome window instead of --headless=new
	AutoEnterVR       bool
	// Relaunch brings the host browser back, with backoff and a retry cap, when
	// it dies mid-session. Off, the loss is only logged: a benchmark or a
	// prefetch must not carry on across a restart unnoticed.
	Relaunch bool
	// AssetCache, when non-nil, enables IS-82 persistent asset serving:
	// Fetch-domain interception (Request stage, asset patterns only) is
	// enabled before navigation and every asset request the page issues is
	// served from / stored into this cache first (see asset_fetch.go).
	// Non-JSON bodies are never sent over CDP: paused requests are
	// fulfilled with a 302 to a loopback HTTP server owned by this
	// bridge that streams the cached blob from disk (see
	// asset_server.go). Tiny JSON responses are the exception — they
	// are fulfilled inline with their body (size-capped) so the
	// browser's response.url stays at the original origin (see
	// asset_fetch.go). The server starts with the cache and is shut
	// down by Close.
	// Nil keeps the original behaviour byte-for-byte (no Fetch/Network
	// domains, identical Chrome args).
	AssetCache  *assetcache.Cache
	Logger      *slog.Logger
	OnFrame     func(encoder.EncodedFrame)
	OnAudioDown func(rtpTs uint32, codec, flags uint8, samplesPerCh uint16, payload []byte)
	OnHaptic    func(hand, intensity, flags uint8, durationMs, seq uint32)
	// OnHostDRS is the shim's 2 Hz 0x07 echo: applied scale, auto mode
	// (0=off, 1=on, 2=paused), and the 1s sliding-window FPS / GPU percentiles
	// (×10). Nil-safe. Not a control input — the loop lives in the shim.
	OnHostDRS func(scalePct, autoMode uint8, fpsX10, p50X10, p90X10 uint16)
	// OnCaptureViews is the shim's scripted-camera echo (0x08): the actual
	// left/right camera-to-world and projection matrices for a pairID,
	// sent before that pair's frames so the transport can stamp the real
	// capture matrices used for reprojection.
	OnCaptureViews func(pairID uint64, views [64]float32)
	// OnPageTiming reports the page's own steps for one eye of a pair (0x09),
	// in ms: pose received to render start, render start to encode call, and
	// encode call to encoded frame. queued counts frames already in the encoder.
	OnPageTiming func(pairID uint64, eye, queued int, waitMs, renderMs, encodeMs float32)
}

// Bridge manages the host Chromium process, CDP injection, and binary pose/HEVC
// WebSocket pipe between Go and the external WebXR page.
type Bridge struct {
	cfg Config
	log *slog.Logger

	policy relaunchPolicy

	// lifeMu guards the Start/Close handshake below.
	lifeMu     sync.Mutex
	closed     bool
	cancelLoop context.CancelFunc
	done       chan struct{} // closed when Start failed or its supervisor returned

	// relaunching is true while a lost browser will be brought back, so a
	// Navigate that finds it gone still takes effect.
	relaunching atomic.Bool
	// lostMu guards lostErr/lostCh. lostCh is closed and lostErr set when the
	// supervisor ends because the browser was lost and will not be relaunched
	// (no-relaunch mode, or the retry cap ran out). A normal Close or context
	// cancellation leaves both unset, so callers such as prefetch can tell a
	// dead browser from a deliberate shutdown.
	lostMu  sync.Mutex
	lostErr error
	lostCh  chan struct{}
	// navMu keeps targetURL and the last Page.navigate sent in agreement when
	// Navigate races a relaunch.
	navMu sync.Mutex

	// fetchEnabled is set when Fetch.enable was successfully issued.
	fetchEnabled atomic.Bool
	// Loopback asset server (asset_server.go), started lazily/eagerly
	// when AssetCache is set and shut down by Close. Guarded by
	// assetSrvMu; assetSrvTried latches a failed start.
	assetSrvMu    sync.Mutex
	assetSrv      *assetLoopbackServer
	assetSrvTried bool
	// Network-domain idle tracking state (prefetch completion).
	netMu        sync.Mutex
	netPending   map[string]bool
	netTotal     int
	netLastEvent time.Time

	// ctrlMu orders 0x05 packets with the state replayed to a new page, so a
	// replay cannot overwrite a newer command.
	ctrlMu              sync.Mutex
	lastBitrateBps      uint32
	lastBitrateOperator bool

	mu         sync.Mutex
	session    *chromeSession // nil while no browser is running
	bridgeWS   *WSConn
	targetURL  string
	forceIDR   atomic.Bool
	ctrlSeq    atomic.Uint32
	renderCtrl renderCtrlState
	poseBuf    [536]byte // 352B base + 24B Touch v3 stick/buttons + 160B articulated hand tips

	// Auto-enter-VR loop state (auto_enter.go). autoEnterMu guards the loop
	// registration (context, cancel, generation) and the settings override;
	// cdpMu guards the pending CDP responses the loop waits on. Zero
	// settings select the defaults in autoEnterSettings.normalized.
	autoEnterMu     sync.Mutex
	autoEnterCtx    context.Context
	autoEnterCancel context.CancelFunc
	autoEnterGen    uint64
	autoEnter       autoEnterSettings
	cdpMu           sync.Mutex
	cdpPending      map[cdpCallKey]chan cdpEvalResult
}

// RewriteTargetURL normalizes well-known WebXR share/embed URLs (such as
// PlayCanvas SuperSplat share links) into their direct fullscreen WebGL WebXR
// player URL before Chrome navigates.
func RewriteTargetURL(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return rawURL
	}
	host := strings.ToLower(u.Hostname())
	if host == "superspl.at" || host == "www.superspl.at" {
		p := strings.Trim(u.Path, "/")
		q := u.Query()
		var id string
		switch {
		case strings.HasPrefix(p, "scene/"):
			id = strings.TrimPrefix(p, "scene/")
			id = strings.SplitN(id, "/", 2)[0]
		case p == "view" || p == "s":
			id = q.Get("id")
		}
		if id != "" {
			return fmt.Sprintf("https://superspl.at/s?id=%s&webgl=", url.QueryEscape(id))
		}
	}
	return rawURL
}

// isLoopbackTargetHost reports whether host is one of the loopback names
// permitted for plaintext http:// --url targets (local dev servers only).
func isLoopbackTargetHost(host string) bool {
	switch strings.ToLower(host) {
	case "localhost", "127.0.0.1", "::1":
		return true
	}
	return false
}

// ValidateTargetURL enforces the fail-closed --url policy: https:// is allowed
// for any non-empty hostname, plaintext http:// only for loopback hosts, and
// every other scheme (file://, javascript:, data:, chrome://, empty, ...) is
// rejected. Remote http:// is refused because the external app renders in a
// host browser that must not fetch an untrusted page in the clear.
func ValidateTargetURL(rawURL string) error {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return errors.New("urlbridge: target URL is empty")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return fmt.Errorf("urlbridge: invalid target URL %q: %w", trimmed, err)
	}
	scheme := strings.ToLower(u.Scheme)
	host := u.Hostname()
	switch scheme {
	case "https":
		if host == "" {
			return fmt.Errorf("urlbridge: target URL %q is missing a hostname", trimmed)
		}
		return nil
	case "http":
		if host == "" {
			return fmt.Errorf("urlbridge: target URL %q is missing a hostname", trimmed)
		}
		if !isLoopbackTargetHost(host) {
			return fmt.Errorf("urlbridge: remote plaintext http:// target %q is not allowed: remote --url apps require https:// (loopback http://localhost or http://127.0.0.1 is allowed for local development)", trimmed)
		}
		return nil
	case "":
		return fmt.Errorf("urlbridge: target URL %q has no scheme: use https:// (or http:// on loopback for local development)", trimmed)
	default:
		return fmt.Errorf("urlbridge: unsupported target URL scheme %q: only https:// (or http:// on loopback) is allowed", u.Scheme)
	}
}

// BridgeTokenQueryParam is the loopback-only credential query parameter the
// host Chromium shim presents on /api/url-bridge. It is deliberately separate
// from the session token so an untrusted --url page cannot reach the headset
// endpoints (/q72b, /api/switch-url, /api/trace/save).
const BridgeTokenQueryParam = "token"

// WithBridgeToken appends the loopback bridge nonce to a ws:// URL. It never
// accepts or embeds the session token; callers pass Server.BridgeToken().
func WithBridgeToken(wsURL, token string) string {
	if token == "" {
		return wsURL
	}
	u, err := url.Parse(wsURL)
	if err != nil {
		return wsURL
	}
	q := u.Query()
	q.Set(BridgeTokenQueryParam, token)
	u.RawQuery = q.Encode()
	return u.String()
}

// New creates a Bridge (call Handler() to mount /api/url-bridge, then Start()).
func New(cfg Config) (*Bridge, error) {
	trimmed := strings.TrimSpace(cfg.TargetURL)
	if trimmed == "" {
		return nil, errors.New("urlbridge: TargetURL is required")
	}
	if err := ValidateTargetURL(trimmed); err != nil {
		return nil, err
	}
	cfg.TargetURL = RewriteTargetURL(trimmed)
	if cfg.EyeWidth <= 0 {
		cfg.EyeWidth = 1792
	}
	if cfg.EyeHeight <= 0 {
		cfg.EyeHeight = 1792
	}
	if cfg.EncodeWidth <= 0 {
		cfg.EncodeWidth = cfg.EyeWidth
	}
	if cfg.EncodeHeight <= 0 {
		cfg.EncodeHeight = cfg.EyeHeight
	}
	if cfg.BitrateMbpsPerEye <= 0 {
		cfg.BitrateMbpsPerEye = 35
	}
	log := cfg.Logger
	if log == nil {
		log = slog.Default()
	}
	return &Bridge{cfg: cfg, log: log, targetURL: cfg.TargetURL, policy: defaultRelaunchPolicy, lostCh: make(chan struct{})}, nil
}

// CurrentURL returns the currently loaded external WebXR URL.
func (b *Bridge) CurrentURL() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.targetURL
}

// Navigate hot-switches the host Chromium tab to a new external WebXR URL
// without restarting the server or dropping the Quest 3 WebTransport session.
func (b *Bridge) Navigate(ctx context.Context, rawURL string) (string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if err := ValidateTargetURL(trimmed); err != nil {
		return "", err
	}
	rewritten := RewriteTargetURL(trimmed)
	b.navMu.Lock()
	defer b.navMu.Unlock()
	b.mu.Lock()
	b.targetURL = rewritten
	s := b.session
	b.mu.Unlock()
	b.forceIDR.Store(true)
	err := errors.New("urlbridge: cdp closed")
	if s != nil {
		err = s.call("Page.navigate", map[string]any{"url": rewritten})
	}
	if err != nil {
		if b.relaunching.Load() {
			b.log.Info("urlbridge will load the new external WebXR URL when host Chromium is back", "url", rewritten)
			return rewritten, nil
		}
		return "", err
	}
	b.log.Info("urlbridge hot-switched external WebXR URL", "url", rewritten)
	if b.cfg.AutoEnterVR {
		// Replaces (cancels) any loop still running for the previous page.
		b.startAutoEnterLoop(s)
	}
	return rewritten, nil
}

// RequestIDR flags the next pose tick to force closed keyframes on both eyes.
func (b *Bridge) RequestIDR() {
	b.forceIDR.Store(true)
}

// RequestEyeIDR asks host Chromium over binary control msg 0x05 to emit a
// single-eye keyframe without disturbing the healthy sibling eye.
func (b *Bridge) RequestEyeIDR(eye int) bool {
	if eye != 0 && eye != 1 {
		return false
	}
	return b.sendControl(uint8(1<<eye), 0, 0, 0)
}

// UpdateBitrate pushes a live AIMD per-eye bitrate target over binary control
// msg 0x05 so host Chromium adapts VideoEncoder bitrate without stuttering.
// The target is kept even if no page is connected, and replayed to the next one.
func (b *Bridge) UpdateBitrate(bpsPerEye uint32) bool {
	if bpsPerEye < 4_000_000 || bpsPerEye > 100_000_000 {
		return false
	}
	return b.sendControl(0, ctrlFlagBitrate, bpsPerEye, 0)
}

// UpdateOperatorBitrate sends an explicit staff choice without AIMD filtering.
func (b *Bridge) UpdateOperatorBitrate(bpsPerEye uint32) bool {
	if b == nil || bpsPerEye < 4_000_000 || bpsPerEye > 100_000_000 {
		return false
	}
	return b.sendControl(0, ctrlFlagBitrate|ctrlFlagOperator, bpsPerEye, 0)
}

// 0x05 flags (byte 3). Bit 2 gates byte 14 so a legacy packet (byte 14 left 0)
// cannot disable Auto-DRS. Bit 3 marks the bitrate as an operator's choice.
const (
	ctrlFlagBitrate  = 1 << 0
	ctrlFlagScale    = 1 << 1
	ctrlFlagAuto     = 1 << 2
	ctrlFlagOperator = 1 << 3

	// Byte 14 Auto-DRS mode.
	AutoDRSOff    uint8 = 0
	AutoDRSOn     uint8 = 1
	AutoDRSPaused uint8 = 2
)

// renderCtrlState is the last scale/auto command, replayed when the shim
// reconnects so a tab reload cannot silently drop a running loop.
type renderCtrlState struct {
	setScale bool
	scale    uint16
	setAuto  bool
	autoMode uint8
}

// UpdateRenderScale pushes a manual Dynamic Resolution Scale percentage
// (50..125%) over 0x05 and pauses Auto-DRS (operator override). The HEVC
// VideoEncoder is not reconfigured.
func (b *Bridge) UpdateRenderScale(scalePct uint16) bool {
	return b.PushRenderControl(scalePct, true, int(AutoDRSPaused))
}

// PushRenderControl sends one 0x05. setScale writes scalePct (flags bit 1,
// u16le @ 12). autoMode < 0 leaves Auto-DRS unchanged; 0=off, 1=on, 2=paused
// (flags bit 2, u8 @ 14).
func (b *Bridge) PushRenderControl(scalePct uint16, setScale bool, autoMode int) bool {
	if setScale && (scalePct < 50 || scalePct > 125) {
		return false
	}
	if autoMode > 2 {
		return false
	}
	var flags uint8
	var mode uint8
	if setScale {
		flags |= ctrlFlagScale
	}
	if autoMode >= 0 {
		flags |= ctrlFlagAuto
		mode = uint8(autoMode)
	}
	if flags == 0 {
		return false
	}
	return b.sendControlMode(0, flags, 0, scalePct, mode)
}

func (b *Bridge) sendControl(eyeMask, flags uint8, bpsPerEye uint32, scalePct uint16) bool {
	return b.sendControlMode(eyeMask, flags, bpsPerEye, scalePct, 0)
}

func (b *Bridge) sendControlMode(eyeMask, flags uint8, bpsPerEye uint32, scalePct uint16, autoMode uint8) bool {
	b.ctrlMu.Lock()
	defer b.ctrlMu.Unlock()
	if flags&ctrlFlagBitrate != 0 {
		b.lastBitrateBps = bpsPerEye
		b.lastBitrateOperator = flags&ctrlFlagOperator != 0
	}
	b.mu.Lock()
	ws := b.bridgeWS
	b.mu.Unlock()
	if ws == nil {
		return false
	}
	pkt := encodeControlPacket(b.ctrlSeq.Add(1), eyeMask, flags, bpsPerEye, scalePct, autoMode)
	if ws.WriteBinary(pkt[:]) != nil {
		return false
	}
	if flags&ctrlFlagScale != 0 || flags&ctrlFlagAuto != 0 {
		b.mu.Lock()
		rc := b.renderCtrl
		if flags&ctrlFlagScale != 0 {
			rc.setScale = true
			rc.scale = scalePct
		}
		if flags&ctrlFlagAuto != 0 {
			rc.setAuto = true
			rc.autoMode = autoMode
		}
		b.renderCtrl = rc
		b.mu.Unlock()
	}
	return true
}

func encodeControlPacket(seq uint32, eyeMask, flags uint8, bpsPerEye uint32, scalePct uint16, autoMode uint8) [24]byte {
	var pkt [24]byte
	pkt[0] = 0x05
	pkt[1] = 1 // ver
	pkt[2] = eyeMask
	pkt[3] = flags
	binary.LittleEndian.PutUint32(pkt[4:8], seq)
	binary.LittleEndian.PutUint32(pkt[8:12], bpsPerEye)
	binary.LittleEndian.PutUint16(pkt[12:14], scalePct)
	pkt[14] = autoMode
	return pkt
}

// replayRenderControl restores the last scale, Auto-DRS mode and bitrate on a
// page that just connected.
func (b *Bridge) replayRenderControl() {
	b.ctrlMu.Lock()
	defer b.ctrlMu.Unlock()
	bps := b.lastBitrateBps
	b.mu.Lock()
	rc := b.renderCtrl
	ws := b.bridgeWS
	b.mu.Unlock()
	if ws == nil {
		return
	}
	var flags uint8
	if bps != 0 {
		flags |= ctrlFlagBitrate
		if b.lastBitrateOperator {
			flags |= ctrlFlagOperator
		}
	}
	var scale uint16
	var mode uint8
	if rc.setScale {
		flags |= ctrlFlagScale
		scale = rc.scale
	}
	if rc.setAuto {
		flags |= ctrlFlagAuto
		mode = rc.autoMode
	}
	if flags == 0 {
		return
	}
	pkt := encodeControlPacket(b.ctrlSeq.Add(1), 0, flags, bps, scale, mode)
	_ = ws.WriteBinary(pkt[:])
}

// captureViewsMessageLen is the exact size of a 0x08 scripted-camera echo:
// 8-byte header, u64 pairID @ 8, then 64 float32 matrices @ 16
// (leftC2W, leftProj, rightC2W, rightProj).
const captureViewsMessageLen = 272

func parseCaptureViewsMessage(msg []byte) (uint64, [64]float32, bool) {
	var views [64]float32
	if len(msg) != captureViewsMessageLen || msg[0] != 0x08 || msg[1] != 1 {
		return 0, views, false
	}
	pairID := binary.LittleEndian.Uint64(msg[8:16])
	for i := range views {
		views[i] = math.Float32frombits(binary.LittleEndian.Uint32(msg[16+i*4 : 20+i*4]))
	}
	return pairID, views, true
}

// Handler returns the HTTP handler for /api/url-bridge WebSocket connections.
func (b *Bridge) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := UpgradeWS(w, r)
		if err != nil {
			b.log.Warn("urlbridge ws upgrade failed", "err", err)
			return
		}
		b.mu.Lock()
		prev := b.bridgeWS
		b.bridgeWS = ws
		b.mu.Unlock()
		if prev != nil {
			_ = prev.Close()
		}
		b.forceIDR.Store(true)
		b.replayRenderControl()
		b.log.Info("urlbridge host Chromium WebXR shim connected")

		defer func() {
			b.mu.Lock()
			if b.bridgeWS == ws {
				b.bridgeWS = nil
			}
			b.mu.Unlock()
			_ = ws.Close()
		}()

		for {
			op, msg, readErr := ws.ReadMessage()
			if readErr != nil {
				return
			}
			if op != wsOpBinary || len(msg) < 12 {
				continue
			}
			// 0x03: encoded page speaker audio (Chrome -> Go -> Q72A Quest speakers)
			if msg[0] == 0x03 {
				codec := msg[1]
				flags := msg[2]
				samplesPerCh := binary.LittleEndian.Uint16(msg[4:6])
				rtpTs := binary.LittleEndian.Uint32(msg[8:12])
				payload := msg[12:]
				if len(payload) > 0 && b.cfg.OnAudioDown != nil {
					b.cfg.OnAudioDown(rtpTs, codec, flags, samplesPerCh, payload)
				}
				continue
			}
			// 0x06: controller haptic pulse (Chrome -> Go -> Q72H Quest rumble)
			if msg[0] == 0x06 && len(msg) >= 12 {
				hand := msg[1]
				intensity := msg[2]
				flags := msg[3]
				durMs := binary.LittleEndian.Uint32(msg[4:8])
				seq := binary.LittleEndian.Uint32(msg[8:12])
				if hand <= 1 && b.cfg.OnHaptic != nil {
					b.cfg.OnHaptic(hand, intensity, flags, durMs, seq)
				}
				continue
			}
			// 0x07: host Auto-DRS telemetry (scale, mode, 1s sliding-window FPS).
			if msg[0] == 0x07 && len(msg) >= 12 && msg[1] == 1 {
				if b.cfg.OnHostDRS != nil {
					b.cfg.OnHostDRS(
						msg[2], msg[3],
						binary.LittleEndian.Uint16(msg[4:6]),
						binary.LittleEndian.Uint16(msg[6:8]),
						binary.LittleEndian.Uint16(msg[8:10]),
					)
				}
				continue
			}
			// 0x08: scripted camera echo for the pair about to be framed.
			if msg[0] == 0x08 {
				if pairID, views, ok := parseCaptureViewsMessage(msg); ok && b.cfg.OnCaptureViews != nil {
					b.cfg.OnCaptureViews(pairID, views)
				}
				continue
			}
			if msg[0] == 0x09 && len(msg) >= 28 {
				if b.cfg.OnPageTiming != nil {
					f32 := func(off int) float32 { return math.Float32frombits(binary.LittleEndian.Uint32(msg[off:])) }
					b.cfg.OnPageTiming(binary.LittleEndian.Uint64(msg[8:]), int(msg[1]), int(msg[2]), f32(16), f32(20), f32(24))
				}
				continue
			}
			if len(msg) < 28 || msg[0] != 0x02 {
				continue
			}
			eye := int(msg[1])
			if eye != 0 && eye != 1 {
				continue
			}
			isKey := (msg[2] & 1) != 0
			hvccLen := int(binary.LittleEndian.Uint16(msg[4:6]))
			pairID := binary.LittleEndian.Uint64(msg[8:16])
			pts := int64(binary.LittleEndian.Uint64(msg[16:24]))
			epoch := binary.LittleEndian.Uint32(msg[24:28])
			if 28+hvccLen > len(msg) {
				continue
			}
			var hvcc []byte
			if hvccLen > 0 {
				hvcc = append([]byte(nil), msg[28:28+hvccLen]...)
			}
			au := append([]byte(nil), msg[28+hvccLen:]...)
			if len(au) == 0 {
				continue
			}
			if b.cfg.OnFrame != nil {
				b.cfg.OnFrame(encoder.EncodedFrame{
					Eye:        eye,
					PairID:     pairID,
					PTSMicros:  pts,
					IsKey:      isKey,
					CodecEpoch: epoch,
					HVCC:       hvcc,
					AU:         au,
					TopDown:    true,
				})
			}
		}
	})
}

// PushPose sends the latest overscanned stereo pose & controller state to the
// host Chromium WebXR runtime, triggering one stereo render + HEVC encode tick.
func (b *Bridge) PushPose(pairID uint64, poseSeq uint32,
	leftC2W, leftProj, rightC2W, rightProj [16]float32,
	hands *[2]encoder.HandState) bool {
	b.mu.Lock()
	ws := b.bridgeWS
	if ws == nil {
		b.mu.Unlock()
		return false
	}
	var flags uint32
	if b.forceIDR.Swap(false) {
		flags |= 1
	}
	buf := b.poseBuf[:]
	clear(buf)
	buf[0] = 0x01
	binary.LittleEndian.PutUint64(buf[8:16], pairID)
	binary.LittleEndian.PutUint32(buf[16:20], poseSeq)
	binary.LittleEndian.PutUint32(buf[20:24], flags)

	writeMat := func(off int, m [16]float32) {
		for i := 0; i < 16; i++ {
			binary.LittleEndian.PutUint32(buf[off+i*4:off+i*4+4], math.Float32bits(m[i]))
		}
	}
	writeMat(24, leftC2W)
	writeMat(88, leftProj)
	writeMat(152, rightC2W)
	writeMat(216, rightProj)

	off := 280
	for i := 0; i < 2; i++ {
		h := hands[i]
		binary.LittleEndian.PutUint32(buf[off:off+4], uint32(h.Mode))
		off += 4
		for k := 0; k < 3; k++ {
			binary.LittleEndian.PutUint32(buf[off:off+4], math.Float32bits(h.Grip[k]))
			off += 4
		}
		for k := 0; k < 3; k++ {
			binary.LittleEndian.PutUint32(buf[off:off+4], math.Float32bits(h.Aim[k]))
			off += 4
		}
		binary.LittleEndian.PutUint32(buf[off:off+4], math.Float32bits(h.Trigger))
		off += 4
		binary.LittleEndian.PutUint32(buf[off:off+4], math.Float32bits(h.Squeeze))
		off += 4
	}
	// Extended Touch v3 thumbstick + buttons (2 * 12B = 24B @ offset 352..376)
	for i := 0; i < 2; i++ {
		h := hands[i]
		binary.LittleEndian.PutUint32(buf[off:off+4], math.Float32bits(h.Stick[0]))
		off += 4
		binary.LittleEndian.PutUint32(buf[off:off+4], math.Float32bits(h.Stick[1]))
		off += 4
		binary.LittleEndian.PutUint32(buf[off:off+4], uint32(h.Buttons))
		off += 4
	}
	// Articulated hand fingertips (2 * 5 * 16B = 160B @ offset 376..536)
	for i := 0; i < 2; i++ {
		for f := 0; f < 5; f++ {
			for k := 0; k < 4; k++ {
				binary.LittleEndian.PutUint32(buf[off:off+4], math.Float32bits(hands[i].Tips[f][k]))
				off += 4
			}
		}
	}
	// Copy to slice while holding mu so WriteBinary doesn't alias poseBuf across calls
	pkt := append([]byte(nil), buf...)
	b.mu.Unlock()

	return ws.WriteBinary(pkt) == nil
}

// PushMicAudio forwards a Quest 3 Q72M microphone audio packet into host
// Chromium so webxr_shim.js injects it into navigator.mediaDevices.getUserMedia.
func (b *Bridge) PushMicAudio(rtpTs uint32, codec, flags uint8, samplesPerCh uint16, payload []byte) bool {
	if len(payload) == 0 || len(payload) > 1160 {
		return false
	}
	b.mu.Lock()
	ws := b.bridgeWS
	b.mu.Unlock()
	if ws == nil {
		return false
	}
	pkt := make([]byte, 12+len(payload))
	pkt[0] = 0x04
	pkt[1] = codec
	pkt[2] = flags
	binary.LittleEndian.PutUint16(pkt[4:6], samplesPerCh)
	binary.LittleEndian.PutUint32(pkt[8:12], rtpTs)
	copy(pkt[12:], payload)
	return ws.WriteBinary(pkt) == nil
}

// StartWithWSURL sets the runtime BridgeWSURL (after the HTTP server binds its port) and launches Chromium.
func (b *Bridge) StartWithWSURL(ctx context.Context, wsURL string) error {
	b.cfg.BridgeWSURL = wsURL
	return b.Start(ctx)
}

// Start launches Chrome/Chromium with GPU Metal/ANGLE + HEVC WebCodecs, injects
// webxr_shim.js via CDP, navigates to TargetURL, and auto-enters VR. A browser
// lost after Start returns is logged, and relaunched if Config.Relaunch is set,
// until ctx is done or Close is called.
func (b *Bridge) Start(ctx context.Context) error {
	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	b.lifeMu.Lock()
	if b.closed || b.done != nil {
		b.lifeMu.Unlock()
		cancel()
		return errors.New("urlbridge: bridge already started or closed")
	}
	b.cancelLoop, b.done = cancel, done
	b.lifeMu.Unlock()

	s, err := b.launch(runCtx)
	if err != nil {
		close(done)
		_ = b.Close()
		return err
	}
	b.relaunching.Store(b.cfg.Relaunch)
	go func() {
		defer close(done)
		b.supervise(runCtx, s)
	}()
	return nil
}

// launch starts one browser and brings it to the current URL with the shim and
// asset interception armed. On error nothing is left behind.
func (b *Bridge) launch(ctx context.Context) (*chromeSession, error) {
	chromeBin, err := findChromeBin(b.cfg.ChromeBin)
	if err != nil {
		return nil, err
	}
	cdpPort, err := pickFreePort()
	if err != nil {
		return nil, fmt.Errorf("urlbridge: pick cdp port: %w", err)
	}
	userDir, err := os.MkdirTemp("", "opencloudxr-chrome-*")
	if err != nil {
		return nil, fmt.Errorf("urlbridge: mkdtemp: %w", err)
	}
	s, err := startChromeProcess(ctx, chromeBin, userDir, chromeLaunchArgs(b.cfg, cdpPort, userDir))
	if err != nil {
		b.removeProfile(userDir)
		return nil, fmt.Errorf("urlbridge: start chrome (%s): %w", chromeBin, err)
	}
	b.log.Info("urlbridge launched host Chromium", "bin", chromeBin, "cdpPort", cdpPort, "url", b.CurrentURL())

	timeout := time.AfterFunc(launchTimeout, func() { s.cancel(errors.New("launch timed out")) })
	defer timeout.Stop()
	if err := b.preparePage(s, cdpPort); err != nil {
		if cause := context.Cause(s.ctx); cause != nil {
			err = fmt.Errorf("urlbridge: launch host Chromium: %w", cause)
		}
		b.endSession(s)
		return nil, err
	}
	return s, nil
}

func (b *Bridge) preparePage(s *chromeSession, cdpPort int) error {
	// Wait for CDP HTTP endpoint to come up
	wsURL, err := waitForCDPPage(s.ctx, cdpPort)
	if err != nil {
		return err
	}
	if s.cdp, err = DialWS(s.ctx, wsURL); err != nil {
		return fmt.Errorf("urlbridge: dial CDP: %w", err)
	}
	// Request IDs of a previous browser will never finish.
	b.netMu.Lock()
	b.netPending = nil
	b.netMu.Unlock()

	// Start draining CDP events now (before navigation) so Fetch-domain
	// requestPaused events issued before Page.navigate are dispatched to
	// handlers immediately instead of sitting paused in the socket buffer.
	s.spawn(func() {
		s.pump(b.log, func(msg []byte) { b.dispatchCDPMessage(s, msg) })
	})

	// Inject Virtual WebXR 1.0 + Dual Hardware HEVC shim before page scripts run
	cfgJSON, mErr := json.Marshal(map[string]any{
		"wsUrl":      b.cfg.BridgeWSURL,
		"eyeW":       b.cfg.EyeWidth,
		"eyeH":       b.cfg.EyeHeight,
		"encW":       b.cfg.EncodeWidth,
		"encH":       b.cfg.EncodeHeight,
		"fovK":       b.cfg.FovK,
		"bitrateBps": b.cfg.BitrateMbpsPerEye * 1_000_000,
	})
	if mErr != nil {
		return mErr
	}
	injectSrc := fmt.Sprintf("window.__OPENCLOUDXR_BRIDGE_CFG = %s;\n%s", string(cfgJSON), webxrShimJS)

	if callErr := s.call("Page.enable", nil); callErr != nil {
		return callErr
	}
	if callErr := s.call("Runtime.enable", nil); callErr != nil {
		return callErr
	}
	_ = s.call("Page.setBypassCSP", map[string]any{"enabled": true})
	if callErr := s.call("Page.addScriptToEvaluateOnNewDocument", map[string]any{"source": injectSrc}); callErr != nil {
		return callErr
	}
	if b.cfg.AssetCache != nil {
		// IS-82: interception must be armed BEFORE navigation or the page's
		// first asset requests race past us. Failures here degrade to plain
		// network loading (today's behaviour) — they never block the bridge.
		// The loopback asset server starts first: a 302 fulfilment must
		// never point at a server that is not listening yet.
		if srv := b.loopbackAssetServer(); srv != nil {
			b.log.Info("urlbridge asset cache: loopback asset server listening", "baseURL", srv.BaseURL())
		}
		if callErr := s.call("Network.enable", nil); callErr != nil {
			b.log.Warn("urlbridge asset cache: Network.enable failed; idle tracking unavailable", "err", callErr)
		}
		if callErr := s.call("Fetch.enable", fetchEnableParams()); callErr != nil {
			b.log.Warn("urlbridge asset cache: Fetch.enable failed; assets load over network as before", "err", callErr)
		} else {
			b.fetchEnabled.Store(true)
		}
	}
	// Publish the session only now: a Navigate before this point must not load
	// a page without the shim, so it waits for this navigation instead.
	b.navMu.Lock()
	b.setSession(s)
	callErr := s.call("Page.navigate", map[string]any{"url": b.CurrentURL()})
	b.navMu.Unlock()
	if callErr != nil {
		return callErr
	}

	// Optionally auto-click the external site's "Enter VR" button
	if b.cfg.AutoEnterVR {
		b.startAutoEnterLoop(s)
	}
	return nil
}

// dispatchCDPMessage routes one incoming CDP message. Command responses
// (no "method") are discarded except ones an auto-enter evaluate is waiting
// on (see auto_enter.go) — chromeSession.call is otherwise fire-and-forget.
// Event handling is deliberately cheap and never blocks the pump:
// Fetch.requestPaused work is handed to a goroutine.
func (b *Bridge) dispatchCDPMessage(s *chromeSession, msg []byte) {
	if b.handleCDPResponse(s, msg) {
		return
	}
	// Main-frame document changes replace the shim and its XR session. Handle
	// these even when asset interception is disabled; never wait in the pump.
	if b.cfg.AutoEnterVR && bytes.Contains(msg, []byte(`Page.frameNavigated`)) {
		var ev struct {
			Method string `json:"method"`
			Params struct {
				Frame struct {
					ParentID string `json:"parentId"`
					URL      string `json:"url"`
				} `json:"frame"`
			} `json:"params"`
		}
		if json.Unmarshal(msg, &ev) == nil && ev.Method == "Page.frameNavigated" &&
			ev.Params.Frame.ParentID == "" && ev.Params.Frame.URL != "" && ev.Params.Frame.URL != "about:blank" {
			b.startAutoEnterLoop(s)
		}
	}
	// Log console messages from our shim for live visibility
	if strings.Contains(string(msg), "[opencloudxr-urlbridge]") {
		b.log.Info("urlbridge page", "cdp", truncate(b.redact(string(msg)), 240))
	}
	if b.cfg.AssetCache == nil || !b.fetchEnabled.Load() {
		return
	}
	var ev struct {
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
	}
	if err := json.Unmarshal(msg, &ev); err != nil || ev.Method == "" {
		return
	}
	switch ev.Method {
	case "Fetch.requestPaused":
		pr, ok := parsePausedRequest(ev.Params)
		if !ok {
			return
		}
		s.spawn(func() {
			defer func() {
				if r := recover(); r != nil {
					b.log.Warn("urlbridge asset cache: paused-request handler panic", "panic", r, "url", withoutQuery(pr.URL))
				}
			}()
			b.handlePausedRequest(s.ctx, pr, s.call)
		})
	case "Network.requestWillBeSent":
		b.onNetworkWillBeSent(ev.Params)
	case "Network.loadingFinished", "Network.loadingFailed":
		b.onNetworkFinished(ev.Params)
	}
}

// chromeLaunchArgs builds the host Chromium command-line args. Extracted as
// a pure function so tests can pin that the asset cache never changes them.
func chromeLaunchArgs(cfg Config, cdpPort int, userDir string) []string {
	args := []string{
		fmt.Sprintf("--remote-debugging-port=%d", cdpPort),
		"--user-data-dir=" + userDir,
		"--no-first-run",
		"--no-default-browser-check",
		"--enable-gpu",
		"--ignore-gpu-blocklist",
		"--enable-features=PlatformHEVCEncoderSupport",
		"--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights,BlockInsecurePrivateNetworkRequests,AudioServiceOutOfProcess",
		"--disable-background-timer-throttling",
		"--disable-renderer-backgrounding",
		"--disable-backgrounding-occluded-windows",
		"--disable-background-media-suspend",
		"--disable-frame-rate-limit",
		"--autoplay-policy=no-user-gesture-required",
		"--use-fake-ui-for-media-stream",
		"--use-fake-device-for-media-stream",
		fmt.Sprintf("--window-size=%d,%d", cfg.EyeWidth*2, cfg.EyeHeight),
	}
	if runtime.GOOS == "darwin" {
		// The disposable host profile has no need for the user's login Keychain.
		args = append(args, "--use-gl=angle", "--use-angle=metal", "--use-mock-keychain", "--password-store=basic")
	}
	if !cfg.Visible {
		args = append(args, "--headless=new")
	}
	args = append(args, "about:blank")
	return args
}

// Close stops the supervisor, terminates the host Chromium instance and cleans
// up its temporary profile.
func (b *Bridge) Close() error {
	b.lifeMu.Lock()
	if b.closed {
		b.lifeMu.Unlock()
		return nil
	}
	b.closed = true
	cancel, done := b.cancelLoop, b.done
	b.lifeMu.Unlock()
	if cancel != nil {
		cancel()
	}
	b.shutdownAssetServer()
	b.mu.Lock()
	if b.bridgeWS != nil {
		_ = b.bridgeWS.Close()
		b.bridgeWS = nil
	}
	b.mu.Unlock()
	if done != nil {
		<-done
	}
	return nil
}

func findChromeBin(explicit string) (string, error) {
	if explicit != "" {
		if _, err := os.Stat(explicit); err == nil {
			return explicit, nil
		}
		return "", fmt.Errorf("urlbridge: chrome binary not found at %q", explicit)
	}
	candidates := []string{
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
		"/Applications/Chromium.app/Contents/MacOS/Chromium",
		"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
		"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
		"google-chrome",
		"chromium",
		"chromium-browser",
	}
	for _, c := range candidates {
		if strings.HasPrefix(c, "/") {
			if _, err := os.Stat(c); err == nil {
				return c, nil
			}
		} else if p, err := exec.LookPath(c); err == nil {
			return p, nil
		}
	}
	return "", errors.New("urlbridge: no Chrome/Chromium browser found (pass --chrome-bin)")
}

// FindChromeBin resolves the host Chromium binary for --url mode.
// Explicit paths must exist; otherwise well-known macOS app bundles and
// PATH entries are probed in order. Exported for `opencloudxr doctor`.
func FindChromeBin(explicit string) (string, error) { return findChromeBin(explicit) }

func pickFreePort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer func() { _ = ln.Close() }()
	return ln.Addr().(*net.TCPAddr).Port, nil
}

func waitForCDPPage(ctx context.Context, port int) (string, error) {
	u := fmt.Sprintf("http://127.0.0.1:%d/json", port)
	cli := &http.Client{Timeout: 1500 * time.Millisecond}
	deadline := time.Now().Add(12 * time.Second)
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if err != nil {
			return "", err
		}
		resp, err := cli.Do(req)
		if err == nil {
			var targets []struct {
				Type                 string `json:"type"`
				WebSocketDebuggerURL string `json:"webSocketDebuggerUrl"`
			}
			_ = json.NewDecoder(resp.Body).Decode(&targets)
			_ = resp.Body.Close()
			for _, t := range targets {
				if t.Type == "page" && t.WebSocketDebuggerURL != "" {
					return t.WebSocketDebuggerURL, nil
				}
			}
		}
		select {
		case <-ctx.Done():
		case <-time.After(200 * time.Millisecond):
		}
	}
	return "", fmt.Errorf("urlbridge: timed out waiting for Chrome CDP on port %d", port)
}

func truncate(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "..."
}
