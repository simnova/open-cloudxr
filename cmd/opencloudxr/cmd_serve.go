package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/simnova/open-cloudxr/internal/encoder"
	"github.com/simnova/open-cloudxr/internal/transport"
	"github.com/simnova/open-cloudxr/internal/urlbridge"
)

func runServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	httpAddr := fs.String("http", ":8080", "TCP address for embedded WebXR viewer and /api/status")
	wtAddr := fs.String("wt", ":4433", "UDP address for HTTP/3 WebTransport /q72b endpoint")
	bitrate := fs.Int("bitrate", 15, "Target HEVC bitrate in Mbps per eye (8..100)")
	rasterFlag := fs.Int("raster", 2048, "Per-eye encode raster size: 1792, 2048, or 2176")
	foveation := fs.String("foveation", "auto", "Foveation policy: auto, fixed, eye, off")
	testPattern := fs.Bool("test-pattern", false, "Encode and stream live 6-DoF 3D Metal stereo frames via VideoToolbox")
	scenePath := fs.String("scene", "", "Path to a baked .cxrscene PBR world (e.g. Sponza + ABeautifulGame) rendered on Metal 4x MSAA HDR")
	targetURL := fs.String("url", "", "External WebXR URL rendered on host GPU via Chromium and reprojected to Quest 3")
	chromeBin := fs.String("chrome-bin", "", "Optional explicit path to Chrome/Chromium binary for --url mode")
	visibleChrome := fs.Bool("visible", false, "Show host Chromium window in --url mode (default: headless)")
	autoEnterVR := fs.Bool("auto-enter-vr", true, "Automatically click the external page's Enter VR button in --url mode")
	if err := fs.Parse(args); err != nil {
		return err
	}

	var encRaster encoder.Raster
	switch *rasterFlag {
	case 1792:
		encRaster = encoder.Raster1792x1792
	case 2048:
		encRaster = encoder.Raster2048x2048
	case 2176:
		encRaster = encoder.Raster2176x2176
	default:
		return fmt.Errorf("unsupported --raster %d (use 1792, 2048, or 2176)", *rasterFlag)
	}
	encW, encH, err := encRaster.Dimensions()
	if err != nil {
		return err
	}

	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))

	fovMode := *foveation
	var bridge *urlbridge.Bridge
	var bridgeHandler http.Handler
	var srv *transport.Server
	var enc *encoder.Session

	if *targetURL != "" {
		// External WebXR URLs render uniform rectilinear stereo eyes in host Chromium.
		fovMode = "off"
		if *bitrate == 15 {
			*bitrate = 35
		}
		bridge, err = urlbridge.New(urlbridge.Config{
			TargetURL:         *targetURL,
			ChromeBin:         *chromeBin,
			EyeWidth:          encW,
			EyeHeight:         encH,
			BitrateMbpsPerEye: *bitrate,
			Visible:           *visibleChrome,
			AutoEnterVR:       *autoEnterVR,
			Logger:            logger,
			OnFrame: func(f encoder.EncodedFrame) {
				if srv != nil {
					srv.SendEyeFrame(f)
				}
			},
		})
		if err != nil {
			return err
		}
		bridgeHandler = bridge.Handler()
	}

	srv, err = transport.NewServer(transport.ServerConfig{
		HTTPAddr:          *httpAddr,
		WTAddr:            *wtAddr,
		Width:             uint16(encW),
		Height:            uint16(encH),
		BitrateMbpsPerEye: *bitrate,
		FoveationMode:     fovMode,
		Logger:            logger,
		URLBridgeHandler:  bridgeHandler,
		OnIDRRequest: func() {
			if enc != nil {
				enc.RequestKeyframe()
			}
			if bridge != nil {
				bridge.RequestIDR()
			}
		},
	})
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if err = srv.Start(ctx); err != nil {
		return err
	}

	if bridge != nil {
		_, port, splitErr := net.SplitHostPort(srv.HTTPAddr())
		if splitErr != nil {
			port = "8080"
		}
		bridgeWSURL := fmt.Sprintf("ws://127.0.0.1:%s/api/url-bridge", port)
		if startErr := bridge.StartWithWSURL(ctx, bridgeWSURL); startErr != nil {
			_ = srv.Shutdown(context.Background())
			return fmt.Errorf("start URL bridge: %w", startErr)
		}
		defer func() { _ = bridge.Close() }()
		go runURLBridgeLoop(ctx, srv, bridge)
	} else if *testPattern || *scenePath != "" {
		ecfg := encoder.DefaultConfig()
		ecfg.Raster = encRaster
		ecfg.BitrateMbpsPerEye = *bitrate
		enc, err = encoder.Open(ecfg, srv.SendEyeFrame)
		if err != nil {
			_ = srv.Shutdown(context.Background())
			return fmt.Errorf("open VideoToolbox encoder: %w", err)
		}
		defer func() { _ = enc.Close() }()

		useScene := false
		if *scenePath != "" {
			if loadErr := enc.LoadScene(*scenePath); loadErr != nil {
				_ = srv.Shutdown(context.Background())
				return fmt.Errorf("load Metal PBR scene: %w", loadErr)
			}
			useScene = true
		}

		go runTestPatternLoop(ctx, srv, enc, useScene, logger)
	}

	fmt.Printf("opencloudxr %s listening\n", version)
	fmt.Printf("  Viewer HTTP:       http://%s\n", srv.HTTPAddr())
	fmt.Printf("  WebTransport UDP:  https://%s/q72b\n", srv.WTAddr())
	fmt.Printf("  Cert SHA-256 pin:  %s\n", srv.CertFingerprint())
	fmt.Printf("  Foveation mode:    %s\n", fovMode)
	switch {
	case bridge != nil:
		fmt.Printf("  External WebXR:    %s (%dx%d/eye @ 90 Hz, %d Mbps/eye via host GPU)\n", *targetURL, encW, encH, *bitrate)
	case *scenePath != "":
		fmt.Printf("  VideoToolbox:      Metal 4x MSAA HDR PBR scene (%s) %dx%d @ 90 Hz (%d Mbps/eye)\n", *scenePath, encW, encH, *bitrate)
	case *testPattern:
		fmt.Printf("  VideoToolbox:      live 6-DoF 3D Metal stereo demo %dx%d @ 90 Hz (%d Mbps/eye)\n", encW, encH, *bitrate)
	}
	fmt.Println("\nOpen on Meta Quest Browser (no ADB required):")
	for _, u := range srv.PairingURLs() {
		fmt.Printf("  %s\n", u)
	}
	fmt.Println("\nPress Ctrl-C to stop.")

	<-ctx.Done()
	fmt.Fprintln(os.Stderr, "\nshutting down...")
	shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	return srv.Shutdown(shutCtx)
}

func runURLBridgeLoop(ctx context.Context, srv *transport.Server, bridge *urlbridge.Bridge) {
	const targetPeriod = time.Second / 90
	start := time.Now()
	var pairID uint64
	nextTick := start
	for {
		wait := time.Until(nextTick)
		if wait > 0 {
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
		now := time.Now()
		pairID++
		elapsed := now.Sub(start)
		lC2W, lProj, rC2W, rProj := srv.PrepareStereoPair(pairID)
		scene := srv.DemoSceneParams(float32(elapsed.Seconds()))
		bridge.PushPose(pairID, uint32(pairID), lC2W, lProj, rC2W, rProj, &scene.Hands)
		nextTick = now.Add(targetPeriod)
	}
}

func runTestPatternLoop(ctx context.Context, srv *transport.Server, enc *encoder.Session, useScene bool, log *slog.Logger) {
	const targetPeriod = time.Second / 90
	start := time.Now()
	var pairID uint64
	nextTick := start

	for {
		wait := time.Until(nextTick)
		if wait > 0 {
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
		nextTick = now.Add(targetPeriod)
	}
}
