package main

import (
	"context"
	"encoding/binary"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simnova/open-cloudxr/internal/assetcache"
	"github.com/simnova/open-cloudxr/internal/audio"
	"github.com/simnova/open-cloudxr/internal/encoder"
	"github.com/simnova/open-cloudxr/internal/transport"
	"github.com/simnova/open-cloudxr/internal/urlbridge"
)

func resolveBitrateMbpsPerEye(targetURL string, bitrate int, bitrateSet bool) int {
	if targetURL != "" && !bitrateSet {
		return 35
	}
	return bitrate
}

// envAdvertiseIP is the environment variable supplying the default
// --advertise-ip value (see transport.AdvertiseIPEnv).
const envAdvertiseIP = transport.AdvertiseIPEnv

// resolveAdvertiseIP validates a --advertise-ip value (flag defaulting to
// OPENCLOUDXR_ADVERTISE_IP). Empty means auto-discovery; anything else must
// be a plain unicast IPv4 or IPv6 literal.
func resolveAdvertiseIP(raw string) (net.IP, error) {
	ip, err := transport.ParseAdvertiseIP(raw)
	if err != nil {
		return nil, fmt.Errorf("--advertise-ip: %w", err)
	}
	return ip, nil
}

// setAdvertiseIPEnv exports the validated advertise IP through
// OPENCLOUDXR_ADVERTISE_IP for the lifetime of runServe. That is the
// channel transport.DiscoverLANEndpoints consults — the same discovery the
// transport Server uses for its pairing URLs (hence the dashboard QR,
// which encodes PairingURLs[0]) and its advertised WebTransportURL — so a
// pinned IP wins there too, not just in the stdout banner. The returned
// restore func reinstates the previous environment.
func setAdvertiseIPEnv(ip net.IP) func() {
	prev, hadPrev := os.LookupEnv(envAdvertiseIP)
	if ip == nil {
		_ = os.Unsetenv(envAdvertiseIP)
	} else {
		_ = os.Setenv(envAdvertiseIP, ip.String())
	}
	return func() {
		if hadPrev {
			_ = os.Setenv(envAdvertiseIP, prev)
		} else {
			_ = os.Unsetenv(envAdvertiseIP)
		}
	}
}

// resolvePreferredMicCodec picks the advertised Q72M microphone codec.
// Both the native host and the Chromium --url bridge advertise "mulaw":
// the native path decodes u-law with zero CGO, and URL mode no longer
// advertises "opus" (the shim consumes the mulaw uplink directly).
func resolvePreferredMicCodec(urlMode bool) string {
	_ = urlMode
	return "mulaw"
}

// prioritizedPairingURLs returns urls with the pairing URL for advertiseIP
// moved to the front (the QR/banner primary). Discovery already pins it
// first; this keeps the serve banner correct regardless of discovery
// order. A nil IP or an IP with no matching URL leaves the order unchanged.
// The input slice is not mutated.
func prioritizedPairingURLs(urls []string, advertiseIP net.IP) []string {
	out := slices.Clone(urls)
	if advertiseIP == nil || len(out) == 0 {
		return out
	}
	for i, raw := range out {
		u, err := url.Parse(raw)
		if err != nil {
			continue
		}
		if ip := net.ParseIP(u.Hostname()); ip != nil && ip.Equal(advertiseIP) {
			if i != 0 {
				primary := out[i]
				copy(out[1:i+1], out[0:i])
				out[0] = primary
			}
			return out
		}
	}
	return out
}

// advertisedWebTransportURL renders the WebTransport endpoint for a pinned
// advertise IP and a listen address (default port 4433), bracketing IPv6.
func advertisedWebTransportURL(ip net.IP, wtAddr string) string {
	if ip == nil {
		return ""
	}
	port := 4433
	if _, p, err := net.SplitHostPort(wtAddr); err == nil {
		if n, convErr := strconv.Atoi(p); convErr == nil && n > 0 {
			port = n
		}
	}
	return transport.WebTransportURL(ip.String(), port)
}

// logEncoderStartupReport logs the encoder's StartupReport after a
// successful encoder.Open so the selected backend is visible to the
// operator. The synthetic test-double (Linux/Windows) is logged at warning
// level whatever led to it, so serve --test-pattern never silently runs on
// it; so is a backend used because a better one was rejected. Any other
// report is informational. An empty report logs nothing.
func logEncoderStartupReport(logger *slog.Logger, report string) {
	if logger == nil || strings.TrimSpace(report) == "" {
		return
	}
	if strings.Contains(report, "synthetic") || strings.Contains(report, "; rejected ") {
		logger.Warn("encoder startup report", "report", report)
		return
	}
	logger.Info("encoder startup report", "report", report)
}

// resolveSceneOptions validates --lod-error-px for serve and bench.
func resolveSceneOptions(lodErrorPx float64, scenePath string) (encoder.SceneOptions, error) {
	opts := encoder.SceneOptions{LODErrorPx: lodErrorPx}
	if err := opts.Validate(); err != nil {
		return encoder.SceneOptions{}, fmt.Errorf("--lod-error-px: %w", err)
	}
	if lodErrorPx > 0 && scenePath == "" {
		return encoder.SceneOptions{}, fmt.Errorf("--lod-error-px requires --scene")
	}
	return opts, nil
}

// serveFlags holds the parsed serve flags.
type serveFlags struct {
	httpAddr          *string
	wtAddr            *string
	advertiseIPFlag   *string
	bitrate           *int
	rasterFlag        *int
	foveation         *string
	testPattern       *bool
	scenePath         *string
	lodErrorPx        *float64
	targetURL         *string
	chromeBin         *string
	visibleChrome     *bool
	autoEnterVR       *bool
	assetCacheEnabled *bool
	assetCacheDir     *string
	assetCacheMaxMB   *int
	enableAudio       *bool
	audioLoopback     *bool
	micOut            *string
	systemAudio       *bool
	recordTrace       *string
	replayTrace       *string
	certFile          *string
	keyFile           *string
	tokenFlag         *string
	tokenFile         *string
	metricsTokenFlag  *string
	noTrace           *bool
	ltrRecoveryFlag   *bool
	// bitrateSet reports an explicit --bitrate, even one equal to the default.
	bitrateSet bool
}

// cleanupStack collects cleanup from the startup helpers, so that it runs when
// runServe returns and not when the helper does.
type cleanupStack []func()

func (c *cleanupStack) add(fn func()) { *c = append(*c, fn) }

// run calls the functions last-in first-out, as plain defers in runServe would.
func (c *cleanupStack) run() {
	for _, fn := range *c {
		defer fn()
	}
}

