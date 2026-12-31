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

func runServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	httpAddr := fs.String("http", ":8080", "TCP address for embedded WebXR viewer and /api/status")
	wtAddr := fs.String("wt", ":4433", "UDP address for HTTP/3 WebTransport /q72b endpoint")
	advertiseIPFlag := fs.String("advertise-ip", os.Getenv(envAdvertiseIP), "IP advertised in the pairing WebTransport URL/QR (IPv4 or IPv6; default: "+envAdvertiseIP+" env or auto-discovered LAN IP)")
	bitrate := fs.Int("bitrate", 15, "Target HEVC bitrate in Mbps per eye (8..60)")
	rasterFlag := fs.Int("raster", 2048, "Per-eye encode raster size: 1680, 1792, 2048, or 2176")
	foveation := fs.String("foveation", "auto", "Foveation policy: auto, fixed, eye, off")
	testPattern := fs.Bool("test-pattern", false, "Encode and stream live 6-DoF 3D Metal stereo frames via VideoToolbox")
	scenePath := fs.String("scene", "", "Path to a baked .cxrscene PBR world (e.g. Sponza + ABeautifulGame) rendered on Metal 4x MSAA HDR")
	lodErrorPx := fs.Float64("lod-error-px", 0, "Geometry LOD for --scene: simplify dense meshes while vertices move at most this many render pixels, 0..8 (0 = full geometry)")
	targetURL := fs.String("url", "", "External WebXR URL rendered on host GPU via Chromium and reprojected to Quest 3")
	chromeBin := fs.String("chrome-bin", "", "Optional explicit path to Chrome/Chromium binary for --url mode")
	visibleChrome := fs.Bool("visible", false, "Show host Chromium window in --url mode (default: headless)")
	autoEnterVR := fs.Bool("auto-enter-vr", true, "Automatically click the external page's Enter VR button in --url mode")
	assetCacheEnabled := fs.Bool("asset-cache", false, "Serve --url assets from the persistent Mac disk cache (IS-82; default off, warm it with `opencloudxr prefetch --url ...`)")
	assetCacheDir := fs.String("asset-cache-dir", "", "Persistent asset cache root for --url mode (implies --asset-cache; default: OPENCLOUDXR_ASSET_CACHE_DIR env or user cache dir)")
	assetCacheMaxMB := fs.Int("asset-cache-max-mb", 0, "Asset cache size cap in MiB (0 = default 4096); only used when the asset cache is enabled")
	enableAudio := fs.Bool("audio", true, "Enable 48 kHz bidirectional WebXR audio (Q72A speaker + Q72M mic)")
	audioLoopback := fs.Bool("audio-loopback", false, "Mix incoming Quest 3 microphone audio into spatial speaker output for roundtrip testing")
	micOut := fs.String("mic-out", "", "Write the 48 kHz mono Quest 3 microphone uplink to <path> (.wav = RIFF/WAVE, otherwise raw PCM16LE, e.g. a FIFO)")
	systemAudio := fs.Bool("system-audio", false, "Capture macOS 14.2+ system desktop stereo audio via CoreAudio Process Tap (Q72A)")
	recordTrace := fs.String("record-trace", "", "Continuously record 90 Hz 6-DoF headset motion telemetry (.jsonl or .jsonl.gz) for offline replay")
	replayTrace := fs.String("replay-trace", "", "Loop a recorded 90 Hz 6-DoF motion trace live into CaptureLaw & rendering (auto-normalized across scenes)")
	certFile := fs.String("cert", "", "CA-signed TLS certificate PEM for HTTPS viewer + WebTransport (requires --key; disables cert pinning)")
	keyFile := fs.String("key", "", "CA-signed TLS private key PEM for HTTPS viewer + WebTransport (requires --cert)")
	tokenFlag := fs.String("token", "", "Optional shared-secret auth token for /api/*, /dashboard, and WebTransport (empty = no auth)")
	tokenFile := fs.String("token-file", "", "Read the session auth token from <path> (must be chmod 600; overrides --token and OPENCLOUDXR_TOKEN)")
	metricsTokenFlag := fs.String("metrics-token", "", "Optional read-only token that alone authorizes /api/metrics (overrides OPENCLOUDXR_METRICS_TOKEN)")
	noTrace := fs.Bool("no-trace", false, "Clinical privacy: disable the 3-min flight recorder ring and /api/trace/save")
	ltrRecoveryFlag := fs.Bool("ltr-recovery", os.Getenv("Q72E_LTR_RECOVERY") == "1", "Enable opt-in VideoToolbox HEVC LTR recovery (smaller loss-recovery frames than IDR)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *assetCacheMaxMB < 0 {
		return fmt.Errorf("--asset-cache-max-mb must be >= 0")
	}
	sceneOpts, err := resolveSceneOptions(*lodErrorPx, *scenePath)
	if err != nil {
		return err
	}
	if (*certFile != "") != (*keyFile != "") {
		return fmt.Errorf("--cert and --key must be set together")
	}
	// Validate the pinned advertise IP before anything binds or renders,
	// and export it so transport discovery (pairing URLs, QR primary,
	// advertised WebTransportURL, cert SANs) prioritizes it.
	advertiseIP, err := resolveAdvertiseIP(*advertiseIPFlag)
	if err != nil {
		return err
	}
	restoreAdvertiseIPEnv := setAdvertiseIPEnv(advertiseIP)
	defer restoreAdvertiseIPEnv()
	// Secret input precedence: --token-file > --token > OPENCLOUDXR_TOKEN.
	// The resolved value is only ever handed to the transport server; it is
	// never echoed. authSource records where it came from so the pairing
	// banner can decide whether ?token= may be printed at all.
	sessionToken, sessionOrigin, err := resolveSessionToken(*tokenFlag, *tokenFile)
	if err != nil {
		return err
	}
	authSource := authSourceLabel(sessionOrigin)
	if sessionOrigin == tokenOriginFlag {
		// One-time warning: argv is world-readable via ps/proc and shell history.
		fmt.Fprintln(os.Stderr, "warning: --token is visible in process listings (ps) and shell history; prefer --token-file <0600 path> or OPENCLOUDXR_TOKEN")
	}
	// Credentials from a file/env (or any --no-trace run) never reach stdout.
	redactPairingToken := pairingTokenRedacted(sessionOrigin, *noTrace)
	metricsToken := resolveMetricsToken(*metricsTokenFlag)
	if *noTrace && *recordTrace != "" {
		return fmt.Errorf("--no-trace cannot be combined with --record-trace")
	}

	var encRaster encoder.Raster
	switch *rasterFlag {
	case 1680:
		encRaster = encoder.Raster1680x1760
	case 1792:
		encRaster = encoder.Raster1792x1792
	case 2048:
		encRaster = encoder.Raster2048x2048
	case 2176:
		encRaster = encoder.Raster2176x2176
	default:
		return fmt.Errorf("unsupported --raster %d (use 1680, 1792, 2048, or 2176)", *rasterFlag)
	}
	renderW, renderH, err := encRaster.Dimensions()
	if err != nil {
		return err
	}
	encW, encH := renderW, renderH

	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))

	// --mic-out: 48 kHz mono PCM16LE sink. Independent of speaker/spatial/URL
	// routing, so the microphone can be captured even with --audio=false.
	var micSink *audio.MicSink
	var micTimeline *audio.MicTimeline
	if *micOut != "" {
		sink, sinkErr := audio.OpenMicSink(*micOut)
		if sinkErr != nil {
			return fmt.Errorf("open --mic-out: %w", sinkErr)
		}
		micSink = sink
		micTimeline = audio.NewMicTimeline(sink)
		defer func() { _ = micSink.Close() }()
	}

	fovMode := *foveation
	var bridge *urlbridge.Bridge
	var assetCache *assetcache.Cache
	var bridgeHandler http.Handler
	var srv *transport.Server
	// Opened after srv.Start, while transport callbacks may already read it.
	var liveEnc atomic.Pointer[encoder.Session]
	var spatialAudio *audio.SpatialEngine
	var onLTRAck func(int, uint64)
	var onEyeLTRRecovery func(int) bool
	if *ltrRecoveryFlag {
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
	}
	var sysAudioTap *audio.SystemTap
	var urlAudioSeq atomic.Uint32
	var lastNativeBps atomic.Uint32
	// URL mode defaults to 35 Mbps/eye, but an explicit --bitrate (including 15) is respected.
	bitrateSet := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "bitrate" {
			bitrateSet = true
		}
	})
	*bitrate = resolveBitrateMbpsPerEye(*targetURL, *bitrate, bitrateSet)
	lastNativeBps.Store(uint32(*bitrate) * 1_000_000)

	audioChoice := chooseServeAudio(*enableAudio, *targetURL != "", *systemAudio, false)
	if audioChoice.warning != "" {
		logger.Warn(audioChoice.warning)
	}
	if audioChoice.openTap {
		tap, tapErr := audio.OpenSystemTapTimeout(2 * time.Second)
		if tapErr != nil {
			logger.Warn("system-audio CoreAudio Process Tap unavailable; falling back cleanly", "err", tapErr)
		} else {
			sysAudioTap = tap
			defer sysAudioTap.Close()
		}
	}
	if *enableAudio && sysAudioTap == nil && *targetURL == "" {
		spatialAudio = audio.NewSpatialEngine(*audioLoopback)
	}

	// Ratchet #22: foveated 1792 raster still shades 1792x1792 4x MSAA HDR.
	// NV12/HEVC and the Q72S header shrink to 1536x1536.
	foveatedEncode := *targetURL == "" && *scenePath != "" && fovMode != "off" && encRaster == encoder.Raster1792x1792
	if foveatedEncode {
		encW, encH = encoder.FoveatedEncodeWH, encoder.FoveatedEncodeWH
	}
	var urlFovK float64
	if *targetURL != "" && fovMode != "off" {
		urlFovK = transport.FovK
		encW, encH = urlbridge.FoveatedEncodeSize(renderW), urlbridge.FoveatedEncodeSize(renderH)
	}
	if *targetURL != "" {
		// IS-82: optional persistent asset cache (--asset-cache* flags or
		// OPENCLOUDXR_ASSET_CACHE_DIR). Open failure degrades to plain
		// network loading; it never prevents the bridge from starting.
		assetCache = serveAssetCache(*assetCacheEnabled, *assetCacheDir, *assetCacheMaxMB, *targetURL, logger)
		bridge, err = urlbridge.New(urlbridge.Config{
			TargetURL:         *targetURL,
			ChromeBin:         *chromeBin,
			EyeWidth:          renderW,
			EyeHeight:         renderH,
			EncodeWidth:       encW,
			EncodeHeight:      encH,
			FovK:              urlFovK,
			BitrateMbpsPerEye: *bitrate,
			Visible:           *visibleChrome,
			AutoEnterVR:       *autoEnterVR,
			Relaunch:          true,
			AssetCache:        assetCache,
			Logger:            logger,
			OnFrame: func(f encoder.EncodedFrame) {
				if srv != nil {
					srv.SendEyeFrame(f)
				}
			},
			OnAudioDown: func(rtpTs uint32, codec, flags uint8, samplesPerCh uint16, payload []byte) {
				if !*enableAudio || srv == nil {
					return
				}
				seq := urlAudioSeq.Add(1)
				srv.SendAudioDownlink(transport.AudioHeader{
					Seq:          seq,
					RTPTs:        rtpTs,
					Codec:        codec,
					Flags:        flags,
					SamplesPerCh: samplesPerCh,
				}, payload)
			},
			OnCaptureViews: func(pairID uint64, views [64]float32) {
				if srv != nil {
					srv.SetCaptureViews(pairID, views)
				}
			},
			OnPageTiming: func(pairID uint64, eye, queued int, waitMs, renderMs, encodeMs float32) {
				if srv != nil {
					srv.NotePageTiming(pairID, eye, queued, waitMs, renderMs, encodeMs)
				}
			},
			OnHostDRS: func(scalePct, autoMode uint8, fpsX10, p50X10, p90X10 uint16) {
				if srv != nil {
					srv.NoteHostDRS(scalePct, autoMode, fpsX10, p50X10, p90X10)
				}
			},
			OnHaptic: func(hand, intensity, flags uint8, durationMs, seq uint32) {
				if srv != nil {
					srv.SendHaptic(transport.HapticDatagram{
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
		bridgeHandler = bridge.Handler()
	}
	if *targetURL == "" && assetCacheFlagRequested(*assetCacheEnabled, *assetCacheDir) {
		logger.Warn("--asset-cache* flags only apply in --url mode; ignoring")
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	var switchURLFn func(string) (string, error)
	var activeURLFn func() string
	var renderScaleFn func(uint16, bool, int) bool
	if bridge != nil {
		switchURLFn = func(rawURL string) (string, error) {
			return bridge.Navigate(ctx, rawURL)
		}
		activeURLFn = bridge.CurrentURL
		renderScaleFn = bridge.PushRenderControl
	}

	audioChoice = chooseServeAudio(*enableAudio, *targetURL != "", *systemAudio, sysAudioTap != nil)
	audioSource := audioChoice.source

	sceneLabel := *scenePath
	if sceneLabel == "" {
		sceneLabel = *targetURL
	}
	if sceneLabel == "" && *testPattern {
		sceneLabel = "demo-room"
	}

	var eyeIDRFn func(int)
	if bridge != nil {
		eyeIDRFn = func(eye int) {
			bridge.RequestEyeIDR(eye)
		}
	}

	// Both modes advertise 'mulaw' now: the native Go host decodes u-law
	// with zero CGO, and --url mode no longer advertises 'opus'.
	preferredMicCodec := resolvePreferredMicCodec(bridge != nil)

	srv, err = transport.NewServer(transport.ServerConfig{
		HTTPAddr:            *httpAddr,
		WTAddr:              *wtAddr,
		Width:               uint16(encW),
		Height:              uint16(encH),
		BitrateMbpsPerEye:   *bitrate,
		FoveationMode:       fovMode,
		BrowserScene:        bridge != nil,
		AudioSource:         audioSource,
		PreferredMicCodec:   preferredMicCodec,
		SceneLabel:          sceneLabel,
		RecordTracePath:     *recordTrace,
		CertFile:            *certFile,
		KeyFile:             *keyFile,
		Token:               sessionToken,
		RedactTokenInBanner: redactPairingToken,
		MetricsToken:        metricsToken,
		AuthSource:          authSource,
		DisableTrace:        *noTrace,
		Logger:              logger,
		URLBridgeHandler:    bridgeHandler,
		OnSwitchURL:         switchURLFn,
		OnRenderScale:       renderScaleFn,
		ActiveURL:           activeURLFn,
		OnIDRRequest: func() {
			if enc := liveEnc.Load(); enc != nil {
				enc.RequestKeyframe()
			}
			if bridge != nil {
				bridge.RequestIDR()
			}
		},
		OnEyeIDR: eyeIDRFn,
		OnBitrateUpdate: func(bpsPerEye uint32) {
			if bridge != nil {
				bridge.UpdateBitrate(bpsPerEye)
				return
			}
			// Native hevc.rtvc: only update VideoToolbox on significant (>= 20%) bitrate steps
			// to avoid unnecessary rate-control stalls during gentle AIMD tracking.
			if enc := liveEnc.Load(); enc != nil {
				prev := lastNativeBps.Load()
				if prev == 0 || int64(bpsPerEye) < int64(prev)*80/100 || int64(bpsPerEye) > int64(prev)*120/100 {
					lastNativeBps.Store(bpsPerEye)
					// Exact same 66 ms / 2.5x DRL contract as dualvt_darwin.m create-time init.
					drlBytes := max(360_000, int(float64(bpsPerEye)*0.066/8.0*2.5))
					_ = enc.SetBitrateDRL(0, int(bpsPerEye), drlBytes, 0.066)
					_ = enc.SetBitrateDRL(1, int(bpsPerEye), drlBytes, 0.066)
				}
			}
		},
		OnLTRAck:         onLTRAck,
		OnEyeLTRRecovery: onEyeLTRRecovery,
		OnMicAudio: func(hdr transport.AudioHeader, payload []byte) {
			// Decode once to mono int16 (zero-CGO): u-law via the transport
			// tables, PCM16 straight from little-endian bytes. Opus passes
			// through undecoded (only the --url bridge can consume it).
			var mono [960]int16
			n := 0
			switch hdr.Codec {
			case transport.AudioCodecMuLaw:
				n = transport.DecodeMuLawStereo(mono[:], payload)
			case transport.AudioCodecPCM16:
				n = len(payload) / 2
				if n > len(mono) {
					n = len(mono)
				}
				for i := 0; i < n; i++ {
					mono[i] = int16(binary.LittleEndian.Uint16(payload[i*2 : i*2+2]))
				}
			}
			// Clinician mute gate: drop the samples BEFORE the --mic-out
			// sink write and BEFORE bridge/spatial injection, and zero the
			// live meter. Two atomic ops, off the 90 Hz video path.
			if srv.MicMuted() {
				srv.SetMicRMS(0)
				return
			}
			// Live RMS level (0..1) for the dashboard meter: one pass over the
			// decoded mono PCM16 block, no allocation.
			if n > 0 {
				srv.SetMicRMS(transport.PCM16RMS(mono[:n]))
			}
			// --mic-out sink is written BEFORE any --url/spatial/audio early
			// return so host-side capture never depends on speaker routing.
			// The timeline fills RTP gaps (lost packets and the muted
			// periods dropped above) with silence in regular files, so
			// the recording stays in real time; muted samples never
			// reach it because the mute gate returns first.
			if micTimeline != nil && n > 0 {
				if _, werr := micTimeline.Write(hdr.Seq, hdr.RTPTs, mono[:n]); werr != nil {
					logger.Warn("mic-out write failed", "err", werr)
				}
			}
			if !*enableAudio {
				return
			}
			if bridge != nil {
				bridge.PushMicAudio(hdr.RTPTs, hdr.Codec, hdr.Flags, hdr.SamplesPerCh, payload)
				return
			}
			if spatialAudio != nil && n > 0 {
				spatialAudio.PushMicSamples(mono[:n])
			}
		},
	})
	if err != nil {
		return err
	}

	if err = srv.Start(ctx); err != nil {
		return err
	}

	if bridge != nil {
		_, port, splitErr := net.SplitHostPort(srv.HTTPAddr())
		if splitErr != nil {
			port = "8080"
		}
		wsScheme := "ws"
		if *certFile != "" {
			wsScheme = "wss"
		}
		bridgeWSURL := fmt.Sprintf("%s://127.0.0.1:%s/api/url-bridge", wsScheme, port)
		// The host Chromium shim gets the loopback-only BridgeToken, never the
		// session Token: an untrusted --url page must not be able to reach
		// /q72b, /api/switch-url, or /api/trace/save with it.
		bridgeWSURL = urlbridge.WithBridgeToken(bridgeWSURL, srv.BridgeToken())
		if startErr := bridge.StartWithWSURL(ctx, bridgeWSURL); startErr != nil {
			_ = srv.Shutdown(context.Background())
			return fmt.Errorf("start URL bridge: %w", startErr)
		}
		defer func() { _ = bridge.Close() }()
		go runURLBridgeLoop(ctx, srv, bridge, logger)
	} else if *testPattern || *scenePath != "" {
		ecfg := encoder.DefaultConfig()
		ecfg.Raster = encRaster
		ecfg.FoveatedEncode = foveatedEncode
		ecfg.BitrateMbpsPerEye = *bitrate
		ecfg.EnableLTR = *ltrRecoveryFlag
		enc, openErr := encoder.Open(ecfg, srv.SendEyeFrame)
		if openErr != nil {
			_ = srv.Shutdown(context.Background())
			return fmt.Errorf("open VideoToolbox encoder: %w", openErr)
		}
		liveEnc.Store(enc)
		defer func() { _ = enc.Close() }()
		logEncoderStartupReport(logger, enc.StartupReport())

		useScene := false
		if *scenePath != "" {
			if loadErr := enc.LoadSceneWithOptions(*scenePath, sceneOpts); loadErr != nil {
				_ = srv.Shutdown(context.Background())
				return fmt.Errorf("load Metal PBR scene: %w", loadErr)
			}
			useScene = true
		}

		loopCtx, stopLoop := context.WithCancel(ctx)
		loopDone := make(chan struct{})
		go func() {
			defer close(loopDone)
			frameLoop(loopCtx, srv, enc, useScene, logger)
		}()
		// Runs before the deferred enc.Close, on every return path.
		defer func() {
			stopLoop()
			<-loopDone
		}()
		if spatialAudio != nil {
			go runSpatialAudioLoop(ctx, srv, spatialAudio)
		}
	}
	if sysAudioTap != nil {
		go runSystemAudioLoop(ctx, srv, sysAudioTap)
	}
	if *replayTrace != "" {
		meta, samples, loadErr := transport.LoadTrace(*replayTrace)
		if loadErr != nil && errors.Is(loadErr, transport.ErrTraceTruncated) {
			fmt.Fprintf(os.Stderr, "warning: --replay-trace %s is truncated; recovered %d samples (continuing with incomplete trace)\n", *replayTrace, len(samples))
		} else if loadErr != nil {
			_ = srv.Shutdown(context.Background())
			return fmt.Errorf("load --replay-trace: %w", loadErr)
		}
		if len(samples) < 2 {
			_ = srv.Shutdown(context.Background())
			return fmt.Errorf("--replay-trace has only %d poses", len(samples))
		}
		crossScene := meta.Scene != "" && sceneLabel != "" && filepath.Base(meta.Scene) != filepath.Base(sceneLabel)
		if crossScene {
			samples = normalizeTraceForScene(samples, [3]float64{0, 1.6, 0}, 0, 2.4)
		}
		go runLiveTraceReplayLoop(ctx, srv, samples)
		fmt.Printf("  Live Replay Trace: %s (%d poses, crossSceneNormalized=%v)\n", *replayTrace, len(samples), crossScene)
	}

	viewerScheme := "http"
	if *certFile != "" {
		viewerScheme = "https"
	}
	fmt.Printf("opencloudxr %s listening\n", version)
	fmt.Printf("  Viewer HTTP:       %s://%s\n", viewerScheme, srv.HTTPAddr())
	fmt.Printf("  Companion UI:      %s://%s/dashboard\n", viewerScheme, srv.HTTPAddr())
	fmt.Printf("  WebTransport UDP:  https://%s/q72b\n", srv.WTAddr())
	if advertiseIP != nil {
		fmt.Printf("  Advertised IP:     %s (--advertise-ip)\n", advertiseIP.String())
		fmt.Printf("  Advertised WT:     %s\n", advertisedWebTransportURL(advertiseIP, srv.WTAddr()))
	}
	if *certFile != "" {
		fmt.Printf("  TLS:               CA-signed certificate (--cert/--key, HTTPS + WebTransport, no pinning)\n")
	} else {
		fmt.Printf("  Cert SHA-256 pin:  %s\n", srv.CertFingerprint())
	}
	if sessionToken != "" {
		// Never print the raw token; authSource is only a label.
		carriers := "X-OpenCloudXR-Token header / Bearer"
		if !redactPairingToken {
			carriers += " / ?token="
		}
		fmt.Printf("  Auth:              token required (source: %s; %s)\n", authSource, carriers)
	}
	if metricsToken != "" {
		fmt.Printf("  Metrics Auth:      separate read-only token required for /api/metrics\n")
	}
	fmt.Printf("  Foveation mode:    %s\n", fovMode)
	switch {
	case *noTrace:
		fmt.Printf("  Motion Trace:      disabled (--no-trace; no flight recorder, no pose logging)\n")
	case *recordTrace != "":
		fmt.Printf("  Motion Trace:      recording 90 Hz 6-DoF poses -> %s\n", *recordTrace)
	default:
		fmt.Printf("  Motion Trace:      3-min rolling flight recorder active (POST /api/trace/save)\n")
	}
	if audioChoice.banner != "" {
		if strings.HasPrefix(audioChoice.source, "spatial") {
			fmt.Printf("  %s (loopback=%v)\n", audioChoice.banner, *audioLoopback)
		} else {
			fmt.Printf("  %s\n", audioChoice.banner)
		}
	}

	if micSink != nil {
		kind := "raw PCM16LE"
		if micSink.IsWAV() {
			kind = "RIFF/WAVE"
		}
		dest := *micOut
		if *noTrace {
			// --no-trace: never print the capture path (may embed a site,
			// patient id, or mount name) to stdout.
			dest = "(redacted by --no-trace)"
		}
		fmt.Printf("  Mic Output:        48 kHz mono %s -> %s\n", kind, dest)
	}
	if *enableAudio || micSink != nil {
		fmt.Printf("  Preferred Mic:     %s (Q72M uplink)\n", preferredMicCodec)
	}
	switch {
	case bridge != nil:
		fmt.Printf("  External WebXR:    %s (render %dx%d encode %dx%d/eye @ 90 Hz, %d Mbps/eye via host GPU)\n", *targetURL, renderW, renderH, encW, encH, *bitrate)
		if assetCache != nil {
			fmt.Printf("  Asset cache:       %s (%d MiB cap, %d assets cached)\n", assetCache.Dir(), assetCache.MaxBytes()>>20, assetCache.Len())
		}
	case *scenePath != "":
		fmt.Printf("  VideoToolbox:      Metal 4x MSAA HDR PBR scene (%s) render %dx%d encode %dx%d @ 90 Hz (%d Mbps/eye)\n", *scenePath, renderW, renderH, encW, encH, *bitrate)
		if sceneOpts.LODErrorPx > 0 {
			fmt.Printf("  Geometry LOD:      up to %g px error\n", sceneOpts.LODErrorPx)
		}
	case *testPattern:
		fmt.Printf("  VideoToolbox:      live 6-DoF 3D Metal stereo demo %dx%d @ 90 Hz (%d Mbps/eye)\n", encW, encH, *bitrate)
	}
	fmt.Println("\nOpen on Meta Quest Browser (no ADB required):")
	for _, u := range prioritizedPairingURLs(srv.PairingURLs(), advertiseIP) {
		fmt.Printf("  %s\n", u)
	}
	if note := pairingAuthNote(sessionOrigin, *noTrace); note != "" && sessionToken != "" {
		fmt.Printf("  %s\n", note)
	}
	fmt.Println("\nPress Ctrl-C to stop.")

	<-ctx.Done()
	fmt.Fprintln(os.Stderr, "\nshutting down...")
	shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return srv.Shutdown(shutCtx)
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

func runTestPatternLoop(ctx context.Context, srv *transport.Server, enc *encoder.Session, useScene bool, log *slog.Logger) {
	const (
		targetPeriod    = time.Second / 90
		minPoseInterval = 8500 * time.Microsecond
		fallbackPeriod  = 18000 * time.Microsecond
	)
	start := time.Now()
	var pairID uint64
	poseCh := srv.PoseNotify()
	lastSubmit := time.Time{}
	nextTick := start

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
			log.Warn("render/submit failed", "pair", pairID, "err", err)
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

func runLiveTraceReplayLoop(ctx context.Context, srv *transport.Server, samples []transport.TraceSample) {
	const period = time.Second / 90
	var seq uint32
	idx := 0
	nextTick := time.Now()
	for {
		if wait := time.Until(nextTick); wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
		} else if ctx.Err() != nil {
			return
		}
		s := samples[idx]
		idx = (idx + 1) % len(samples)
		seq++
		if seq == 0 {
			seq = 1
		}
		pL, pR := s.ProjL, s.ProjR
		if pL[0] == 0 {
			pL = defaultSymProj()
			pR = pL
		}
		var mats [64]float32
		copy(mats[0:16], s.C2WL[:])
		copy(mats[16:32], pL[:])
		copy(mats[32:48], s.C2WR[:])
		copy(mats[48:64], pR[:])
		srv.InjectPose(transport.PoseDatagram{
			Seq:      seq,
			SampleMs: 0, // leave unset so viewer ageAtDraw falls back to real measured RTT instead of cross-clock delta
			Mats:     mats,
		})
		nextTick = nextTick.Add(period)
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
