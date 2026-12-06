package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/simnova/open-cloudxr/internal/encoder"
	"github.com/simnova/open-cloudxr/internal/transport"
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

	var enc *encoder.Session
	srv, err := transport.NewServer(transport.ServerConfig{
		HTTPAddr:          *httpAddr,
		WTAddr:            *wtAddr,
		Width:             uint16(encW),
		Height:            uint16(encH),
		BitrateMbpsPerEye: *bitrate,
		FoveationMode:     *foveation,
		Logger:            logger,
		OnIDRRequest: func() {
			if enc != nil {
				enc.RequestKeyframe()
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

	if *testPattern || *scenePath != "" {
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
	fmt.Printf("  Foveation mode:    %s\n", *foveation)
	if *scenePath != "" {
		fmt.Printf("  VideoToolbox:      Metal 4x MSAA HDR PBR scene (%s) %dx%d @ 90 Hz (%d Mbps/eye)\n", *scenePath, encW, encH, *bitrate)
	} else if *testPattern {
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