// serveSession is the state the startup steps of runServe share.
type serveSession struct {
	*serveFlags
	cleanup cleanupStack
	logger  *slog.Logger

	sceneOpts          encoder.SceneOptions
	sceneLabel         string
	advertiseIP        net.IP
	sessionToken       string
	sessionOrigin      tokenOrigin
	authSource         string
	redactPairingToken bool
	metricsToken       string

	encRaster        encoder.Raster
	renderW, renderH int
	encW, encH       int
	fovMode          string
	foveatedEncode   bool
	urlFovK          float64

	bridge        *urlbridge.Bridge
	bridgeHandler http.Handler
	assetCache    *assetcache.Cache
	srv           *transport.Server

	micSink           *audio.MicSink
	micTimeline       *audio.MicTimeline
	spatialAudio      *audio.SpatialEngine
	sysAudioTap       *audio.SystemTap
	audioChoice       serveAudioChoice
	urlAudioSeq       atomic.Uint32
	preferredMicCodec string
}

func parseServeFlags(args []string) (*serveFlags, error) {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	f := &serveFlags{
		httpAddr:          fs.String("http", ":8080", "TCP address for embedded WebXR viewer and /api/status"),
		wtAddr:            fs.String("wt", ":4433", "UDP address for HTTP/3 WebTransport /q72b endpoint"),
		advertiseIPFlag:   fs.String("advertise-ip", os.Getenv(envAdvertiseIP), "IP advertised in the pairing WebTransport URL/QR (IPv4 or IPv6; default: "+envAdvertiseIP+" env or auto-discovered LAN IP)"),
		bitrate:           fs.Int("bitrate", 15, "Target HEVC bitrate in Mbps per eye (8..60)"),
		rasterFlag:        fs.Int("raster", 2048, "Per-eye encode raster size: 1680, 1792, 2048, or 2176"),
		foveation:         fs.String("foveation", "auto", "Foveation policy: auto, fixed, eye, off"),
		testPattern:       fs.Bool("test-pattern", false, "Encode and stream live 6-DoF 3D Metal stereo frames via VideoToolbox"),
		scenePath:         fs.String("scene", "", "Path to a baked .cxrscene PBR world (e.g. Sponza + ABeautifulGame) rendered on Metal 4x MSAA HDR"),
		lodErrorPx:        fs.Float64("lod-error-px", 0, "Geometry LOD for --scene: simplify dense meshes while vertices move at most this many render pixels, 0..8 (0 = full geometry)"),
		targetURL:         fs.String("url", "", "External WebXR URL rendered on host GPU via Chromium and reprojected to Quest 3"),
		chromeBin:         fs.String("chrome-bin", "", "Optional explicit path to Chrome/Chromium binary for --url mode"),
		visibleChrome:     fs.Bool("visible", false, "Show host Chromium window in --url mode (default: headless)"),
		autoEnterVR:       fs.Bool("auto-enter-vr", true, "Automatically click the external page's Enter VR button in --url mode"),
		assetCacheEnabled: fs.Bool("asset-cache", false, "Serve --url assets from the persistent Mac disk cache (IS-82; default off, warm it with `opencloudxr prefetch --url ...`)"),
		assetCacheDir:     fs.String("asset-cache-dir", "", "Persistent asset cache root for --url mode (implies --asset-cache; default: OPENCLOUDXR_ASSET_CACHE_DIR env or user cache dir)"),
		assetCacheMaxMB:   fs.Int("asset-cache-max-mb", 0, "Asset cache size cap in MiB (0 = default 4096); only used when the asset cache is enabled"),
		enableAudio:       fs.Bool("audio", true, "Enable 48 kHz bidirectional WebXR audio (Q72A speaker + Q72M mic)"),
		audioLoopback:     fs.Bool("audio-loopback", false, "Mix incoming Quest 3 microphone audio into spatial speaker output for roundtrip testing"),
		micOut:            fs.String("mic-out", "", "Write the 48 kHz mono Quest 3 microphone uplink to <path> (.wav = RIFF/WAVE, otherwise raw PCM16LE, e.g. a FIFO)"),
		systemAudio:       fs.Bool("system-audio", false, "Capture macOS 14.2+ system desktop stereo audio via CoreAudio Process Tap (Q72A)"),
		recordTrace:       fs.String("record-trace", "", "Continuously record 90 Hz 6-DoF headset motion telemetry (.jsonl or .jsonl.gz) for offline replay"),
		replayTrace:       fs.String("replay-trace", "", "Loop a recorded 6-DoF motion trace at its recorded pace live into CaptureLaw & rendering (auto-normalized across scenes)"),
		certFile:          fs.String("cert", "", "CA-signed TLS certificate PEM for HTTPS viewer + WebTransport (requires --key; disables cert pinning)"),
		keyFile:           fs.String("key", "", "CA-signed TLS private key PEM for HTTPS viewer + WebTransport (requires --cert)"),
		tokenFlag:         fs.String("token", "", "Optional shared-secret auth token for /api/*, /dashboard, and WebTransport (empty = no auth)"),
		tokenFile:         fs.String("token-file", "", "Read the session auth token from <path> (must be chmod 600; overrides --token and OPENCLOUDXR_TOKEN)"),
		metricsTokenFlag:  fs.String("metrics-token", "", "Optional read-only token that alone authorizes /api/metrics (overrides OPENCLOUDXR_METRICS_TOKEN)"),
		noTrace:           fs.Bool("no-trace", false, "Clinical privacy: disable the 3-min flight recorder ring and /api/trace/save"),
		ltrRecoveryFlag:   fs.Bool("ltr-recovery", os.Getenv("Q72E_LTR_RECOVERY") == "1", "Enable opt-in VideoToolbox HEVC LTR recovery (smaller loss-recovery frames than IDR)"),
	}
	if err := fs.Parse(args); err != nil {
		return nil, err
	}
	fs.Visit(func(fl *flag.Flag) {
		if fl.Name == "bitrate" {
			f.bitrateSet = true
		}
	})
	return f, nil
}

// resolveInputs validates the flags and credentials before anything binds or renders.
func (s *serveSession) resolveInputs() error {
	if *s.assetCacheMaxMB < 0 {
		return fmt.Errorf("--asset-cache-max-mb must be >= 0")
	}
	var err error
	s.sceneOpts, err = resolveSceneOptions(*s.lodErrorPx, *s.scenePath)
	if err != nil {
		return err
	}
	if (*s.certFile != "") != (*s.keyFile != "") {
		return fmt.Errorf("--cert and --key must be set together")
	}
	// Validate the pinned advertise IP before anything binds or renders,
	// and export it so transport discovery (pairing URLs, QR primary,
	// advertised WebTransportURL, cert SANs) prioritizes it.
	s.advertiseIP, err = resolveAdvertiseIP(*s.advertiseIPFlag)
	if err != nil {
		return err
	}
	s.cleanup.add(setAdvertiseIPEnv(s.advertiseIP))
	// Secret input precedence: --token-file > --token > OPENCLOUDXR_TOKEN.
	// The resolved value is only ever handed to the transport server; it is
	// never echoed. authSource records where it came from so the pairing
	// banner can decide whether ?token= may be printed at all.
	s.sessionToken, s.sessionOrigin, err = resolveSessionToken(*s.tokenFlag, *s.tokenFile)
	if err != nil {
		return err
	}
	s.authSource = authSourceLabel(s.sessionOrigin)
	if s.sessionOrigin == tokenOriginFlag {
		// One-time warning: argv is world-readable via ps/proc and shell history.
		fmt.Fprintln(os.Stderr, "warning: --token is visible in process listings (ps) and shell history; prefer --token-file <0600 path> or OPENCLOUDXR_TOKEN")
	}
	// Credentials from a file/env (or any --no-trace run) never reach stdout.
	s.redactPairingToken = pairingTokenRedacted(s.sessionOrigin, *s.noTrace)
	s.metricsToken = resolveMetricsToken(*s.metricsTokenFlag)
	if *s.noTrace && *s.recordTrace != "" {
		return fmt.Errorf("--no-trace cannot be combined with --record-trace")
	}
	s.encRaster, err = parseServeRaster(*s.rasterFlag)
	if err != nil {
		return err
	}
	s.renderW, s.renderH, err = s.encRaster.Dimensions()
	if err != nil {
		return err
	}
	s.encW, s.encH = s.renderW, s.renderH
	return nil
}

func parseServeRaster(size int) (encoder.Raster, error) {
	switch size {
	case 1680:
		return encoder.Raster1680x1760, nil
	case 1792:
		return encoder.Raster1792x1792, nil
	case 2048:
		return encoder.Raster2048x2048, nil
	case 2176:
		return encoder.Raster2176x2176, nil
	default:
		var none encoder.Raster
		return none, fmt.Errorf("unsupported --raster %d (use 1680, 1792, 2048, or 2176)", size)
	}
}

// --mic-out: 48 kHz mono PCM16LE sink. Independent of speaker/spatial/URL
// routing, so the microphone can be captured even with --audio=false.
func (s *serveSession) openMicOut() error {
	if *s.micOut == "" {
		return nil
	}
	sink, err := audio.OpenMicSink(*s.micOut)
	if err != nil {
		return fmt.Errorf("open --mic-out: %w", err)
	}
	s.micSink = sink
	s.micTimeline = audio.NewMicTimeline(sink)
	s.cleanup.add(func() { _ = sink.Close() })
	return nil
}

// ltrCallbacks returns the --ltr-recovery hooks, both nil when it is off.
func ltrCallbacks(enabled bool, liveEnc *atomic.Pointer[encoder.Live]) (onLTRAck func(int, uint64), onEyeLTRRecovery func(int) bool) {
	if !enabled {
		return nil, nil
	}
	onLTRAck = func(eye int, token uint64) {
		if enc := liveEnc.Load(); enc != nil {
			enc.AckLTRToken(eye, int64(token))
		}
	}
	onEyeLTRRecovery = func(eye int) bool {
		enc := liveEnc.Load()
		if enc == nil {
			return false
		}
		return enc.RequestLTRRecovery(eye)
	}
	return onLTRAck, onEyeLTRRecovery
}

func (s *serveSession) openAudio() {
	s.audioChoice = chooseServeAudio(*s.enableAudio, *s.targetURL != "", *s.systemAudio, false)
	if s.audioChoice.warning != "" {
		s.logger.Warn(s.audioChoice.warning)
	}
	if s.audioChoice.openTap {
		tap, tapErr := audio.OpenSystemTapTimeout(2 * time.Second)
		if tapErr != nil {
			s.logger.Warn("system-audio CoreAudio Process Tap unavailable; falling back cleanly", "err", tapErr)
		} else {
			s.sysAudioTap = tap
			s.cleanup.add(tap.Close)
		}
	}
	if *s.enableAudio && s.sysAudioTap == nil && *s.targetURL == "" {
		s.spatialAudio = audio.NewSpatialEngine(*s.audioLoopback)
	}
}

func (s *serveSession) resolveEncodeSize() {
	// Ratchet #22: foveated 1792 raster still shades 1792x1792 4x MSAA HDR.
	// NV12/HEVC and the Q72S header shrink to 1536x1536.
	s.foveatedEncode = *s.targetURL == "" && *s.scenePath != "" && s.fovMode != "off" && s.encRaster == encoder.Raster1792x1792
	if s.foveatedEncode {
		s.encW, s.encH = encoder.FoveatedEncodeWH, encoder.FoveatedEncodeWH
	}
	if *s.targetURL != "" && s.fovMode != "off" {
		s.urlFovK = transport.FovK
		s.encW, s.encH = urlbridge.FoveatedEncodeSize(s.renderW), urlbridge.FoveatedEncodeSize(s.renderH)
	}
}

func (s *serveSession) openURLBridge() error {
	// IS-82: optional persistent asset cache (--asset-cache* flags or
	// OPENCLOUDXR_ASSET_CACHE_DIR). Open failure degrades to plain
	// network loading; it never prevents the bridge from starting.
	s.assetCache = serveAssetCache(*s.assetCacheEnabled, *s.assetCacheDir, *s.assetCacheMaxMB, *s.targetURL, s.logger)
	bridge, err := urlbridge.New(urlbridge.Config{
		TargetURL:         *s.targetURL,
		ChromeBin:         *s.chromeBin,
		EyeWidth:          s.renderW,
		EyeHeight:         s.renderH,
		EncodeWidth:       s.encW,
		EncodeHeight:      s.encH,
		FovK:              s.urlFovK,
		BitrateMbpsPerEye: *s.bitrate,
		Visible:           *s.visibleChrome,
		AutoEnterVR:       *s.autoEnterVR,
		Relaunch:          true,
		AssetCache:        s.assetCache,
		Logger:            s.logger,
		OnFrame: func(f encoder.EncodedFrame) {
			if s.srv != nil {
				s.srv.SendEyeFrame(f)
			}
		},
		OnAudioDown: func(rtpTs uint32, codec, flags uint8, samplesPerCh uint16, payload []byte) {
			if !*s.enableAudio || s.srv == nil {
				return
			}
			seq := s.urlAudioSeq.Add(1)
			s.srv.SendAudioDownlink(transport.AudioHeader{
				Seq:          seq,
				RTPTs:        rtpTs,
				Codec:        codec,
				Flags:        flags,
				SamplesPerCh: samplesPerCh,
			}, payload)
		},
		OnCaptureViews: func(pairID uint64, views [64]float32) {
			if s.srv != nil {
				s.srv.SetCaptureViews(pairID, views)
			}
		},
		OnPageTiming: func(pairID uint64, eye, queued int, waitMs, renderMs, encodeMs float32) {
			if s.srv != nil {
				s.srv.NotePageTiming(pairID, eye, queued, waitMs, renderMs, encodeMs)
			}
		},
		OnHostDRS: func(scalePct, autoMode uint8, fpsX10, p50X10, p90X10 uint16) {
			if s.srv != nil {
				s.srv.NoteHostDRS(scalePct, autoMode, fpsX10, p50X10, p90X10)
			}
		},
		OnHaptic: func(hand, intensity, flags uint8, durationMs, seq uint32) {
			if s.srv != nil {
				s.srv.SendHaptic(transport.HapticDatagram{
					Hand:       hand,
					Intensity:  intensity,
					Flags:      flags,
					DurationMs: durationMs,
					Seq:        seq,
				})
			}
		},
	})
	if err != nil {
		return err
	}
	s.bridge = bridge
	s.bridgeHandler = bridge.Handler()
	return nil
}

// bridgeCallbacks returns the server hooks that only --url mode has.
func bridgeCallbacks(ctx context.Context, bridge *urlbridge.Bridge) (
	switchURLFn func(string) (string, error),
	activeURLFn func() string,
	renderScaleFn func(uint16, bool, int) bool,
	eyeIDRFn func(int),
) {
	if bridge == nil {
		return nil, nil, nil, nil
	}
	switchURLFn = func(rawURL string) (string, error) {
		return bridge.Navigate(ctx, rawURL)
	}
	activeURLFn = bridge.CurrentURL
	renderScaleFn = bridge.PushRenderControl
	eyeIDRFn = func(eye int) {
		bridge.RequestEyeIDR(eye)
	}
	return switchURLFn, activeURLFn, renderScaleFn, eyeIDRFn
}

// requestIDR asks whichever frame source is running for a key frame.
func requestIDR(liveEnc *atomic.Pointer[encoder.Live], bridge *urlbridge.Bridge) func() {
	return func() {
		if enc := liveEnc.Load(); enc != nil {
			enc.RequestKeyframe()
		}
		if bridge != nil {
			bridge.RequestIDR()
		}
	}
}

func (s *serveSession) resolveSceneLabel() {
	s.sceneLabel = *s.scenePath
	if s.sceneLabel == "" {
		s.sceneLabel = *s.targetURL
	}
	if s.sceneLabel == "" && *s.testPattern {
		s.sceneLabel = "demo-room"
	}
}

func runServe(args []string) error {
	flags, err := parseServeFlags(args)
	if err != nil {
		return err
	}
	s := &serveSession{serveFlags: flags}
	defer s.cleanup.run()
	if err = s.resolveInputs(); err != nil {
		return err
	}
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	s.logger = logger
	if err = s.openMicOut(); err != nil {
		return err
	}

	s.fovMode = *s.foveation
	// Opened after srv.Start, while transport callbacks may already read it.
	var liveEnc atomic.Pointer[encoder.Live]
	onLTRAck, onEyeLTRRecovery := ltrCallbacks(*s.ltrRecoveryFlag, &liveEnc)
	var lastNativeBps atomic.Uint32
	// URL mode defaults to 35 Mbps/eye, but an explicit --bitrate (including 15) is respected.
	*s.bitrate = resolveBitrateMbpsPerEye(*s.targetURL, *s.bitrate, s.bitrateSet)
	lastNativeBps.Store(uint32(*s.bitrate) * 1_000_000)

	s.openAudio()
	s.resolveEncodeSize()
	if *s.targetURL != "" {
		if err = s.openURLBridge(); err != nil {
			return err
		}
	}
	if *s.targetURL == "" && assetCacheFlagRequested(*s.assetCacheEnabled, *s.assetCacheDir) {
		s.logger.Warn("--asset-cache* flags only apply in --url mode; ignoring")
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	s.cleanup.add(stop)
	bridge := s.bridge
	switchURLFn, activeURLFn, renderScaleFn, eyeIDRFn := bridgeCallbacks(ctx, bridge)

	s.audioChoice = chooseServeAudio(*s.enableAudio, *s.targetURL != "", *s.systemAudio, s.sysAudioTap != nil)
	s.resolveSceneLabel()

	// Both modes advertise 'mulaw' now: the native Go host decodes u-law
	// with zero CGO, and --url mode no longer advertises 'opus'.
	s.preferredMicCodec = resolvePreferredMicCodec(bridge != nil)

	srv, err := transport.NewServer(transport.ServerConfig{
		HTTPAddr:                *s.httpAddr,
		WTAddr:                  *s.wtAddr,
		Width:                   uint16(s.encW),
		Height:                  uint16(s.encH),
		BitrateMbpsPerEye:       *s.bitrate,
		FoveationMode:           s.fovMode,
		BrowserScene:            bridge != nil,
		AudioSource:             s.audioChoice.source,
		PreferredMicCodec:       s.preferredMicCodec,
		SceneLabel:              s.sceneLabel,
		RecordTracePath:         *s.recordTrace,
		CertFile:                *s.certFile,
		KeyFile:                 *s.keyFile,
		Token:                   s.sessionToken,
		RedactTokenInBanner:     s.redactPairingToken,
		MetricsToken:            s.metricsToken,
		AuthSource:              s.authSource,
		DisableTrace:            *s.noTrace,
		Logger:                  logger,
		URLBridgeHandler:        s.bridgeHandler,
		OnSwitchURL:             switchURLFn,
		OnRenderScale:           renderScaleFn,
		ActiveURL:               activeURLFn,
		OnIDRRequest:            requestIDR(&liveEnc, bridge),
		OnEyeIDR:                eyeIDRFn,
		OnBitrateUpdate:         nativeBitrateCallback(bridge != nil, bridge.UpdateBitrate, &liveEnc, &lastNativeBps, false),
		OnOperatorBitrateUpdate: nativeBitrateCallback(bridge != nil, bridge.UpdateOperatorBitrate, &liveEnc, &lastNativeBps, true),
		OnLTRAck:                onLTRAck,
		OnEyeLTRRecovery:        onEyeLTRRecovery,
		OnMicAudio:              s.onMicAudio,
	})
	if err != nil {
		return err
	}
	s.srv = srv

	if err = srv.Start(ctx); err != nil {
		return err
	}

	if err = s.startRenderer(ctx, &liveEnc, s.certFile); err != nil {
		return err
	}
	if s.sysAudioTap != nil {
		go runSystemAudioLoop(ctx, srv, s.sysAudioTap)
	}
	if err = s.startTraceReplay(ctx); err != nil {
		return err
	}
	s.printBanner()

	<-ctx.Done()
	fmt.Fprintln(os.Stderr, "\nshutting down...")
	shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return srv.Shutdown(shutCtx)
}

// onMicAudio handles one Quest 3 microphone packet.
func (s *serveSession) onMicAudio(hdr transport.AudioHeader, payload []byte) {
	var mono [960]int16
	n := decodeMicMono(mono[:], hdr.Codec, payload)
	// Clinician mute gate: drop the samples BEFORE the --mic-out
	// sink write and BEFORE bridge/spatial injection, and zero the
	// live meter. Two atomic ops, off the 90 Hz video path.
	if s.srv.MicMuted() {
		s.srv.SetMicRMS(0)
		return
	}
	// Live RMS level (0..1) for the dashboard meter: one pass over the
	// decoded mono PCM16 block, no allocation.
	if n > 0 {
		s.srv.SetMicRMS(transport.PCM16RMS(mono[:n]))
	}
	// --mic-out sink is written BEFORE any --url/spatial/audio early
	// return so host-side capture never depends on speaker routing.
	// The timeline fills RTP gaps (lost packets and the muted
	// periods dropped above) with silence in regular files, so
	// the recording stays in real time; muted samples never
	// reach it because the mute gate returns first.
	if s.micTimeline != nil && n > 0 {
		if _, werr := s.micTimeline.Write(hdr.Seq, hdr.RTPTs, mono[:n]); werr != nil {
			s.logger.Warn("mic-out write failed", "err", werr)
		}
	}
	if !*s.enableAudio {
		return
	}
	if s.bridge != nil {
		s.bridge.PushMicAudio(hdr.RTPTs, hdr.Codec, hdr.Flags, hdr.SamplesPerCh, payload)
		return
	}
	if s.spatialAudio != nil && n > 0 {
		s.spatialAudio.PushMicSamples(mono[:n])
	}
}

// Decode once to mono int16 (zero-CGO): u-law via the transport
// tables, PCM16 straight from little-endian bytes. Opus passes
// through undecoded (only the --url bridge can consume it).
func decodeMicMono(mono []int16, codec uint8, payload []byte) int {
	n := 0
	switch codec {
	case transport.AudioCodecMuLaw:
		n = transport.DecodeMuLawStereo(mono, payload)
	case transport.AudioCodecPCM16:
		n = len(payload) / 2
		if n > len(mono) {
			n = len(mono)
		}
		for i := 0; i < n; i++ {
			mono[i] = int16(binary.LittleEndian.Uint16(payload[i*2 : i*2+2]))
		}
	}
	return n
}

// startRenderer starts the source of video frames: the URL bridge or the native encoder.
func (s *serveSession) startRenderer(ctx context.Context, liveEnc *atomic.Pointer[encoder.Live], certFile *string) error {
	srv, bridge := s.srv, s.bridge
	if bridge != nil {
		bridgeWSURL := hostBridgeURL(srv.HTTPAddr(), srv.BridgeAddr())
		// The host Chromium shim gets the loopback-only BridgeToken, never the
		// session Token: an untrusted --url page must not be able to reach
		// /q72b, /api/switch-url, or /api/trace/save with it.
		bridgeWSURL = urlbridge.WithBridgeToken(bridgeWSURL, srv.BridgeToken())
		if startErr := bridge.StartWithWSURL(ctx, bridgeWSURL); startErr != nil {
			_ = srv.Shutdown(context.Background())
			return fmt.Errorf("start URL bridge: %w", startErr)
		}
		s.cleanup.add(func() { _ = bridge.Close() })
		go runURLBridgeLoop(ctx, srv, bridge, s.logger)
	} else if *s.testPattern || *s.scenePath != "" {
		return s.startNativeRenderer(ctx, liveEnc)
	}
	return nil
}

func (s *serveSession) startNativeRenderer(ctx context.Context, liveEnc *atomic.Pointer[encoder.Live]) error {
	ecfg := encoder.DefaultConfig()
	ecfg.Raster = s.encRaster
	ecfg.FoveatedEncode = s.foveatedEncode
	ecfg.BitrateMbpsPerEye = *s.bitrate
	ecfg.EnableLTR = *s.ltrRecoveryFlag
	enc, openErr := encoder.OpenLive(ecfg, s.srv.SendEyeFrame, nil, s.logger)
	if openErr != nil {
		_ = s.srv.Shutdown(context.Background())
		return fmt.Errorf("open VideoToolbox encoder: %w", openErr)
	}
	liveEnc.Store(enc)
	s.cleanup.add(func() { _ = enc.Close() })
	logEncoderStartupReport(s.logger, enc.StartupReport())

	useScene := false
	if *s.scenePath != "" {
		if loadErr := enc.LoadSceneWithOptions(*s.scenePath, s.sceneOpts); loadErr != nil {
			_ = s.srv.Shutdown(context.Background())
			return fmt.Errorf("load Metal PBR scene: %w", loadErr)
		}
		useScene = true
	}

	loopCtx, stopLoop := context.WithCancel(ctx)
	loopDone := make(chan struct{})
	go func() {
		defer close(loopDone)
		frameLoop(loopCtx, s.srv, enc, useScene, s.logger)
	}()
	// Runs before the deferred enc.Close, on every return path.
	s.cleanup.add(func() {
		stopLoop()
		<-loopDone
	})
	if s.spatialAudio != nil {
		go runSpatialAudioLoop(ctx, s.srv, s.spatialAudio)
	}
	return nil
}

func (s *serveSession) startTraceReplay(ctx context.Context) error {
	if *s.replayTrace == "" {
		return nil
	}
	meta, samples, loadErr := transport.LoadTrace(*s.replayTrace)
	if loadErr != nil && errors.Is(loadErr, transport.ErrTraceTruncated) {
		fmt.Fprintf(os.Stderr, "warning: --replay-trace %s is truncated; recovered %d samples (continuing with incomplete trace)\n", *s.replayTrace, len(samples))
	} else if loadErr != nil {
		_ = s.srv.Shutdown(context.Background())
		return fmt.Errorf("load --replay-trace: %w", loadErr)
	}
	if len(samples) < 2 {
		_ = s.srv.Shutdown(context.Background())
		return fmt.Errorf("--replay-trace has only %d poses", len(samples))
	}
	crossScene := meta.Scene != "" && s.sceneLabel != "" && filepath.Base(meta.Scene) != filepath.Base(s.sceneLabel)
	if crossScene {
		samples = normalizeTraceForScene(samples, [3]float64{0, 1.6, 0}, 0, 2.4)
	}
	go runLiveTraceReplayLoop(ctx, s.srv, samples)
	fmt.Printf("  Live Replay Trace: %s (%d poses, crossSceneNormalized=%v)\n", *s.replayTrace, len(samples), crossScene)
	return nil
}

func (s *serveSession) printBanner() {
	s.printEndpoints()
	s.printAuth()
	s.printTraceMode()
	s.printAudio()
	s.printVideoSource()
	s.printPairing()
}

func (s *serveSession) printEndpoints() {
	viewerScheme := "http"
	if *s.certFile != "" {
		viewerScheme = "https"
	}
	fmt.Printf("opencloudxr %s listening\n", version)
	fmt.Printf("  Viewer HTTP:       %s://%s\n", viewerScheme, s.srv.HTTPAddr())
	fmt.Printf("  Companion UI:      %s://%s/dashboard\n", viewerScheme, s.srv.HTTPAddr())
	fmt.Printf("  WebTransport UDP:  https://%s/q72b\n", s.srv.WTAddr())
	if s.advertiseIP != nil {
		fmt.Printf("  Advertised IP:     %s (--advertise-ip)\n", s.advertiseIP.String())
		fmt.Printf("  Advertised WT:     %s\n", advertisedWebTransportURL(s.advertiseIP, s.srv.WTAddr()))
	}
	if *s.certFile != "" {
		fmt.Printf("  TLS:               CA-signed certificate (--cert/--key, HTTPS + WebTransport, no pinning)\n")
	} else {
		fmt.Printf("  Cert SHA-256 pin:  %s\n", s.srv.CertFingerprint())
	}
}

func (s *serveSession) printAuth() {
	if s.sessionToken != "" {
		// Never print the raw token; authSource is only a label.
		carriers := "X-OpenCloudXR-Token header / Bearer"
		if !s.redactPairingToken {
			carriers += " / ?token="
		}
		fmt.Printf("  Auth:              token required (source: %s; %s)\n", s.authSource, carriers)
	}
	if s.metricsToken != "" {
		fmt.Printf("  Metrics Auth:      separate read-only token required for /api/metrics\n")
	}
}

func (s *serveSession) printTraceMode() {
	fmt.Printf("  Foveation mode:    %s\n", s.fovMode)
	switch {
	case *s.noTrace:
		fmt.Printf("  Motion Trace:      disabled (--no-trace; no flight recorder, no pose logging)\n")
	case *s.recordTrace != "":
		fmt.Printf("  Motion Trace:      recording 90 Hz 6-DoF poses -> %s\n", *s.recordTrace)
	default:
		fmt.Printf("  Motion Trace:      3-min rolling flight recorder active (POST /api/trace/save)\n")
	}
}

func (s *serveSession) printAudio() {
	if s.audioChoice.banner != "" {
		if strings.HasPrefix(s.audioChoice.source, "spatial") {
			fmt.Printf("  %s (loopback=%v)\n", s.audioChoice.banner, *s.audioLoopback)
		} else {
			fmt.Printf("  %s\n", s.audioChoice.banner)
		}
	}

	if s.micSink != nil {
		kind := "raw PCM16LE"
		if s.micSink.IsWAV() {
			kind = "RIFF/WAVE"
		}
		dest := *s.micOut
		if *s.noTrace {
			// --no-trace: never print the capture path (may embed a site,
			// patient id, or mount name) to stdout.
			dest = "(redacted by --no-trace)"
		}
		fmt.Printf("  Mic Output:        48 kHz mono %s -> %s\n", kind, dest)
	}
	if *s.enableAudio || s.micSink != nil {
		fmt.Printf("  Preferred Mic:     %s (Q72M uplink)\n", s.preferredMicCodec)
	}
}

func (s *serveSession) printVideoSource() {
	switch {
	case s.bridge != nil:
		fmt.Printf("  External WebXR:    %s (render %dx%d encode %dx%d/eye @ 90 Hz, %d Mbps/eye via host GPU)\n", *s.targetURL, s.renderW, s.renderH, s.encW, s.encH, *s.bitrate)
		if s.assetCache != nil {
			fmt.Printf("  Asset cache:       %s (%d MiB cap, %d assets cached)\n", s.assetCache.Dir(), s.assetCache.MaxBytes()>>20, s.assetCache.Len())
		}
	case *s.scenePath != "":
		fmt.Printf("  VideoToolbox:      Metal 4x MSAA HDR PBR scene (%s) render %dx%d encode %dx%d @ 90 Hz (%d Mbps/eye)\n", *s.scenePath, s.renderW, s.renderH, s.encW, s.encH, *s.bitrate)
		if s.sceneOpts.LODErrorPx > 0 {
			fmt.Printf("  Geometry LOD:      up to %g px error\n", s.sceneOpts.LODErrorPx)
		}
	case *s.testPattern:
		fmt.Printf("  VideoToolbox:      live 6-DoF 3D Metal stereo demo %dx%d @ 90 Hz (%d Mbps/eye)\n", s.encW, s.encH, *s.bitrate)
	}
}

func (s *serveSession) printPairing() {
	fmt.Println("\nOpen on Meta Quest Browser (no ADB required):")
	for _, u := range prioritizedPairingURLs(s.srv.PairingURLs(), s.advertiseIP) {
		fmt.Printf("  %s\n", u)
	}
	if note := pairingAuthNote(s.sessionOrigin, *s.noTrace); note != "" && s.sessionToken != "" {
		fmt.Printf("  %s\n", note)
	}
	fmt.Println("\nPress Ctrl-C to stop.")
}

// rendererLink logs when the --url page stops or resumes taking poses. It says
// nothing before the first page connects, which can take a while.
type rendererLink struct {
	logger *slog.Logger
	seen   bool
	down   bool
}

func (l *rendererLink) note(delivered bool) {
	if delivered {
		if l.down {
			l.logger.Info("url renderer is taking poses again")
		}
		l.seen, l.down = true, false
		return
	}
	if l.seen && !l.down {
		l.down = true
		l.logger.Warn("url renderer is not connected; the headset gets no new frames")
	}
}

func runURLBridgeLoop(ctx context.Context, srv *transport.Server, bridge *urlbridge.Bridge, logger *slog.Logger) {
	const (
		targetPeriod    = time.Second / 90
		minPoseInterval = 4 * time.Millisecond // merges bursts; a 120 Hz headset sends one every 8.3 ms
		// Without a new pose, the last one is drawn again. A late pose still gets
		// its own picture, so an early repeat is one picture more than the headset
		// shows, and it waits in the headset's queue. Wait well past normal jitter
		// first, then keep the scene moving for as long as the poses stay away.
		latePose       = 36 * time.Millisecond
		fallbackPeriod = 18 * time.Millisecond
	)
	start := time.Now()
	var pairID uint64
	poseCh := srv.PoseNotify()
	lastSubmit := time.Time{}
	nextTick := start
	link := rendererLink{logger: logger}
	for {
		// Pause GPU rendering & HEVC encoding while no headset is connected so the
		// Mac stays cool/quiet and never contends with offline replay or other apps.
		if !srv.Connected() {
			idleTimer := time.NewTimer(50 * time.Millisecond)
			select {
			case <-ctx.Done():
				idleTimer.Stop()
				return
			case <-poseCh:
				idleTimer.Stop()
			case <-idleTimer.C:
			}
			lastSubmit = time.Time{}
			nextTick = time.Now()
			continue
		}

		wait := time.Until(nextTick)
		quiet := fallbackPeriod
		if wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-poseCh:
				quiet = latePose
				if !lastSubmit.IsZero() {
					if rem := minPoseInterval - time.Since(lastSubmit); rem > 0 {
						timer.Stop()
						t2 := time.NewTimer(rem)
						select {
						case <-ctx.Done():
							t2.Stop()
							return
						case <-t2.C:
						}
					} else {
						timer.Stop()
					}
				} else {
					timer.Stop()
				}
			case <-timer.C:
			}
		} else if ctx.Err() != nil {
			return
		}
		now := time.Now()
		lastSubmit = now
		pairID++
		elapsed := now.Sub(start)
		lC2W, lProj, rC2W, rProj := srv.PrepareStereoPair(pairID)
		scene := srv.DemoSceneParams(float32(elapsed.Seconds()))
		link.note(bridge.PushPose(pairID, uint32(pairID), lC2W, lProj, rC2W, rProj, &scene.Hands))
		if srv.PosesReceived() > 0 {
			nextTick = now.Add(quiet)
		} else {
			nextTick = nextTick.Add(targetPeriod)
			if now.After(nextTick.Add(2 * targetPeriod)) {
				nextTick = now.Add(targetPeriod)
			}
		}
	}
}

func runSystemAudioLoop(ctx context.Context, srv *transport.Server, tap *audio.SystemTap) {
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()

	var pcm [audio.FrameSamples10ms * 2]int16
	var ulaw [audio.FrameSamples10ms * 2]byte
	var seq, rtpTs uint32

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		tap.ReadStereo10ms(&pcm)
		transport.EncodeMuLawStereo(ulaw[:], pcm[:])
		seq++
		if seq == 0 {
			seq = 1
		}
		srv.SendAudioDownlink(transport.AudioHeader{
			Seq:          seq,
			RTPTs:        rtpTs,
			Codec:        transport.AudioCodecMuLaw,
			Flags:        transport.AudioFlagStereo | transport.AudioFlagPLCOK,
			SamplesPerCh: audio.FrameSamples10ms,
		}, ulaw[:])
		rtpTs += audio.FrameSamples10ms
	}
}

func runSpatialAudioLoop(ctx context.Context, srv *transport.Server, eng *audio.SpatialEngine) {
	start := time.Now()
	var tickIdx uint64

	var pcm [audio.FrameSamples10ms * 2]int16
	var ulaw [audio.FrameSamples10ms * 2]byte
	var seq, rtpTs, hapSeq uint32
	var prevTele bool
	var prevTrig [2]bool

	for {
		tickIdx++
		deadline := start.Add(time.Duration(tickIdx) * 10 * time.Millisecond)
		if wait := time.Until(deadline); wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
		} else {
			if ctx.Err() != nil {
				return
			}
			// r10: late wake catch-up — send missed 10 ms packets back-to-back
			// before re-anchoring, so 10-40 ms Wi-Fi stalls never gap audio.
			if -wait >= 10*time.Millisecond {
				missed := int((-wait)/(10*time.Millisecond)) + 1
				if missed > 4 {
					missed = 4
				}
				if c2w, ok := srv.LatestHeadC2W(); ok {
					eng.SetListenerFromC2W(c2w)
				}
				scene := srv.DemoSceneParams(0)
				if scene.TeleActive && !prevTele {
					eng.TriggerChime([3]float32{scene.TeleX, 0.2, scene.TeleZ}, 0)
					hapSeq++
					srv.SendHaptic(transport.HapticDatagram{Hand: 1, Intensity: 140, Flags: 2, DurationMs: 30, Seq: hapSeq})
				}
				prevTele = scene.TeleActive
				for i := 0; i < 2; i++ {
					down := scene.Hands[i].Trigger > 0.5
					if down && !prevTrig[i] {
						eng.TriggerChime(scene.Hands[i].Grip, 1)
						hapSeq++
						srv.SendHaptic(transport.HapticDatagram{Hand: uint8(i), Intensity: 110, Flags: 1, DurationMs: 22, Seq: hapSeq})
					}
					prevTrig[i] = down
				}
				for i := 0; i < missed; i++ {
					eng.MixStereo10ms(&pcm)
					transport.EncodeMuLawStereo(ulaw[:], pcm[:])
					seq++
					if seq == 0 {
						seq = 1
					}
					srv.SendAudioDownlink(transport.AudioHeader{
						Seq:          seq,
						RTPTs:        rtpTs,
						Codec:        transport.AudioCodecMuLaw,
						Flags:        transport.AudioFlagStereo | transport.AudioFlagPLCOK,
						SamplesPerCh: audio.FrameSamples10ms,
					}, ulaw[:])
					rtpTs += audio.FrameSamples10ms
				}
				tickIdx += uint64(missed - 1)
				if -wait > 40*time.Millisecond {
					start = time.Now()
					tickIdx = 0
					// One skipped seq so client PLC sees the stall the 4-packet
					// catch-up cap could not cover.
					seq++
					if seq == 0 {
						seq = 1
					}
				}
				continue
			}
			if -wait > 40*time.Millisecond {
				start = time.Now()
				tickIdx = 0
				seq++
				if seq == 0 {
					seq = 1
				}
			}
		}
		if c2w, ok := srv.LatestHeadC2W(); ok {
			eng.SetListenerFromC2W(c2w)
		}
		scene := srv.DemoSceneParams(0)
		if scene.TeleActive && !prevTele {
			eng.TriggerChime([3]float32{scene.TeleX, 0.2, scene.TeleZ}, 0)
			hapSeq++
			srv.SendHaptic(transport.HapticDatagram{Hand: 1, Intensity: 140, Flags: 2, DurationMs: 30, Seq: hapSeq})
		}
		prevTele = scene.TeleActive
		for i := 0; i < 2; i++ {
			down := scene.Hands[i].Trigger > 0.5
			if down && !prevTrig[i] {
				eng.TriggerChime(scene.Hands[i].Grip, 1)
				hapSeq++
				srv.SendHaptic(transport.HapticDatagram{Hand: uint8(i), Intensity: 110, Flags: 1, DurationMs: 22, Seq: hapSeq})
			}
			prevTrig[i] = down
		}

		eng.MixStereo10ms(&pcm)
		transport.EncodeMuLawStereo(ulaw[:], pcm[:])
		seq++
		if seq == 0 {
			seq = 1
		}
		srv.SendAudioDownlink(transport.AudioHeader{
			Seq:          seq,
			RTPTs:        rtpTs,
			Codec:        transport.AudioCodecMuLaw,
			Flags:        transport.AudioFlagStereo | transport.AudioFlagPLCOK,
			SamplesPerCh: audio.FrameSamples10ms,
		}, ulaw[:])
		rtpTs += audio.FrameSamples10ms
	}
}

// frameLoop is a variable so tests can replace it.
var frameLoop = runTestPatternLoop

func runTestPatternLoop(ctx context.Context, srv *transport.Server, enc *encoder.Live, useScene bool, log *slog.Logger) {
	const (
		targetPeriod    = time.Second / 90
		minPoseInterval = 8500 * time.Microsecond
		fallbackPeriod  = 18000 * time.Microsecond
		failLogEvery    = 5 * time.Second
	)
	start := time.Now()
	var pairID uint64
	poseCh := srv.PoseNotify()
	lastSubmit := time.Time{}
	nextTick := start
	var lastFailLog time.Time
	failures := 0

	for {
		// Pause GPU rendering & HEVC encoding while no headset is connected so the
		// Mac stays cool/quiet and never contends with offline replay or other apps.
		if !srv.Connected() {
			idleTimer := time.NewTimer(50 * time.Millisecond)
			select {
			case <-ctx.Done():
				idleTimer.Stop()
				return
			case <-poseCh:
				idleTimer.Stop()
			case <-idleTimer.C:
			}
			lastSubmit = time.Time{}
			nextTick = time.Now()
			continue
		}

		wait := time.Until(nextTick)
		if wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-poseCh:
				if !lastSubmit.IsZero() {
					if rem := minPoseInterval - time.Since(lastSubmit); rem > 0 {
						timer.Stop()
						t2 := time.NewTimer(rem)
						select {
						case <-ctx.Done():
							t2.Stop()
							return
						case <-t2.C:
						}
					} else {
						timer.Stop()
					}
				} else {
					timer.Stop()
				}
			case <-timer.C:
			}
		} else if ctx.Err() != nil {
			return
		}

		now := time.Now()
		pairID++
		elapsed := now.Sub(start)
		lC2W, lProj, rC2W, rProj := srv.PrepareStereoPair(pairID)
		scene := srv.DemoSceneParams(float32(elapsed.Seconds()))
		var err error
		if useScene {
			err = enc.SubmitScenePair(pairID, elapsed.Microseconds(), scene, lC2W, lProj, rC2W, rProj)
		} else {
			err = enc.SubmitDemoPair(pairID, elapsed.Microseconds(), scene, lC2W, lProj, rC2W, rProj)
		}
		if err == encoder.ErrBusy {
			nextTick = time.Now().Add(1500 * time.Microsecond)
			continue
		}
		if err != nil {
			if enc.Faulted() {
				if enc.Reopen(ctx) != nil {
					return // shutting down
				}
				lastSubmit = time.Time{}
				nextTick = time.Now()
				continue
			}
			failures++
			if lastFailLog.IsZero() || now.Sub(lastFailLog) >= failLogEvery {
				log.Warn("render/submit failed", "pair", pairID, "err", err, "failures", failures)
				lastFailLog, failures = now, 0
			}
		}
		lastSubmit = now
		if srv.PosesReceived() > 0 {
			nextTick = now.Add(fallbackPeriod)
		} else {
			nextTick = nextTick.Add(targetPeriod)
			if now.After(nextTick.Add(2 * targetPeriod)) {
				nextTick = now.Add(targetPeriod)
			}
		}
	}
}

// serveAudioChoice keeps capture selection and user-visible reporting in agreement.
type serveAudioChoice struct {
	source  string
	banner  string
	warning string
	openTap bool
}

func chooseServeAudio(enabled, urlMode, systemAudio, tapAvailable bool) serveAudioChoice {
	if !enabled {
		return serveAudioChoice{source: "off"}
	}
	if urlMode {
		c := serveAudioChoice{source: "url-bridge", banner: "Page Audio:        48 kHz URL bridge -> Q72A"}
		if systemAudio {
			c.warning = "--system-audio ignored with --url; using page audio"
		}
		return c
	}
	if systemAudio {
		if tapAvailable {
			return serveAudioChoice{source: "system-tap", banner: "System Audio:      48 kHz macOS CoreAudio Process Tap -> Q72A", openTap: true}
		}
		return serveAudioChoice{source: "spatial (system-audio fallback)", banner: "Spatial Audio:     48 kHz bidirectional Q72A/Q72M", openTap: true}
	}
	return serveAudioChoice{source: "spatial", banner: "Spatial Audio:     48 kHz bidirectional Q72A/Q72M"}
}

func hostBridgeURL(httpAddr, bridgeAddr string) string {
	if bridgeAddr != "" {
		return "ws://" + bridgeAddr + "/api/url-bridge"
	}
	_, port, err := net.SplitHostPort(httpAddr)
	if err != nil {
		port = "8080"
	}
	return fmt.Sprintf("ws://127.0.0.1:%s/api/url-bridge", port)
}
